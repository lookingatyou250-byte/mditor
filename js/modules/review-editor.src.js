/**
 * CodeMirror 6 Live-Preview + Word-Grade Track Changes Engine for mditor (v4.4.0)
 *
 * Gives reading mode a Typora-clean WYSIWYG canvas backed by CodeMirror 6's
 * industrial-strength IME, multi-line selection, continuous deletion, and unified
 * Cmd+Z / Cmd+Shift+Z history (covering both text edits AND accept/reject decisions).
 */
import { EditorState, StateEffect, StateField, RangeSetBuilder, Transaction, Prec } from '@codemirror/state';
import { EditorView, Decoration, WidgetType, ViewPlugin, keymap, drawSelection } from '@codemirror/view';
import {
    defaultKeymap, history, historyKeymap, undo, redo, undoDepth, redoDepth,
    invertedEffects, isolateHistory,
    deleteCharBackward, deleteCharForward, deleteGroupBackward, deleteGroupForward,
    deleteLineBoundaryBackward, deleteToLineStart, cursorCharLeft, cursorCharRight
} from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { syntaxTree } from '@codemirror/language';

// Effects for unified history-tracked review operations
const setBaseDocEffect = StateEffect.define();     // { prevBase, nextBase }
const setPreviewCleanEffect = StateEffect.define(); // boolean
const setActiveMarkEffect = StateEffect.define();   // string | null
const setDelSideEffect = StateEffect.define();      // { pos: number, side: -1 | 1, protectedDel?: boolean } | null
const refreshPreviewEffect = StateEffect.define();  // null
const resetStateEffect = StateEffect.define();      // { baseDoc } (non-undoable document reload)

const baseDocField = StateField.define({
    create: () => '',
    update(value, tr) {
        for (const e of tr.effects) {
            if (e.is(setBaseDocEffect)) value = e.value.nextBase;
            else if (e.is(resetStateEffect)) value = e.value.baseDoc;
        }
        return value;
    }
});

const previewCleanField = StateField.define({
    create: () => false,
    update(value, tr) {
        for (const e of tr.effects) {
            if (e.is(setPreviewCleanEffect)) value = Boolean(e.value);
            else if (e.is(resetStateEffect)) value = false;
        }
        return value;
    }
});

const activeMarkField = StateField.define({
    create: () => null,
    update(value, tr) {
        for (const e of tr.effects) {
            if (e.is(setActiveMarkEffect)) value = e.value || null;
            else if (e.is(resetStateEffect)) value = null;
        }
        return value;
    }
});

// Tracks which visual side of a <del> widget at `pos` the caret currently sits on:
//   side =  1 -> caret is visually to the LEFT  of <del>:  "一种|[数据处理]装置"
//   side = -1 -> caret is visually to the RIGHT of <del>:  "一种[数据处理]|装置"
//   protectedDel = true -> user explicitly clicked/dragged directly on <del> alone,
//                          so neither Backspace nor Delete may eat adjacent undeleted text.
const delSideField = StateField.define({
    create: () => null,
    update(value, tr) {
        let explicit = false;
        for (const e of tr.effects) {
            if (e.is(setDelSideEffect)) {
                value = e.value ? { pos: e.value.pos, side: e.value.side === 1 ? 1 : -1, protectedDel: Boolean(e.value.protectedDel) } : null;
                explicit = true;
            } else if (e.is(resetStateEffect) || e.is(setBaseDocEffect)) {
                value = null;
                explicit = true;
            }
        }
        if (explicit) return value;
        if (tr.isUserEvent('undo') || tr.isUserEvent('redo')) return null;
        if (tr.docChanged) {
            // Never flip a <del> widget across an active IME composition text node!
            if (tr.isUserEvent('input.type.compose') && value) {
                return { pos: tr.changes.mapPos(value.pos, value.side), side: value.side, protectedDel: false };
            }
            // Non-composing typing/pasting clears explicit override so default side=-1 keeps <del> before new <ins>.
            return null;
        }
        if (tr.selection && value) {
            const sel = tr.selection.main;
            if (!sel.empty || sel.head !== value.pos) return null;
        }
        return value;
    }
});

// Wire baseDoc changes into CodeMirror's native undo/redo history so Cmd+Z seamlessly
// reverses Accept / Reject / Accept All / Reject All right alongside typing & deleting!
const reviewHistoryInverter = invertedEffects.of(tr => {
    const inverted = [];
    for (const e of tr.effects) {
        if (e.is(setBaseDocEffect)) {
            inverted.push(setBaseDocEffect.of({
                prevBase: e.value.nextBase,
                nextBase: e.value.prevBase
            }));
        }
    }
    return inverted;
});

class DeletedTextWidget extends WidgetType {
    constructor(item, isCurrent, side) {
        super();
        this.id = item.id;
        this.text = item.before;
        this.isCurrent = isCurrent;
        this.side = side;
    }

    eq(other) {
        return other.id === this.id && other.text === this.text &&
            other.isCurrent === this.isCurrent && other.side === this.side;
    }

    toDOM() {
        const del = document.createElement('del');
        del.className = 'cm-rv-del' + (this.text.includes('\n') ? ' cm-rv-del-multi' : '') + (this.isCurrent ? ' cm-rv-current' : '');
        del.dataset.rvId = this.id;
        del.setAttribute('aria-label', `已删除：${this.text}`);
        del.textContent = this.text;
        return del;
    }

