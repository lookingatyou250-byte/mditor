/* The logical base and its offsets stay stable while polishing. Pending revisions
 * are autosaved with the document; accepting one advances the logical base. */
(() => {
    'use strict';
    const node = (tag, cls, text) => {
        const el = document.createElement(tag);
        if (cls) el.className = cls;
        if (text !== undefined) el.textContent = text;
        return el;
    };
    const button = (name, text, action) => {
        const el = node('button', 'rv-action', text);
        el.type = 'button'; el.id = `review-${name}`;
        el.addEventListener('click', action);
        return el;
    };
    const DELAY = 300;
    class ReviewUI {
        constructor(app) {
            this.app = app; this.root = document.getElementById('content');
            this.toggle = document.getElementById('review-toggle');
            this.path = null; this.source = ''; this.items = this.saved = []; this.token = null;
            this.editing = false; this.audit = false; this.epoch = this.inputSequence = 0;
            this.undo = []; this.redo = []; this.drafts = new Map(); this.composing = new Set();
            this.inkFrames = new Map(); this.stepReview = false;
            this.blocks = new Map(); this.originals = new Map(); this.marksById = new Map();
            this._buildControls(); this._bindEvents(); this._sync();
        }
        _buildControls() {
            this.auditButton = button('audit', '', async () => {
                if (this.conflict) return this._reload();
                if (!await this.beforeLeave()) return;
                this.audit = !this.audit; this.stepReview = false; this.repaint();
            });
            const slot = document.getElementById('review-status-slot');
            if (slot) slot.append(this.auditButton); else this.toggle.after(this.auditButton);
            this.toggle.setAttribute('role','switch');
            if (document.getElementById('review-setting-title')) this.toggle.setAttribute('aria-labelledby','review-setting-title');
            this.panel = node('section', 'rv-surface rv-panel'); this.panel.id = 'review-panel';
            this.panel.setAttribute('aria-label', '审阅改动');
            this.auditButton.setAttribute('aria-controls', this.panel.id);
            const header = node('div', 'rv-header');
            header.append(node('strong', '', '审阅改动'), this.count = node('span', 'rv-count'));
            this.note = node('p', 'rv-note'); this.buttons = {};
            const row = (...specs) => {
                const group = node('div', 'rv-row');
                for (const [name, label, act] of specs) group.append(this.buttons[name] = button(name, label, act));
                return group;
            };
            this.panel.append(header, row(['next', '逐条处理', () => { this.stepReview = true; this.selected = null; this._next(); }],
                ['accept-all', '全部接受', () => this._resolve('accept')],
                ['reject-all', '全部拒绝', () => this._resolve('reject')]), this.note,
                row(['undo', '撤销', () => this._history(false)], ['redo', '重做', () => this._history(true)]));
            this.card = node('section', 'rv-surface rv-card'); this.card.hidden = true;
            this.card.setAttribute('aria-label', '审阅当前修订');
            this.cardMeta = node('strong'); this.cardBefore = node('del'); this.cardAfter = node('ins');
            this.cardReason = node('p', 'rv-note');
            const sample = node('div', 'rv-sample'); sample.append(this.cardBefore, this.cardAfter);
            const actions = node('div', 'rv-row');
            actions.append(button('accept', '✓ 接受', () => this._resolve('accept', this.selected)),
                button('reject', '× 拒绝', () => this._resolve('reject', this.selected)),
                button('close', '关闭', () => { this.stepReview = false; this._hideCard(true); }));
            this.card.append(this.cardMeta, sample, this.cardReason, actions);
            document.body.append(this.panel, this.card);
        }
        _bindEvents() {
            this.toggle.addEventListener('click', async () => {
                if (this.conflict) return this._reload();
                if (!await this.beforeLeave() || this._locked()) return;
                this.editing = !this.editing; this.audit = false;
                this.repaint();
            });
            document.addEventListener('pointerdown', e => {
                if (!this.card.contains(e.target) && !this._marker(e.target)) this._hideCard();
            });
            const position = () => {
                if (!this.panel.hidden) this._position(this.panel, this.auditButton);
                if (!this.card.hidden) this._position(this.card, this.anchor || this.auditButton);
            };
            document.addEventListener('scroll', position, {capture:true, passive:true}); window.addEventListener('resize', position);
            this.root.addEventListener('mouseup', e => { if (this.editing && !this.audit) e.stopImmediatePropagation(); }, true);
            // Idle text is ordinary selectable document content. Don't hijack Shift+click
            // or a drag; a plain click places the native caret at the logical offset.
            this.root.addEventListener('click', e => {
                const shell = e.target.closest?.('.rv-host-block');
                const view = shell?.lastElementChild, host = view?.previousElementSibling;
                const selection = window.getSelection(), mark = this._marker(e.target);
                if (mark && !e.shiftKey && selection?.isCollapsed) {
                    this._openCard(this.items.find(it => it.id === mark.dataset.id), mark); return;
                }
                if (!this._editor(host) || host.contains(e.target) || !selection || this._locked() || this.resolving) return;
                const offset = (container, index) => {
                    const r = document.createRange(); r.selectNodeContents(view);
                    if (view.contains(container)) r.setEnd(container, index);
                    return r.toString().length;
                };
                let a, b;
                if (!selection.isCollapsed) {
                    // Convert an idle single-block drag/shift-click to the same native
                    // selection. A range spanning blocks stays completely untouched.
                    if (!view.contains(selection.anchorNode) || !view.contains(selection.focusNode)) return;
                    a = offset(selection.anchorNode, selection.anchorOffset); b = offset(selection.focusNode, selection.focusOffset);
                } else {
                    if (e.shiftKey) return;
                    const point = document.caretRangeFromPoint(e.clientX, e.clientY);
                    a = b = offset(point?.startContainer || view, point?.startOffset || 0);
                }
                host.focus({preventScroll:true});
                const endpoint = n => { const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
                    while (walker.nextNode()) { const t = walker.currentNode; if (n <= t.length) return [t,n]; n -= t.length; }
                    return [host,host.childNodes.length]; };
                selection.setBaseAndExtent(...endpoint(a), ...endpoint(b));
            });
            // Keep the old row's geometry through pointerup/click. If blur removes
            // its preview on mousedown, the intended next line moves out from under
            // the mouse and Chromium delivers click to a different ancestor.
            let pointing = false; const blurred = new Set(); this.pointerBlurred = blurred;
            const finishPointer = () => {
                pointing = false;
                for (const host of [...blurred]) {
                    blurred.delete(host); if (this._editor(host)) this._showProjection(host);
                }
            };
            this.root.addEventListener('pointerdown', () => { pointing = true; }, true);
            document.addEventListener('pointerup', () => { if (pointing) setTimeout(finishPointer, 0); }, true);
            document.addEventListener('pointercancel', finishPointer, true);
            window.addEventListener('blur', finishPointer);
            this.root.addEventListener('focusin', e => {
                if (this._editor(e.target)) this._showProjection(e.target);
            });
            this.root.addEventListener('focusout', e => {
                if (this._editor(e.target)) {
                    if (pointing) blurred.add(e.target);
                    else {
                        if (this.inkFrames.has(e.target)) this._applyInput(e.target);
                        this._showProjection(e.target, false);
                    }
                }
            });
            const composingInput = e => e.isComposing || e.inputType === 'insertCompositionText' || e.inputType === 'deleteCompositionText';
            this.root.addEventListener('compositionstart', e => {
                if (!this._editor(e.target)) return;
                this._cancelInk(e.target); this.composing.add(e.target); this.inputSequence++;
            });
            this.root.addEventListener('compositionend', e => {
                // Blink/macOS can send a final input after compositionend. Never replace
                // its active text node inside either callback; sample the settled DOM.
                this.composing.delete(e.target); this._input(e.target);
            });
            this.root.addEventListener('input', e => {
                if (this.composing.has(e.target)) return;
                // Some IMEs signal composition in beforeinput/input before compositionstart.
                if (composingInput(e) && e.isComposing && this._editor(e.target)) { this.composing.add(e.target); this.inputSequence++; return; }
                this._input(e.target);
            });
            this.root.addEventListener('beforeinput', e => {
                if (!this._editor(e.target)) return;
                const ranges = e.getTargetRanges?.() || [];
                if (this.resolving || this.conflict || this._locked() || !this._selectionInside(e.target) || ranges.some(r => !e.target.contains(r.startContainer) || !e.target.contains(r.endContainer)) ||
                    /^(insertParagraph|insertLineBreak|insertFromDrop|deleteByDrag|format)/.test(e.inputType) || /[\r\n]/.test(e.data || '')) {
                    e.preventDefault(); this._notify(this.conflict || '只支持单个文本块；跨段编辑请使用源码模式。'); return;
                }
                if (this.composing.has(e.target) || composingInput(e)) this._cancelInk(e.target);
            });
            this.root.addEventListener('paste', e => {
                if (this._editor(e.target) && (!this._selectionInside(e.target) || /[\r\n]/.test(e.clipboardData?.getData('text/plain') || ''))) {
                    e.preventDefault(); this._notify('请粘贴单段纯文本。');
                }
            });
            for (const kind of ['dragstart', 'drop', 'cut']) this.root.addEventListener(kind, e => {
                if (this.editing && !this.audit && (kind !== 'cut' || !this._editor(e.target) || !this._selectionInside(e.target))) {
                    e.preventDefault(); e.stopPropagation();
                }
            }, true);
            document.addEventListener('keydown', e => {
                if (e.isComposing || e.keyCode === 229) return;
                if (e.key === 'Escape' && !this.card.hidden) { e.preventDefault(); e.stopImmediatePropagation(); this._hideCard(true); return; }
                if (!this.audit && !this._marker(e.target)) return;
                const mark = this._marker(e.target);
                if (mark && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); mark.click(); this.card.querySelector('button').focus(); }
                else if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); if (!this.card.hidden) this._hideCard(true); else this.auditButton.click(); }
                else if ((e.metaKey || e.ctrlKey) && !e.altKey && ['z','y'].includes(e.key.toLowerCase()) &&
                    (this.root.contains(e.target) || this.panel.contains(e.target) || this.card.contains(e.target) || e.target === document.body)) {
                    e.preventDefault(); this._history(e.shiftKey || e.key.toLowerCase() === 'y');
                }
            }, true);
        }
        _editor(el) { return this.blocks.has(el) && !!el?.isConnected && this.root.contains(el) && el.getAttribute('contenteditable') === 'plaintext-only'; }
        get activeEdit() {
            const el = document.activeElement;
            return this._editor(el) ? {el, composing:this.composing.has(el)} : null;
        }
        _selectionInside(el) {
            const s = window.getSelection(); return !s?.rangeCount || (el.contains(s.anchorNode) && el.contains(s.focusNode));
        }
        _notify(message, error = false) { this.app._showToast?.(String(message), error ? 'error' : 'info'); }
        _eligible(path) { return !!path && window.MditorFileTypes?.classifyFile(path).kind === 'markdown' && !!window.electronAPI?.reviewLoad; }
        _locked() { return !this.path || !!(this.conflict || this.app.hasUnsavedChanges || this.app.isEditMode || this.app.currentFilePath !== this.path || this.source !== this.app.currentContent || this.token == null); }
        _dirty() { return this.drafts.size > 0 || this.items !== this.saved; }
        canEditSource() { return !(this.items.length || this._dirty() || this.inkFrames.size || this.composing.size || this.load || this.conflict || this.write); }
        _input(el) {
            if (!this._editor(el)) return;
            this._cancelInk(el);
            // Give the platform a chance to start composition after the first key.
            // Rendering here synchronously detaches Chromium's marked-text range.
            const frame = requestAnimationFrame(() => this._applyInput(el));
            this.inkFrames.set(el, frame); this.inputSequence++;
        }
        _cancelInk(el) {
            if (this.inkFrames.has(el)) cancelAnimationFrame(this.inkFrames.get(el));
            this.inkFrames.delete(el);
        }
        _applyInput(el) {
            this._cancelInk(el);
            if (!this._editor(el) || this.composing.has(el)) return;
            const block = this.blocks.get(el), text = el.textContent, draft = {block, el, text};
            this.drafts.set(block.start, draft); this._hideCard();
            this._collect();
            const view = el.nextElementSibling;
            if (draft.error) { this._forgetMarks(view); view.textContent = text; }
            else this._paintBlock(view, block, this.items.filter(it => it.start >= block.start && it.end <= block.end));
            this._showProjection(el);
            clearTimeout(this.timer); this.timer = setTimeout(() => this._flush(), DELAY);
        }
        _showProjection(host, active = document.activeElement === host || this.pointerBlurred?.has(host)) {
            const view = host.nextElementSibling;
            if (!view?.classList.contains('review-live-projection')) return;
            host.parentElement.classList.toggle('rv-writing', active);
            view.inert = active;
            view.hidden = active && !view.querySelector('.rv-mark');
            if (active) view.setAttribute('aria-hidden','true'); else view.removeAttribute('aria-hidden');
        }
        _forgetMarks(el) {
            // Native edits may already have removed an entire marked subtree.
            for (const [id, mark] of this.marksById) if (!mark.isConnected || el.contains(mark)) this.marksById.delete(id);
        }
        _paintBlock(el, block, inside) {
            this._forgetMarks(el);
            const frag = document.createDocumentFragment(); let at = block.start;
            for (const it of inside) {
                if (it.start > at) frag.append(this.source.slice(at, it.start));
                at = it.end;
                const m = node('span', 'rv-mark'); m.dataset.id = it.id;
                if (!el.classList.contains('review-live-projection')) {
                    m.tabIndex = 0; m.setAttribute('role', 'button');
                    m.setAttribute('aria-label', `审阅修订：${it.before || '（插入）'} → ${it.after || '（删除）'}`);
                }
                if (it.before) {
                    const ghost = node('del', 'rv-ghost'); ghost.dataset.before = it.before;
                    ghost.contentEditable = 'false'; ghost.setAttribute('aria-hidden','true'); m.append(ghost);
                }
                if (it.after) m.append(node('ins', 'rv-added', it.after));
                this.marksById.set(it.id, m); frag.append(m);
            }
            if (at < block.end) frag.append(this.source.slice(at, block.end));
            el.replaceChildren(frag);
        }
        _collect() {
            for (const [key, draft] of this.drafts) {
                if (this.composing.has(draft.el)) continue;
                try {
                    const next = window.ReviewModel.revise(this.source, this.items, draft.block, draft.text);
                    this.items = next; this.drafts.delete(key); draft.el.removeAttribute('aria-invalid');
                } catch (err) { draft.error = err.message; draft.el.setAttribute('aria-invalid', 'true'); }
            }
        }
        // Serialize IPC, not typing. New input during a write has its own snapshot
        // and is drained with the returned token; no acknowledgement repaints the DOM.
        async _flush() {
            clearTimeout(this.timer);
            if (this.write) { if (!await this.write) return false; return this._flush(); }
            if (!this._dirty()) return true;
            if (this._locked()) return false;
            this._collect();
            if (this.items !== this.saved) {
                const source = this.source, items = this.items, previous = this.saved;
                const run = this._persist({source, items}, () => {
                    this.saved = items; this._record({source, items:previous}, 'edit');
                }, false);
                if (!await run) return false;
                if (this.items !== this.saved || [...this.drafts.values()].some(d => !d.error && !this.composing.has(d.el))) return this._flush();
            }
            this._sync(); return !this._dirty();
        }
        async beforeLeave() {
            await this.load;
            if (this.composing.size) { this._notify('请先完成当前输入法组字。'); return false; }
            for (const el of [...this.inkFrames.keys()]) this._applyInput(el);
            const seq = this.inputSequence, epoch = this.epoch;
            if (!await this._flush()) {
                this._notify(this.conflict || '本段暂不能保存为纯文本修订。请补全或改回该段，或复制后放弃本地草稿。', true); return false;
            }
            // A pending save might have allowed another key or a new marked-text
            // session. Never finish navigation using the earlier flush's snapshot.
            if (this.epoch !== epoch) return false;
            if (this.composing.size || this.inputSequence !== seq || this.inkFrames.size) return this.beforeLeave();
            return true;
        }
        _reload() {
            if (this.write || this.composing.size) return;
            if (this._dirty() && !window.confirm('放弃尚未保存的本地输入并重新读取修订？请先复制需要保留的文字。')) return;
            this.activeEdit?.el.blur();
            this.drafts.clear(); this.items = this.saved; this.repaint(); return this.refreshDocument();
        }
        refreshDocument(opened = false) {
            if (opened) { this.editing = false; this.audit = false; this.stepReview = false; }
            const {currentFilePath:path, currentContent:source} = this.app;
            const nextPath = this._eligible(path) ? path : null;
            const changed = nextPath !== this.path || source !== this.source;
            if (!changed && (this._dirty() || this.write || this.inkFrames.size || this.composing.size)) return Promise.resolve(false);
            const seq = ++this.epoch, inputSequence = this.inputSequence;
            if (changed) {
                clearTimeout(this.timer); for (const el of this.inkFrames.keys()) this._cancelInk(el);
                // Invalidate hosts before blur/compositionend from the previous document.
                this.blocks.clear();
                this.stepReview = false; this.drafts.clear(); this.composing.clear();
                if (nextPath !== this.path) this.editing = false; this.audit = false; this.undo = []; this.redo = []; this.items = this.saved = [];
                this.token = null; this.conflict = ''; this.path = nextPath; this.source = source;
            }
            this.load = null;
            if (!nextPath || this.app.hasUnsavedChanges) { this.repaint(); return Promise.resolve(); }
            let repaint = true;
            const run = Promise.resolve().then(() => window.electronAPI.reviewLoad(path, source)).then(res => {
                if (seq !== this.epoch) return;
                if (!res?.ok) throw new Error(res?.error || '修订读取失败');
                if (inputSequence !== this.inputSequence || this.composing.size || this.activeEdit) {
                    repaint = false; if (res.token !== this.token) throw new Error('另一窗口已更改修订，本地输入仍保留。'); return;
                }
                if (this.token !== res.token) { this.undo = []; this.redo = []; }
                this.items = this.saved = res.items; this.token = res.token; this.conflict = '';
            }).catch(err => { if (seq === this.epoch) { this.conflict = String(err.message || err); this._notify(`修订已保护：${this.conflict}`, true); } })
                .finally(() => { if (seq === this.epoch) { this.load = null; if (repaint) this.repaint(); else this._sync(); } });
            this.load = run; this._sync(); return run;
        }
        _sync() {
            const n = this.items.length, hidden = !this.path || !!this.app.isEditMode;
            this.toggle.hidden = hidden; this.toggle.disabled = !this.conflict && (this._locked() || !!this.load || (this.audit && !!this.write));
            const setting = document.getElementById('review-setting'); if (setting) setting.hidden = hidden;
            this.toggle.textContent = this.editing ? '开' : '关';
            this.toggle.title = this.conflict || (this.editing ? '退出打磨，保留未接受的改动' : '在正文上直接打磨，修订随 Markdown 文件保存');
            this.toggle.setAttribute('aria-checked', String(this.editing)); this.toggle.classList.toggle('rv-on', this.editing);
            this.auditButton.hidden = hidden || !(this.editing || n || this.conflict);
            this.auditButton.disabled = !this.conflict && (!!this.load || (this.audit && !!this.write));
            this.auditButton.textContent = this.conflict ? '重新检查' : this.audit ? '收起修订汇总' : [...this.drafts.values()].some(d => d.error) ? '有未保存修改' : `看改动 ${n}`;
            this.auditButton.dataset.count = n ? String(n) : '';
            this.auditButton.setAttribute('aria-label', `${this.auditButton.textContent} · ${n} 项修订`);
            this.auditButton.title = this._dirty() ? '本地草稿等待保存' : '查看全部修订；也可以直接点选正文中的改动';
            this.auditButton.setAttribute('aria-expanded', String(this.audit)); this.panel.hidden = !this.audit || hidden;
            this.count.textContent = `${n} 项待审`;
            this.note.textContent = this.conflict || (this.unlocated ? `有 ${this.unlocated} 项不能在当前排版中显示，请逐项核对。` : '修订随 Markdown 文件保存。接受保留新文，拒绝恢复原文。');
            for (const [key, b] of Object.entries(this.buttons)) b.disabled = this._locked() || !!this.write ||
                (key === 'undo' ? !this.undo.length : key === 'redo' ? !this.redo.length : !n || (key === 'accept-all' && this.unlocated > 0));
            if (!this.panel.hidden) this._position(this.panel, this.auditButton);
        }
        _position(surface, anchor) {
            const a = anchor.getBoundingClientRect(), s = surface.getBoundingClientRect();
            surface.style.left = `${Math.max(6, Math.min(innerWidth - s.width - 6, a.right - s.width))}px`;
            surface.style.top = `${Math.max(6, a.bottom + 5 + s.height <= innerHeight ? a.bottom + 5 : Math.min(innerHeight - s.height - 6, a.top - s.height - 5))}px`;
        }
        _hideCard(focus = false) {
            this.card.hidden = true; if (focus) (this.anchor?.isConnected ? this.anchor : this.auditButton).focus(); this.anchor = null;
        }
        _marker(el) { const mark = el.closest?.('.rv-mark'); return mark && this.marksById.get(mark.dataset.id) === mark ? mark : null; }
        repaint() {
            // A synchronous rerender hook must never reset native typing/selection.
            // A full external layout replacement has detached those elements, so remap it.
            if (this.activeEdit && !this.resolving && !this.audit && this.editing && this.app.currentFilePath === this.path && this.app.currentContent === this.source) { this._sync(); return; }
            this._hideCard(); this.unlocated = 0;
            for (const [el, original] of this.originals) if (this.root.contains(el)) {
                el.replaceChildren(...original); el.classList.remove('rv-host-block', 'rv-writing');
            }
            this.originals.clear(); this.marksById.clear(); this.blocks.clear();
            if (this._locked() || (!this.editing && !this.items.length)) {
                window.ReviewModel.unwrapLines(this.root); this._sync(); return;
            }
            this.blocks = window.ReviewModel.mapBlocks(this.source, this.root, {wrapLines:true});
            const pending = this.items; let i = 0, visible = 0;
            for (const [el, block] of [...this.blocks].sort((a,b) => a[1].start - b[1].start)) {
                while (i < pending.length && pending[i].start < block.start) i++;
                const inside = [];
                while (i < pending.length && pending[i].start <= block.end) { const it = pending[i++]; if (it.end <= block.end) inside.push(it); }
                visible += inside.length;
                if (!inside.length && (!this.editing || this.audit)) continue;
                this.originals.set(el, Array.from(el.childNodes));
                if (this.editing && !this.audit) {
                    const host = node('span','rv-editable'), view = node('span','review-live-projection');
                    host.setAttribute('contenteditable','plaintext-only');
                    el.classList.add('rv-host-block'); el.replaceChildren(host, view);
                    this.blocks.delete(el); this.blocks.set(host, block);
                    this._paintBlock(view, block, inside);
                    const draft = this.drafts.get(block.start);
                    host.textContent = draft ? draft.text : view.textContent;
                    if (draft) {
                        draft.el = host; view.textContent = draft.text;
                        if (draft.error) host.setAttribute('aria-invalid','true');
                    }
                    continue;
                }
                this._paintBlock(el, block, inside);
            }
            this.unlocated = pending.length - visible; this._sync();
        }
        _next() {
            if (!this.audit || !this.items.length || this._locked()) return;
            const index = (this.items.findIndex(x => x.id === this.selected) + 1) % this.items.length;
            const it = this.items[index], anchor = this.marksById.get(it.id);
            anchor?.scrollIntoView({block:'center', inline:'nearest'});
            this._openCard(it, anchor || this.auditButton); this.card.querySelector('button:not(:disabled)').focus();
        }
        _openCard(it, anchor) {
            if (this._locked() || !it || this.composing.size) return;
            this.selected = it.id; this.anchor = anchor;
            const kind = !it.before ? '插入' : !it.after ? '删除' : '替换';
            const time = new Date(it.createdAt), author = !it.author || it.author === 'local' ? '本地修订' : it.author;
            this.cardMeta.textContent = `${kind} · ${author}${Number.isNaN(time.getTime()) ? '' : ` · ${time.toLocaleString('zh-CN', {month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})}`}`;
            const guided = this.audit && this.stepReview;
            if (guided) this.cardMeta.textContent = `第 ${this.items.indexOf(it)+1} / ${this.items.length} 处 · ${kind}`;
            this.card.querySelector('#review-accept').textContent = guided ? '接受并继续' : '接受';
            this.card.querySelector('#review-reject').textContent = guided ? '拒绝并继续' : '拒绝';
            this.cardBefore.textContent = it.before; this.cardAfter.textContent = it.after;
            const located = this.marksById.has(it.id); this.card.querySelector('#review-accept').disabled = !located;
            this.cardReason.textContent = !located ? '当前排版无法定位此项。可拒绝修订；要接受，请先清除查找或高亮并重新打开。' : it.reason || `第 ${this.source.slice(0,it.start).split('\n').length} 行 · 接受后更新正式正文`;
            this.card.hidden = false; this._position(this.card, anchor);
        }
        async _resolve(action, single) {
            if (this._locked() || !await this.beforeLeave() || this._locked()) return;
            const ids = single == null ? this.items.map(i => i.id) : [single];
            if (action === 'accept' && this.unlocated && (single == null || !this.marksById.has(single))) return;
            if (!ids.length || (single == null && !window.confirm(`确定${action === 'accept' ? '接受' : '拒绝'}全部 ${ids.length} 项修订？此操作可以撤销。`))) return;
            const guided = this.audit && this.stepReview && single != null;
            const pos = this.items.findIndex(it => it.id === single), path = this.path;
            try {
                const ok = await this._saveAudit(window.ReviewModel.resolve(this.source, this.items, ids, action), action);
                if (ok && guided && path === this.path && this.audit && this.items.length) {
                    const next = this.items[pos % this.items.length], anchor = this.marksById.get(next.id);
                    anchor?.scrollIntoView({block:'center'}); this._openCard(next, anchor || this.auditButton);
                    this.card.querySelector('button:not(:disabled)')?.focus();
                } else if (ok && !this.items.length) { this.stepReview = false; this._notify('当前文档的改动已处理完。'); }
                return ok;
            }
            catch (err) { this._notify(err.message, true); }
        }
        async deleteSelectedBlocks(entries) {
            // Only accept snapshots of live, mapped blocks. No awaits between
            // validation and acquiring the write lock: focus/navigation/typing can't
            // change the token, text or epoch under these computed offsets.
            if (!this.editing || this.audit || this._locked() || this.resolving || this.write || this.load ||
                this._dirty() || this.composing.size || this.inkFrames.size || !Array.isArray(entries) || entries.length < 1 || entries.length > 100) {
                this._notify(this.conflict || '请等待当前修改保存，再重新选择要删除的文字。'); return false;
            }
            const mounted = new Map(Array.from(this.blocks, ([host, block]) => [block, host]));
            const seen = new Set(); let items = this.items;
            try {
                for (const {block, text} of entries) {
                    const host = mounted.get(block);
                    if (!this._editor(host) || seen.has(block) || typeof text !== 'string' || text.length >= host.textContent.length) {
                        throw new Error('所选文本已改变，请重新选择。');
                    }
                    seen.add(block); items = window.ReviewModel.revise(this.source, items, block, text);
                }
            } catch (err) { this._notify(err.message, true); return false; }
            // Accepted destructive command consumes this range; an old selection
            // must not suppress the next deliberate click on a restored mark.
            window.getSelection()?.removeAllRanges(); this.activeEdit?.el.blur();
            return this._saveAudit({source:this.source,items}, 'edit');
        }
        _history(redo) {
            const stack = redo ? this.redo : this.undo;
            if (this.audit && stack.length && !this._locked() && !this.write) return this._saveAudit(stack[stack.length - 1], redo ? 'redo' : 'undo');
        }
        _record(old, reason) {
            if (reason === 'undo') this.undo.pop(); else if (reason === 'redo') this.redo.pop(); else this.redo = [];
            const stack = reason === 'undo' ? this.redo : this.undo; stack.push(old); if (stack.length > 50) stack.shift();
        }
        _saveAudit(next, reason) {
            if (this.write) return false;
            this.resolving = true;
            const old = {source:this.source, items:this.items};
            return this._persist(next, () => {
                this._record(old, reason); this.source = next.source; this.items = this.saved = next.items;
                if (next.source !== old.source) this.app.applyReviewSource(next.source);
            }, true).finally(() => { this.resolving = false; });
        }
        _persist(next, commit, paint) {
            const source = this.source, path = this.path, epoch = this.epoch, token = this.token;
            this.write = Promise.resolve().then(() => window.electronAPI.reviewSave(path, token, source, next.source, next.items)).then(res => {
                if (!res?.ok) throw new Error(res?.error || '写入失败');
                if (epoch !== this.epoch || this.app.currentFilePath !== path || this.app.currentContent !== source) throw new Error('当前文档已变化，请重新打开确认已保存的版本。');
                this.token = res.token; commit(); return true;
            }).catch(err => {
                if (epoch === this.epoch) { this.conflict = String(err.message || err); this._notify(`修订未保存，本地输入仍保留：${this.conflict}`, true); }
                return false;
            }).finally(() => { this.write = null; if (paint) this.repaint(); else this._sync(); });
            if (paint) this._hideCard(); this._sync(); return this.write;
        }
    }
    window.ReviewUI = ReviewUI;
})();
