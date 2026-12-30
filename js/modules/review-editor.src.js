/**
 * CodeMirror 6 live preview + tracked changes for mditor (v4.5.0)
 *
 * Gives reading mode a Typora-clean WYSIWYG canvas backed by CodeMirror 6's
 * industrial-strength IME, multi-line selection, continuous deletion, and unified
 * Cmd+Z / Cmd+Shift+Z history (covering both text edits AND accept/reject decisions).
 */
import { EditorSelection, EditorState, StateEffect, StateField, RangeSetBuilder, Prec, findClusterBreak } from '@codemirror/state';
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
const setReviewEffect = StateEffect.define();      // { prev, next } exact raw review snapshots
const setBreaksEffect = StateEffect.define();      // newline styles restored by undo/redo
const setPreviewCleanEffect = StateEffect.define(); // boolean
const setActiveMarkEffect = StateEffect.define();   // string | null
const setDelSideEffect = StateEffect.define();      // { pos: number, side: -1 | 1, protectedDel?: boolean } | null
const finishCompositionEffect = StateEffect.define();

function duringComposition(update) {
    return update.view.compositionStarted || update.view.composing ||
        update.transactions.some(tr => tr.isUserEvent('input.type.compose'));
}

const previewCleanField = StateField.define({
    create: () => false,
    update(value, tr) {
        for (const e of tr.effects) {
            if (e.is(setPreviewCleanEffect)) value = Boolean(e.value);
        }
        return value;
    }
});