    ignoreEvent() {
        // Let CodeMirror natively handle mousedown & drag selection across deleted text
        // so dragging never freezes; true clicks are detected on mouseup/click via distance.
        return false;
    }
}

class BulletMarkWidget extends WidgetType {
    eq() { return true; }
    toDOM() {
        const span = document.createElement('span');
        span.className = 'cm-lp-bullet';
        span.textContent = '• ';
        return span;
    }
    ignoreEvent() { return false; }
}

function getReviewDiff() {
    if (typeof window !== 'undefined' && window.ReviewDiff) return window.ReviewDiff;
    throw new Error('ReviewDiff must be loaded before MditorReviewEditor');
}

function selectionOverlapsRange(selection, from, to) {
    for (const r of selection.ranges) {
        if (r.from <= to && r.to >= from) return true;
    }
    return false;
}

function selectionOnLine(state, lineFrom, lineTo) {
    for (const r of state.selection.ranges) {
        if (r.from <= lineTo && r.to >= lineFrom) return true;
    }
    return false;
}

function itemsTouchRange(items, from, to) {
    for (const it of items) {
        if (it.curStart <= to && it.curEnd >= from) return true;
    }
    return false;
}

// Typora-grade Live Preview decorations (headings, bold, italic, code, quotes, lists, hr)
// Never hides syntax while composing or when a revision touches those syntax chars.
function buildLivePreviewDecos(view, items) {
    const state = view.state;
    const decos = [];
    const { from: vpFrom, to: vpTo } = view.viewport;
    const tree = syntaxTree(state);

    tree.iterate({
        from: Math.max(0, vpFrom - 500),
        to: Math.min(state.doc.length, vpTo + 500),
        enter(node) {
            const { name, from, to } = node;
            if (from > to) return;

            if (name.startsWith('ATXHeading')) {
                const level = Number(name.slice('ATXHeading'.length));
                if (level >= 1 && level <= 6) {
                    const line = state.doc.lineAt(from);
                    decos.push({ from: line.from, to: line.from, deco: Decoration.line({ class: `cm-lp-h cm-lp-h${level}` }) });
                }
            } else if (name === 'HeaderMark') {
                const line = state.doc.lineAt(from);
                let markTo = to;
                if (markTo < line.to && state.doc.sliceString(markTo, markTo + 1) === ' ') markTo++;
                const active = selectionOnLine(state, line.from, line.to);
                if (!active && !itemsTouchRange(items, from, markTo)) {
                    decos.push({ from, to: markTo, deco: Decoration.replace({}) });
                } else {
                    decos.push({ from, to: markTo, deco: Decoration.mark({ class: 'cm-lp-syntax' }) });
                }
            } else if (name === 'StrongEmphasis') {
                decos.push({ from, to, deco: Decoration.mark({ class: 'cm-lp-bold' }) });
            } else if (name === 'Emphasis') {
                decos.push({ from, to, deco: Decoration.mark({ class: 'cm-lp-italic' }) });
            } else if (name === 'Strikethrough') {
                decos.push({ from, to, deco: Decoration.mark({ class: 'cm-lp-strike' }) });
            } else if (name === 'InlineCode') {
                decos.push({ from, to, deco: Decoration.mark({ class: 'cm-lp-code' }) });
            } else if (name === 'EmphasisMark' || name === 'CodeMark' || name === 'StrikethroughMark') {
                const parent = node.node.parent;
                const pFrom = parent ? parent.from : from;
                const pTo = parent ? parent.to : to;
                const active = selectionOverlapsRange(state.selection, pFrom, pTo);
                if (!active && !itemsTouchRange(items, from, to)) {
                    decos.push({ from, to, deco: Decoration.replace({}) });
                } else {
                    decos.push({ from, to, deco: Decoration.mark({ class: 'cm-lp-syntax' }) });
                }
            } else if (name === 'Blockquote') {
                const startLine = state.doc.lineAt(from).number;
                const endLine = state.doc.lineAt(Math.max(from, to - 1)).number;
                for (let ln = startLine; ln <= endLine; ln++) {
                    const line = state.doc.line(ln);
                    decos.push({ from: line.from, to: line.from, deco: Decoration.line({ class: 'cm-lp-quote' }) });
                }
            } else if (name === 'QuoteMark') {
                const line = state.doc.lineAt(from);
                let markTo = to;
                if (markTo < line.to && state.doc.sliceString(markTo, markTo + 1) === ' ') markTo++;
                const active = selectionOnLine(state, line.from, line.to);
                if (!active && !itemsTouchRange(items, from, markTo)) {
                    decos.push({ from, to: markTo, deco: Decoration.replace({}) });
                } else {
                    decos.push({ from, to: markTo, deco: Decoration.mark({ class: 'cm-lp-syntax' }) });
                }
            } else if (name === 'ListMark') {
                const line = state.doc.lineAt(from);
                const raw = state.doc.sliceString(from, to);
                let markTo = to;
                if (markTo < line.to && state.doc.sliceString(markTo, markTo + 1) === ' ') markTo++;
                if ((raw === '-' || raw === '*' || raw === '+') && !selectionOverlapsRange(state.selection, from, markTo) && !itemsTouchRange(items, from, markTo)) {
                    decos.push({ from, to: markTo, deco: Decoration.replace({ widget: new BulletMarkWidget() }) });
                } else {
                    decos.push({ from, to: markTo, deco: Decoration.mark({ class: 'cm-lp-list-mark' }) });
                }
            } else if (name === 'HorizontalRule') {
                const line = state.doc.lineAt(from);
                if (!selectionOnLine(state, line.from, line.to) && !itemsTouchRange(items, from, to)) {
                    decos.push({ from: line.from, to: line.from, deco: Decoration.line({ class: 'cm-lp-hr-line' }) });
                    decos.push({ from, to, deco: Decoration.mark({ class: 'cm-lp-hr-hidden' }) });
                } else {
                    decos.push({ from, to, deco: Decoration.mark({ class: 'cm-lp-syntax' }) });
                }
            } else if (name === 'FencedCode') {
                const startLine = state.doc.lineAt(from).number;
                const endLine = state.doc.lineAt(Math.max(from, to - 1)).number;
                for (let ln = startLine; ln <= endLine; ln++) {
                    const line = state.doc.line(ln);
                    decos.push({ from: line.from, to: line.from, deco: Decoration.line({ class: 'cm-lp-codeblock' }) });
                }
            } else if (name === 'Link') {
                const active = selectionOverlapsRange(state.selection, from, to);
                const touched = itemsTouchRange(items, from, to);
                const text = state.doc.sliceString(from, to);
                const split = text.indexOf('](');
                if (split > 1 && text.startsWith('[') && text.endsWith(')')) {
                    decos.push({ from: from + 1, to: from + split, deco: Decoration.mark({ class: 'cm-lp-link' }) });
                    if (!active && !touched) {
                        decos.push({ from, to: from + 1, deco: Decoration.replace({}) });
                        decos.push({ from: from + split, to, deco: Decoration.replace({}) });
                    } else {
                        decos.push({ from, to: from + 1, deco: Decoration.mark({ class: 'cm-lp-syntax' }) });
                        decos.push({ from: from + split, to, deco: Decoration.mark({ class: 'cm-lp-syntax' }) });
                    }
                }
            } else if (name === 'HTMLTag') {
                decos.push({ from, to, deco: Decoration.mark({ class: 'cm-lp-syntax' }) });
            }
        }
    });

    // Sort strictly in CM6 RangeSetBuilder order: from, then startSide (line decos first), then to.
    decos.sort((a, b) => a.from - b.from || (a.deco.startSide - b.deco.startSide) || (a.to - b.to));
    const builder = new RangeSetBuilder();
    let lastReplaceTo = -1;
    for (const d of decos) {
        // Only prevent overlapping replace decorations against other replace decorations;
        // NEVER drop Decoration.mark (like .cm-lp-bold) or Decoration.line!
        const isReplace = Boolean(d.from < d.to && d.deco.spec && !d.deco.spec.class && !d.deco.spec.attributes);
        if (isReplace && d.from < lastReplaceTo) continue;
        try {
            builder.add(d.from, d.to, d.deco);
            if (isReplace) lastReplaceTo = Math.max(lastReplaceTo, d.to);
        } catch { /* ignore overlapping syntax edge */ }
    }
    return builder.finish();
}

