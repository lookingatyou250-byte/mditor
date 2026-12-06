/* Native-first inline revision controller (v4.3.0).
 *
 * Design invariants for zero IME glitches & zero deletion lag:
 * 1. Editable blocks themselves are directly visible `contenteditable="plaintext-only"`
 *    elements — never hidden 1px spans swapped programmatically on click.
 * 2. While a block is focused, JS NEVER mutates its child DOM or Selection.
 *    Live green insertions paint via CSS Custom Highlight API (`::highlight(rv-live-ins)`)
 *    and deleted text floats in a zero-layout-shift editorial chip (`pointer-events: none`).
 * 3. Typing uses O(N) single-line string diff (`ReviewModel.diffText`, ~0.01ms) instead
 *    of re-lexing the whole Markdown document per keystroke. Full structural validation
 *    and single-file persistence run asynchronously on pause/blur/leave.
 */
(() => {
    'use strict';

    const SAVE_DELAY = 420;
    const HOVER_HIDE_DELAY = 180;
    const HIGHLIGHT_NAME = 'rv-live-ins';
    const supportsHighlights = typeof CSS !== 'undefined' && !!CSS.highlights && typeof Highlight === 'function';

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

    const isComposingEvent = e =>
        Boolean(e.isComposing || e.inputType === 'insertCompositionText' || e.inputType === 'deleteCompositionText');

    class ReviewUI {
        constructor(app) {
            this.app = app;
            this.root = document.getElementById('content');
            this.toggle = document.getElementById('review-toggle');

            this.path = null;
            this.source = '';
            this.items = [];
            this.saved = [];
            this.token = null;
            this.conflict = '';

            this.editing = false;
            this.audit = false;
            this.stepReview = false;
            this.epoch = 0;
            this.inputSequence = 0;
            this.unlocated = 0;

            this.undo = [];
            this.redo = [];
            this.drafts = new Map();      // block.start -> { block, el, text, error? }
            this.composing = new Set();   // active composing block elements
            this.visualFrames = new Map();
            this.blocks = new Map();      // DOM element -> { start, end, text, ... }
            this.originals = new Map();   // DOM element -> original childNodes[]
            this.marksById = new Map();   // item.id -> span.rv-mark

            this.focusedEl = null;
            this.selected = null;
            this.anchor = null;
            this.hoveredMarkId = null;
            this.hoverTimer = null;
            this.timer = null;
            this.load = null;
            this.write = null;
            this.resolving = false;

            this._buildControls();
            this._bindEvents();
            this._sync();
        }

        _buildControls() {
            // 1. Statusbar pen trigger
            this.auditButton = button('audit', '', async () => {
                if (this.conflict) return this._reload();
                if (!this.editing && !this._dirty() && !this.load && !this.write && !this.composing.size) {
                    this.audit = !this.audit;
                    this.stepReview = false;
                    this.repaint();
                    return;
                }
                if (!await this.beforeLeave()) return;
                this.audit = !this.audit;
                this.stepReview = false;
                this.repaint();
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

            // 2. Compact editorial review summary popover
            this.panel = node('section', 'rv-surface rv-panel');
            this.panel.id = 'review-panel';
            this.panel.hidden = true;
            this.panel.setAttribute('aria-label', '修订审阅');
            this.auditButton.setAttribute('aria-controls', this.panel.id);

            const header = node('div', 'rv-header');
            const titleWrap = node('div', 'rv-header-title');
            titleWrap.append(node('strong', '', '修订审阅'), this.count = node('span', 'rv-count'));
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

            this.panel.append(
                header,
                row('rv-row-step',
                    ['prev', '‹', () => this._step(-1), 'rv-action rv-icon-btn'],
                    ['next', '逐条处理', () => { this.stepReview = true; this.selected = null; this._step(1); }, 'rv-action rv-action-primary'],
                    ['step-next', '›', () => this._step(1), 'rv-action rv-icon-btn']
                ),
                row('rv-row-bulk',
                    ['accept-all', '✓ 全部接受', () => this._resolve('accept'), 'rv-action rv-btn-accept'],
                    ['reject-all', '× 全部拒绝', () => this._resolve('reject'), 'rv-action rv-btn-reject']
                ),
                this.note,
                row('rv-row-history',
                    ['undo', '↶ 撤销', () => this._history(false)],
                    ['redo', '↷ 重做', () => this._history(true)]
                )
            );
            this.buttons.prev.title = '上一条修订';
            this.buttons['step-next'].title = '下一条修订';

            // 3. Detailed single-revision card (clicking a mark or step-by-step review)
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

            // 4. Floating deletion chip (zero-layout-shift red strikethrough while actively typing)
            this.delChip = node('div', 'rv-del-chip');
            this.delChip.hidden = true;
            this.delChip.setAttribute('aria-hidden', 'true');
            const delLabel = node('span', 'rv-del-chip-label', '已删');
            this.delChipText = node('del', 'rv-del-chip-text');
            this.delChip.append(delLabel, this.delChipText);

            // 5. Hover micro-pill (1-click accept/reject on any unfocused mark)
            this.hoverPill = node('div', 'rv-hover-pill');
            this.hoverPill.hidden = true;
            this.hoverPill.setAttribute('role', 'toolbar');
            this.hoverPill.setAttribute('aria-label', '快捷审阅');
            this.hoverAcceptBtn = button('hover-accept', '✓', () => {
                const id = this.hoveredMarkId;
                this._hideHoverPill();
                if (id) this._resolve('accept', id);
            }, 'rv-micro-btn rv-micro-accept');
            this.hoverAcceptBtn.title = '接受此改动';
            this.hoverRejectBtn = button('hover-reject', '×', () => {
                const id = this.hoveredMarkId;
                this._hideHoverPill();
                if (id) this._resolve('reject', id);
            }, 'rv-micro-btn rv-micro-reject');
            this.hoverRejectBtn.title = '拒绝此改动';
            this.hoverPill.append(this.hoverAcceptBtn, this.hoverRejectBtn);

            document.body.append(this.panel, this.card, this.delChip, this.hoverPill);
        }

        _bindEvents() {
            // Settings switch toggle
            this.toggle?.addEventListener('click', async () => {
                if (this.conflict) return this._reload();
                if (!await this.beforeLeave() || this._locked()) return;
                this.editing = !this.editing;
                this.audit = false;
                this.stepReview = false;
                this.repaint();
            });

            // Outside pointerdown closes card (never steal focus from native editor)
            document.addEventListener('pointerdown', e => {
                if (!this.card.hidden && !this.card.contains(e.target) && !this._marker(e.target)) {
                    this.stepReview = false;
                    this._hideCard();
                }
                if (!this.panel.hidden && !this.panel.contains(e.target) &&
                    !this.auditButton.contains(e.target) && !this.card.contains(e.target) && !this._marker(e.target)) {
                    this.audit = false;
                    this.stepReview = false;
                    this.repaint();
                }
            });

            const reposition = () => {
                if (!this.panel.hidden) this._position(this.panel, this.auditButton);
                if (!this.card.hidden) this._position(this.card, this.anchor || this.auditButton);
                if (!this.delChip.hidden && this.focusedEl) this._updateLiveVisual(this.focusedEl);
                if (!this.hoverPill.hidden) this._hideHoverPill();
            };
            document.addEventListener('scroll', reposition, { capture: true, passive: true });
            window.addEventListener('resize', reposition);

            // Suppress mditor's read-mode highlight/quote mouseup popover while polishing
            this.root.addEventListener('mouseup', e => {
                if (this.editing && !this.audit) e.stopImmediatePropagation();
            }, true);

            // Prevent user-initiated cross-block drag blur from erasing the brand-new cross-block selection
            this._isCrossBlockSelected = () => {
                const sel = window.getSelection();
                if (!sel || sel.isCollapsed || !sel.rangeCount) return false;
                const a = this._findEditable(sel.anchorNode), f = this._findEditable(sel.focusNode);
                return Boolean(a && f && a !== f);
            };

            // CRITICAL FOR ZERO-JANK NATIVE IME & DELETION:
            // When user mousedowns on a revised editable block that currently displays
            // inline <del>/<ins> marks, synchronously flatten it into ONE clean TextNode
            // BEFORE Chromium's native mousedown runs. Do NOT call preventDefault() or
            // programmatic focus(): Chromium natively focuses the clean TextNode, places
            // the caret, supports drag/double-click, and macOS IMK activates synchronously!
            this.root.addEventListener('mousedown', e => {
                if (!this.editing || this.audit || this._locked() || this.resolving) return;
                if (e.button !== 0) return;
                const el = this._findEditable(e.target);
                if (!el || el === this.focusedEl) return;
                this._hideHoverPill();
                this._hideCard();
                if (el.querySelector('.rv-mark')) {
                    this._flattenForEditing(el);
                }
            }, true);

            // In read-only / audit mode, clicking a mark opens the detailed accept/reject card
            this.root.addEventListener('click', e => {
                const mark = this._marker(e.target);
                if (!mark) return;
                if (this.editing && !this.audit) return; // editing mode lets user edit directly; hover pill or panel handles accept/reject
                if (!window.getSelection()?.isCollapsed) return;
                this._hideHoverPill();
                this.stepReview = false;
                this._openCard(this.items.find(it => it.id === mark.dataset.id), mark);
            });

            // Hover micro-pill for effortless 1-click accept/reject on any unfocused mark
            this.root.addEventListener('mouseover', e => {
                const mark = this._marker(e.target);
                if (!mark || this.resolving || this._locked()) return;
                if (this.focusedEl && this.focusedEl.contains(mark)) return;
                if (!this.card.hidden && this.selected === mark.dataset.id) return;
                clearTimeout(this.hoverTimer);
                this._showHoverPill(mark);
            });
            this.root.addEventListener('mouseout', e => {
                const mark = this._marker(e.target);
                if (!mark) return;
                const next = e.relatedTarget;
                if (next && (mark.contains(next) || this.hoverPill.contains(next))) return;
                this._scheduleHideHoverPill();
            });
            this.hoverPill.addEventListener('mouseenter', () => clearTimeout(this.hoverTimer));
            this.hoverPill.addEventListener('mouseleave', () => this._scheduleHideHoverPill());
            // Prevent hover pill mousedown from blurring or triggering document selection
            this.hoverPill.addEventListener('mousedown', e => { e.preventDefault(); e.stopPropagation(); });

            // Focus lifecycle on native editable blocks
            this.root.addEventListener('focusin', e => {
                const el = this._findEditable(e.target);
                if (!el) return;
                this._hideHoverPill();
                if (el.querySelector('.rv-mark')) {
                    this._flattenForEditing(el);
                }
                this.focusedEl = el;
                el.classList.add('rv-active');
                this._updateLiveVisual(el);
            });

            this.root.addEventListener('focusout', e => {
                const el = this._findEditable(e.target);
                if (!el) return;
                if (this.focusedEl === el) this.focusedEl = null;
                this._cancelVisual(el);
                this.composing.delete(el);
                el.classList.remove('rv-active');
                this._clearLiveHighlight();
                this._hideDelChip();
                // If user just dragged a cross-block selection starting from this block,
                // keep the block's TextNode intact so their live DOM Selection isn't disrupted!
                if (this._isCrossBlockSelected()) return;
                this._settleBlurredBlock(el);
            });

            // Composition lifecycle (100% hands-off during active IME composition)
            this.root.addEventListener('compositionstart', e => {
                const el = this._findEditable(e.target);
                if (!el) return;
                this._cancelVisual(el);
                this.composing.add(el);
                this.inputSequence++;
                this._clearLiveHighlight();
            });

            this.root.addEventListener('compositionend', e => {
                const el = this._findEditable(e.target);
                if (!el) return;
                this.composing.delete(el);
                // Guard against macOS/Chromium delivering a final input right after compositionend
                // OR committing text whose DOM settles on the next microtask.
                this._onBlockInput(el);
                queueMicrotask(() => {
                    if (this._editor(el) && !this.composing.has(el)) {
                        const latest = this._normalizedBlockText(el);
                        const block = this.blocks.get(el);
                        const prev = block && this.drafts.get(block.start);
                        if (block && prev && prev.text !== latest) {
                            this._onBlockInput(el);
                        }
                    }
                });
            });

            // Native input: zero DOM mutations, zero full-doc lexing!
            this.root.addEventListener('input', e => {
                const el = this._findEditable(e.target);
                if (!el) return;
                if (this.composing.has(el)) {
                    // Self-heal: if Chromium fires a non-composing input (e.g. insertText /
                    // deleteContentBackward) without a prior compositionend, clear stale flag!
                    if (e.isComposing === false && !isComposingEvent(e)) {
                        this.composing.delete(el);
                    } else {
                        return;
                    }
                }
                if (isComposingEvent(e)) {
                    this.composing.add(el);
                    this.inputSequence++;
                    return;
                }
                this._onBlockInput(el);
            });

            // Only guard truly structural events (newlines/drops/rich formatting).
            // NEVER interfere with IME or normal deletions!
            this.root.addEventListener('beforeinput', e => {
                const el = this._findEditable(e.target);
                if (!el) return;
                if (this.composing.has(el) || isComposingEvent(e)) return;
                if (this.resolving || this.conflict || this._locked()) {
                    e.preventDefault();
                    this._notify(this.conflict || '当前文档暂不可修订，请先保存正文或处理冲突。', true);
                    return;
                }
                if (/^(insertParagraph|insertLineBreak|insertFromDrop|deleteByDrag|format)/.test(e.inputType) ||
                    /[\r\n]/.test(e.data || '')) {
                    e.preventDefault();
                    this._notify('原位修订仅限单段内改写，分段或复杂排版请切到源码模式。');
                }
            });

            // Sanitize paste to plain single-line text
            this.root.addEventListener('paste', e => {
                const el = this._findEditable(e.target);
                if (!el) return;
                const clip = e.clipboardData?.getData('text/plain') || '';
                if (/[\r\n]/.test(clip)) {
                    e.preventDefault();
                    this._notify('请粘贴单段纯文本，多段粘贴请使用源码模式。');
                }
            });

            for (const kind of ['dragstart', 'drop']) {
                this.root.addEventListener(kind, e => {
                    if (this.editing && !this.audit) {
                        e.preventDefault();
                        e.stopPropagation();
                    }
                }, true);
            }

            // Keyboard accessibility for review card, panel, and optional ⌥⌘R toggle
            document.addEventListener('keydown', e => {
                if (e.isComposing || e.keyCode === 229) return;
                if (this.composing.size) return;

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
                        this.repaint();
                        return;
                    }
                }

                // ⌥⌘R / Ctrl+Alt+R quick toggle for revision editing
                if ((e.metaKey || e.ctrlKey) && e.altKey && !e.shiftKey && e.key.toLowerCase() === 'r') {
                    if (this.path && !this.app.isEditMode && !this.toggle?.disabled) {
                        e.preventDefault();
                        this.toggle.click();
                        return;
                    }
                }

                if (!this.audit && !this._marker(e.target)) return;
                const mark = this._marker(e.target);
                if (mark && (e.key === 'Enter' || e.key === ' ')) {
                    e.preventDefault();
                    mark.click();
                    this.cardAcceptBtn.focus();
                } else if ((e.metaKey || e.ctrlKey) && !e.altKey && ['z', 'y'].includes(e.key.toLowerCase()) &&
                    !this.focusedEl &&
                    (this.root.contains(e.target) || this.panel.contains(e.target) || this.card.contains(e.target) || e.target === document.body)) {
                    e.preventDefault();
                    this._history(e.shiftKey || e.key.toLowerCase() === 'y');
                }
            }, true);
        }

        _editor(el) {
            return Boolean(el && this.blocks.has(el) && el.isConnected && this.root.contains(el) &&
                el.getAttribute('contenteditable') === 'plaintext-only');
        }

        _findEditable(target) {
            const el = target?.nodeType === 1 ? target : target?.parentElement;
            const host = el?.closest?.('.rv-editable');
            return this._editor(host) ? host : null;
        }

        get activeEdit() {
            const el = this._findEditable(document.activeElement);
            return el ? { el, composing: this.composing.has(el) } : null;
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
                this.app.currentFilePath !== this.path || this.source !== this.app.currentContent || this.token == null
            );
        }

        _dirty() {
            return this.drafts.size > 0 || this.items !== this.saved;
        }

        canEditSource() {
            return !(this.items.length || this._dirty() || this.visualFrames.size || this.composing.size || this.load || this.conflict || this.write);
        }

        // Convert an unfocused block containing inline .rv-mark spans into ONE clean native
        // TextNode containing its logical text. Called synchronously on mousedown/focusin
        // BEFORE user types a single character.
        _flattenForEditing(el) {
            const block = this.blocks.get(el);
            if (!block) return;
            const draft = this.drafts.get(block.start);
            const logical = draft ? draft.text : this._logicalTextForBlock(block);
            this._forgetMarks(el);
            el.replaceChildren(logical ? document.createTextNode(logical) : '');
        }

        _logicalTextForBlock(block) {
            const inside = this.items.filter(it => it.start >= block.start && it.end <= block.end);
            if (!inside.length) return block.text;
            let text = '', at = block.start;
            for (const it of inside) {
                if (it.start > at) text += this.source.slice(at, it.start);
                text += it.after;
                at = it.end;
            }
            if (at < block.end) text += this.source.slice(at, block.end);
            return text;
        }

        _normalizedBlockText(el) {
            // Strip Chromium's zero-width/trailing <br> artifact when block becomes empty
            const raw = (el.textContent || '').replace(/\u00a0/g, ' ');
            return raw;
        }

        _onBlockInput(el) {
            if (!this._editor(el)) return;
            const block = this.blocks.get(el);
            if (!block) return;
            const text = this._normalizedBlockText(el);
            this.drafts.set(block.start, { block, el, text });
            this.inputSequence++;
            this._hideCard();
            this._hideHoverPill();
            this._scheduleVisual(el);
            this._updateSaveBadge('保存中…');
            clearTimeout(this.timer);
            this.timer = setTimeout(() => this._flush(), SAVE_DELAY);
        }

        _scheduleVisual(el) {
            this._cancelVisual(el);
            const frame = requestAnimationFrame(() => {
                this.visualFrames.delete(el);
                if (this._editor(el) && !this.composing.has(el)) {
                    this._updateLiveVisual(el);
                }
            });
            this.visualFrames.set(el, frame);
        }

        _cancelVisual(el) {
            if (this.visualFrames.has(el)) {
                cancelAnimationFrame(this.visualFrames.get(el));
                this.visualFrames.delete(el);
            }
        }

        // Pure 0.01ms visual feedback on the focused block — ZERO DOM mutation of `el`!
        _updateLiveVisual(el) {
            if (!el || el !== this.focusedEl || this.composing.has(el)) {
                this._clearLiveHighlight();
                this._hideDelChip();
                return;
            }
            const block = this.blocks.get(el);
            if (!block) return;
            const raw = this._normalizedBlockText(el);
            const current = raw.trim() === '' && block.text !== '' ? '' : raw;
            const diff = window.ReviewModel.diffText(block.text, current);

            // 1. Live green underline highlight via CSS Custom Highlight API
            this._clearLiveHighlight();
            if (supportsHighlights && diff.changed && diff.after.length > 0) {
                const range = this._rangeInElement(el, diff.prefix, diff.newEnd);
                if (range) {
                    try { CSS.highlights.set(HIGHLIGHT_NAME, new Highlight(range)); } catch { /* ignore */ }
                }
            }

            // 2. Floating red-strikethrough deletion chip (zero layout shift!)
            if (diff.changed && diff.before.length > 0) {
                this._showDelChip(el, diff.prefix, diff.before);
            } else {
                this._hideDelChip();
            }
        }

        _rangeInElement(el, startOffset, endOffset) {
            const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
            let sNode = null, sOff = 0, eNode = null, eOff = 0, pos = 0;
            while (walk.nextNode()) {
                const t = walk.currentNode, len = t.length;
                if (!sNode && startOffset <= pos + len) { sNode = t; sOff = startOffset - pos; }
                if (!eNode && endOffset <= pos + len) { eNode = t; eOff = endOffset - pos; break; }
                pos += len;
            }
            if (!sNode || !eNode) return null;
            const r = document.createRange();
            r.setStart(sNode, Math.max(0, sOff));
            r.setEnd(eNode, Math.max(0, eOff));
            return r;
        }

        _clearLiveHighlight() {
            if (supportsHighlights) CSS.highlights.delete(HIGHLIGHT_NAME);
        }

        _showDelChip(el, charOffset, deletedText) {
            this.delChipText.textContent = deletedText;
            this.delChip.hidden = false;

            let caretRect = null;
            const caretRange = this._rangeInElement(el, charOffset, charOffset);
            if (caretRange) {
                const r = caretRange.getBoundingClientRect();
                if (r && (r.height > 0 || r.left > 0)) caretRect = r;
            }
            const elRect = el.getBoundingClientRect();
            const anchorRect = caretRect || elRect;
            const chipRect = this.delChip.getBoundingClientRect();

            // Prefer floating in the open right margin aligned with the active line
            // so it NEVER covers the previous or next claim!
            let lineEndX = elRect.right;
            const fullRange = this._rangeInElement(el, 0, (el.textContent || '').length);
            if (fullRange) {
                const rects = Array.from(fullRange.getClientRects());
                const sameLine = rects.filter(r => Math.abs(r.top - anchorRect.top) < Math.max(12, anchorRect.height));
                if (sameLine.length) {
                    lineEndX = Math.max(...sameLine.map(r => r.right));
                }
            }

            let left, top;
            const marginLeft = lineEndX + 18;
            if (marginLeft + chipRect.width <= window.innerWidth - 16) {
                left = marginLeft;
                top = anchorRect.top + (anchorRect.height - chipRect.height) / 2;
                top = Math.max(46, Math.min(window.innerHeight - chipRect.height - 34, top));
            } else {
                left = Math.max(12, Math.min(window.innerWidth - chipRect.width - 12, anchorRect.left));
                const topAbove = anchorRect.top - chipRect.height - 8;
                top = topAbove >= 46 ? topAbove : Math.min(window.innerHeight - chipRect.height - 34, anchorRect.bottom + 8);
            }
            this.delChip.style.left = `${Math.round(left)}px`;
            this.delChip.style.top = `${Math.round(top)}px`;
        }

        _hideDelChip() {
            this.delChip.hidden = true;
        }

        // On blur: settle the paragraph into seamless inline <del>/<ins> and persist
        _settleBlurredBlock(el) {
            const block = this.blocks.get(el);
            if (!block) return;
            const draft = this.drafts.get(block.start);
            if (draft) {
                // If user deleted everything down to stray spaces, cleanly treat as full deletion
                if (draft.text.trim() === '' && block.text !== '') {
                    draft.text = '';
                }
                this._collect();
            }
            const remainingDraft = this.drafts.get(block.start);
            if (remainingDraft?.error) {
                el.setAttribute('aria-invalid', 'true');
                el.replaceChildren(remainingDraft.text ? document.createTextNode(remainingDraft.text) : '');
            } else {
                el.removeAttribute('aria-invalid');
                const inside = this.items.filter(it => it.start >= block.start && it.end <= block.end);
                if (inside.length) {
                    this._paintBlock(el, block, inside, true);
                } else {
                    this._forgetMarks(el);
                    el.replaceChildren(block.text ? document.createTextNode(block.text) : '');
                }
            }
            this._sync();
            if (this._dirty()) {
                clearTimeout(this.timer);
                this._flush();
            }
        }

        _showHoverPill(mark) {
            const id = mark.dataset.id;
            if (!id) return;
            this.hoveredMarkId = id;
            const located = this.marksById.has(id);
            this.hoverAcceptBtn.disabled = !located || !!this.write;
            this.hoverRejectBtn.disabled = !!this.write;
            this.hoverPill.hidden = false;

            const r = mark.getBoundingClientRect();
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
            this.hoveredMarkId = null;
            this.hoverPill.hidden = true;
        }

        _forgetMarks(el) {
            for (const [id, mark] of this.marksById) {
                if (!mark.isConnected || el.contains(mark)) this.marksById.delete(id);
            }
        }

        _paintBlock(el, block, inside, ghostDelete = false) {
            this._forgetMarks(el);
            const frag = document.createDocumentFragment();
            let at = block.start;
            for (const it of inside) {
                if (it.start > at) frag.append(this.source.slice(at, it.start));
                at = it.end;
                const m = node('span', 'rv-mark');
                m.dataset.id = it.id;
                if (!ghostDelete) {
                    m.tabIndex = 0;
                    m.setAttribute('role', 'button');
                    m.setAttribute('aria-label', `审阅修订：${it.before || '（插入）'} → ${it.after || '（删除）'}`);
                }
                if (it.before) {
                    if (ghostDelete) {
                        const ghost = node('del', 'rv-ghost');
                        ghost.dataset.before = it.before;
                        ghost.contentEditable = 'false';
                        ghost.setAttribute('aria-hidden', 'true');
                        m.append(ghost);
                    } else {
                        m.append(node('del', 'rv-del', it.before));
                    }
                }
                if (it.after) m.append(node('ins', 'rv-added', it.after));
                this.marksById.set(it.id, m);
                frag.append(m);
            }
            if (at < block.end) frag.append(this.source.slice(at, block.end));
            el.replaceChildren(frag);
        }

        _collect() {
            for (const [key, draft] of this.drafts) {
                if (this.composing.has(draft.el)) continue;
                const effectiveText = draft.text.trim() === '' && draft.block.text !== '' ? '' : draft.text;
                try {
                    const next = window.ReviewModel.revise(this.source, this.items, draft.block, effectiveText);
                    this.items = next;
                    this.drafts.delete(key);
                    draft.el?.removeAttribute('aria-invalid');
                } catch (err) {
                    draft.error = err.message;
                    draft.el?.setAttribute('aria-invalid', 'true');
                }
            }
        }

        async _flush() {
            clearTimeout(this.timer);
            if (this.write) {
                if (!await this.write) return false;
                return this._flush();
            }
            if (!this._dirty()) {
                this._updateSaveBadge('');
                return true;
            }
            if (this._locked()) return false;
            this._collect();
            if (this.items !== this.saved) {
                const source = this.source, items = this.items, previous = this.saved;
                const run = this._persist({ source, items }, () => {
                    this.saved = items;
                    this._record({ source, items: previous }, 'edit');
                }, false);
                if (!await run) return false;
                if (this.items !== this.saved || [...this.drafts.values()].some(d => !d.error && !this.composing.has(d.el))) {
                    return this._flush();
                }
            }
            this._sync();
            return !this._dirty();
        }

        async beforeLeave() {
            await this.load;
            if (this.composing.size) {
                this._notify('请先完成当前输入法组字。');
                return false;
            }
            if (this.focusedEl && this._editor(this.focusedEl)) {
                const block = this.blocks.get(this.focusedEl);
                const text = this._normalizedBlockText(this.focusedEl);
                const existing = this.drafts.get(block.start);
                if (existing || text !== this._logicalTextForBlock(block)) {
                    this.drafts.set(block.start, { block, el: this.focusedEl, text });
                }
                this._cancelVisual(this.focusedEl);
            }
            const seq = this.inputSequence, epoch = this.epoch;
            if (!await this._flush()) {
                this._notify(this.conflict || '本段暂不能保存为纯文本修订。请检查特殊 Markdown 符号后重试。', true);
                return false;
            }
            if (this.epoch !== epoch) return false;
            if (this.composing.size || this.inputSequence !== seq || this.visualFrames.size) return this.beforeLeave();
            return true;
        }

        _reload() {
            if (this.write || this.composing.size) return;
            if (this._dirty() && !window.confirm('放弃尚未保存的本地输入并重新读取修订？请先复制需要保留的文字。')) return;
            this.focusedEl?.blur();
            this.focusedEl = null;
            this.drafts.clear();
            this.items = this.saved;
            this.repaint();
            return this.refreshDocument();
        }

        refreshDocument(opened = false) {
            if (opened) {
                this.editing = false;
                this.audit = false;
                this.stepReview = false;
            }
            const { currentFilePath: path, currentContent: source } = this.app;
            const nextPath = this._eligible(path) ? path : null;
            const changed = nextPath !== this.path || source !== this.source;
            if (!changed && (this._dirty() || this.write || this.visualFrames.size || this.composing.size)) {
                return Promise.resolve(false);
            }
            const seq = ++this.epoch, inputSequence = this.inputSequence;
            if (changed) {
                clearTimeout(this.timer);
                for (const el of this.visualFrames.keys()) this._cancelVisual(el);
                this._clearLiveHighlight();
                this._hideDelChip();
                this._hideHoverPill();
                this.focusedEl = null;
                this.blocks.clear();
                this.stepReview = false;
                this.drafts.clear();
                this.composing.clear();
                if (nextPath !== this.path) this.editing = false;
                this.audit = false;
                this.undo = [];
                this.redo = [];
                this.items = this.saved = [];
                this.token = null;
                this.conflict = '';
                this.path = nextPath;
                this.source = source;
            }
            this.load = null;
            if (!nextPath || this.app.hasUnsavedChanges) {
                this.repaint();
                return Promise.resolve();
            }
            let repaint = true;
            const run = Promise.resolve().then(() => window.electronAPI.reviewLoad(path, source)).then(res => {
                if (seq !== this.epoch) return;
                if (!res?.ok) throw new Error(res?.error || '修订读取失败');
                if (inputSequence !== this.inputSequence || this.composing.size || this.activeEdit) {
                    repaint = false;
                    if (res.token !== this.token) throw new Error('另一窗口已更改修订，本地输入仍保留。');
                    return;
                }
                if (this.token !== res.token) {
                    this.undo = [];
                    this.redo = [];
                }
                this.items = this.saved = res.items;
                this.token = res.token;
                this.conflict = '';
            }).catch(err => {
                if (seq === this.epoch) {
                    this.conflict = String(err.message || err);
                    this._notify(`修订已保护：${this.conflict}`, true);
                }
            }).finally(() => {
                if (seq === this.epoch) {
                    this.load = null;
                    if (repaint) this.repaint();
                    else this._sync();
                }
            });
            this.load = run;
            this._sync();
            return run;
        }

        _updateSaveBadge(text) {
            if (!this.saveBadge) return;
            this.saveBadge.textContent = text;
            this.saveBadge.hidden = !text;
        }

        _sync() {
            const n = this.items.length;
            const hidden = !this.path || Boolean(this.app.isEditMode);
            if (this.toggle) {
                this.toggle.hidden = hidden;
                this.toggle.disabled = !this.conflict && (this._locked() || Boolean(this.load) || (this.audit && Boolean(this.write)));
                this.toggle.textContent = this.editing ? '开' : '关';
                this.toggle.title = this.conflict || (this.editing ? '关闭原位修订，保留已有增删痕迹' : '在正文上直接打磨，修订随 Markdown 文件保存');
                this.toggle.setAttribute('aria-checked', String(this.editing));
                this.toggle.classList.toggle('rv-on', this.editing);
            }
            const setting = document.getElementById('review-setting');
            if (setting) setting.hidden = hidden;

            this.auditButton.hidden = hidden || !(this.editing || n || this.conflict);
            this.auditButton.disabled = !this.conflict && (Boolean(this.load) || (this.audit && Boolean(this.write)));
            this.auditButton.classList.toggle('rv-editing-active', this.editing && !this.conflict);
            const hasDraftErr = [...this.drafts.values()].some(d => d.error);
            this.auditButton.textContent = this.conflict
                ? '重新检查'
                : this.audit
                    ? '收起审阅'
                    : hasDraftErr
                        ? '待修正'
                        : `看改动 ${n}`;
            this.auditButton.dataset.count = n ? String(n) : '';
            this.auditButton.setAttribute('aria-label', `${this.editing ? '正在记录修订 · ' : ''}${n} 处改动`);
            this.auditButton.title = this.editing
                ? `记录修改痕迹已开启（${n} 处改动）· 点击展开逐条/批量审阅`
                : `${n} 处修订 · 点击展开逐条/批量审阅`;
            this.auditButton.setAttribute('aria-expanded', String(this.audit));

            this.panel.hidden = !this.audit || hidden;
            this.count.textContent = `${n} 处`;
            this._updateSaveBadge(this.write ? '保存中…' : this._dirty() ? '待保存' : n ? '已同步' : '');
            this.note.textContent = this.conflict
                || (this.unlocated
                    ? `有 ${this.unlocated} 项不能在当前排版中定位，可拒绝或切至源码核对。`
                    : (this.editing
                        ? '直接在正文中修改即可；增删痕迹已保存在当前 Markdown 中。'
                        : '修订保存在当前 Markdown 中；可逐条取舍，也可一直保留。'));

            for (const [key, b] of Object.entries(this.buttons)) {
                b.disabled = this._locked() || Boolean(this.write) || (
                    key === 'undo' ? !this.undo.length
                        : key === 'redo' ? !this.redo.length
                            : !n || (key === 'accept-all' && this.unlocated > 0)
                );
            }
            if (!this.panel.hidden) this._position(this.panel, this.auditButton);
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

        _hideCard(focus = false) {
            this.card.hidden = true;
            this._clearCurrentMarkRing();
            if (focus) (this.anchor?.isConnected ? this.anchor : this.auditButton).focus();
            this.anchor = null;
        }

        _clearCurrentMarkRing() {
            this.root?.querySelectorAll('.rv-mark-current').forEach(m => m.classList.remove('rv-mark-current'));
        }

        _marker(el) {
            const mark = el?.closest?.('.rv-mark');
            return mark && this.marksById.get(mark.dataset.id) === mark ? mark : null;
        }

        repaint() {
            // NEVER tear down the active native editor while typing!
            if (this.focusedEl && this._editor(this.focusedEl) && !this.resolving && !this.audit && this.editing &&
                this.app.currentFilePath === this.path && this.app.currentContent === this.source) {
                this._sync();
                return;
            }
            this._hideCard();
            this._hideHoverPill();
            this._hideDelChip();
            this._clearLiveHighlight();
            this.focusedEl = null;
            this.unlocated = 0;

            for (const [el, original] of this.originals) {
                if (this.root.contains(el)) {
                    el.replaceChildren(...original.map(n => n.cloneNode(true)));
                    el.removeAttribute('contenteditable');
                    el.removeAttribute('spellcheck');
                    el.removeAttribute('aria-invalid');
                    el.classList.remove('rv-editable', 'rv-active');
                }
            }
            this.originals.clear();
            this.marksById.clear();
            this.blocks.clear();

            if (this._locked() || (!this.editing && !this.items.length)) {
                window.ReviewModel.unwrapLines(this.root);
                this._sync();
                return;
            }

            this.blocks = window.ReviewModel.mapBlocks(this.source, this.root, { wrapLines: true });
            const pending = this.items;
            const liveEditing = this.editing && !this.audit;
            let i = 0, visible = 0;

            for (const [el, block] of [...this.blocks].sort((a, b) => a[1].start - b[1].start)) {
                while (i < pending.length && pending[i].start < block.start) i++;
                const inside = [];
                while (i < pending.length && pending[i].start <= block.end) {
                    const it = pending[i++];
                    if (it.end <= block.end) inside.push(it);
                }
                visible += inside.length;
                if (!inside.length && !liveEditing) continue;

                // Store cloned pristine snapshots so in-place native editing can never mutate
                // the original DOM nodes used to restore & re-map blocks on later repaints.
                this.originals.set(el, Array.from(el.childNodes, n => n.cloneNode(true)));

                if (liveEditing) {
                    el.classList.add('rv-editable');
                    el.setAttribute('contenteditable', 'plaintext-only');
                    el.setAttribute('spellcheck', 'false');
                    const draft = this.drafts.get(block.start);
                    if (draft) {
                        draft.el = el;
                        el.replaceChildren(draft.text ? document.createTextNode(draft.text) : '');
                        if (draft.error) el.setAttribute('aria-invalid', 'true');
                    } else if (inside.length) {
                        this._paintBlock(el, block, inside, true);
                    }
                    // Notice: unrevised blocks keep their exact native TextNode untouched!
                } else {
                    this._paintBlock(el, block, inside, false);
                }
            }
            this.unlocated = pending.length - visible;
            this._sync();
        }

        _step(delta) {
            if (!this.items.length || this._locked()) return;
            if (!this.audit) {
                this.audit = true;
                this.stepReview = true;
                this.repaint();
            }
            const cur = this.items.findIndex(x => x.id === this.selected);
            const nextIdx = cur < 0
                ? (delta > 0 ? 0 : this.items.length - 1)
                : (cur + delta + this.items.length) % this.items.length;
            const it = this.items[nextIdx];
            const anchor = this.marksById.get(it.id);
            anchor?.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
            this._openCard(it, anchor || this.auditButton);
            this.cardAcceptBtn.disabled ? this.cardRejectBtn.focus() : this.cardAcceptBtn.focus();
        }

        _openCard(it, anchor) {
            if (this._locked() || !it || this.composing.size) return;
            this._hideHoverPill();
            this._clearCurrentMarkRing();
            this.selected = it.id;
            this.anchor = anchor;
            if (anchor?.classList?.contains('rv-mark')) {
                anchor.classList.add('rv-mark-current');
            }

            const kind = !it.before ? '插入' : !it.after ? '删除' : '替换';
            const idx = this.items.indexOf(it);
            const time = new Date(it.createdAt);
            const author = !it.author || it.author === 'local' ? '本地修订' : it.author;
            const guided = this.audit && this.stepReview;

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

            const located = this.marksById.has(it.id);
            this.cardAcceptBtn.disabled = !located;
            this.cardReason.textContent = !located
                ? '当前排版无法定位此项，可拒绝或切至源码查看。'
                : it.reason || `第 ${this.source.slice(0, it.start).split('\n').length} 行 · 接受后写入正式正文`;

            this.card.hidden = false;
            this._position(this.card, anchor);
        }

        async _resolve(action, single) {
            if (this._locked() || !await this.beforeLeave() || this._locked()) return;
            const ids = single == null ? this.items.map(i => i.id) : [single];
            if (action === 'accept' && this.unlocated && (single == null || !this.marksById.has(single))) return;
            if (!ids.length) return;
            if (single == null && !window.confirm(`确定${action === 'accept' ? '接受' : '拒绝'}全部 ${ids.length} 处修订？此操作可以撤销。`)) {
                return;
            }
            const guided = this.audit && this.stepReview && single != null;
            const pos = this.items.findIndex(it => it.id === single);
            const path = this.path;
            try {
                const ok = await this._saveAudit(window.ReviewModel.resolve(this.source, this.items, ids, action), action);
                if (ok && guided && path === this.path && this.audit && this.items.length) {
                    const next = this.items[pos % this.items.length];
                    const anchor = this.marksById.get(next.id);
                    anchor?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    this._openCard(next, anchor || this.auditButton);
                    this.cardAcceptBtn.disabled ? this.cardRejectBtn.focus() : this.cardAcceptBtn.focus();
                } else if (ok && !this.items.length) {
                    this.stepReview = false;
                    this._notify('当前文档的改动已全部处理。');
                }
                return ok;
            } catch (err) {
                this._notify(err.message, true);
                return false;
            }
        }

        // Instant cross-block (or range) deletion — never fails just because a 420ms
        // debounce timer was pending!
        async deleteSelectedBlocks(entries) {
            if (!this.editing || this.audit || this._locked() || this.resolving || this.load ||
                this.composing.size || !Array.isArray(entries) || entries.length < 1 || entries.length > 100) {
                this._notify(this.conflict || '当前状态暂不可删除，请稍后重试。', true);
                return false;
            }
            // Wait for any tiny in-flight disk write rather than dropping the user's Backspace!
            if (this.write) {
                const ok = await this.write;
                if (!ok) return false;
            }
            clearTimeout(this.timer);
            this._collect();

            const mounted = new Map(Array.from(this.blocks, ([host, block]) => [block, host]));
            const seen = new Set();
            let items = this.items;
            try {
                for (const { block, text } of entries) {
                    const host = mounted.get(block);
                    if (!this._editor(host) || seen.has(block) || typeof text !== 'string') {
                        throw new Error('所选文本已变化，请重新选择。');
                    }
                    const effective = text.trim() === '' && block.text !== '' ? '' : text;
                    seen.add(block);
                    items = window.ReviewModel.revise(this.source, items, block, effective);
                }
            } catch (err) {
                this._notify(err.message, true);
                return false;
            }

            window.getSelection()?.removeAllRanges();
            if (this.focusedEl) {
                this.focusedEl.blur();
                this.focusedEl = null;
            }
            this.drafts.clear();
            return this._saveAudit({ source: this.source, items }, 'edit');
        }

        _history(redo) {
            const stack = redo ? this.redo : this.undo;
            if (stack.length && !this._locked() && !this.write) {
                return this._saveAudit(stack[stack.length - 1], redo ? 'redo' : 'undo');
            }
        }

        _record(old, reason) {
            if (reason === 'undo') this.undo.pop();
            else if (reason === 'redo') this.redo.pop();
            else this.redo = [];
            const stack = reason === 'undo' ? this.redo : this.undo;
            stack.push(old);
            if (stack.length > 50) stack.shift();
        }

        _saveAudit(next, reason) {
            if (this.write) return false;
            this.resolving = true;
            const old = { source: this.source, items: this.items };
            return this._persist(next, () => {
                this._record(old, reason);
                this.source = next.source;
                this.items = this.saved = next.items;
                if (next.source !== old.source) this.app.applyReviewSource(next.source);
            }, true).finally(() => {
                this.resolving = false;
            });
        }

        _persist(next, commit, paint) {
            const source = this.source, path = this.path, epoch = this.epoch, token = this.token;
            this.write = Promise.resolve()
                .then(() => window.electronAPI.reviewSave(path, token, source, next.source, next.items))
                .then(res => {
                    if (!res?.ok) throw new Error(res?.error || '写入失败');
                    if (epoch !== this.epoch || this.app.currentFilePath !== path || this.app.currentContent !== source) {
                        throw new Error('当前文档已变化，请重新打开确认已保存的版本。');
                    }
                    this.token = res.token;
                    commit();
                    return true;
                })
                .catch(err => {
                    if (epoch === this.epoch) {
                        this.conflict = String(err.message || err);
                        this._notify(`修订未保存，本地输入仍保留：${this.conflict}`, true);
                    }
                    return false;
                })
                .finally(() => {
                    this.write = null;
                    if (paint) this.repaint();
                    else this._sync();
                });
            if (paint) this._hideCard();
            this._sync();
            return this.write;
        }
    }

    window.ReviewUI = ReviewUI;
})();
