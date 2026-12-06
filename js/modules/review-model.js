/* Offsets everywhere are UTF-16 code units in the *original* Markdown. */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory(require('../../lib/marked.min.js'), require('node:crypto').randomUUID);
    else root.ReviewModel = factory(root.marked, () => root.crypto.randomUUID());
})(globalThis, function (marked, newId) {
    'use strict';
    const unsafe = () => { throw new Error('无法安全定位或修改此 Markdown 结构，请使用源码模式。'); };
    const conflict = () => { throw new Error('修订位置冲突，请先处理已有修订。'); };
    const controls = /[\u0000-\u0008\u000a-\u001f\u007f\u2028\u2029]/;
    const badUnicode = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    const plain = (text, inline) => typeof text === 'string' && !!text.trim() && !controls.test(text) && !badUnicode.test(text) &&
        // mditor's highlight, math, footnote and HTML/entity transformations can differ from vanilla Marked.
        !/\$|==|\[\^|<|&(?:#\d+|#x[\da-f]+|[a-z][\da-z]*);/i.test(text) &&
        inline?.length === 1 && inline[0].type === 'text' && inline[0].raw === text && !inline[0].tokens;

    // Align ALL top-level tokens and list children by ordinal, not by searching text. If Marked
    // elides definitions, expands tabs, or raw HTML could emit arbitrary sibling nodes, fail closed.
    function indexSource(source) {
        if (typeof source !== 'string' || /^\[\^[^\]]+\]:/m.test(source)) unsafe();
        const crlf = [];
        const normalized = source.replace(/\r\n?/g, (match, at) => {
            if (match.length === 2) crlf.push(at - crlf.length);
            return '\n';
        });
        function original(at) {
            let lo = 0, hi = crlf.length;
            while (lo < hi) { const mid = (lo + hi) >>> 1; if (crlf[mid] < at) lo = mid + 1; else hi = mid; }
            return at + lo;
        }
        const slots = [], blocks = [];
        let pos = 0;
        const tokens = marked.lexer(normalized, { ...marked.defaults, gfm: true, breaks: true });
        // Inline HTML can close its enclosing tag. It and arbitrary block HTML make DOM ordinals unprovable.
        marked.walkTokens(tokens, t => { if (t.type === 'html') unsafe(); });
        for (const token of tokens) {
            const at = pos;
            if (!normalized.startsWith(token.raw, at)) unsafe();
            pos += token.raw.length;
            if (token.type === 'space') continue;
            const i = slots.length, slot = { tags: [], parts: [], raw: token.raw.trimEnd(), protectedParts: [] };
            slots.push(slot);
            const add = (j, start, text, row = 0) => {
                start = original(start);
                const end = start + text.length;
                if (source.slice(start, end) !== text) unsafe();
                const block = { start, end, text, slot: i, part: j, row };
                blocks.push(block); (slot.parts[j] ||= []).push(block);
            };
            // A simple multiline block renders exactly Text, BR, Text, ... . Match every
            // physical line to a text/br pair. Only list continuation indentation may be
            // stripped; trailing spaces consumed by BR stay outside the editable range.
            const addBody = (j, start, raw, body, isList) => {
                if (plain(body.text, body.tokens) && raw === body.text) { add(j, start, body.text); return; }
                const lines = raw.split('\n'), inline = body.tokens || [], ranges = [];
                if (lines.length < 2 || inline.length !== lines.length * 2 - 1) return;
                for (let row = 0; row < lines.length; row++) {
                    const token = inline[2 * row], br = inline[2 * row + 1];
                    if (!plain(token.raw, [token]) || (br && (br.type !== 'br' || !/^ *\n$/.test(br.raw)))) return;
                    const visible = token.raw + (br ? br.raw.slice(0, -1) : '');
                    const indent = lines[row].length - visible.length;
                    if (!lines[row].endsWith(visible) || (indent && (!isList || !row || !/^ +$/.test(lines[row].slice(0, indent))))) return;
                    ranges.push([j, start + indent, token.raw, row]);
                    start += lines[row].length + 1;
                }
                for (const args of ranges) add(...args);
            };
            const line = token.raw.replace(/\n+$/, '');
            switch (token.type) {
            case 'paragraph':
                slot.tags = ['P'];
                if (line === token.text) addBody(0, at, line, token, false);
                break;
            case 'heading': {
                slot.tags = ['H' + token.depth];
                if (!plain(token.text, token.tokens)) break;
                const marker = /^ {0,3}#{1,6}[ \t]+/.exec(line);
                // Explicit grammar for the marker/suffix (including optional ATX closing hashes).
                if (marker && !line.includes('\n') && line.startsWith(token.text, marker[0].length) &&
                    /^(?:[ \t]+#+)?[ \t]*$/.test(line.slice(marker[0].length + token.text.length))) {
                    add(0, at + marker[0].length, token.text);
                } else if (line.startsWith(token.text + '\n') && /^\n {0,3}(?:=+|-+)[ \t]*$/.test(line.slice(token.text.length))) {
                    add(0, at, token.text);
                    // A setext underline belongs to the heading, not to its neighbour.
                    slot.headingEnd = original(at + line.length);
                }
                break;
            }
            case 'list': {
                slot.tags = [token.ordered ? 'OL' : 'UL']; slot.count = token.items.length; slot.loose = token.loose;
                let off = 0;
                for (const [j, item] of token.items.entries()) {
                    if (!token.raw.startsWith(item.raw, off)) unsafe();
                    const prefix = /^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+/.exec(item.raw);
                    const body = item.tokens[0];
                    // Multiple blank separators can be a trailing `space` token after
                    // a neighbouring item is deleted. It has no rendered content.
                    if (!item.task && prefix && body?.type === 'text' && item.tokens.slice(1).every(t => t.type === 'space' && /^\n+$/.test(t.raw))) {
                        addBody(j, at + off + prefix[0].length, item.raw.slice(prefix[0].length).replace(/\n+$/, ''), body, true);
                    }
                    if (!slot.parts[j]) slot.protectedParts[j] = item.raw.trimEnd();
                    off += item.raw.length;
                }
                if (!/^\s*$/.test(token.raw.slice(off))) unsafe();
                break;
            }
            case 'hr': slot.tags = ['HR']; break;
            case 'table': slot.tags = ['DIV', 'TABLE']; break;
            case 'blockquote': slot.tags = ['BLOCKQUOTE', 'DIV']; break;
            case 'code': slot.tags = ['PRE', 'DIV']; break;
            case 'blockMath': slot.tags = ['DIV']; break;
            default: unsafe();
            }
        }
        if (pos !== normalized.length) unsafe();
        return { slots, blocks };
    }

    const lineWrappers = new WeakSet();
    function unwrapLines(root) {
        for (const span of root.querySelectorAll?.('span.rv-line') || []) {
            if (lineWrappers.has(span) && !span.children.length) span.replaceWith(...span.childNodes);
        }
    }

    function mapBlocks(source, contentElement, { wrapLines = false } = {}) {
        const result = new Map(), wraps = [];
        if (!wrapLines) unwrapLines(contentElement);
        let slots;
        try { ({ slots } = indexSource(source)); } catch { return result; }
        const nodes = contentElement.children;
        if (nodes.length !== slots.length) return result;
        function record(node, { start, end, text }) { result.set(node, { start, end, text }); }
        function bind(node, rows) {
            if (!rows) return;
            if (rows.length === 1) {
                if (node.childNodes.length === 1 && node.firstChild.nodeType === 3 && node.textContent === rows[0].text) record(node, rows[0]);
                return;
            }
            if (!wrapLines || node.childNodes.length !== rows.length * 2 - 1) return;
            const leaves = Array.from(node.childNodes);
            if (!leaves.every((n, i) => i % 2 ? n.tagName === 'BR' :
                (n.nodeType === 3 || (lineWrappers.has(n) && n.childNodes.length === 1 && n.firstChild.nodeType === 3)) &&
                    n.textContent === rows[i / 2].text)) return;
            for (const [i, row] of rows.entries()) wraps.push([leaves[i * 2], row]);
        }
        for (const [i, slot] of slots.entries()) {
            const node = nodes[i];
            if (!slot.tags.includes(node.tagName)) return new Map();
            if (slot.count !== undefined) {
                if (node.children.length !== slot.count) return new Map();
                for (let j = 0; j < slot.count; j++) {
                    const li = node.children[j];
                    if (li.tagName !== 'LI') return new Map();
                    if (!slot.loose) bind(li, slot.parts[j]);
                    else if (li.children.length === 1 && li.children[0].tagName === 'P' &&
                        Array.from(li.childNodes).every(n => n === li.children[0] || (n.nodeType === 3 && !n.textContent.trim()))) {
                        bind(li.children[0], slot.parts[j]);
                    }
                }
            } else bind(node, slot.parts[0]);
        }
        // No DOM mutation until the top-level/list ordinal checks have all succeeded.
        for (const [leaf, row] of wraps) {
            if (lineWrappers.has(leaf)) { record(leaf, row); continue; }
            const span = leaf.ownerDocument.createElement('span');
            span.className = 'rv-line'; leaf.replaceWith(span); span.append(leaf);
            lineWrappers.add(span); record(span, row);
        }
        return result;
    }

    const byPosition = (a, b) => a.start - b.start || a.end - b.end;
    const splitsPair = (s, n) => /[\uD800-\uDBFF]/.test(s.charAt(n - 1)) && /[\uDC00-\uDFFF]/.test(s.charAt(n));

    // Validate before slicing; a sidecar's offsets are never authority to edit arbitrary syntax.
    function inspect(source, items, index) {
        if (!Array.isArray(items)) unsafe();
        const sorted = [...items].sort(byPosition), ids = new Set(), groups = new Map();
        let b = 0, previous;
        for (const item of sorted) {
            const { id, start, end, before, after } = item;
            if (typeof id !== 'string' || !id || ids.has(id) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
                start < 0 || end < start || end > source.length || typeof before !== 'string' || typeof after !== 'string' ||
                source.slice(start, end) !== before || before === after || controls.test(after) || badUnicode.test(after) ||
                splitsPair(source, start) || splitsPair(source, end)) unsafe();
            if (previous && (start < previous.end || (start === previous.end && (start === end || previous.before === '')))) conflict();
            while (index.blocks[b] && index.blocks[b].end < start) b++;
            const block = index.blocks[b];
            if (!block || start < block.start || end > block.end) unsafe();
            if (!groups.has(block)) groups.set(block, []);
            groups.get(block).push(item);
            previous = item; ids.add(id);
        }
        return { sorted, groups };
    }

    function lineStart(s, at) {
        while (at && s[at - 1] !== '\n' && s[at - 1] !== '\r') at--;
        return at;
    }
    function lineEnd(s, at) {
        while (at < s.length && s[at] !== '\n' && s[at] !== '\r') at++;
        if (s[at] === '\r') at++;
        if (s[at] === '\n') at++;
        return at;
    }
    // Suggestions stay anchored solely to visible source text. At acceptance derive
    // structural deletions from the *verified* token/row, never from persisted metadata.
    function project(source, groups, index) {
        if (!groups.size) return { source, shift: n => n };
        const patches = [], expected = [];
        for (const slot of index.slots) {
            const parts = [], count = slot.count ?? 1;
            for (let j = 0; j < count; j++) {
                const rows = slot.parts[j];
                if (!rows) { parts.push(null); continue; }
                const keep = [], empty = [];
                for (const row of rows) {
                    const edits = groups.get(row) || [];
                    let text = '', at = row.start;
                    for (const e of edits) { text += source.slice(at, e.start) + e.after; at = e.end; }
                    text += source.slice(at, row.end);
                    if (!text) empty.push(row);
                    else { keep.push({row, text}); patches.push(...edits); }
                }
                // Promote the first surviving continuation to the old list marker;
                // remove exactly its syntactic indentation, not its visible text.
                const promoted = slot.count && keep.length && keep[0].row.row > 0 ? keep[0].row : null;
                if (promoted) patches.push({start:rows[0].start, end:promoted.start, after:''});
                for (const row of empty) {
                    if (promoted && row.row < promoted.row) continue;
                    patches.push({start:lineStart(source, row.start), end:lineEnd(source, slot.headingEnd ?? row.end), after:''});
                }
                if (keep.length) {
                    const last = keep[keep.length - 1].row;
                    if (last.row < rows.length - 1) {
                        // The final surviving row loses its <br>. Remove its now-orphaned
                        // hard-break marker spaces, so pending edits keep exactly their
                        // original editable text (not a previously invisible suffix).
                        let end = last.end;
                        while (source[end] === ' ') end++;
                        if (end > last.end) patches.push({start:last.end, end, after:''});
                    }
                    parts.push({ j, keep });
                }
            }
            if (parts.length) expected.push({ slot, parts });
        }
        const chunks = [], ends = [], deltas = [];
        let at = 0, delta = 0;
        for (const p of patches.sort(byPosition)) {
            if (p.start < at) unsafe();
            chunks.push(source.slice(at, p.start), p.after);
            at = p.end; delta += p.after.length - (p.end - p.start);
            ends.push(at); deltas.push(delta);
        }
        const sourceAfter = chunks.join('') + source.slice(at);
        function shift(offset) {
            let l = 0, h = ends.length;
            while (l < h) { const mid = (l + h) >>> 1; if (ends[mid] <= offset) l = mid + 1; else h = mid; }
            return offset + (deltas[l - 1] || 0);
        }
        // Re-lex the whole result: removing a line can turn a neighbouring list
        // into a paragraph or expose a setext/table delimiter. Never guess anchors.
        const next = indexSource(sourceAfter);
        if (next.slots.length !== expected.length) unsafe();
        for (const [i, {slot, parts}] of expected.entries()) {
            const actual = next.slots[i];
            if (slot.tags[0] !== actual.tags[0] || (slot.count && actual.count !== parts.length)) unsafe();
            let part = 0;
            for (let j = 0; j < (slot.count ?? 1); j++) {
                if (slot.parts[j] && parts[part]?.j !== j) continue; // entirely deleted part
                const kept = parts[part], actualRows = actual.parts[part++];
                if (!kept) {
                    if (actualRows || (slot.count ? slot.protectedParts[j] !== actual.protectedParts[part-1] : slot.raw !== actual.raw)) unsafe();
                    continue;
                }
                if (actualRows?.length !== kept.keep.length) unsafe();
                for (const [k, {row, text}] of kept.keep.entries()) {
                    const got = actualRows[k];
                    // An insertion at the row's left boundary belongs to this row.
                    const leading = groups.get(row)?.find(e => e.start === row.start && e.end === row.start);
                    const start = shift(row.start) - (leading?.after.length || 0);
                    if (got.start !== start || got.text !== text) unsafe();
                }
            }
        }
        return {source:sourceAfter, shift};
    }

    function validate(source, items) {
        if (typeof source !== 'string' || !Array.isArray(items)) unsafe();
        if (!items.length) return;
        const index = indexSource(source);
        project(source, inspect(source, items, index).groups, index);
    }

    const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
    function diffText(before, after) {
        if (before === after) {
            return { changed: false, prefix: before.length, oldEnd: before.length, newEnd: after.length, before: '', after: '' };
        }
        let prefix = 0, oldEnd = before.length, newEnd = after.length;
        // Segment only the two editable lines. With no segmenter, keep the whole
        // line rather than splitting a combining sequence or half a ZWJ emoji.
        if (segmenter) {
            const oldParts = Array.from(segmenter.segment(before), p => p.segment);
            const newParts = Array.from(segmenter.segment(after), p => p.segment);
            let left = 0, i = oldParts.length, j = newParts.length;
            while (left < i && left < j && oldParts[left] === newParts[left]) prefix += oldParts[left++].length;
            while (i > left && j > left && oldParts[i - 1] === newParts[j - 1]) {
                oldEnd -= oldParts[--i].length; newEnd -= newParts[--j].length;
            }
        }
        return {
            changed: true,
            prefix,
            oldEnd,
            newEnd,
            before: before.slice(prefix, oldEnd),
            after: after.slice(prefix, newEnd)
        };
    }
    function makeItem(base, after, prior) {
        const d = diffText(base.text, after);
        return { ...(prior || { id: newId(), author: 'local', createdAt: new Date().toISOString(), reason: '', status: 'pending' }),
            start: base.start + d.prefix, end: base.start + d.oldEnd, before: d.before, after: d.after };
    }

    function editedBlock(index, block, draft) {
        const base = index.blocks.find(b => b.start === block?.start && b.end === block.end && b.text === block.text);
        if (!base || typeof draft !== 'string') unsafe();
        return base;
    }

    function addItem(source, items, index, base, item) {
        const { sorted, groups } = inspect(source, [...items, item], index);
        if (items.length) project(source, new Map([[base, [item]]]), index);
        project(source, groups, index);
        return sorted;
    }

    function propose(source, items, block, newBlockText) {
        const index = indexSource(source), base = editedBlock(index, block, newBlockText);
        if (base.text === newBlockText) { validate(source, items); return [...items]; }
        return addItem(source, items, index, base, makeItem(base, newBlockText));
    }

    // Unlike propose(), draft is the entire current projection of this block.
    // Distinct legacy suggestions in the block become one net change against
    // the original. No offsets in the source or other suggestions move.
    function revise(source, items, block, draft) {
        const index = indexSource(source), base = editedBlock(index, block, draft);
        const { sorted, groups } = inspect(source, items, index);
        project(source, groups, index); // Do not silently discard invalid persisted edits.
        const prior = groups.get(base) || [], removed = new Set(prior);
        const others = sorted.filter(item => !removed.has(item));
        if (base.text === draft) {
            groups.delete(base); project(source, groups, index);
            return others;
        }
        return addItem(source, others, index, base, makeItem(base, draft, prior[0]));
    }

    function resolve(source, items, ids, action) {
        if (action !== 'accept' && action !== 'reject') unsafe();
        const selected = new Set(typeof ids === 'string' ? [ids] : ids);
        if (!items.length && !selected.size) return { source, items: [] };
        const index = indexSource(source), { sorted } = inspect(source, items, index);
        const pending = [], accepted = [];
        for (const item of sorted) {
            if (selected.delete(item.id)) {
                if (action === 'accept') accepted.push(item);
            } else pending.push(item);
        }
        if (selected.size) conflict();
        const next = project(source, inspect(source, accepted, index).groups, index);
        const remaining = pending.map(item => ({...item, start:next.shift(item.start), end:next.shift(item.end)}));
        validate(next.source, remaining);
        return { source: next.source, items: remaining };
    }
    return Object.freeze({ mapBlocks, unwrapLines, diffText, propose, revise, resolve, validate });
});