function buildReviewDecos(state, items, previewClean, activeId, delSide) {
    if (previewClean || !items.length) return Decoration.none;
    const decos = [];
    for (const it of items) {
        const isCurrent = Boolean(activeId && it.id === activeId);
        if (it.before) {
            const pos = Math.max(0, Math.min(state.doc.length, it.curStart));
            const widgetSide = (delSide && delSide.pos === pos && delSide.side === 1) ? 1 : -1;
            decos.push({
                from: pos,
                to: pos,
                deco: Decoration.widget({
                    widget: new DeletedTextWidget(it, isCurrent, widgetSide),
                    side: widgetSide
                })
            });
        }
        if (it.after && it.curEnd > it.curStart) {
            const from = Math.max(0, Math.min(state.doc.length, it.curStart));
            const to = Math.max(from, Math.min(state.doc.length, it.curEnd));
            if (to > from) {
                decos.push({
                    from,
                    to,
                    deco: Decoration.mark({
                        class: 'cm-rv-ins' + (isCurrent ? ' cm-rv-current' : ''),
                        attributes: { 'data-rv-id': it.id }
                    })
                });
            }
        }
    }
    decos.sort((a, b) => a.from - b.from || (a.deco.startSide - b.deco.startSide) || (a.to - b.to));
    const builder = new RangeSetBuilder();
    for (const d of decos) {
        builder.add(d.from, d.to, d.deco);
    }
    return builder.finish();
}

// Typora-grade visual theme synced directly to mditor's CSS variables & 6 themes
const reviewCanvasTheme = EditorView.theme({
    '&': {
        height: '100%',
        backgroundColor: 'transparent',
        color: 'var(--text-primary)',
        fontFamily: 'var(--reader-font-family, var(--font-sans))',
        fontSize: 'var(--reader-font-size, 16px)'
    },
    '&.cm-focused': {
        outline: 'none'
    },
    '.cm-scroller': {
        overflow: 'auto',
        padding: '40px 40px 120px',
        fontFamily: 'inherit',
        lineHeight: '1.8'
    },
    '.cm-content': {
        maxWidth: 'min(var(--content-max-width, 880px), 100%)',
        margin: '0 auto',
        padding: '0',
        caretColor: 'var(--color-accent)',
        fontFamily: 'inherit'
    },
    '.cm-line': {
        padding: '2px 4px',
        lineHeight: '1.8',
        wordBreak: 'break-word'
    },
    '.cm-cursor': {
        borderLeftWidth: '2px',
        borderLeftColor: 'var(--color-accent)'
    },
    '.cm-selectionBackground': {
        backgroundColor: 'var(--color-primary-light, rgba(201, 100, 66, 0.20)) !important'
    },
    '&.cm-focused .cm-selectionBackground': {
        backgroundColor: 'var(--color-primary-light, rgba(201, 100, 66, 0.28)) !important'
    }
});

