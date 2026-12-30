/* Word-grade Track Changes + Typora Live-Preview controller for mditor (v4.4.0).
 *
 * - Editing ON  -> mounts CodeMirror 6 Live-Preview canvas (#review-canvas) with
 *                  in-place red deletions, green insertions, native IME, 0ms continuous
 *                  deletion, and unified Cmd+Z / Cmd+Shift+Z history across typing AND accept/reject.
 * - Editing OFF -> keeps static reading canvas (#content); renders pending revisions
 *                  beautifully inline across ALL Markdown (bold, lists, quotes, tables)
 *                  with 1-click hover ✓/× and step-by-step / bulk review.
 * - Single-file portable .md persistence via existing reviewLoad / reviewSave IPC.
 */
(() => {
    'use strict';

    const SAVE_DELAY = 360;
    const HOVER_HIDE_DELAY = 180;
    const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || '');

    const node = (tag, cls, text) => {
        const el = document.createElement(tag);
        if (cls) el.className = cls;
        if (text !== undefined) el.textContent = text;
        return el;
    };

    const button = (name, text, action, cls = 'rv-action') => {
        const el = node('button', cls, text);
        el.type = 'button';
        if (name) el.id = `review-${name}`;
        el.addEventListener('click', action);
        return el;
    };

    const escapeHtml = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

    // Wrap deleted/inserted text into inline <del>/<ins> tags safe for Marked + DOMPurify,
    // splitting across line breaks so multi-line revisions stay valid inside lists & paragraphs.
    function wrapTagLines(tag, cls, id, text) {
        const safeId = escapeHtml(id);
        return text.split(/(\r?\n)/).map(part => {
            if (!part || /^\r?\n$/.test(part)) return part;
            // Keep leading Markdown list/heading/quote prefix outside <del>/<ins> when a full line changed
            const prefix = /^([ \t]*(?:>+[ \t]*|#{1,6}[ \t]+|(?:[-+*]|\d{1,9}[.)])[ \t]+))(.*)$/.exec(part);
            if (prefix && prefix[2]) {
                return `${prefix[1]}<${tag} class="${cls}" data-rv-id="${safeId}">${escapeHtml(prefix[2])}</${tag}>`;
            }
            return `<${tag} class="${cls}" data-rv-id="${safeId}">${escapeHtml(part)}</${tag}>`;
        }).join('');
    }

    function buildReadOnlyMarkdown(base, items, previewClean) {
        if (!items.length) return base;
        if (previewClean) return window.ReviewDiff.applyToBase(base, items);
        const sorted = [...items].sort((a, b) => a.start - b.start || a.end - b.end);
        let out = '', pos = 0;
        for (const it of sorted) {
            out += base.slice(pos, it.start);
            if (it.before) out += wrapTagLines('del', 'rv-del', it.id, it.before);
            if (it.after) out += wrapTagLines('ins', 'rv-added', it.id, it.after);
            pos = it.end;
        }
        out += base.slice(pos);
        return out;
    }

    class ReviewUI {
        constructor(app) {
            this.app = app;
            this.root = document.getElementById('content');
            this.canvas = document.getElementById('review-canvas');
            this.toggle = document.getElementById('review-toggle');

            this.path = null;
            this.source = '';      // authoritative logical base on disk
            this.currentDoc = '';  // authoritative logical current text (base + items)
            this.items = [];       // current hydrated pending items
            this.savedBase = '';
            this.savedItems = [];
            this.token = null;
            this.conflict = '';

            this.editing = false;
            this.audit = false;
            this.stepReview = false;
            this.previewClean = false;
            this.epoch = 0;
            this.changeSeq = 0;

            this.showOriginal = false;
            this.resumeEditing = false;

            this.editor = null;    // One history per open document, retained while reading.
            this.selected = null;
            this.anchor = null;
            this.hoveredId = null;
            this.hoverTimer = null;
            this.timer = null;
            this.load = null;
            this.write = null;
            this.dirty = false;
            this.unlocated = 0;

            this._buildControls();
            this.tools = new window.ReviewTools(this);
            window.ReviewCopy.install(this);
            this._bindEvents();
            this._sync();
        }

        _buildControls() {
            // 1. Subtle bottom-right statusbar pen badge
            this.auditButton = button('audit', '', () => {
                if (this.conflict) return this._reload();
                this.audit = !this.audit;
                if (!this.audit) this.stepReview = false;
                this._sync();
            });
            const slot = document.getElementById('review-status-slot');
            if (slot) slot.append(this.auditButton);
            else this.toggle?.after(this.auditButton);

            if (this.toggle) {
                this.toggle.setAttribute('role', 'switch');
                if (document.getElementById('review-setting-title')) {
                    this.toggle.setAttribute('aria-labelledby', 'review-setting-title');
                }
            }

            // 2. Frosted editorial review panel
            this.panel = node('section', 'rv-surface rv-panel');
            this.panel.id = 'review-panel';
            this.panel.hidden = true;
            this.panel.setAttribute('aria-label', '修订审阅');
            this.auditButton.setAttribute('aria-controls', this.panel.id);

            const header = node('div', 'rv-header');
            const titleWrap = node('div', 'rv-header-title');
            titleWrap.append(node('strong', '', '修订'), this.count = node('span', 'rv-count'));
            this.saveBadge = node('span', 'rv-save-badge', '');
            header.append(titleWrap, this.saveBadge);

            this.note = node('p', 'rv-note');
            this.buttons = {};
            const row = (extraCls, ...specs) => {
                const group = node('div', `rv-row ${extraCls}`.trim());
                for (const [name, label, act, cls] of specs) {
                    const b = button(name, label, act, cls || 'rv-action');
                    this.buttons[name] = b;
                    group.append(b);
                }
                return group;
            };

            const modKey = isMac ? '⌘Z' : 'Ctrl+Z';
            const redoKey = isMac ? '⇧⌘Z' : 'Ctrl+Y';

            this.panel.append(
                header,
                row('rv-row-mode rv-view-switch',
                    ['markup', '痕迹', () => this.setDisplay('markup')],
                    ['preview', '最新稿', () => this.setDisplay('latest')],
                    ['original', '原稿', () => this.setDisplay('original')]
                ),
                row('rv-row-step',
                    ['prev', '‹', () => this._step(-1), 'rv-action rv-icon-btn'],
                    ['next', '逐条处理', () => { this.stepReview = true; this.selected = null; this._step(1); }, 'rv-action rv-action-primary'],
                    ['step-next', '›', () => this._step(1), 'rv-action rv-icon-btn']
                ),
                row('rv-row-bulk',
                    ['accept-all', '✓ 全部接受', () => this._resolve('accept'), 'rv-action rv-btn-accept'],
                    ['reject-all', '× 全部拒绝', () => this._resolve('reject'), 'rv-action rv-btn-reject']
                ),
                row('rv-row-tools',
                    ['edit-mode', '进入修订', () => this.setEditing(!this.editing)],
                    ['compare', '比较两稿', () => this.tools.compare()],
                    ['versions', '历史版本', () => this.tools.versions()]
                ),
                row('rv-row-tools',
                    ['copy-latest', '复制正文', () => this.tools.copy(false)],
                    ['copy-marked', '复制带痕迹稿', () => this.tools.copy(true)]
                ),
                this.note,
                row('rv-row-history',
                    ['undo', `↶ 撤销 (${modKey})`, () => this._history(false)],
                    ['redo', `↷ 重做 (${redoKey})`, () => this._history(true)]
                )
            );
            this.buttons.prev.title = '上一处修订';
            this.buttons.preview.title = '仅显示最新措辞，不接受修订';
            this.buttons.original.title = '只读查看当前修订前的正文';
            this.buttons['copy-latest'].title = '复制全文，不包含已删措辞和 Markdown 标记';
            this.buttons['copy-marked'].title = '复制带 <del> 和 <ins> 的 Markdown 全文';
            this.buttons['step-next'].title = '下一处修订';

            // 3. Single-revision comparison card
            this.card = node('section', 'rv-surface rv-card');
            this.card.hidden = true;
            this.card.setAttribute('aria-label', '审阅当前修订');
            const cardTop = node('div', 'rv-card-top');
            this.cardMeta = node('strong', 'rv-card-meta');
            this.cardCloseBtn = button('close', '×', () => { this.stepReview = false; this._hideCard(true); }, 'rv-card-close');
            this.cardCloseBtn.title = '关闭 (Esc)';
            this.cardCloseBtn.setAttribute('aria-label', '关闭');
            cardTop.append(this.cardMeta, this.cardCloseBtn);

            this.cardBefore = node('del');
            this.cardAfter = node('ins');
            const sample = node('div', 'rv-sample');
            sample.append(this.cardBefore, this.cardAfter);
            this.cardReason = node('p', 'rv-note');

            const actions = node('div', 'rv-row rv-card-actions');
            this.cardPrevBtn = button('card-prev', '‹', () => this._step(-1), 'rv-action rv-icon-btn');
            this.cardPrevBtn.title = '上一条';
            this.cardAcceptBtn = button('accept', '✓ 接受', () => this._resolve('accept', this.selected), 'rv-action rv-btn-accept');
            this.cardRejectBtn = button('reject', '× 拒绝', () => this._resolve('reject', this.selected), 'rv-action rv-btn-reject');
            this.cardNextBtn = button('card-next', '›', () => this._step(1), 'rv-action rv-icon-btn');
            this.cardNextBtn.title = '下一条';
            actions.append(this.cardPrevBtn, this.cardAcceptBtn, this.cardRejectBtn, this.cardNextBtn);
            this.card.append(cardTop, sample, this.cardReason, actions);

            // 4. Minimalist hover micro-pill (1-click accept/reject on any revision)
            this.hoverPill = node('div', 'rv-hover-pill');
            this.hoverPill.hidden = true;
            this.hoverPill.setAttribute('role', 'toolbar');
            this.hoverPill.setAttribute('aria-label', '快捷审阅');
            this.hoverAcceptBtn = button('hover-accept', '✓', () => {
                const id = this.hoveredId;
                this._hideHoverPill();
                if (id) this._resolve('accept', id);
            }, 'rv-micro-btn rv-micro-accept');
            this.hoverAcceptBtn.title = '接受此改动';
            this.hoverRejectBtn = button('hover-reject', '×', () => {
                const id = this.hoveredId;
                this._hideHoverPill();
                if (id) this._resolve('reject', id);
            }, 'rv-micro-btn rv-micro-reject');
            this.hoverRejectBtn.title = '拒绝此改动';
            this.hoverPill.append(this.hoverAcceptBtn, this.hoverRejectBtn);

            document.body.append(this.panel, this.card, this.hoverPill);
        }

        _bindEvents() {
            // Settings switch toggle
            this.toggle?.addEventListener('click', () => this.setEditing(!this.editing));

            // Click outside closes card / panel
            document.addEventListener('pointerdown', e => {
                if (!this.card.hidden && !this.card.contains(e.target) && !e.target.closest?.('[data-rv-id]')) {
                    this.stepReview = false;
                    this._hideCard();
                }
                if (!this.panel.hidden && !this.panel.contains(e.target) &&
                    !this.auditButton.contains(e.target) && !this.card.contains(e.target) && !e.target.closest?.('[data-rv-id]')) {
                    this.audit = false;
                    this.stepReview = false;
                    this._sync();
                }
            });

            const reposition = () => {
                if (!this.panel.hidden) this._position(this.panel, this.auditButton);
                if (!this.card.hidden) this._position(this.card, this.anchor || this.auditButton);
                if (!this.hoverPill.hidden) this._hideHoverPill();
            };
            document.addEventListener('scroll', reposition, { capture: true, passive: true });
            window.addEventListener('resize', reposition);

            // Read-only view mark interactions (click for card, hover for 1-click ✓/× micro-pill)
            this.root?.addEventListener('click', e => {
                if (this.editing) return;
                const mark = e.target.closest?.('[data-rv-id]');
                if (!mark || !this.root.contains(mark)) return;
                if (!window.getSelection()?.isCollapsed) return;
                this._hideHoverPill();
                this.stepReview = false;
                const it = this.items.find(x => x.id === mark.dataset.rvId);
                if (it) this._openCard(it, mark);
            });

            this.root?.addEventListener('mouseover', e => {
                if (this.editing || this._locked() || e.buttons || !window.getSelection()?.isCollapsed) return;
                const mark = e.target.closest?.('[data-rv-id]');
                if (!mark || !this.root.contains(mark)) return;
                if (!this.card.hidden && this.selected === mark.dataset.rvId) return;
                clearTimeout(this.hoverTimer);
                this._showHoverPill(mark.dataset.rvId, mark);
            });

            this.root?.addEventListener('mouseout', e => {
                if (this.editing) return;
                const mark = e.target.closest?.('[data-rv-id]');
                if (!mark) return;
                const next = e.relatedTarget;
                if (next && (mark.contains(next) || this.hoverPill.contains(next))) return;
                this._scheduleHideHoverPill();
            });

            this.hoverPill.addEventListener('mouseenter', () => clearTimeout(this.hoverTimer));
            this.hoverPill.addEventListener('mouseleave', () => this._scheduleHideHoverPill());
            this.hoverPill.addEventListener('mousedown', e => { e.preventDefault(); e.stopPropagation(); });

            // Global shortcuts: ⌥⌘R toggle, Esc close surfaces, and Cmd+Z / Cmd+Shift+Z recovery everywhere!
            document.addEventListener('keydown', e => {
                if (e.isComposing || e.keyCode === 229 || this.editor?.isComposing() || this.tools.dialog.open) return;

                if (e.key === 'Escape') {
                    if (!this.card.hidden) {
                        e.preventDefault();
                        e.stopImmediatePropagation();
                        this.stepReview = false;
                        this._hideCard(true);
                        return;
                    }
                    if (!this.panel.hidden) {
                        e.preventDefault();
                        e.stopImmediatePropagation();
                        this.audit = false;
                        this.stepReview = false;
                        this._sync();
                        return;
                    }
                }

                // ⌥⌘R / Ctrl+Alt+R quick toggle
                if ((e.metaKey || e.ctrlKey) && e.altKey && !e.shiftKey && e.key.toLowerCase() === 'r') {
                    if (this.path && !this.app.isEditMode && !this.toggle?.disabled) {
                        e.preventDefault();
                        this.setEditing(!this.editing);
                        return;
                    }
                }

                // Unified Undo / Redo (Cmd+Z / Ctrl+Z / Cmd+Shift+Z / Ctrl+Y)
                // Inside #review-canvas, CodeMirror's native historyKeymap handles it directly.
                // Outside #review-canvas (e.g. right after clicking ✓/× on a hover pill, panel, or read-only mode),
                // Use the same document history when the review editor is hidden.
                if ((e.metaKey || e.ctrlKey) && !e.altKey && ['z', 'y'].includes(e.key.toLowerCase())) {
                    if (this.app.isEditMode) return;
                    const inInput = e.target?.matches?.('input, textarea') && !this.canvas?.contains(e.target);
                    if (inInput) return;
                    if (this.editing && this.canvas?.contains(e.target) && !(isMac && e.ctrlKey)) return;
                    const isRedo = e.shiftKey || e.key.toLowerCase() === 'y';
                    if (isRedo ? this.editor?.canRedo() : this.editor?.canUndo()) {
                        e.preventDefault();
                        e.stopImmediatePropagation();
                        this._history(isRedo);
                    }
                }
            }, true);
        }

        get activeEdit() {
            if (!this.editing || !this.editor) return null;
            return { el: this.canvas, composing: this.editor.isComposing() };
        }

        _notify(message, error = false) {
            this.app._showToast?.(String(message), error ? 'error' : 'info');
        }

        _eligible(path) {
            return Boolean(path && window.MditorFileTypes?.classifyFile(path).kind === 'markdown' && window.electronAPI?.reviewLoad);
        }

        _locked() {
            return !this.path || Boolean(
                this.conflict || this.app.hasUnsavedChanges || this.app.isEditMode ||
                this.app.currentFilePath !== this.path || this.savedBase !== this.app.currentContent || this.token == null
            );
        }

        canEditSource() {
            return !(this.items.length || this.dirty || this.editor?.isComposing() || this.load || this.conflict || this.write);
        }

        async setEditing(nextEditing, switchingView = false) {
            if (this.conflict) return this._reload();
            if (nextEditing === this.editing) return;
            if (!switchingView) this.resumeEditing = false;
            if (this.app.searchVisible) this.app._closeSearch();
            if (nextEditing) {
                if (this._locked() || this.load) return;
                if (!window.MditorReviewEditor || !this.canvas) {
                    this._notify('修订画布尚未加载完成，请重试。', true);
                    return;
                }
                const ratio = this.app.renderer?.getScrollPercentage?.() || 0;
                this.editing = true;
                this.showOriginal = false;
                this.previewClean = false;
                this.app._hideHighlightTrigger?.();
                this.app._hideHighlightPicker?.();
                this._hideCard();
                this._hideHoverPill();

                if (this.root) this.root.style.display = 'none';
                this.canvas.style.display = 'block';
                if (!this.editor) this._mountEditor();
                else {
                    this.editor.setPreviewClean(false);
                    this.editor.view.requestMeasure();
                }
                const ed = this.editor;
                requestAnimationFrame(() => {
                    if (ed !== this.editor || !this.editing) return;
                    ed.setScrollPercentage(ratio);
                    if (!this.tools.dialog.open && !this.app.settingsVisible) ed.focus();
                });
                this._sync();
            } else {
                if (!await this.beforeLeave()) return;
                const ratio = this.editor?.getScrollPercentage() || 0;
                this.editing = false;
                this.stepReview = false;
                this._hideCard();
                this._hideHoverPill();
                this.editor?.view?.contentDOM.blur();
                if (this.canvas) this.canvas.style.display = 'none';
                if (this.root && !this.app.isEditMode) this.root.style.display = 'block';
                this._renderReadOnly();
                requestAnimationFrame(() => {
                    if (this.root && !this.editing && !this.app.isEditMode) {
                        const max = this.root.scrollHeight - this.root.clientHeight;
                        this.root.scrollTop = max > 0 ? max * ratio : 0;
                    }
                });
                this._sync();
            }
        }

        _mountEditor() {
            this._unmountEditor();
            this.currentDoc = window.ReviewDiff.applyToBase(this.source, this.items);
            this.editor = new window.MditorReviewEditor();
            this.editor.init(this.canvas, this.source, this.currentDoc, this.items, {
                onStateChange: ({ base, current, items, composing, baseChanged }) => {
                    this.source = base;
                    this.currentDoc = current;
                    this.items = items;
                    this.dirty = true;
                    this.changeSeq++;
                    clearTimeout(this.outlineTimer);
                    this.outlineTimer = setTimeout(() => {
                        if (!this.editing || this.path !== this.app.currentFilePath) return;
                        this.app._updateWordCount?.(this.currentDoc);
                        const docName = this.app.elements?.fileName?.textContent || this.path;
                        const outline = this.app.parser?.extractOutline?.(this.currentDoc, docName);
                        if (outline) this.app.eventBus.emit('outline:updated', outline);
                    }, 280);
                    this._hideHoverPill();
                    this._sync();
                    if (!composing) {
                        clearTimeout(this.timer);
                        this.timer = setTimeout(() => this._flush(), baseChanged ? 40 : SAVE_DELAY);
                    }
                },
                onMarkClick: (id, target) => {
                    this._hideHoverPill();
                    this.stepReview = false;
                    const it = this.items.find(x => x.id === id);
                    if (it) this._openCard(it, target);
                },
                onMarkHover: (id, target) => {
                    if (this.editor?.isComposing() || this._locked()) return;
                    if (!this.card.hidden && this.selected === id) return;
                    clearTimeout(this.hoverTimer);
                    this._showHoverPill(id, target);
                },
                onMarkLeave: (_id, _target, next) => {
                    if (next && this.hoverPill.contains(next)) return;
                    if (!_id) this._hideHoverPill();
                    else this._scheduleHideHoverPill();
                },
                onProtectedDelete: () => {
                    this._notify('该处已标记删除（点 ✓ 彻底移除，点 × 恢复原文）');
                }
            });
            this.editor.setPreviewClean(this.previewClean);
        }

        _unmountEditor() {
            clearTimeout(this.outlineTimer);
            if (this.editor) {
                this.editor.destroy();
                this.editor = null;
            }
            if (this.canvas) this.canvas.innerHTML = '';
        }

        async setDisplay(mode) {
            if (this._locked() || this.editor?.isComposing()) return;
            this._hideCard(); this._hideHoverPill(); this.stepReview = false;
            if (mode === 'original' && this.editing) {
                this.resumeEditing = true;
                await this.setEditing(false, true);
                if (this.editing) { this.resumeEditing = false; return; }
            } else if (mode !== 'original' && this.resumeEditing) {
                await this.setEditing(true, true);
                this.resumeEditing = false;
            }
            this.showOriginal = mode === 'original';
            this.previewClean = mode === 'latest';
            if (this.editing) this.editor.setPreviewClean(this.previewClean);
            else this._renderReadOnly();
            this._sync();
        }

        _renderReadOnly() {
            if (this.editing || !this.root || this.app.isEditMode || !this.path) return;
            const docName = this.app.elements?.fileName?.textContent || this.path;
            if (this.app.searchVisible) this.app._closeSearch();
            const md = this.showOriginal ? this.source : buildReadOnlyMarkdown(this.source, this.items, this.previewClean);
            const html = md.trim() ? this.app.parser.parse(md, docName) : ' ';
            const outline = this.app.parser.extractOutline(this.showOriginal ? this.source : this.currentDoc, docName);
            this.app._updateWordCount?.(this.showOriginal ? this.source : this.currentDoc);
            this.app.eventBus.emit('content:parsed', { html, outline });
            this.app.eventBus.emit('outline:updated', outline);
        }

        _showHoverPill(id, anchor) {
            if (!id || !anchor || !this.items.some(it => it.id === id) || this.tools.dialog.open || this.showOriginal) return;
            this.hoveredId = id;
            this.hoverAcceptBtn.disabled = Boolean(this.write);
            this.hoverRejectBtn.disabled = Boolean(this.write);
            this.hoverPill.hidden = false;

            const r = anchor.getBoundingClientRect();
            const p = this.hoverPill.getBoundingClientRect();
            const left = Math.max(8, Math.min(window.innerWidth - p.width - 8, r.left + r.width / 2 - p.width / 2));
            const topAbove = r.top - p.height - 6;
            const top = topAbove >= 44 ? topAbove : r.bottom + 6;
            this.hoverPill.style.left = `${Math.round(left)}px`;
            this.hoverPill.style.top = `${Math.round(top)}px`;
        }

        _scheduleHideHoverPill() {
            clearTimeout(this.hoverTimer);
            this.hoverTimer = setTimeout(() => this._hideHoverPill(), HOVER_HIDE_DELAY);
        }

        _hideHoverPill() {
            clearTimeout(this.hoverTimer);
            this.hoveredId = null;
            this.hoverPill.hidden = true;
        }

        async _flush() {
            clearTimeout(this.timer);
            if (this.write) {
                if (!await this.write) return false;
                return this._flush();
            }
            if (!this.dirty) {
                this._sync();
                return true;
            }
            if (this.editor?.isComposing()) {
                // A canceled composition generates no document change. Retry the
                // preceding committed edit even if no more keystrokes follow.
                this.timer = setTimeout(() => this._flush(), SAVE_DELAY);
                return false;
            }
            if (!this.path || this.conflict || this.app.hasUnsavedChanges || this.app.isEditMode || this.token == null) {
                return false;
            }

            const oldBase = this.savedBase;
            const newBase = this.source;
            const itemsToSave = this.items.map(({ curStart, curEnd, ...rest }) => rest);
            const seqBefore = this.changeSeq;

            const ok = await this._persist(oldBase, newBase, itemsToSave, () => {
                this.savedBase = newBase;
                this.savedItems = itemsToSave;
                if (this.changeSeq === seqBefore) this.dirty = false;
                if (newBase !== oldBase) {
                    this.app.currentContent = newBase;
                    this.app.hasUnsavedChanges = false;
                    this.app._updateSaveIndicator?.();
                }
            });
            if (!ok) return false;
            if (this.dirty) return this._flush();
            this._sync();
            return true;
        }

        async beforeLeave() {
            await this.load;
            if (this.editor?.isComposing()) {
                this._notify('请先完成当前输入法组字。');
                return false;
            }
            const epoch = this.epoch;
            if (!await this._flush()) {
                if (this.conflict) this._notify(this.conflict, true);
                return false;
            }
            return this.epoch === epoch && !this.dirty && !this.editor?.isComposing();
        }

        _reload() {
            if (this.write || this.editor?.isComposing()) return;
            if (this.dirty && !window.confirm('放弃尚未保存的本地修改并重新读取文件？')) return;
            this.dirty = false;
            this.conflict = '';
            return this.refreshDocument(true);
        }

        refreshDocument(opened = false) {
            if (opened) {
                this.editing = false;
                this.audit = false;
                this.stepReview = false;
                this.previewClean = false;
            }
            const { currentFilePath: path, currentContent: source } = this.app;
            const nextPath = this._eligible(path) ? path : null;
            const changed = nextPath !== this.path || source !== this.savedBase;
            if (!changed && (this.dirty || this.write || this.editor?.isComposing())) {
                return Promise.resolve(false);
            }

            const seq = ++this.epoch;
            if (changed || opened || this.app.isEditMode) {
                clearTimeout(this.timer);
                this.tools.reset();
                this._hideCard();
                this._hideHoverPill();
                this._unmountEditor();
                this.editing = false;
                if (this.canvas) this.canvas.style.display = 'none';
                if (this.root && !this.app.isEditMode) this.root.style.display = 'block';
                this.audit = false;
                this.stepReview = false;
                this.previewClean = false;
                this.showOriginal = this.resumeEditing = false;
                this.items = [];
                this.savedItems = [];
                this.dirty = false;
                this.token = null;
                this.conflict = '';
                this.path = nextPath;
                this.source = source || '';
                this.savedBase = source || '';
                this.currentDoc = source || '';
            }

            this.load = null;
            if (!nextPath || this.app.hasUnsavedChanges || this.app.isEditMode) {
                this._sync();
                return Promise.resolve();
            }

            const priorToken = this.token, priorCount = this.items.length, startSeq = this.changeSeq;
            const run = Promise.resolve()
                .then(() => window.electronAPI.reviewLoad(path, source))
                .then(res => {
                    if (seq !== this.epoch) return;
                    if (!res?.ok) throw new Error(res?.error || '修订读取失败');
                    if (startSeq !== this.changeSeq || this.editor?.isComposing()) {
                        if (priorToken !== res.token) throw new Error('文件在输入时被其他窗口修改，已保留当前文字。');
                        return;
                    }
                    if (priorToken && res.token !== priorToken) {
                        this.tools.reset();
                        this._unmountEditor();
                    }
                    this.token = res.token;
                    this.conflict = '';
                    this.source = source;
                    this.savedBase = source;
                    this.items = window.ReviewDiff.hydrateCurrentOffsets(source, res.items || []);
                    this.savedItems = res.items || [];
                    this.currentDoc = window.ReviewDiff.applyToBase(source, this.items);
                    if (this.editing && !this.editor) {
                        this._mountEditor();
                    } else if (!this.editing && (this.items.length > 0 || priorCount)) {
                        this._renderReadOnly();
                    }
                })
                .catch(err => {
                    if (seq === this.epoch) {
                        this.conflict = String(err.message || err);
                        this._notify(`修订已保护：${this.conflict}`, true);
                    }
                })
                .finally(() => {
                    if (seq === this.epoch) {
                        this.load = null;
                        this._sync();
                    }
                });

            this.load = run;
            this._sync();
            return run;
        }

        scrollToHeading(headingId) {
            if (!this.editing || !this.editor) return false;
            const docName = this.app.elements?.fileName?.textContent || this.path;
            const outline = this.app.parser?.extractOutline?.(this.currentDoc, docName) || [];
            const found = outline.find(h => h.id === headingId);
            if (!found) return false;
            this.editor.scrollToLine(found.line);
            return true;
        }

        repaint() {
            if (this.editing) {
                this._sync();
                return;
            }
            if (this.items.length > 0 && !this.app.isEditMode) {
                this._renderReadOnly();
            }
            this._sync();
        }

        _step(delta) {
            if (!this.items.length || this._locked()) return;
            if (this.previewClean || this.showOriginal) return this.setDisplay('markup').then(() => {
                if (!this.previewClean && !this.showOriginal) { this.stepReview = true; this._step(delta); }
            });
            const cur = this.items.findIndex(x => x.id === this.selected);
            const nextIdx = cur < 0
                ? (delta > 0 ? 0 : this.items.length - 1)
                : (cur + delta + this.items.length) % this.items.length;
            const it = this.items[nextIdx];
            let anchor = null;
            if (this.editing && this.editor) {
                anchor = this.editor.scrollToRevision(it.id);
            } else {
                anchor = this.root?.querySelector(`[data-rv-id="${CSS.escape(it.id)}"]`);
                anchor?.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
            }
            this._openCard(it, anchor || this.auditButton);
            this.cardAcceptBtn.focus();
        }

        _openCard(it, anchor) {
            if (this._locked() || !it || this.editor?.isComposing()) return;
            this._hideHoverPill();
            this._clearCurrentMarkRing();
            this.selected = it.id;
            this.anchor = anchor;

            if (this.editing && this.editor) {
                this.editor.setActiveMark(it.id);
            } else if (anchor?.dataset?.rvId) {
                this.root?.querySelectorAll(`[data-rv-id="${CSS.escape(it.id)}"]`).forEach(m => m.classList.add('rv-mark-current'));
            }

            const kind = !it.before ? '插入' : !it.after ? '删除' : '替换';
            const idx = this.items.indexOf(it);
            const time = new Date(it.createdAt);
            const author = !it.author || it.author === 'local' ? '本地修订' : it.author;
            const guided = this.stepReview;

            this.cardMeta.textContent = guided
                ? `第 ${idx + 1} / ${this.items.length} 处 · ${kind}`
                : `${kind} · ${author}${Number.isNaN(time.getTime()) ? '' : ` · ${time.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`}`;

            this.cardAcceptBtn.textContent = guided ? '✓ 接受并继续' : '✓ 接受';
            this.cardRejectBtn.textContent = guided ? '× 拒绝并继续' : '× 拒绝';
            this.cardPrevBtn.hidden = !guided || this.items.length < 2;
            this.cardNextBtn.hidden = !guided || this.items.length < 2;

            this.cardBefore.textContent = it.before;
            this.cardBefore.hidden = !it.before;
            this.cardAfter.textContent = it.after;
            this.cardAfter.hidden = !it.after;

            const lineNo = this.source.slice(0, it.start).split('\n').length;
            this.cardReason.textContent = it.reason || `第 ${lineNo} 行 · 可用 ${isMac ? '⌘Z' : 'Ctrl+Z'} 撤销`;

            this.cardAcceptBtn.disabled = false;
            this.cardRejectBtn.disabled = false;
            this.card.hidden = false;
            this._position(this.card, anchor || this.auditButton);
        }

        _hideCard(focus = false) {
            this.card.hidden = true;
            this._clearCurrentMarkRing();
            if (focus) {
                if (this.editing && this.editor) this.editor.focus();
                else (this.anchor?.isConnected ? this.anchor : this.auditButton).focus();
            }
            this.anchor = null;
            this.selected = null;
        }

        _clearCurrentMarkRing() {
            if (this.editing && this.editor) this.editor.setActiveMark(null);
            this.root?.querySelectorAll('.rv-mark-current').forEach(m => m.classList.remove('rv-mark-current'));
        }

        async _resolve(action, single) {
            if (this._locked() || this.showOriginal || this.editor?.isComposing()) return false;
            const ids = single == null ? this.items.map(i => i.id) : [single];
            if (!ids.length || (single != null && !this.items.some(it => it.id === single))) return false;
            if (single == null && !window.confirm(`确定${action === 'accept' ? '接受' : '拒绝'}全部 ${ids.length} 处修订？可按 ${isMac ? '⌘Z' : 'Ctrl+Z'} 撤销。`)) return false;
            const guided = this.stepReview && single != null;
            const pos = this.items.findIndex(it => it.id === single);
            const epoch = this.epoch;
            // Capture the complete pre-decision state for version history, even just
            // after the last keystroke. The writer serializes consecutive decisions.
            const startingSeq = this.changeSeq;
            if (this.dirty && !this.write && !await this._flush()) return false;
            if (startingSeq !== this.changeSeq) return false;
            if (this.epoch !== epoch || this._locked() || this.editor?.isComposing()) return false;
            if (!this.editor) this._mountEditor();
            this._hideCard();
            this.editor.applyDecision(ids, action);
            const seq = this.changeSeq;
            if (!await this._flush() || epoch !== this.epoch) return false;
            if (!this.editing) this._renderReadOnly();
            this._sync();
            if (seq !== this.changeSeq) return true;
            if (guided && this.items.length) {
                const next = this.items[pos % this.items.length];
                const anchor = this.editing ? this.editor.scrollToRevision(next.id) :
                    this.root?.querySelector(`[data-rv-id="${CSS.escape(next.id)}"]`);
                if (!this.editing) anchor?.scrollIntoView({block:'center'});
                this._openCard(next, anchor || this.auditButton);
                this.cardAcceptBtn.focus();
            } else if (!this.items.length) {
                this.stepReview = false;
                this._notify('当前文档的改动已全部处理。');
            }
            return true;
        }

        async _history(isRedo) {
            if (this._locked() || !this.editor || this.editor.isComposing()) return;
            if (this.showOriginal) await this.setDisplay('markup');
            if (!this.editor || this._locked()) return;
            const changed = isRedo ? this.editor.redo() : this.editor.undo();
            if (!changed) return;
            this._hideCard();
            if (!this.editing) this._renderReadOnly();
            this._sync();
            await this._flush();
        }

        _persist(oldBase, newBase, items, commit) {
            const path = this.path, epoch = this.epoch, token = this.token;
            this.write = Promise.resolve()
                .then(() => window.electronAPI.reviewSave(path, token, oldBase, newBase, items))
                .then(res => {
                    if (!res?.ok) throw new Error(res?.error || '写入失败');
                    if (epoch !== this.epoch || this.app.currentFilePath !== path) {
                        throw new Error('当前文档已切换，请重新打开确认。');
                    }
                    this.token = res.token;
                    commit();
                    return true;
                })
                .catch(err => {
                    if (epoch === this.epoch) {
                        this.conflict = String(err.message || err);
                        this._notify(`修订未保存，本地内容仍保留：${this.conflict}`, true);
                    }
                    return false;
                })
                .finally(() => {
                    this.write = null;
                    this._sync();
                });
            this._sync();
            return this.write;
        }

        _position(surface, anchor) {
            const a = anchor.getBoundingClientRect();
            const s = surface.getBoundingClientRect();
            const left = Math.max(8, Math.min(window.innerWidth - s.width - 8, a.right - s.width));
            const below = a.bottom + 8 + s.height <= window.innerHeight - 8;
            const top = below
                ? a.bottom + 8
                : Math.max(44, Math.min(window.innerHeight - s.height - 8, a.top - s.height - 8));
            surface.style.left = `${Math.round(left)}px`;
            surface.style.top = `${Math.round(top)}px`;
        }

        _sync() {
            const n = this.items.length;
            const hidden = !this.path || Boolean(this.app.isEditMode);

            if (this.toggle) {
                this.toggle.hidden = hidden;
                this.toggle.disabled = !this.conflict && (this._locked() || Boolean(this.load));
                this.toggle.textContent = this.editing ? '开' : '关';
                this.toggle.title = this.conflict || (this.editing ? '退出修订编辑（保留痕迹）' : '在阅读页记录修改痕迹');
                this.toggle.setAttribute('aria-checked', String(this.editing));
                this.toggle.classList.toggle('rv-on', this.editing);
            }
            const setting = document.getElementById('review-setting');
            if (setting) setting.hidden = hidden;

            this.auditButton.hidden = hidden || !(this.editing || n || this.conflict || this.audit || this.showOriginal || this.editor?.canUndo() || this.editor?.canRedo());
            this.tools.sync();
            this.auditButton.disabled = !this.conflict && Boolean(this.load);
            this.auditButton.classList.toggle('rv-editing-active', this.editing && !this.conflict);
            this.auditButton.textContent = this.conflict ? '重新检查' : this.audit ? '收起审阅' : `看改动 ${n}`;
            this.auditButton.dataset.count = n ? String(n) : '';
            this.auditButton.setAttribute('aria-label', `${this.editing ? '修订中 · ' : ''}${n} 处改动`);
            this.auditButton.title = this.editing
                ? `记录修改痕迹 · ${n} 处改动 · ${isMac ? '⌥⌘R' : 'Ctrl+Alt+R'} 开关`
                : `${n} 处修订 · 点击展开逐条/批量审阅`;
            this.auditButton.setAttribute('aria-expanded', String(this.audit));

            this.panel.hidden = !this.audit || hidden;
            this.count.textContent = `${n} 处`;
            if (this.saveBadge) {
                const badge = this.write ? '保存中…' : this.dirty ? '待保存' : n ? '已保存' : '';
                this.saveBadge.textContent = badge;
                this.saveBadge.hidden = !badge;
            }

            if (this.buttons['edit-mode']) {
                this.buttons['edit-mode'].textContent = this.editing ? '退出修订' : '进入修订';
                this.buttons['edit-mode'].setAttribute('aria-pressed', String(this.editing));
            }
            const mode = this.showOriginal ? 'original' : this.previewClean ? 'preview' : 'markup';
            this.auditButton.dataset.view = this.showOriginal ? '原稿' : this.previewClean ? '最新稿' : '';
            this.note.textContent = this.conflict || (this.showOriginal ? '原稿只读，切回「痕迹」继续修改。' :
                this.previewClean ? '只隐藏痕迹，不接受改动。' : this.editing ? '自动记录修改。可保留全部痕迹，不必定稿。' : '选中修改痕迹，可逐处接受或拒绝。');
            for (const [key, b] of Object.entries(this.buttons)) {
                const locked = this._locked() || !!this.load;
                if (['original','markup','preview'].includes(key)) {
                    b.setAttribute('aria-pressed',String(key === mode));
                    b.disabled = locked;
                } else if (key === 'undo') b.disabled = locked || !this.editor?.canUndo();
                else if (key === 'redo') b.disabled = locked || !this.editor?.canRedo();
                else if (['prev','next','step-next','accept-all','reject-all'].includes(key)) {
                    b.disabled = locked || !n || (this.showOriginal && key.endsWith('-all'));
                } else b.disabled = locked;
            }
            if (!this.panel.hidden) this._position(this.panel, this.auditButton);
        }
    }

    window.ReviewUI = ReviewUI;
})();