const activeMarkField = StateField.define({
    create: () => null,
    update(value, tr) {
        for (const e of tr.effects) {
            if (e.is(setActiveMarkEffect)) value = e.value || null;
            else if (e.is(setReviewEffect)) value = null;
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
            } else if (e.is(setReviewEffect)) {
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

// CM counts every line break as one UTF-16 unit. Keep exact external endings
// separately: one code per break, shared unchanged by edits within a line.
const endings = { n: '\n', b: '\r\n', r: '\r' };
const breakCode = eol => eol === '\r\n' ? 'b' : eol === '\r' ? 'r' : 'n';
const toLF = str => str.replace(/\r\n?/g, '\n');

function lineBreaks(base, current) {
    const preferred = breakCode((base.match(/\r\n?|\n/) || current.match(/\r\n?|\n/) || [])[0]);
    // Pure LF files need no companion string, even on multiline paste.
    const codes = preferred === 'n' && !current.includes('\r') ? null :
        (current.match(/\r\n?|\n/g) || []).map(breakCode).join('');
    return { preferred, codes };
}

const breaksField = StateField.define({
    create: () => lineBreaks('', ''),
    update(value, tr) {
        // Joined history events put the earliest inverted effect last.
        for (let i = tr.effects.length - 1; i >= 0; i--) {
            const e = tr.effects[i];
            if (e.is(setReviewEffect)) return e.value.next.breaks;
            if (e.is(setBreaksEffect)) return e.value;
        }
        if (!tr.docChanged || value.codes == null) return value;
        const { codes, preferred } = value;
        let out = '', start = 0;
        tr.changes.iterChanges((from, to, _newFrom, _newTo, insert) => {
            const first = tr.startState.doc.lineAt(from).number - 1;
            const last = tr.startState.doc.lineAt(to).number - 1;
            const count = insert.lines - 1;
            if (last - first === count) return;
            // Reuse the replaced lines' endings in order (including whole-file
            // comparison); new lines borrow the local style, not the input's.
            out += codes.slice(start, first + Math.min(count, last - first));
            if (count > last - first) out += (codes[first] || codes[first - 1] || preferred).repeat(count - (last - first));
            start = last;
        });
        const next = out + codes.slice(start);
        return next === codes ? value : { preferred, codes: next };
    }
});

function rawText(state) {
    const { codes } = state.field(breaksField);
    if (!codes) return state.doc.toString();
    if (!codes.includes('n') && !codes.includes('r')) return state.doc.sliceString(0, state.doc.length, '\r\n');
    let i = 0;
    return state.doc.toString().replace(/\n/g, (_, pos, text) => {
        const code = codes[i++];
        // Deleting x from "\rx\n" must keep two line breaks, not fuse them
        // into one CRLF and invalidate every subsequent source coordinate.
        return code === 'n' && codes[i - 2] === 'r' && text[pos - 1] === '\n' ? '\r\n' : endings[code];
    });
}

// Invert review decisions even when the visible CM document didn't change.
// Ordinary typing must not retain a full document for each history entry.
const reviewHistoryInverter = invertedEffects.of(tr => {
    for (const e of tr.effects) {
        if (e.is(setReviewEffect)) return [setReviewEffect.of({ prev: e.value.next, next: e.value.prev })];
    }
    const before = tr.startState.field(breaksField);
    return tr.docChanged && before !== tr.state.field(breaksField) ? [setBreaksEffect.of(before)] : [];
});

// Only CRLF needs an offset adjustment. Index each document once, then use
// lower bounds instead of rescanning the prefix for every revision boundary.
function indexOffsets(raw) {
    const pairs = [];
    for (let i = raw.indexOf('\r\n'); i !== -1; i = raw.indexOf('\r\n', i + 2)) pairs.push(i);
    function count(pos, projected) {
        let lo = 0, hi = pairs.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (pairs[mid] - (projected ? mid : 0) < pos) lo = mid + 1;
            else hi = mid;
        }
        return lo;
    }
    return {
        raw,
        internal: pos => pos - count(pos, false),
        external: pos => pos + count(pos, true)
    };
}

function reviewSnapshot(base, current, items) {
    return { base: indexOffsets(base), current: indexOffsets(current), items, breaks: lineBreaks(base, current) };
}

// Older on-disk revisions may have an endpoint between CR and LF. Like the
// offset map, assign the single visible LF to the fragment containing the LF.
function projectFragment(raw, end, fragment) {
    if (fragment.endsWith('\r') && raw[end] === '\n') fragment = fragment.slice(0, -1);
    return toLF(fragment);
}

function internalItems({ base, current, items }) {
    if (!base.raw.includes('\r') && !current.raw.includes('\r')) return items;
    return items.map(it => ({ ...it,
        start: base.internal(it.start), end: base.internal(it.end),
        curStart: current.internal(it.curStart), curEnd: current.internal(it.curEnd),
        before: projectFragment(base.raw, it.end, it.before),
        after: projectFragment(current.raw, it.curEnd, it.after)
    }));
}

function editSnapshot(prev, state, changes) {
    const current = rawText(state);
    let change;
    changes?.iterChangedRanges((from, to) => {
        change = { from: change?.from ?? prev.current.external(from), to: prev.current.external(to) };
    });
    const items = getReviewDiff().compute(prev.base.raw, current, prev.items, { change });
    return { base: prev.base, current: indexOffsets(current), items, breaks: state.field(breaksField) };
}

function replacementChanges(state, from, to, before, insert) {
    const { codes } = state.field(breaksField);
    // For mixed-ending comparisons, do not shift the endings of every untouched
    // line when a whole paragraph was added at the start of the other draft.
    if (codes && before.includes('\n') && insert.includes('\n') && /[^n]/.test(codes) && /[^b]/.test(codes)) {
        return getReviewDiff().compute(before, insert).map(it => ({
            from: from + it.start, to: from + it.end, insert: it.after
        }));
    }
    return { from, to, insert };
}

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

// Items are hydrated in source order and do not overlap. Touching an edge
// doesn't modify the delimiter: deleting the last glyph of a bold word, for
// example, must not make its trailing '**' suddenly appear under the pointer.
function firstItemAt(items, pos) {
    let lo = 0, hi = items.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (items[mid].curEnd < pos) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

function itemsTouchRange(items, from, to) {
    for (let i = firstItemAt(items, from); i < items.length && items[i].curStart < to; i++) {
        if (items[i].curEnd > from) return true;
    }
    return false;
}

const wordSegmenter = typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('zh-Hans', { granularity: 'word' }) : null;
// ICU often segments 模块 as 模 + 块. Join common technical compounds only,
// never an arbitrary preceding verb, conjunction or the whole Chinese clause.
const technicalTerm = /权利要求书?|说明书|实施例|处理器|存储器|(?:接收|发送|发射|传输|收发|通信|控制|处理|检测|识别|获取|采集|编码|解码|显示|存储|计算|输入|输出|电源|驱动|转换|判断|连接|定位|监测|反馈|调节|解调|调制)(?:模块|单元|电路|装置)|模块|单元/g;

function wordAt(state, hit, atoms = Decoration.none) {
    const line = state.doc.lineAt(hit.pos);
    if (!line.length) return EditorSelection.cursor(hit.pos);
    // assoc=-1 means the right half of the glyph just BEFORE the caret.
    let index = Math.min(line.to - 1, Math.max(line.from, hit.pos - (hit.assoc < 0 ? 1 : 0)));
    let start = Math.max(line.from, index - 128), end = Math.min(line.to, index + 129);
    atoms.between(start, end, (from, to, deco) => {
        if (from <= index && index < to) index = deco.spec.edge < 0 ? from - 1 : to;
        if (to <= index) start = Math.max(start, to);
        if (from > index) end = Math.min(end, from);
    });
    if (index < start || index >= end) return EditorSelection.cursor(hit.pos);
    const text = state.sliceDoc(start, end), offset = index - start;
    technicalTerm.lastIndex = 0;
    for (let m; (m = technicalTerm.exec(text)) && m.index <= offset;) {
        if (offset < m.index + m[0].length) return EditorSelection.range(start + m.index, start + m.index + m[0].length);
    }
    const part = wordSegmenter?.segment(text).containing(offset);
    if (part) return EditorSelection.range(start + part.index, start + part.index + part.segment.length);
    // Older engines: keep Latin identifiers and grapheme clusters intact, but
    // don't revert to CodeMirror's unbounded CJK character-category selection.
    let from = 0, to = 0;
    while (to <= offset) { from = to; to = findClusterBreak(text, to); }
    if (/^[\w]+$/.test(text.slice(from, to))) {
        while (from > 0 && /\w/.test(text[from - 1])) from--;
        while (to < text.length && /\w/.test(text[to])) to++;
    }
    return EditorSelection.range(start + from, start + to);
}

// CM owns mouse capture, auto-scroll, shift-click, drag-and-drop, and triple
// click. Specialize only the double-click unit and direct hits on deleted ink.
function mouseSelection(view, event, atoms, items) {
    if (event.button !== 0 || view.compositionStarted) return null;
    const deleted = event.target?.closest?.('.cm-rv-del');
    const word = event.detail === 2 && !deleted;
    if (!word && !deleted) return null;
    const rangeAt = e => {
        const hit = view.posAndSideAtCoords({ x: e.clientX, y: e.clientY }, false);
        return word ? wordAt(view.state, hit, atoms) : EditorSelection.cursor(hit.pos, hit.assoc);
    };
    const item = deleted && items.find(it => it.id === deleted.dataset.rvId);
    let first = item ? EditorSelection.cursor(item.curStart) : rangeAt(event);
    let selection = view.state.selection;
    return {
        update(update) {
            if (update.docChanged) {
                first = first.map(update.changes);
                selection = selection.map(update.changes);
                atoms = atoms.map(update.changes);
            }
        },
        get(e, extend, multiple) {
            const cur = e === event || (deleted && deleted.contains(e.target)) ? first : rangeAt(e);
            if (extend) return selection.replaceRange(selection.main.extend(cur.from, cur.to));
            const range = cur.from < first.from ? EditorSelection.range(first.to, cur.from) :
                EditorSelection.range(first.from, cur.to);
            return multiple ? selection.addRange(range) : EditorSelection.create([range]);
        }
    };
}

// Two offsets can describe one visual boundary: "甲|**乙**" and "甲**|乙**".
// A left/right step should consume one visible grapheme, not spend a key on
// the invisible delimiter. Never skip actual bullets or a deletion widget.
function skipSyntax(atoms, pos, dir, findDel, inwardOnly = false) {
    for (;;) {
        let target = pos;
        atoms.between(pos, pos, (from, to, value) => {
            if (value.spec.widget || (inwardOnly && value.spec.edge !== dir)) return;
            if (dir === 1 && from <= pos && pos < to) target = to;
            if (dir === -1 && to >= pos && pos > from) target = from;
        });
        if (target === pos || findDel(target)) return target;
        pos = target;
    }
}

function moveAcrossSyntax(view, atoms, dir, findDel, extend) {
    const { main } = view.state.selection;
    if (!main.empty && !extend) return false;
    const start = skipSyntax(atoms, main.head, dir, findDel);
    const step = start !== main.head && findDel(start) ? EditorSelection.cursor(start) :
        view.moveByChar(start === main.head ? main : EditorSelection.cursor(start), dir > 0);
    const end = findDel(step.head) || extend ? step.head : skipSyntax(atoms, step.head, dir, findDel, true);
    if (start === main.head && end === step.head && !extend) return false;
    const selection = extend ? EditorSelection.range(main.anchor, end) : EditorSelection.cursor(end, -dir);
    view.dispatch({ selection, scrollIntoView: true, userEvent: 'select' });
    return true;
}

// At an invisible delimiter, native atomic deletion would remove just one
// half of a Markdown pair. Delete the adjacent visible grapheme instead.
function deleteAcrossSyntax(view, atoms, dir, findDel) {
    const pos = view.state.selection.main.head;
    const next = skipSyntax(atoms, pos, dir, findDel);
    if (next === pos) return false;
    if (findDel(next)) {
        view.dispatch({ selection: { anchor: next }, effects: setDelSideEffect.of({ pos: next, side: -dir }) });
        return true;
    }
    const line = view.state.doc.lineAt(next);
    let target = line.from + findClusterBreak(line.text, next - line.from, dir > 0);
    if (target === next) target += dir;
    if (target < 0 || target > view.state.doc.length) return true;
    const from = Math.min(next, target), to = Math.max(next, target);
    view.dispatch({ changes: { from, to }, selection: { anchor: from },
        scrollIntoView: true, userEvent: dir < 0 ? 'delete.backward' : 'delete.forward' });
    return true;
}

// Render only the visible neighborhood, not all the lines of a 100k-character
// quote/fence that happens to intersect the viewport. Replacements are also
// exposed as atoms; marks and whole paragraphs must never become atomic.
function buildLivePreviewDecos(view, items) {
    const state = view.state;
    const decos = [];
    const { from: vpFrom, to: vpTo } = view.viewport;
    const tree = syntaxTree(state);
    const start = Math.max(0, vpFrom - 500), end = Math.min(state.doc.length, vpTo + 500);
    const syntax = (from, to, edge, widget) => {
        if (to <= from) return;
        // ViewPlugin replacements must never span a line break.
        const replace = to <= state.doc.lineAt(from).to && !itemsTouchRange(items, from, to);
        decos.push({ from, to, replace, deco: replace ? Decoration.replace({ edge, widget }) :
            Decoration.mark({ class: 'cm-lp-syntax' }) });
    };

    tree.iterate({
        from: start, to: end,
        enter(node) {
            const { name, from, to } = node;
            if (from > to) return;

            if (name.startsWith('ATXHeading')) {
                const level = Number(name.slice('ATXHeading'.length));
                if (level >= 1 && level <= 6) {
                    const line = state.doc.lineAt(from);
                    decos.push({ from: line.from, to: line.from, deco: Decoration.line({ class: `cm-lp-h cm-lp-h${level}` }) });
                }
            } else if (name === 'HeaderMark' || name === 'QuoteMark') {
                const line = state.doc.lineAt(from);
                let markTo = to;
                if (markTo < line.to && state.doc.sliceString(markTo, markTo + 1) === ' ') markTo++;
                if (from === line.from && markTo === line.to) return;
                syntax(from, markTo, name === 'HeaderMark' && to === line.to ? -1 : 1);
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
                if (parent && parent.name !== 'FencedCode') syntax(from, to, from === parent.from ? 1 : -1);
            } else if (name === 'Blockquote' || name === 'FencedCode') {
                const startLine = state.doc.lineAt(Math.max(start, from)).number;
                const endLine = state.doc.lineAt(Math.min(end, Math.max(from, to - 1))).number;
                const deco = Decoration.line({ class: name === 'Blockquote' ? 'cm-lp-quote' : 'cm-lp-codeblock' });
                for (let ln = startLine; ln <= endLine; ln++) {
                    const line = state.doc.line(ln);
                    decos.push({ from: line.from, to: line.from, deco });
                }
            } else if (name === 'ListMark') {
                const line = state.doc.lineAt(from);
                const raw = state.doc.sliceString(from, to);
                let markTo = to;
                if (markTo < line.to && state.doc.sliceString(markTo, markTo + 1) === ' ') markTo++;
                decos.push({ from: line.from, to: line.from, deco: Decoration.line({ class: 'cm-lp-list' }) });
                if (raw === '-' || raw === '*' || raw === '+') {
                    syntax(from, markTo, 1, new BulletMarkWidget());
                } else {
                    decos.push({ from, to: markTo, deco: Decoration.mark({ class: 'cm-lp-list-mark' }) });
                }
            } else if (name === 'HorizontalRule') {
                const line = state.doc.lineAt(from);
                if (!itemsTouchRange(items, from, to)) {
                    decos.push({ from: line.from, to: line.from, deco: Decoration.line({ class: 'cm-lp-hr-line' }) });
                    decos.push({ from, to, deco: Decoration.mark({ class: 'cm-lp-hr-hidden' }) });
                } else {
                    decos.push({ from, to, deco: Decoration.mark({ class: 'cm-lp-syntax' }) });
                }
            } else if (name === 'Link') {
                const marks = node.node.getChildren('LinkMark');
                const split = marks[1]?.from;
                if (split > from + 1 && state.sliceDoc(split, split + 2) === '](' && state.sliceDoc(to - 1, to) === ')') {
                    decos.push({ from: from + 1, to: split, deco: Decoration.mark({ class: 'cm-lp-link' }) });
                    syntax(from, from + 1, 1);
                    syntax(split, to, -1);
                }
            } else if (name === 'HTMLTag') {
                decos.push({ from, to, deco: Decoration.mark({ class: 'cm-lp-syntax' }) });
            }
        }
    });

    // Sort strictly in CM6 RangeSetBuilder order: from, then startSide (line decos first), then to.
    decos.sort((a, b) => a.from - b.from || (a.deco.startSide - b.deco.startSide) || (a.to - b.to));
    const builder = new RangeSetBuilder();
    const atoms = new RangeSetBuilder();
    let lastReplaceTo = -1;
    for (const d of decos) {
        if (d.replace) {
            if (d.from < lastReplaceTo) continue;
            atoms.add(d.from, d.to, d.deco);
            lastReplaceTo = d.to;
        }
        builder.add(d.from, d.to, d.deco);
    }
    return { decorations: builder.finish(), atoms: atoms.finish() };
}

function buildReviewDecos(view, items) {
    const { state, viewport } = view;
    const previewClean = state.field(previewCleanField);
    if (previewClean || !items.length) return Decoration.none;
    const activeId = state.field(activeMarkField), delSide = state.field(delSideField);
    const decos = [];
    for (let i = firstItemAt(items, viewport.from - 500); i < items.length; i++) {
        const it = items[i];
        if (it.curStart > viewport.to + 500) break;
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

// Only animate explicit jumps to a measured line. CM must handle distant
// virtualized destinations, typing and keyboard auto-scroll synchronously.
const smoothNavigation = EditorView.scrollHandler.of((view, range, options) => {
    if (!['center', 'start'].includes(options.y) || view.compositionStarted ||
        view.win.matchMedia('(prefers-reduced-motion: reduce)').matches) return false;
    const { scrollDOM } = view;
    if (!scrollDOM.clientHeight || range.head < view.viewport.from || range.head > view.viewport.to) return false;
    const line = view.lineBlockAt(range.head);
    const target = line.top + view.documentTop - scrollDOM.getBoundingClientRect().top -
        (options.y === 'start' ? options.yMargin : (scrollDOM.clientHeight - line.height) / 2);
    if (Math.abs(target) > scrollDOM.clientHeight * 2 || line.height > scrollDOM.clientHeight) return false;
    scrollDOM.scrollBy({ top: target, behavior: 'smooth' });
    return true;
});

// Typography lives in review-canvas.css; keep only CM-specific layer settings here.
const reviewCanvasTheme = EditorView.theme({
    '&': {
        height: '100%',
        backgroundColor: 'transparent'
    },
    '&.cm-focused': {
        outline: 'none'
    },
    '.cm-scroller': {
        overflow: 'auto'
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

class MditorReviewEditor {
    static parseMarkdown(text) {
        return markdownLanguage.parser.parse(text);
    }

    constructor() {
        this.view = null;
        this.container = null;
        this.items = [];       // LF-offset items matching CodeMirror's internal doc positions
        this.onStateChange = null;
        this.onMarkClick = null;
        this.onMarkHover = null;
        this.onMarkLeave = null;
        this._snapshot = null;
    }

    _setSnapshot(snapshot) {
        this._snapshot = snapshot;
        this.items = internalItems(snapshot);
    }

    _external() {
        const { base, current, items } = this._snapshot;
        return { base: base.raw, current: current.raw, items };
    }

    _createState(base, current, items, extensions = []) {
        const diff = getReviewDiff();
        const hydrated = items.length ? diff.hydrateCurrentOffsets(base, items) : diff.compute(base, current, []);
        this._setSnapshot(reviewSnapshot(base, current, hydrated));
        return EditorState.create({
            doc: toLF(current),
            extensions: [
                breaksField.init(() => this._snapshot.breaks), previewCleanField, activeMarkField, delSideField,
                history({ minDepth: 200, newGroupDelay: 350 }), reviewHistoryInverter,
                markdown({ base: markdownLanguage }), extensions
            ]
        });
    }

    _updateSnapshot(update, afterComposition) {
        const prev = this._snapshot;
        const review = update.transactions.flatMap(tr => tr.effects).find(e => e.is(setReviewEffect));
        if (!review && !update.docChanged && !afterComposition) return false;
        const next = review ? review.value.next : editSnapshot(prev, update.state, afterComposition ? null : update.changes);
        if (!review && prev.current.raw === next.current.raw) return false;
        this._setSnapshot(next);
        this.onStateChange?.({
            ...this._external(), composing: false,
            isHistory: update.transactions.some(tr => tr.isUserEvent('undo') || tr.isUserEvent('redo')),
            baseChanged: prev.base.raw !== next.base.raw
        });
        return true;
    }

    init(container, baseDoc, currentDoc, initialItems = [], callbacks = {}) {
        this.destroy();
        this.container = container;
        this.onStateChange = callbacks.onStateChange || null;
        this.onMarkClick = callbacks.onMarkClick || null;
        this.onMarkHover = callbacks.onMarkHover || null;
        this.onMarkLeave = callbacks.onMarkLeave || null;
        this.onProtectedDelete = callbacks.onProtectedDelete || null;
        const self = this;

        const findDelAt = pos => {
            if (self.isPreviewClean()) return null;
            for (let i = firstItemAt(self.items, pos); i < self.items.length && self.items[i].curStart <= pos; i++) {
                const it = self.items[i];
                if (it.before && it.curStart === pos) return it;
            }
            return null;
        };
        const atomsFor = view => view.plugin(livePreviewPlugin)?.atoms || Decoration.none;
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
            if (view.compositionStarted) return false;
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
                const ok = deleteAcrossSyntax(view, atomsFor(view), -1, findDelAt) || baseCmd(view);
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
            if (view.compositionStarted) return false;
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
                const ok = deleteAcrossSyntax(view, atomsFor(view), 1, findDelAt) || baseCmd(view);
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
            if (view.compositionStarted) return false;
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
            const ok = moveAcrossSyntax(view, atomsFor(view), -1, findDelAt, false) || cursorCharLeft(view);
            if (!ok) return false;
            const newPos = view.state.selection.main.head;
            if (newPos !== pos && findDelAt(newPos)) {
                view.dispatch({ effects: setDelSideEffect.of({ pos: newPos, side: -1, protectedDel: false }) });
            }
            return true;
        };

        const handleArrowRight = view => {
            if (view.compositionStarted) return false;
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
            const ok = moveAcrossSyntax(view, atomsFor(view), 1, findDelAt, false) || cursorCharRight(view);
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
            { key: 'ArrowLeft', run: handleArrowLeft, shift: view => !view.compositionStarted && moveAcrossSyntax(view, atomsFor(view), -1, findDelAt, true) },
            { key: 'ArrowRight', run: handleArrowRight, shift: view => !view.compositionStarted && moveAcrossSyntax(view, atomsFor(view), 1, findDelAt, true) }
        ]));

        const livePlugin = ViewPlugin.fromClass(class {
            constructor(view) {
                this.reviewDecos = buildReviewDecos(view, self.items);
            }

            update(update) {
                // Even the first key can arrive before view.composing turns true.
                // Do not replace the composition DOM or publish its intermediate text.
                if (duringComposition(update)) {
                    if (update.docChanged) this.reviewDecos = this.reviewDecos.map(update.changes);
                    self._pendingComposition = true;
                    return;
                }
                const finish = self._pendingComposition && (update.docChanged || update.transactions.some(tr =>
                    tr.effects.some(e => e.is(finishCompositionEffect))));
                if (finish) self._pendingComposition = false;
                const changed = self._updateSnapshot(update, finish);
                if (changed || finish || update.viewportChanged || update.startState.field(delSideField) !== update.state.field(delSideField) ||
                    update.startState.field(previewCleanField) !== update.state.field(previewCleanField) ||
                    update.startState.field(activeMarkField) !== update.state.field(activeMarkField)) {
                    this.reviewDecos = buildReviewDecos(update.view, self.items);
                }
            }
        }, {
            decorations: v => v.reviewDecos
        });

        const livePreviewPlugin = ViewPlugin.fromClass(class {
            constructor(view) {
                this.build(view);
            }
            build(view) {
                const items = view.state.field(previewCleanField) ? [] : self.items;
                Object.assign(this, buildLivePreviewDecos(view, items));
            }
            update(update) {
                if (duringComposition(update)) {
                    if (update.docChanged) {
                        this.decorations = this.decorations.map(update.changes);
                        this.atoms = this.atoms.map(update.changes);
                    }
                    return;
                }
                // Never relayout while the caret or a drag selection moves.
                if (update.docChanged || update.viewportChanged || syntaxTree(update.startState) !== syntaxTree(update.state) ||
                    update.transactions.some(tr => tr.effects.some(e => e.is(setReviewEffect) || e.is(finishCompositionEffect) || e.is(setPreviewCleanEffect))))
                    this.build(update.view);
            }
        }, {
            decorations: v => v.decorations,
            provide: plugin => EditorView.atomicRanges.of(view => view.plugin(plugin)?.atoms || Decoration.none)
        });

        const domEvents = EditorView.domEventHandlers({
            compositionend(_event, view) {
                // Let CM flush the final DOM mutation before rebuilding widgets once.
                self._pendingComposition = true;
                requestAnimationFrame(() => {
                    if (self.view !== view || view.compositionStarted || !self._pendingComposition) return;
                    view.dispatch({ effects: [finishCompositionEffect.of(null), setDelSideEffect.of(null)] });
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

            if (self.view && !self.isComposing() && self.view.state.selection.main.empty) {
                const effects = [];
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
                if (effects.length) self.view.dispatch({ effects });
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

        this._extensions = [
            reviewTrackKeymap, keymap.of([...historyKeymap, ...defaultKeymap]),
            EditorView.mouseSelectionStyle.of((view, event) => mouseSelection(view, event, atomsFor(view), self.items)),
            drawSelection(), EditorView.lineWrapping,
            EditorView.contentAttributes.of({ spellcheck: 'false' }),
            reviewCanvasTheme, livePlugin, livePreviewPlugin, domEvents, smoothNavigation
        ];
        const state = this._createState(baseDoc, currentDoc, initialItems, this._extensions);
        this.view = new EditorView({ state, parent: container });
        return this;
    }

    getBaseDoc() {
        return this._snapshot?.base.raw ?? '';
    }

    getCurrentDoc() {
        return this._snapshot?.current.raw ?? '';
    }

    getItems() {
        return this._snapshot?.items ?? [];
    }

    toExternalOffset(pos) {
        return this._snapshot?.current.external(pos) ?? pos;
    }

    toInternalOffset(pos) {
        return this._snapshot?.current.internal(pos) ?? pos;
    }

    getSelection() {
        if (!this.view) return null;
        const { state } = this.view;
        const { from, to, head, anchor } = state.selection.main;
        const side = state.field(delSideField);
        return { from, to, head, anchor, text: state.sliceDoc(from, to),
            protectedDel: Boolean(from === to && side?.pos === head && side.protectedDel && !this.isPreviewClean()) };
    }

    // INTERNAL UTF-16 positions in CM's LF-normalized source, never raw file or DOM offsets.
    replaceRange(from, to, insert) {
        if (!this.view || this.isComposing() || typeof insert !== 'string') return false;
        const { state } = this.view;
        if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from || to > state.doc.length) return false;
        const before = state.sliceDoc(from, to), text = toLF(insert);
        if (before === text) return false;
        // Prepare the projection before dispatch so undo restores IDs, authors
        // and reasons even if this replacement removes all pending revisions.
        const changes = replacementChanges(state, from, to, before, text);
        const prepared = state.update({ changes });
        const next = editSnapshot(this._snapshot, prepared.state, prepared.changes);
        this.view.dispatch({
            changes: prepared.changes, selection: { anchor: from + text.length },
            effects: setReviewEffect.of({ prev: this._snapshot, next }),
            annotations: isolateHistory.of('full'), userEvent: 'input.replace', scrollIntoView: true
        });
        return true;
    }

    isComposing() {
        return Boolean(this.view?.compositionStarted || this.view?.composing || this._pendingComposition);
    }

    canUndo() {
        return this.view ? undoDepth(this.view.state) > 0 : false;
    }

    canRedo() {
        return this.view ? redoDepth(this.view.state) > 0 : false;
    }

    undo() {
        if (!this.view || this.isComposing()) return false;
        return undo(this.view);
    }

    redo() {
        if (!this.view || this.isComposing()) return false;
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

    _restoreReview(next, changes) {
        this.view.dispatch({
            changes,
            effects: setReviewEffect.of({ prev: this._snapshot, next }),
            annotations: isolateHistory.of('full')
        });
    }

    restoreSnapshot(baseRaw, items = []) {
        if (!this.view || this.isComposing() || typeof baseRaw !== 'string' || !Array.isArray(items)) return false;
        const diff = getReviewDiff();
        const hydrated = diff.hydrateCurrentOffsets(baseRaw, items);
        const current = diff.applyToBase(baseRaw, hydrated);
        const prev = this.getItems();
        const sameItems = hydrated.length === prev.length && hydrated.every((it, i) => {
            const old = prev[i];
            return Object.keys(it).length === Object.keys(old).length && Object.keys(it).every(key => it[key] === old[key]);
        });
        if (baseRaw === this.getBaseDoc() && sameItems && current === this.getCurrentDoc()) return false;
        const text = toLF(current);
        const changes = text === this.view.state.sliceDoc() ? undefined : { from: 0, to: this.view.state.doc.length, insert: text };
        this._restoreReview(reviewSnapshot(baseRaw, current, hydrated), changes);
        return true;
    }

    // Keep remaining revisions' IDs and metadata exactly as decided, rather
    // than re-diffing against the previous, now obsolete base.
    applyDecision(ids, action) {
        if (!this.view || this.isComposing()) return null;
        const { base, current, items } = this._external();
        const selected = new Set(typeof ids === 'string' ? [ids] : ids);
        if (!items.some(it => selected.has(it.id))) return this._external();
        const res = getReviewDiff().applyDecision(base, current, items, [...selected], action);
        const changes = action === 'reject' ? this.items.filter(it => selected.has(it.id))
            .map(it => ({ from: it.curStart, to: it.curEnd, insert: it.before })) : undefined;
        this._restoreReview(reviewSnapshot(res.base, res.current, res.items), changes);
        return this._external();
    }

    // Non-undoable hard sync (e.g. external file reload)
    reset(baseDoc, currentDoc, items = []) {
        if (!this.view) return;
        this._pendingComposition = false;
        // A non-history transaction alone leaves effect-only undo entries from
        // the previous document alive. Recreate state, not the editor host.
        this.view.setState(this._createState(baseDoc, currentDoc, items, this._extensions));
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
        this._snapshot = this._extensions = null;
        this._pendingComposition = false;
    }
}

if (typeof window !== 'undefined') window.MditorReviewEditor = MditorReviewEditor;
export { MditorReviewEditor, buildLivePreviewDecos, buildReviewDecos, wordAt, mouseSelection, moveAcrossSyntax, deleteAcrossSyntax };