function toLF(str) {
    return typeof str === 'string' ? str.replace(/\r\n/g, '\n') : '';
}

function restoreLineEndings(str, useCRLF) {
    if (!useCRLF || typeof str !== 'string') return str;
    return str.replace(/\r?\n/g, '\r\n');
}

class MditorReviewEditor {
    constructor() {
        this.view = null;
        this.container = null;
        this.items = [];       // LF-offset items matching CodeMirror's internal doc positions
        this.onStateChange = null;
        this.onMarkClick = null;
        this.onMarkHover = null;
        this.onMarkLeave = null;
        this.useCRLF = false;
    }

    _toExternalItems(baseLF, curLF, lfItems) {
        if (!this.useCRLF) {
            return { base: baseLF, current: curLF, items: lfItems };
        }
        const base = restoreLineEndings(baseLF, true);
        const current = restoreLineEndings(curLF, true);
        // Map each LF offset -> CRLF offset (each '\n' before pos adds +1)
        const mapOffset = (strLF, pos) => {
            let nl = 0;
            for (let i = 0; i < pos; i++) if (strLF.charCodeAt(i) === 10) nl++;
            return pos + nl;
        };
        const items = lfItems.map(it => ({
            ...it,
            start: mapOffset(baseLF, it.start),
            end: mapOffset(baseLF, it.end),
            curStart: mapOffset(curLF, it.curStart),
            curEnd: mapOffset(curLF, it.curEnd),
            before: restoreLineEndings(it.before, true),
            after: restoreLineEndings(it.after, true)
        }));
        return { base, current, items };
    }

    _toInternalItems(baseRaw, extItems) {
        if (!this.useCRLF || !extItems || !extItems.length) return extItems || [];
        const mapToLF = (strRaw, pos) => {
            let cr = 0;
            for (let i = 0; i < pos; i++) {
                if (strRaw.charCodeAt(i) === 13 && strRaw.charCodeAt(i + 1) === 10) cr++;
            }
            return pos - cr;
        };
        return extItems.map(it => ({
            ...it,
            start: mapToLF(baseRaw, it.start),
            end: mapToLF(baseRaw, it.end),
            before: toLF(it.before),
            after: toLF(it.after)
        }));
    }

