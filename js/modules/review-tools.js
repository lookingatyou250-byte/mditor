/* Review actions are bound to a single document generation. Importing a comparison
 * or an AI response proposes changes; neither action accepts earlier revisions. */
(() => {
    'use strict';
    const el = (tag, cls, text) => {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text != null) n.textContent = text;
        return n;
    };
    const action = (id, label, fn, cls = '') => {
        const b = el('button', 'rv-action ' + cls, label);
        b.id = 'rv-' + id;
        b.type = 'button';
        b.addEventListener('click', fn);
        return b;
    };
    const lf = s => s.replace(/\r\n?/g, '\n');
    const bytes = n => n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`;
    const short = (s, limit = 400) => s.length > limit ? s.slice(0, limit) + '…' : s;
    const reserved = s => /<!--mditor-review:|<(?:del|ins)\s+data-mditor-rv\b/i.test(s) || s.includes('\0');

    class ReviewTools {
        constructor(ui) {
            this.ui = ui;
            this.generation = 0;
            this.session = 0;
            this.dialog = el('dialog', 'rv-dialog');
            this.dialog.setAttribute('aria-labelledby', 'rv-dialog-title');
            this.dialog.addEventListener('cancel', e => { e.preventDefault(); this.close(); });
            this.dialog.addEventListener('keydown', e => e.stopPropagation());
            this.dialog.addEventListener('click', e => { if (e.target === this.dialog) this.close(); });
            document.body.append(this.dialog);
            for (const [name, fn] of [['compare', 'compare'], ['history', 'versions']]) {
                document.getElementById(`review-setting-${name}`).addEventListener('click', () => {
                    ui.app._hideSettings();
                    this[fn]();
                });
            }
            const polish = () => this.polish();
            this.pen = action('polish', 'AI 润色', polish);
            this.pen.title = '把选中的文字交给 DSH 润色，或粘贴建议';
            this.pen.hidden = true;
            this.pen.addEventListener('mousedown', e => e.preventDefault());
            ui.auditButton.before(this.pen);
            this.quotePolish = document.getElementById('rv-quote-polish');
            this.quotePolish?.addEventListener('click', () => {
                const note = ui.app.elements.aiQuoteInput?.value || '';
                ui.app._closeAiQuotePopover();
                this.polish(note);
            });
            const update = () => {
                if (!ui.editing || this.frame) return;
                this.frame = requestAnimationFrame(() => { this.frame = null; this.sync(); });
            };
            document.addEventListener('selectionchange', update);
            ui.canvas.addEventListener('mouseup', update);
            ui.canvas.addEventListener('keyup', update);
        }

        sync() {
            const ui = this.ui, selection = ui.editing && ui.editor?.view?.state.selection.main;
            const locked = ui._locked() || !!ui.load;
            const available = !locked && !!selection && !selection.empty && !ui.editor.isComposing();
            this.pen.hidden = !available && !this.request;
            this.pen.textContent = this.request ? (this.request.error ? '检查回稿' : this.request.ready ? '查看回稿' : '等待回稿') : 'AI 润色';
            if (this.quotePolish) this.quotePolish.hidden = !available;
            for (const b of document.querySelectorAll('.rv-shortcuts button')) b.disabled = locked;
        }

        reset() {
            this.generation++;
            this.cancelReply();
            this.close();
        }
        close() {
            this.session++;
            if (this.dialog.open) this.dialog.close();
            this.dialog.replaceChildren();
            this.section = '';
        }
        open(title, name) {
            this.close();
            this.section = name;
            const ui = this.ui;
            ui.audit = false; ui.stepReview = false; ui._hideCard(); ui._hideHoverPill(); ui._sync();
            const shell = el('div', 'rv-dialog-shell');
            const header = el('header', 'rv-dialog-header');
            const heading = el('strong', '', title); heading.id = 'rv-dialog-title';
            const close = action('dismiss', '×', () => this.close());
            close.setAttribute('aria-label', '关闭');
            header.append(heading, close);
            this.body = el('div', 'rv-dialog-body');
            this.status = el('div', 'rv-status'); this.status.setAttribute('role', 'status');
            this.footer = el('footer', 'rv-dialog-footer');
            shell.append(header, this.body, this.status, this.footer);
            this.dialog.append(shell);
            this.dialog.showModal();
            return this.session;
        }
        message(text, error = false) {
            this.status.textContent = text;
            this.status.classList.toggle('rv-error', error);
        }
        async copy(marked) {
            try {
                const ok = await window.ReviewCopy.copyAll(this.ui, marked);
                if (ok) this.ui._notify(marked ? '已复制带痕迹的 Markdown' : '已复制最新正文');
            } catch (err) { this.ui._notify(err.message, true); }
        }
        // Bind preview to a revision token and a local mutation counter. A pending
        // native picker / IPC cannot accidentally apply to a replacement document.
        ticket() {
            const ui = this.ui;
            return { generation:this.generation, path:ui.path, seq:ui.changeSeq, token:ui.token };
        }
        valid(ticket) {
            const ui = this.ui;
            return ticket && ticket.generation === this.generation && ui.path === ticket.path &&
                ui.changeSeq === ticket.seq && ui.token === ticket.token && !ui._locked() && !ui.load && !ui.editor?.isComposing();
        }
        async apply(ticket, change) {
            const ui = this.ui, session = this.session;
            if (this.busy) return;
            if (!this.valid(ticket)) return this.message('稿件已改变，请重新选取或比较。未写入。', true);
            this.busy = true;
            try {
                if (!await ui.beforeLeave() || session !== this.session || !this.valid(ticket)) throw Error('稿件已改变，未应用这条建议。');
                if (!ui.editor) ui._mountEditor();
                if (!change(ui.editor)) throw Error('没有可应用的变化。');
                ui.showOriginal = ui.resumeEditing = ui.previewClean = false;
                ui.editor.setPreviewClean(false);
                if (!ui.editing) ui._renderReadOnly();
                if (!await ui._flush()) throw Error(ui.conflict || '修改尚未保存，请检查文件状态。');
                if (session !== this.session) return;
                this.close(); ui._sync();
                if (ui.editing) ui.editor.focus();
                ui._notify('已应用，可撤销');
            } catch (err) { if (session === this.session) this.message(err.message, true); }
            finally { this.busy = false; }
        }
        diffPreview(before, after, output) {
            const changes = window.ReviewDiff.compute(before, after);
            output.replaceChildren();
            if (!changes.length) { output.append(el('div','rv-empty','两份文字相同')); return false; }
            const rows = el('div', 'rv-diffs');
            rows.append(el('div', 'rv-subtle', `${changes.length} 处差异${changes.length > 80 ? ' · 显示前 80 处' : ''}`));
            for (const it of changes.slice(0, 80)) {
                const line = el('div','rv-diff-line');
                const start = Math.max(0,it.start-42,before.lastIndexOf('\n',it.start-1)+1);
                const boundary = before.indexOf('\n',it.end);
                const end = Math.min(boundary<0 ? before.length : boundary,it.end+42);
                line.append((start && before[start-1] !== '\n' ? '…' : '') + before.slice(start,it.start));
                for (const [tag,text] of [['del',it.before],['ins',it.after]]) if (text) line.append(el(tag,'',short(text).replace(/\n/g,'↵\n')));
                line.append(before.slice(it.end,end) + (end < before.length && before[end] !== '\n' ? '…' : ''));
                rows.append(line);
            }
            output.append(rows);
            return true;
        }
        async compare() {
            const ui = this.ui;
            if (ui._locked() || !await ui.beforeLeave()) return;
            const session = this.open('比较两稿', 'compare');
            const ticket = this.ticket(), current = lf(ui.currentDoc);
            const summary = el('div', 'rv-subtle', '将另一稿与当前最新稿比较。只在本稿中记录修订，不修改对照文件。');
            const choose = async file => {
                if (picker.disabled) return;
                picker.disabled = true;
                try {
                    const result = file ? await window.electronAPI.reviewCompareFile(ticket.path, true) :
                        await window.electronAPI.reviewCompareFile(ticket.path);
                    if (session !== this.session || result?.canceled) return;
                    if (!result?.ok) throw Error(result?.error || '无法读取对照文件。');
                    stage(result.current, result.fileName);
                } catch (e) { if (session === this.session) this.message(e.message,true); }
                finally { picker.disabled = false; }
            };
            const picker = action('choose', '选择另一份 Markdown…', () => choose());
            const paste = el('textarea', 'rv-input'); paste.id='rv-other'; paste.rows=6;
            paste.placeholder = '或拖入另一份 Markdown 文件，或粘贴全文…'; paste.setAttribute('aria-label', '另一稿正文');
            paste.ondragover = e => { e.preventDefault(); e.stopPropagation(); };
            paste.ondrop = e => {
                e.preventDefault(); e.stopPropagation();
                if (e.dataTransfer.files.length === 1) choose(true);
                else this.message('请拖入一份 Markdown 文件。',true);
            };
            const box = el('div','rv-preview-box');
            const stage = (text, label) => {
                if (!this.valid(ticket)) return this.message('稿件已改变，请重新比较。',true);
                if (reserved(text)) return this.message('请通过「选择另一份 Markdown」读取带修订的稿件。',true);
                if (text.length > 2 * 1024 * 1024) return this.message('对照稿过长，请分段处理。',true);
                const other = lf(text);
                this.body.replaceChildren(el('div','rv-subtle', `最新稿 → ${label}`),box);
                const changed = this.diffPreview(current,other,box);
                this.message(changed ? (ui.items.length ? '保留原稿，新旧改动将合并。旧状态可从「历史版本」恢复。' : '只记录修订，不自动接受。') : '');
                const apply = action('apply-comparison','作为修订应用', () => this.apply(ticket, ed => ed.replaceRange(0, ed.view.state.doc.length, other)), 'rv-action-primary');
                apply.disabled = !changed;
                this.footer.replaceChildren(action('reselect','重新比较',()=>this.compare()),apply);
            };
            this.body.append(summary,picker,paste);
            const preview = action('compare-paste','预览差异', () => stage(paste.value,'粘贴稿'), 'rv-action-primary');
            preview.disabled=true;
            paste.oninput=()=> {preview.disabled = !paste.value.trim();};
            this.footer.append(preview);
        }
        async versions() {
            const ui=this.ui;
            if (ui._locked() || !await ui.beforeLeave()) return;
            const session = this.open('历史版本', 'versions'), ticket = this.ticket();
            this.message('读取中…');
            try {
                const res=await window.electronAPI.reviewVersions(ui.path);
                if (session !== this.session) return;
                if (!res?.ok) throw Error(res?.error || '无法读取版本。');
                this.message('仅保存在本机，按文件路径区分。显示最近 30 天内的版本，每份文档最多 50 个、64 MB。');
                if (!res.versions.length) this.body.append(el('div','rv-empty','当前文件没有可恢复的快照'));
                const list=el('div','rv-version-list');
                for (const v of res.versions) {
                    const date = new Date(v.createdAt);
                    const label = date.toLocaleString('zh-CN',{hour12:false});
                    const b=action('version-'+v.id, '',async()=>{
                        if (!this.valid(ticket) || this.busy) return;
                        this.busy = true;
                        try {
                            const data=await window.electronAPI.reviewVersion(ticket.path,v.id);
                            if (session!==this.session) return;
                            if (!data?.ok) throw Error(data?.error || '无法读取快照。');
                            const then=window.ReviewDiff.applyToBase(data.base,data.items);
                            const preview=el('div','rv-preview-box');
                            preview.append(el('div','rv-subtle',`${label} · ${data.items.length} 处痕迹`));
                            const original=el('pre','rv-version-text',short(then,12000));
                            preview.append(original);
                            const changes=el('div','rv-restore-diff');
                            if (then!==ui.currentDoc) this.diffPreview(ui.currentDoc,then,changes);
                            this.body.replaceChildren(preview,changes); this.body.scrollTop=0;
                            this.message('恢复将替换当前稿和修订痕迹。当前状态会另存为一个本机快照。');
                            this.footer.replaceChildren(action('back','返回列表',()=>this.versions()),action('restore','恢复此版本',()=>this.apply(ticket,ed=>ed.restoreSnapshot(data.base,data.items)), 'rv-action-primary'));
                        } catch(e) {if(session===this.session)this.message(e.message,true);}
                        finally {this.busy=false;}
                    },'rv-version-row');
                    b.append(el('span','',label),el('small','',`${v.count} 处 · ${bytes(v.bytes)}   ›`)); list.append(b);
                }
                this.body.append(list);
                this.footer.append(action('clear-history','清除此文件的历史',async()=>{
                    if (!this.valid(ticket) || !window.confirm('确定删除这个文件的所有本机快照？无法撤销，当前稿件不变。')) return;
                    try {
                        const result=await window.electronAPI.reviewClearVersions(ticket.path);
                        if(session!==this.session)return;
                        if(!result?.ok) throw Error(result?.error || '清除失败');
                        this.close();ui._notify('已清除本机快照');
                    } catch(e) { if(session===this.session)this.message(e.message,true); }
                }));
            } catch(e) { if(session===this.session)this.message(e.message,true); }
        }

        cancelReply() {
            clearTimeout(this.pollTimer);
            const req=this.request; this.request=null;
            if (req?.id) window.electronAPI.reviewCancel(req.path,req.id).catch(()=>{});
        }
        async poll(req) {
            if (this.request!==req) return;
            try {
                const r = await window.electronAPI.reviewReply(req.path, req.id);
                if (this.request!==req) return;
                if (!r?.ok) throw Error(r?.error || '回稿失败');
                if (r.pending) {this.pollTimer=setTimeout(()=>this.poll(req),1500);return;}
                req.ready = true; req.text=r.text;
                if (this.section==='ai' && !this.manual.value) { this.manual.value=req.text; this.manual.dispatchEvent(new Event('input')); }
                else this.ui._notify('AI 回稿已到，点右下角查看');
            } catch(e) {if(this.request===req){req.error=e.message;if(this.section==='ai') this.message(e.message,true);}}
            this.sync();
        }
        async polish(note='') {
            const ui=this.ui;
            let req=this.request;
            if (!req) {
                const selection=ui.editing ? ui.editor?.getSelection() : null;
                if (!selection?.text.trim() || ui._locked()) return ui._notify('请先在修订中选中文字。');
                const seq=ui.changeSeq;
                if (!await ui.beforeLeave() || seq!==ui.changeSeq) return;
                req={...this.ticket(),...selection};
            }
            const session=this.open('AI 润色选文','ai');
            const original=el('blockquote','rv-original-quote',short(req.textOriginal ?? req.text,1000));
            const instruction=el('textarea','rv-input');instruction.id='rv-instruction';instruction.rows=2;
            instruction.value=note || '润色措辞，保留原意、技术特征和权利要求范围。';
            const send=action('ask','在 DSH 中起草',async()=>{
                if(this.request || !this.valid(req)) return this.message('当前稿件已变更，请重新选择。',true);
                send.disabled=true;
                this.message('正在创建 DSH 草稿…');
                try {
                    const r=await window.electronAPI.reviewAsk(req.path,req.text,instruction.value);
                    if (!r?.ok) throw Error(r?.error || '未能创建草稿。');
                    if(this.generation!==req.generation){await window.electronAPI.reviewCancel(req.path,r.id);return;}
                    req.id=r.id;req.textOriginal=req.text;this.request=req;this.sync();
                    if(session===this.session){send.hidden=true;instruction.hidden=true;cancel.hidden=false;this.message('在 DSH 确认发送。可收起此窗口，回稿后右下角会提示。');}
                    this.poll(req);
                } catch(e){if(session===this.session){this.message(e.message,true);send.disabled=false;}}
            });
            const manual=this.manual=el('textarea','rv-input');manual.rows=4;manual.id='rv-suggestion';manual.placeholder='也可以直接粘贴改写后的文字…';
            manual.setAttribute('aria-label','改写建议');
            const cancel=action('cancel-request','取消回稿',()=>{this.cancelReply();this.close();this.sync();});
            const preview=el('div','rv-preview-box');
            const apply=action('apply-suggestion','作为修订应用',async()=>{
                const before = req.textOriginal ?? req.text;
                if (reserved(manual.value) || !manual.value.trim()) return;
                await this.apply(req,ed=>{
                    if (ed.view.state.sliceDoc(req.from,req.to)!==before) throw Error('选区已变，未改动文档。');
                    return ed.replaceRange(req.from,req.to,lf(manual.value));
                });
                if(!this.dialog.open && req===this.request){this.cancelReply();this.sync();}
            },'rv-action-primary');
            send.hidden=instruction.hidden=!!this.request;cancel.hidden=!this.request;
            this.body.append(original,instruction,send,manual,preview);this.footer.append(cancel,apply);
            manual.oninput=()=>{
                const text=lf(manual.value);
                const valid=this.valid(req);
                const usable=valid && !!text.trim() && !reserved(text) && text.length<=1024*1024;
                preview.replaceChildren();
                apply.disabled=!usable || !this.diffPreview(req.textOriginal ?? req.text,text,preview);
                this.message(!valid ? '原稿已变化，不会覆盖。可复制回稿并重新选择。' : !usable && text ? '请粘贴不含修订标记的正文。' : text ? '只改选中的文字，按撤销可恢复。' : req.error || (this.request ? '等待 DSH 回稿，可先收起。' : '仅在点击起草后传递选文和指令，不发送整份文件。'),!valid || !!req.error);
            };
            manual.value=req.ready ? req.text : ''; manual.oninput();
        }
    }
    window.ReviewTools=ReviewTools;
})();
