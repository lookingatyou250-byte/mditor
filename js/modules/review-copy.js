/* Clipboard projections for the review canvas and the read-only revision view. */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        const { markdownLanguage } = require('@codemirror/lang-markdown');
        module.exports = factory(root, text => markdownLanguage.parser.parse(text));
    } else {
        root.ReviewCopy = factory(root, text => root.MditorReviewEditor.parseMarkdown(text));
    }
})(globalThis, function (root, parseMarkdown) {
    'use strict';

    const escape = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const tag = (name, s) => s ? `<${name}>${escape(s)}</${name}>` : '';

    function decodeEntity(s) {
        const basic = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&nbsp;': '\u00a0' };
        if (basic[s]) return basic[s];
        if (/^&#(?:x[0-9a-f]+|\d+);$/i.test(s)) {
            const n = Number(s.slice(2, -1).replace(/^x/i, '0x'));
            if (n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff)) return String.fromCodePoint(n);
        }
        if (root.document && /^&[a-z][a-z0-9]*;$/i.test(s)) {
            const decoder = root.document.createElement('textarea');
            decoder.innerHTML = s; // A single named entity, never an HTML fragment.
            return decoder.value;
        }
        return s;
    }

    // Parse the *whole* current Markdown before clipping. A selection can start halfway
    // through **bold**, inside a URL, or in code that only looks like Markdown.
    function proseRanges(md, ranges) {
        const edits = [];
        const replace = (from, to, text = '') => edits.push({ from, to, text });
        // CM positions are already LF. Full-document copies may have mixed line endings.
        let cr = 0;
        const s = md.replace(/\r\n?/g, (raw, at) => {
            const pos = at - cr;
            replace(pos, pos + 1, raw);
            cr += raw.length - 1;
            return '\n';
        });
        const tree = parseMarkdown(s);
        const skipSpace = pos => /[ \t]/.test(s.charAt(pos)) ? pos + 1 : pos;
        const skipBreak = pos => s[pos] === '\n' ? pos + 1 : pos;
        const refs = new Set();
        // A standalone [label] is ordinary prose unless a matching definition exists.
        if (s.includes(']:')) tree.iterate({ enter(n) {
            if (n.name !== 'LinkReference') return;
            const label = n.node.getChild('LinkLabel');
            if (label) refs.add(s.slice(label.from, label.to).toLowerCase());
        } });

        tree.iterate({ enter(n) {
            const { name, from, to } = n;
            switch (name) {
            case 'HeaderMark':
                if (n.node.parent.name.startsWith('Setext')) replace(from, skipBreak(to));
                else if (from === n.node.parent.from) replace(from, skipSpace(to));
                else replace(from - 1, to);
                break;
            case 'ListMark':
                if (/\d/.test(s[from])) break; // Keep numbered claims and their punctuation.
                // fall through
            case 'QuoteMark': case 'TaskMarker':
                replace(from, skipSpace(to));
                break;
            case 'EmphasisMark': case 'StrikethroughMark': case 'Comment':
                replace(from, to);
                break;
            case 'LinkReference': case 'HorizontalRule': case 'CommentBlock':
                replace(from, skipBreak(to));
                return false;
            case 'CodeMark': {
                const parent = n.node.parent;
                if (parent.name !== 'FencedCode') replace(from, to);
                else if (from === parent.from) {
                    const eol = s.indexOf('\n', to);
                    replace(from, eol < 0 ? parent.to : eol + 1);
                } else replace(from > 0 && s[from - 1] === '\n' ? from - 1 : from, to);
                break;
            }
            case 'Link': case 'Image': {
                const [open, close, paren] = n.node.getChildren('LinkMark');
                if (!close) break;
                const ref = s.slice(close.to, to);
                const key = ref && ref !== '[]' ? ref : s.slice(open.to - 1, close.to);
                if (!paren && !refs.has(key.toLowerCase())) break;
                replace(open.from, open.to);
                replace(close.from, to);
                break;
            }
            case 'Autolink':
                replace(from, from + 1);
                replace(to - 1, to);
                break;
            case 'Escape': case 'HardBreak':
                if (s[from] === '\\') replace(from, from + 1);
                break;
            case 'Entity':
                replace(from, to, decodeEntity(s.slice(from, to)));
                break;
            case 'TableDelimiter': {
                const row = n.node.parent;
                if (row.name === 'Table') replace(from, skipBreak(to));
                else replace(from, to, from === row.from || to === row.to ? '' : '\t');
                break;
            }
            case 'HTMLTag':
                replace(from, to, /^<br\s*\/?>$/i.test(s.slice(from, to)) ? '\n' : '');
                break;
            case 'HTMLBlock': {
                const html = s.slice(from, to);
                if (/^<(script|style|iframe)\b/i.test(html)) replace(from, to);
                else for (const match of html.matchAll(/<\/?[a-z][^>]*>/gi)) {
                    const at = from + match.index;
                    replace(at, at + match[0].length, /^<br\b/i.test(match[0]) ? '\n' : '');
                }
                break;
            }
            case 'Paragraph': case 'TableCell': case 'Task':
                // mditor also renders ==highlight== and punctuation-adjacent CJK
                // bold. Restrict the delimiters to gaps *outside* Lezer tokens.
                extraMarks(n.node);
                break;
            default:
                if (name.startsWith('ATXHeading') || name.startsWith('SetextHeading')) extraMarks(n.node);
            }
        } });

        function extraMarks(node) {
            let start = node.from, bold = -1, highlight = -1;
            for (let child = node.firstChild; ; child = child.nextSibling) {
                const gap = s.slice(start, child ? child.from : node.to);
                for (const m of gap.matchAll(/\n|(?<!\*)\*\*(?!\*)|(?<!=)==(?!=)/g)) {
                    if (m[0] === '\n') { bold = highlight = -1; continue; }
                    const at = start + m.index, isBold = m[0] === '**';
                    const open = isBold ? bold : highlight;
                    let next = /\s/.test(s.charAt(at + 2)) ? -1 : at;
                    if (open >= 0 && at > open + 2 && !/\s/.test(s[at - 1])) {
                        replace(open, open + 2);
                        replace(at, at + 2);
                        next = -1;
                    }
                    if (isBold) bold = next;
                    else highlight = next;
                }
                if (!child) break;
                start = child.to;
            }
        }

        edits.sort((a, b) => a.from - b.from || b.to - a.to);
        return (ranges || [{ from: 0, to: s.length }]).map(({ from, to }) => {
            let out = '', pos = from;
            for (const e of edits) {
                if (e.from >= to) break;
                if (e.to <= pos) continue;
                out += s.slice(pos, Math.max(pos, e.from));
                if (e.from >= pos && e.to <= to) out += e.text;
                pos = e.to;
            }
            return out + s.slice(pos, to);
        }).join('\n');
    }

    const plainText = md => proseRanges(md);

    // Items and ranges must both use the current document's offsets. A deletion
    // is a zero-width widget; don't attach one just outside a partial selection.
    function markedRange(doc, items, from, to) {
        let out = '', pos = from;
        const whole = from === 0 && to === doc.length;
        for (const { curStart: a, curEnd: b, before } of items) {
            if (a > to) break;
            const start = Math.max(from, a), end = Math.min(to, b);
            // Include an old value at the left edge only when its full replacement
            // is selected. An adjacent deletion is not part of the selected word.
            const deletion = before && (whole || (from < a && a < to) || (from === a && b > a && b <= to));
            if (!deletion && start >= end) continue;
            out += doc.slice(pos, start);
            if (deletion) out += tag('del', before);
            out += tag('ins', doc.slice(start, end));
            pos = end;
        }
        return out + doc.slice(pos, to);
    }

    function liveSelection(editor, marked) {
        const { doc, selection } = editor.view.state;
        const ranges = selection.ranges.filter(r => r.from < r.to);
        if (!ranges.length) {
            const sel = editor.getSelection?.();
            if (!sel?.protectedDel) return null;
            const deletion = editor.items.find(i => i.before && i.curStart === sel.from);
            return deletion && marked ? tag('del', deletion.before) : '';
        }
        // Never inspect contentDOM.innerText: it includes deletion widgets, omits
        // virtualized lines and may not reflect the logical CM selection at all.
        const current = doc.toString();
        return marked ? ranges.map(r => markedRange(current, editor.items, r.from, r.to)).join('\n')
            : proseRanges(current, ranges);
    }

    const markSelector = 'del.rv-del[data-rv-id], ins.rv-added[data-rv-id]';
    const block = /^(P|H[1-6]|DIV|PRE|UL|OL|LI|BLOCKQUOTE|TR|TABLE|SECTION|FIGURE)$/;

    // Walk only intersecting nodes. cloneContents() alone loses the surrounding
    // <del>/<ins> when both endpoints are in the very same text node.
    function readRange(range, marked, ids) {
        const markKind = el => el && ids.has(el.dataset.rvId) ? el.localName : '';
        let text = '', pending = '', active = '';
        function emit(value, kind = '') {
            if (!value || (!marked && kind === 'del')) return;
            if (!marked) kind = '';
            if (active && (active !== kind || pending)) {
                text += `</${active}>`;
                active = '';
            }
            if (text) text += pending;
            pending = '';
            if (kind && !active) text += `<${kind}>`;
            active = kind;
            text += marked ? escape(value) : value;
        }
        function visit(node, kind) {
            if (!range.intersectsNode(node)) return;
            if (node.nodeType === 3) {
                const s = node.data.slice(node === range.startContainer ? range.startOffset : 0,
                    node === range.endContainer ? range.endOffset : undefined);
                // Ignore Marked's pretty-print separators, not user whitespace in prose or code.
                if (/^\s*\n\s*$/.test(s) && /^(DIV|UL|OL|TABLE|THEAD|TBODY|TR|BLOCKQUOTE)$/.test(node.parentElement?.tagName)) return;
                emit(s, kind);
                return;
            }
            if (node.nodeType !== 1 || node.matches('button, input, [hidden], [aria-hidden="true"]')) return;
            if (node.matches(markSelector)) kind = markKind(node) || kind;
            if (node.tagName === 'BR') return emit('\n', kind);
            const sep = block.test(node.tagName) ? (node.tagName === 'P' ? '\n\n' : '\n') : '';
            if (sep && pending.length < sep.length) pending = sep;
            for (const child of node.childNodes) visit(child, kind);
            if (sep && pending.length < sep.length) pending = sep;
            if (node.tagName === 'TH' || node.tagName === 'TD') pending = '\t';
        }
        const common = range.commonAncestorContainer;
        visit(common, markKind(common.parentElement?.closest(markSelector)));
        return active ? text + `</${active}>` : text;
    }

    function selectionText(ui, e, marked) {
        if (ui.app.isEditMode || ui.showOriginal || !ui.path || e.defaultPrevented ||
            e.isComposing || e.keyCode === 229 || ui.editor?.isComposing()) return null;
        const focused = root.document.activeElement;
        const target = e.target?.nodeType === 1 ? e.target : focused;
        const view = ui.editing && ui.editor?.view;
        for (const el of [target, focused]) {
            if (el?.closest('input, textarea, select') || (el?.isContentEditable && !view?.contentDOM?.contains(el))) return null;
        }
        if (ui.editing) {
            if (!view || !(view.hasFocus || view.contentDOM.contains(target))) return null;
            return liveSelection(ui.editor, marked);
        }
        if (!ui.items.length) return null;
        const selection = root.getSelection();
        if (!selection?.rangeCount || selection.isCollapsed) return null;
        const ranges = [];
        for (let i = 0; i < selection.rangeCount; i++) {
            const range = selection.getRangeAt(i);
            if (!ui.root?.contains(range.commonAncestorContainer)) return null;
            ranges.push(range);
        }
        if (marked && ui.previewClean) {
            ui._notify('最新稿视图只复制可见正文；复制修订请切至「痕迹」');
            marked = false;
        }
        const ids = new Set(ui.items.map(it => it.id));
        return ranges.map(range => readRange(range, marked, ids)).join('\n');
    }

    function install(ui) {
        const handle = (e, marked) => {
            const text = selectionText(ui, e, marked);
            if (text === null) return;
            // Capture before CM's native copy handler. Empty prose (a deletion-only
            // selection) must not fall through and copy the old words or a whole line.
            e.preventDefault();
            e.stopImmediatePropagation();
            if (e.clipboardData) e.clipboardData.setData('text/plain', text);
            else void ui.app._copyPlainText(text);
        };
        root.document.addEventListener('copy', e => handle(e, false), true);
        root.document.addEventListener('keydown', e => {
            if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'c') handle(e, e.shiftKey);
        }, true);
    }

    async function copyAll(ui, marked) {
        if (!ui.path || ui.app.isEditMode || ui.editor?.isComposing()) return false;
        const { currentDoc, items } = ui;
        return ui.app._copyPlainText(marked ? markedRange(currentDoc, items, 0, currentDoc.length) : plainText(currentDoc));
    }

    return Object.freeze({ install, copyAll, plainText });
});