    init(container, baseDoc, currentDoc, initialItems = [], callbacks = {}) {
        this.destroy();
        this.container = container;
        this.onStateChange = callbacks.onStateChange || null;
        this.onMarkClick = callbacks.onMarkClick || null;
        this.onMarkHover = callbacks.onMarkHover || null;
        this.onMarkLeave = callbacks.onMarkLeave || null;
        this.onProtectedDelete = callbacks.onProtectedDelete || null;
        this.useCRLF = baseDoc.includes('\r\n');

        const baseLF = toLF(baseDoc);
        const currentLF = toLF(currentDoc);
        const diffApi = getReviewDiff();
        const self = this;
        const internalInitial = this._toInternalItems(baseDoc, initialItems);
        this.items = internalInitial.length
            ? diffApi.hydrateCurrentOffsets(baseLF, internalInitial)
            : diffApi.compute(baseLF, currentLF, []);

        const findDelAt = pos => self.items.find(it => it.before && it.curStart === pos) || null;
        const getDelSide = (state, pos) => {
            const ds = state.field(delSideField);
            return (ds && ds.pos === pos) ? ds.side : -1;
        };
        const isProtectedDel = (state, pos) => {
            const ds = state.field(delSideField);
            return Boolean(ds && ds.pos === pos && ds.protectedDel);
        };
        const isInsideInsertion = (items, from, to) =>
            items.some(it => it.after && from >= it.curStart && to <= it.curEnd);

        const pulseDelElement = id => {
            if (!self.view || !id) return;
            const el = self.view.dom.querySelector(`.cm-rv-del[data-rv-id="${CSS.escape(id)}"]`);
            if (!el) return;
            el.classList.remove('cm-rv-del-pulse');
            void el.offsetWidth;
            el.classList.add('cm-rv-del-pulse');
        };

        // Word-grade Track Changes keyboard rules:
        // 1. Backspace when visually right after <del> ("一种[数据处理]|装置") NEVER deletes
        //    the undeleted character ("种") before <del>; it steps the caret to the left side
        //    ("一种|[数据处理]装置"). Continuous Backspace on undeleted text keeps the caret
        //    on the left side of <del>, so holding Backspace works seamlessly without pauses.
        // 2. Delete when visually right before <del> ("一种|[数据处理]装置") NEVER deletes
        //    the undeleted character ("装") after <del>; it steps the caret to the right side.
        // 3. Clicking or dragging solely on a red <del> marks it protected so neither Backspace
        //    nor Delete accidentally eats neighboring undeleted characters.
        const handleBackwardDelete = baseCmd => view => {
            if (view.composing || view.state.field(previewCleanField)) return false;
            const sel = view.state.selection.main;
            if (sel.empty) {
                const pos = sel.head;
                const del = findDelAt(pos);
                if (del) {
                    const side = getDelSide(view.state, pos);
                    const isProt = isProtectedDel(view.state, pos);
                    if (isProt || side === -1) {
                        view.dispatch({ effects: setDelSideEffect.of({ pos, side: 1, protectedDel: false }) });
                        if (isProt) {
                            pulseDelElement(del.id);
                            self.onProtectedDelete?.(del);
                        }
                        return true;
                    }
                }
                const prevItems = self.items;
                const prevPos = pos;
                const ok = baseCmd(view);
                if (!ok) return false;
                const newPos = view.state.selection.main.head;
                const deletedInserted = newPos < prevPos && isInsideInsertion(prevItems, newPos, prevPos);
                if (findDelAt(newPos)) {
                    // Stay right of <del> after clearing inserted text; stay left of <del> after deleting original text
                    view.dispatch({ effects: setDelSideEffect.of({ pos: newPos, side: deletedInserted ? -1 : 1, protectedDel: false }) });
                }
                return true;
            }
            const prevItems = self.items;
            const { from, to } = sel;
            const ok = baseCmd(view);
            if (!ok) return false;
            const newPos = view.state.selection.main.head;
            if (findDelAt(newPos)) {
                const deletedInserted = isInsideInsertion(prevItems, from, to);
                view.dispatch({ effects: setDelSideEffect.of({ pos: newPos, side: deletedInserted ? -1 : 1, protectedDel: false }) });
            }
            return true;
        };

        const handleForwardDelete = baseCmd => view => {
            if (view.composing || view.state.field(previewCleanField)) return false;
            const sel = view.state.selection.main;
            if (sel.empty) {
                const pos = sel.head;
                const del = findDelAt(pos);
                if (del) {
                    const side = getDelSide(view.state, pos);
                    const isProt = isProtectedDel(view.state, pos);
                    if (isProt || side === 1) {
                        view.dispatch({ effects: setDelSideEffect.of({ pos, side: -1, protectedDel: false }) });
                        if (isProt) {
                            pulseDelElement(del.id);
                            self.onProtectedDelete?.(del);
                        }
                        return true;
                    }
                }
                const ok = baseCmd(view);
                if (!ok) return false;
                const newPos = view.state.selection.main.head;
                if (findDelAt(newPos)) {
                    view.dispatch({ effects: setDelSideEffect.of({ pos: newPos, side: -1, protectedDel: false }) });
                }
                return true;
            }
            const prevItems = self.items;
            const { from, to } = sel;
            const ok = baseCmd(view);
            if (!ok) return false;
            const newPos = view.state.selection.main.head;
            if (findDelAt(newPos)) {
                const deletedInserted = isInsideInsertion(prevItems, from, to);
                view.dispatch({ effects: setDelSideEffect.of({ pos: newPos, side: deletedInserted ? -1 : 1, protectedDel: false }) });
            }
            return true;
        };

        const handleArrowLeft = view => {
            if (view.composing || view.state.field(previewCleanField)) return false;
            const sel = view.state.selection.main;
            if (!sel.empty) {
                const target = sel.from;
                const ok = cursorCharLeft(view);
                if (ok && findDelAt(target)) {
                    view.dispatch({ effects: setDelSideEffect.of({ pos: target, side: 1, protectedDel: false }) });
                }
                return ok;
            }
            const pos = sel.head;
            if (findDelAt(pos) && getDelSide(view.state, pos) === -1) {
                view.dispatch({ effects: setDelSideEffect.of({ pos, side: 1, protectedDel: false }) });
                return true;
            }
            const ok = cursorCharLeft(view);
            if (!ok) return false;
            const newPos = view.state.selection.main.head;
            if (newPos !== pos && findDelAt(newPos)) {
                view.dispatch({ effects: setDelSideEffect.of({ pos: newPos, side: -1, protectedDel: false }) });
            }
            return true;
        };

        const handleArrowRight = view => {
            if (view.composing || view.state.field(previewCleanField)) return false;
            const sel = view.state.selection.main;
            if (!sel.empty) {
                const target = sel.to;
                const ok = cursorCharRight(view);
                if (ok && findDelAt(target)) {
                    view.dispatch({ effects: setDelSideEffect.of({ pos: target, side: -1, protectedDel: false }) });
                }
                return ok;
            }
            const pos = sel.head;
            if (findDelAt(pos) && getDelSide(view.state, pos) === 1) {
                view.dispatch({ effects: setDelSideEffect.of({ pos, side: -1, protectedDel: false }) });
                return true;
            }
            const ok = cursorCharRight(view);
            if (!ok) return false;
            const newPos = view.state.selection.main.head;
            if (newPos !== pos && findDelAt(newPos)) {
                view.dispatch({ effects: setDelSideEffect.of({ pos: newPos, side: 1, protectedDel: false }) });
            }
            return true;
        };

        const reviewTrackKeymap = Prec.high(keymap.of([
            { key: 'Backspace', run: handleBackwardDelete(deleteCharBackward) },
            { key: 'Shift-Backspace', run: handleBackwardDelete(deleteCharBackward) },
            { key: 'Alt-Backspace', mac: 'Alt-Backspace', run: handleBackwardDelete(deleteGroupBackward) },
            { key: 'Ctrl-Backspace', win: 'Ctrl-Backspace', linux: 'Ctrl-Backspace', run: handleBackwardDelete(deleteGroupBackward) },
            { key: 'Mod-Backspace', mac: 'Cmd-Backspace', run: handleBackwardDelete(deleteLineBoundaryBackward || deleteToLineStart) },
            { mac: 'Ctrl-h', run: handleBackwardDelete(deleteCharBackward) },
            { key: 'Delete', run: handleForwardDelete(deleteCharForward) },
            { key: 'Alt-Delete', run: handleForwardDelete(deleteGroupForward) },
            { key: 'Ctrl-Delete', run: handleForwardDelete(deleteGroupForward) },
            { mac: 'Ctrl-d', run: handleForwardDelete(deleteCharForward) },
            { key: 'ArrowLeft', run: handleArrowLeft },
            { key: 'ArrowRight', run: handleArrowRight }
        ]));

        const livePlugin = ViewPlugin.fromClass(class {
            constructor(view) {
                this.reviewDecos = buildReviewDecos(
                    view.state,
                    self.items,
                    view.state.field(previewCleanField),
                    view.state.field(activeMarkField),
                    view.state.field(delSideField)
                );
            }

            update(update) {
                const composing = update.view.composing ||
                    update.transactions.some(tr => tr.isUserEvent('input.type.compose'));
                const baseChanged = update.transactions.some(tr =>
                    tr.effects.some(e => e.is(setBaseDocEffect) || e.is(resetStateEffect))
                );
                const metaChanged = update.transactions.some(tr =>
                    tr.effects.some(e => e.is(setPreviewCleanEffect) || e.is(setActiveMarkEffect) || e.is(setDelSideEffect))
                );
                const delSideChanged = update.startState.field(delSideField) !== update.state.field(delSideField);

                // CRITICAL FOR ZERO IME GLITCHES:
                // Never create/destroy/move widgets or syntax replacements while macOS/Windows IMK is composing!
                if (composing && !baseChanged && !metaChanged) {
                    if (update.docChanged) {
                        this.reviewDecos = this.reviewDecos.map(update.changes);
                    }
                    return;
                }

                const docChanged = update.docChanged;
                if (docChanged || baseChanged) {
                    const nextBase = update.state.field(baseDocField);
                    const nextCur = update.state.doc.toString();
                    self.items = diffApi.compute(nextBase, nextCur, self.items);
                }

                if (docChanged || baseChanged || metaChanged || delSideChanged) {
                    this.reviewDecos = buildReviewDecos(
                        update.state,
                        self.items,
                        update.state.field(previewCleanField),
                        update.state.field(activeMarkField),
                        update.state.field(delSideField)
                    );
                }

                if ((docChanged || baseChanged) && self.onStateChange) {
                    const isReset = update.transactions.some(tr => tr.effects.some(e => e.is(resetStateEffect)));
                    if (!isReset) {
                        const ext = self._toExternalItems(update.state.field(baseDocField), update.state.doc.toString(), self.items);
                        self.onStateChange({
                            base: ext.base,
                            current: ext.current,
                            items: ext.items,
                            composing: update.view.composing,
                            isHistory: update.transactions.some(tr => tr.isUserEvent('undo') || tr.isUserEvent('redo')),
                            baseChanged
                        });
                    }
                }
            }
        }, {
            decorations: v => v.reviewDecos
        });

        const livePreviewPlugin = ViewPlugin.fromClass(class {
            constructor(view) {
                this.decorations = buildLivePreviewDecos(view, self.items);
            }
            update(update) {
                if (update.view.composing) {
                    if (update.docChanged) this.decorations = this.decorations.map(update.changes);
                    return;
                }
                const structural = update.docChanged || update.viewportChanged ||
                    update.transactions.some(tr => tr.effects.some(e => e.is(setBaseDocEffect) || e.is(resetStateEffect) || e.is(refreshPreviewEffect)));
                // Never expand/collapse syntax markers mid-drag or while holding a text selection!
                // Doing so shifts text horizontally under the pointer and breaks word selection.
                if (!structural && (self.isPointerDragging || !update.state.selection.main.empty)) {
                    return;
                }
                if (structural || update.selectionSet) {
                    this.decorations = buildLivePreviewDecos(update.view, self.items);
                }
            }
        }, {
            decorations: v => v.decorations
        });

        const domEvents = EditorView.domEventHandlers({
            compositionend(_event, view) {
                // Force a clean post-composition diff & decoration sync right after IMK commits
                requestAnimationFrame(() => {
                    if (!self.view || self.view !== view || view.composing) return;
                    const nextBase = view.state.field(baseDocField);
                    const nextCur = view.state.doc.toString();
                    self.items = diffApi.compute(nextBase, nextCur, self.items);
                    view.dispatch({
                        effects: [
                            setActiveMarkEffect.of(view.state.field(activeMarkField)),
                            setDelSideEffect.of(null)
                        ]
                    });
                    const ext = self._toExternalItems(nextBase, nextCur, self.items);
                    self.onStateChange?.({
                        base: ext.base,
                        current: ext.current,
                        items: ext.items,
                        composing: false,
                        isHistory: false,
                        baseChanged: false
                    });
                });
                return false;
            }
        });

        // Track drag gestures so syntax hiding & hover pills stay rock-steady during text selection,
        // and only open the accept/reject card on a genuine click (< 5px pointer travel, empty selection).
        this.isPointerDragging = false;
        this._downXY = null;
        this._downOnDel = null;
        this._boundDown = event => {
            if (event.button === 0) {
                this.isPointerDragging = true;
                this._downXY = [event.clientX, event.clientY];
                this._downOnDel = event.target?.closest?.('.cm-rv-del') || null;
                self.onMarkLeave?.(null, null, null);
            }
        };
        this._boundUp = event => {
            if (!this.isPointerDragging) return;
            this.isPointerDragging = false;
            const downXY = this._downXY;
            const downOnDel = this._downOnDel;
            this._downOnDel = null;

            if (self.view && !self.view.composing && self.view.state.selection.main.empty) {
                const effects = [refreshPreviewEffect.of(null)];
                const pos = self.view.state.selection.main.head;
                const del = !self.view.state.field(previewCleanField) ? findDelAt(pos) : null;
                if (del && event && typeof event.clientX === 'number') {
                    const delEl = self.view.dom.querySelector(`.cm-rv-del[data-rv-id="${CSS.escape(del.id)}"]`);
                    const upOnDel = event.target?.closest?.('.cm-rv-del') || null;
                    const rect = delEl?.getBoundingClientRect();
                    const downX = downXY ? downXY[0] : event.clientX;
                    const upX = event.clientX;
                    const dragCrossedDelOnly = Boolean(
                        rect && Math.abs(upX - downX) > 5 &&
                        Math.min(downX, upX) <= rect.right + 4 &&
                        Math.max(downX, upX) >= rect.left - 4
                    );
                    if (downOnDel || upOnDel || dragCrossedDelOnly) {
                        // Clicked directly on <del> or dragged solely across <del> -> protect both sides!
                        effects.push(setDelSideEffect.of({ pos, side: -1, protectedDel: true }));
                    } else if (rect && upX < rect.left) {
                        effects.push(setDelSideEffect.of({ pos, side: 1, protectedDel: false }));
                    } else if (rect && upX >= rect.right) {
                        effects.push(setDelSideEffect.of({ pos, side: -1, protectedDel: false }));
                    }
                }
                self.view.dispatch({ effects });
            }
        };
        this._boundClick = event => {
            const target = event.target?.closest?.('[data-rv-id]');
            if (!target) return;
            if (this._downXY) {
                const dx = Math.abs(event.clientX - this._downXY[0]);
                const dy = Math.abs(event.clientY - this._downXY[1]);
                if (dx > 5 || dy > 5) return;
            }
            if (self.view && !self.view.state.selection.main.empty) return;
            if (target.classList.contains('cm-rv-del') || event.altKey) {
                event.preventDefault();
                event.stopPropagation();
                self.onMarkClick?.(target.dataset.rvId, target);
            }
        };
        this._boundOver = event => {
            if (this.isPointerDragging || (event.buttons & 1)) return;
            const target = event.target?.closest?.('[data-rv-id]');
            if (target) self.onMarkHover?.(target.dataset.rvId, target);
        };
        this._boundOut = event => {
            const target = event.target?.closest?.('[data-rv-id]');
            if (target) {
                const next = event.relatedTarget;
                if (!next || !target.contains(next)) {
                    self.onMarkLeave?.(target.dataset.rvId, target, next);
                }
            }
        };
        container.addEventListener('mousedown', this._boundDown, true);
        window.addEventListener('mouseup', this._boundUp, true);
        window.addEventListener('blur', this._boundUp);
        container.addEventListener('click', this._boundClick);
        container.addEventListener('mouseover', this._boundOver);
        container.addEventListener('mouseout', this._boundOut);

        const state = EditorState.create({
            doc: currentLF,
            extensions: [
                baseDocField.init(() => baseLF),
                previewCleanField,
                activeMarkField,
                delSideField,
                history({ minDepth: 200, newGroupDelay: 350 }),
                reviewHistoryInverter,
                reviewTrackKeymap,
                keymap.of([...historyKeymap, ...defaultKeymap]),
                markdown({ base: markdownLanguage }),
                drawSelection(),
                EditorView.lineWrapping,
                EditorView.contentAttributes.of({ spellcheck: 'false' }),
                reviewCanvasTheme,
                livePlugin,
                livePreviewPlugin,
                domEvents
            ]
        });

        this.view = new EditorView({ state, parent: container });
        return this;
    }

    getBaseDoc() {
        return this.view ? restoreLineEndings(this.view.state.field(baseDocField), this.useCRLF) : '';
    }

    getCurrentDoc() {
        return this.view ? restoreLineEndings(this.view.state.doc.toString(), this.useCRLF) : '';
    }

    getItems() {
        if (!this.view) return [];
        return this._toExternalItems(this.view.state.field(baseDocField), this.view.state.doc.toString(), this.items).items;
    }

    isComposing() {
        return Boolean(this.view?.composing);
    }

    canUndo() {
        return this.view ? undoDepth(this.view.state) > 0 : false;
    }

    canRedo() {
        return this.view ? redoDepth(this.view.state) > 0 : false;
    }

    undo() {
        if (!this.view) return false;
        return undo(this.view);
    }

    redo() {
        if (!this.view) return false;
        return redo(this.view);
    }

    setPreviewClean(clean) {
        if (!this.view) return;
        this.view.dispatch({ effects: setPreviewCleanEffect.of(Boolean(clean)) });
    }

    isPreviewClean() {
        return this.view ? this.view.state.field(previewCleanField) : false;
    }

    setActiveMark(id) {
        if (!this.view) return;
        this.view.dispatch({ effects: setActiveMarkEffect.of(id || null) });
    }

    scrollToLine(lineNumber) {
        if (!this.view) return;
        const clamped = Math.max(1, Math.min(this.view.state.doc.lines, Number(lineNumber) || 1));
        const line = this.view.state.doc.line(clamped);
        this.view.dispatch({
            selection: { anchor: line.from },
            effects: EditorView.scrollIntoView(line.from, { y: 'start', yMargin: 48 })
        });
        this.view.focus();
    }

    scrollToRevision(id) {
        if (!this.view) return null;
        const item = this.items.find(x => x.id === id);
        if (!item) return null;
        const pos = Math.max(0, Math.min(this.view.state.doc.length, item.curStart));
        this.view.dispatch({
            effects: [
                setActiveMarkEffect.of(id),
                EditorView.scrollIntoView(pos, { y: 'center' })
            ]
        });
        return this.view.dom.querySelector(`[data-rv-id="${CSS.escape(id)}"]`);
    }

    // Apply single or bulk Accept / Reject as ONE atomic, Cmd+Z undoable CM6 transaction!
    applyDecision(ids, action) {
        if (!this.view) return null;
        const diffApi = getReviewDiff();
        const prevBase = this.view.state.field(baseDocField);
        const prevCur = this.view.state.doc.toString();
        const res = diffApi.applyDecision(prevBase, prevCur, this.items, ids, action);

        const effects = [];
        if (res.base !== prevBase) {
            effects.push(setBaseDocEffect.of({ prevBase, nextBase: res.base }));
        }

        const spec = {
            annotations: isolateHistory.of('full'),
            effects
        };
        if (res.current !== prevCur) {
            const hydrated = diffApi.hydrateCurrentOffsets(prevBase, this.items);
            const selected = new Set(typeof ids === 'string' ? [ids] : ids);
            const changes = [];
            for (const it of hydrated) {
                if (selected.has(it.id)) {
                    changes.push({ from: it.curStart, to: it.curEnd, insert: it.before });
                }
            }
            if (changes.length) spec.changes = changes;
        }

        if (!spec.changes && !spec.effects.length) {
            return this._toExternalItems(prevBase, prevCur, this.items);
        }
        this.view.dispatch(spec);
        return this._toExternalItems(this.view.state.field(baseDocField), this.view.state.doc.toString(), this.items);
    }

    // Non-undoable hard sync (e.g. external file reload)
    reset(baseDoc, currentDoc, items = []) {
        if (!this.view) return;
        this.useCRLF = baseDoc.includes('\r\n');
        const baseLF = toLF(baseDoc);
        const currentLF = toLF(currentDoc);
        const diffApi = getReviewDiff();
        const internalItems = this._toInternalItems(baseDoc, items);
        this.items = internalItems.length
            ? diffApi.hydrateCurrentOffsets(baseLF, internalItems)
            : diffApi.compute(baseLF, currentLF, []);
        this.view.dispatch({
            changes: { from: 0, to: this.view.state.doc.length, insert: currentLF },
            effects: resetStateEffect.of({ baseDoc: baseLF }),
            annotations: Transaction.addToHistory.of(false)
        });
    }

    focus() {
        this.view?.focus();
    }

    getScrollPercentage() {
        const scroller = this.view?.scrollDOM;
        if (!scroller) return 0;
        const max = scroller.scrollHeight - scroller.clientHeight;
        return max > 0 ? Math.max(0, Math.min(1, scroller.scrollTop / max)) : 0;
    }

    setScrollPercentage(ratio) {
        const scroller = this.view?.scrollDOM;
        if (!scroller) return;
        const max = scroller.scrollHeight - scroller.clientHeight;
        scroller.scrollTop = max > 0 ? max * Math.max(0, Math.min(1, Number(ratio) || 0)) : 0;
    }

    destroy() {
        if (this.container) {
            if (this._boundDown) this.container.removeEventListener('mousedown', this._boundDown, true);
            if (this._boundClick) this.container.removeEventListener('click', this._boundClick);
            if (this._boundOver) this.container.removeEventListener('mouseover', this._boundOver);
            if (this._boundOut) this.container.removeEventListener('mouseout', this._boundOut);
        }
        if (this._boundUp) {
            window.removeEventListener('mouseup', this._boundUp, true);
            window.removeEventListener('blur', this._boundUp);
        }
        this.isPointerDragging = false;
        this._downXY = null;
        this._downOnDel = null;
        this.onProtectedDelete = null;
        this._boundDown = this._boundUp = this._boundClick = this._boundOver = this._boundOut = null;
        if (this.view) {
            this.view.destroy();
            this.view = null;
        }
        this.container = null;
        this.items = [];
    }
}

window.MditorReviewEditor = MditorReviewEditor;
export { MditorReviewEditor };
