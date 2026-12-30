/* Inline review diff and decision engine. UTF-16 offsets always refer to the
 * exact, unnormalised input: replaying before → after on base yields current.
 * Works in Node (CommonJS) and the browser (global ReviewDiff).
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory(() => require('node:crypto').randomUUID());
    } else {
        root.ReviewDiff = factory(() => (root.crypto?.randomUUID ? root.crypto.randomUUID() : `rv-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`));
    }
})(globalThis, function (newId) {
    'use strict';

    const segmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
        ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
        : null;

    // Iterating Intl.Segmenter on a long string can be quadratic in Chromium
    // 120. Check only edit *edges*. Two ordinary ASCII/Han characters always
    // have a break between them (except CRLF). For everything else use ICU on
    // the original string, not a substring missing context (flags, ZWJ, etc.).
    function boundaries(text) {
        let segments;
        const simple = c => c < 128 || (c >= 0x3400 && c <= 0x9fff) || (c >= 0xff01 && c <= 0xff5e) || (c >= 0x3000 && c <= 0x3003);
        return pos => {
            if (pos === 0 || pos === text.length) return true;
            const a = text.charCodeAt(pos - 1), b = text.charCodeAt(pos);
            if (simple(a) && simple(b)) return a !== 13 || b !== 10;
            if (!segmenter) return false; // keep an unknown cluster intact
            segments ||= segmenter.segment(text);
            return segments.containing(pos).index === pos;
        };
    }

    // Locate a single edit in the previous projection. CodeMirror can tell us
    // *which* copy of repeated text was touched. Only trust its old-document
    // range if both unchanged sides match exactly (IME and undo can coalesce).
    function changedSpan(old, current, change) {
        let from = change?.from, to = change?.to;
        const delta = current.length - old.length;
        if (Number.isInteger(from) && Number.isInteger(to) && from >= 0 && from <= to && to <= old.length && to + delta >= from &&
            old.slice(0, from) === current.slice(0, from) && old.slice(to) === current.slice(to + delta)) {
            return { from, to };
        }
        from = 0;
        const min = Math.min(old.length, current.length);
        while (from < min && old.charCodeAt(from) === current.charCodeAt(from)) from++;
        to = old.length;
        while (to > from && to + delta > from && old.charCodeAt(to - 1) === current.charCodeAt(to + delta - 1)) to--;
        return { from, to };
    }

    // Bounded Myers on UTF-16 offsets, not arrays of graphemes. Each pass
    // either finishes or commits through a long equal run. This keeps hundreds
    // of small changes in a single paragraph separate without an O(D²) trace
    // for the entire document. Only edits are materialised during backtracking.
    const budget = 128;
    function matchRun(a, b, start, end, curStart, curEnd, edits) {
        const n = end - start, m = curEnd - curStart;
        const limit = Math.min(n + m, budget), offset = limit + 1;
        const v = new Int32Array(2 * limit + 3), trace = [];
        let best = null, shortRun = null;
        search: for (let d = 0; d <= limit; d++) {
            trace.push(v.slice());
            for (let k = -d; k <= d; k += 2) {
                const i = offset + k;
                let x = k === -d || (k !== d && v[i - 1] < v[i + 1]) ? v[i + 1] : v[i - 1] + 1;
                let y = x - k;
                const first = x;
                while (x < n && y < m && a.charCodeAt(start + x) === b.charCodeAt(curStart + y)) { x++; y++; }
                v[i] = x;
                if (x === n && y === m) {
                    best = { d, x, y };
                    break search;
                }
                if (x - first >= 12 && (!best || x + y > best.x + best.y)) best = { d, x, y };
                // Very short clauses can have no 12-unit island at all.
                // Retain a secondary path only if it matched substantial
                // context overall, not a stray character in a large rewrite.
                if (x + y - d >= 32 && x - first >= 2 && (!shortRun || x + y > shortRun.x + shortRun.y)) {
                    shortRun = { d, x, y };
                }
            }
        }
        best ||= shortRun;
        if (!best) return null;

        const reverse = [];
        let { x, y } = best;
        for (let d = best.d; d > 0; d--) {
            const prev = trace[d], k = x - y, i = k + offset;
            const insert = k === -d || (k !== d && prev[i - 1] < prev[i + 1]);
            const prevK = insert ? k + 1 : k - 1;
            x = prev[prevK + offset];
            y = x - prevK;
            const left = start + x, top = curStart + y;
            const right = left + (insert ? 0 : 1), bottom = top + (insert ? 1 : 0);
            const last = reverse[reverse.length - 1];
            if (last && last.start === right && last.curStart === bottom) {
                last.start = left;
                last.curStart = top;
            } else {
                reverse.push({ start: left, end: right, curStart: top, curEnd: bottom });
            }
        }
        for (let i = reverse.length - 1; i >= 0; i--) edits.push(reverse[i]);
        return { start: start + best.x, curStart: curStart + best.y };
    }

    // A large paste or rewritten section can exhaust the edit budget before
    // any match. Find an unchanged island to resume at instead of collapsing
    // the remaining paragraphs into one replacement. Grow the search window
    // geometrically so many large edits don't re-index the entire document.
    function nextAnchor(a, b, start, end, curStart, curEnd) {
        if (end - start > curEnd - curStart) {
            const swap = nextAnchor(b, a, curStart, curEnd, start, end);
            return swap && { start: swap.curStart, curStart: swap.start };
        }
        const size = 12, positions = new Map();
        if (end - start < size) return null;
        let i = start;
        for (let window = 512; ; window *= 2) {
            for (; i + size <= Math.min(end, start + window); i += size) {
                const key = a.slice(i, i + size);
                if (!positions.has(key)) positions.set(key, i);
            }
            for (let j = curStart; j + size <= Math.min(curEnd, curStart + window); j++) {
                let left = positions.get(b.slice(j, j + size));
                if (left === undefined) continue;
                while (left > start && j > curStart && a.charCodeAt(left - 1) === b.charCodeAt(j - 1)) { left--; j--; }
                return { start: left, curStart: j };
            }
            if (curStart + window >= curEnd) return null;
        }
    }

    // In highly repetitive text a shortest path may report many insertions
    // and one distant deletion. Prefer aligned, isolated substitutions when
    // each has unchanged context on the same diagonal in both documents.
    function substitutions(a, b, start, end, curStart) {
        const shift = curStart - start, edits = [];
        let i = start;
        while (i < end) {
            const left = i;
            while (i < end && a.charCodeAt(i) !== b.charCodeAt(i + shift)) i++;
            if (i - left > 8) return null;
            if (i > left) edits.push({ start: left, end: i, curStart: left + shift, curEnd: i + shift });
            const gap = i;
            while (i < end && a.charCodeAt(i) === b.charCodeAt(i + shift)) i++;
            if (i < end && gap > start && i - gap < 2 && !/[\s，。；、！？,.!?;:]/.test(a[gap])) return null;
        }
        return edits.length > 1 ? edits : null;
    }

    function diffRange(a, b, start, end, curStart, curEnd) {
        const edits = [];
        while (start < end && curStart < curEnd && a.charCodeAt(end - 1) === b.charCodeAt(curEnd - 1)) { end--; curEnd--; }
        if (end - start === curEnd - curStart) {
            const aligned = substitutions(a, b, start, end, curStart);
            if (aligned) return aligned;
        }
        while (start < end || curStart < curEnd) {
            while (start < end && curStart < curEnd && a.charCodeAt(start) === b.charCodeAt(curStart)) { start++; curStart++; }
            if (start === end || curStart === curEnd) {
                if (start !== end || curStart !== curEnd) edits.push({ start, end, curStart, curEnd });
                break;
            }
            let next = matchRun(a, b, start, end, curStart, curEnd, edits);
            if (!next) {
                next = nextAnchor(a, b, start, end, curStart, curEnd) || { start: end, curStart: curEnd };
                edits.push({ start, end: next.start, curStart, curEnd: next.curStart });
            }
            start = next.start;
            curStart = next.curStart;
        }
        return edits;
    }

    // Shrink each equality to the nearest true grapheme boundaries in BOTH
    // strings. If none remain, join the edits. A one-character coincidence
    // inside a rewritten phrase isn't a separate decision; keep separators,
    // punctuation and independent insertions/deletions intact.
    function cleanEdges(a, b, edits, baseBreak, currentBreak) {
        const result = [];
        for (let i = 0; i < edits.length; i++) {
            const e = edits[i], prev = result[result.length - 1], next = edits[i + 1];
            while (e.start > (prev?.end ?? 0) && (!baseBreak(e.start) || !currentBreak(e.curStart))) { e.start--; e.curStart--; }
            while (e.end < (next?.start ?? a.length) && (!baseBreak(e.end) || !currentBreak(e.curEnd))) { e.end++; e.curEnd++; }
            if (prev && (e.start === prev.end || (
                e.start === prev.end + 1 && /[\p{Letter}\p{Number}]/u.test(a[prev.end]) &&
                (prev.start < prev.end || e.start < e.end) && (prev.curStart < prev.curEnd || e.curStart < e.curEnd) &&
                prev.end - prev.start + prev.curEnd - prev.curStart + e.end - e.start + e.curEnd - e.curStart > 4
            ))) {
                prev.end = e.end;
                prev.curEnd = e.curEnd;
            } else {
                result.push(e);
            }
        }
        return result.map(e => ({ ...e, before: a.slice(e.start, e.end), after: b.slice(e.curStart, e.curEnd) }))
            .filter(e => e.before !== e.after);
    }

    const byPosition = (a, b) => a.start - b.start || a.end - b.end;
    function hydrateCurrentOffsets(base, items) {
        let delta = 0;
        return [...items].sort(byPosition).map(it => {
            const curStart = it.start + delta;
            const curEnd = curStart + it.after.length;
            delta += it.after.length - it.before.length;
            return { ...it, curStart, curEnd };
        });
    }

    function project(base, sorted) {
        const parts = [];
        let pos = 0;
        for (const it of sorted) {
            if (it.start < pos || it.end < it.start || it.end > base.length || base.slice(it.start, it.end) !== it.before) {
                throw new Error('Review changes do not match the original text');
            }
            parts.push(base.slice(pos, it.start), it.after);
            pos = it.end;
        }
        parts.push(base.slice(pos));
        return parts.join('');
    }

    function applyToBase(base, items) {
        return items?.length ? project(base, [...items].sort(byPosition)) : base;
    }

    // Claim exact matches *first*, then overlaps. A newly inserted neighbour
    // must not steal the ID/reason of an unchanged revision. Keep extension
    // metadata from older or newer v1 writers, not just the editor's fields.
    function annotate(edits, previous, opts) {
        const exact = new Map(previous.map(it => [it.start, it]));
        const used = new Set();
        const matches = edits.map(e => {
            const p = exact.get(e.start);
            if (p && p.end === e.end && p.before === e.before && p.after === e.after) {
                used.add(p);
                return p;
            }
        });
        let index = 0;
        const now = opts.now || new Date().toISOString();
        return edits.map((e, i) => {
            let match = matches[i];
            if (!match) {
                while (index < previous.length && previous[index].end < e.start) index++;
                for (let j = index; j < previous.length && previous[j].start <= e.end; j++) {
                    const p = previous[j];
                    if (!used.has(p) && (!match || (p.start < e.end && p.end > e.start))) match = p;
                }
                if (match) used.add(match);
            }
            return match ? { ...match, ...e } : {
                id: newId(), ...e, author: opts.author || 'local', createdAt: now, reason: '', status: 'pending'
            };
        });
    }

    function compute(base, current, prevItems = [], opts = {}) {
        if (typeof base !== 'string' || typeof current !== 'string') throw new Error('ReviewDiff.compute expects strings');
        if (base === current) return [];

        const baseBreak = boundaries(base), currentBreak = boundaries(current);
        let previous = hydrateCurrentOffsets(base, prevItems);
        // A caller may have changed the base (e.g. a history jump). Never
        // project stale edits over it or borrow unrelated authorship by index.
        if (previous.some((p, i) => p.start < (previous[i - 1]?.end ?? 0) || p.end < p.start || p.end > base.length ||
            base.slice(p.start, p.end) !== p.before)) previous = [];
        const old = previous.length ? project(base, previous) : base;
        const oldBreak = boundaries(old);
        // Old v1 writers sometimes split CRLF or combining sequences. Re-cut
        // these anchors safely, retaining their IDs and all stored metadata.
        if (previous.some(p => !baseBreak(p.start) || !baseBreak(p.end) || !oldBreak(p.curStart) || !oldBreak(p.curEnd))) {
            const edits = diffRange(base, current, 0, base.length, 0, current.length);
            return annotate(cleanEdges(base, current, edits, baseBreak, currentBreak), previous, opts);
        }
        if (old === current) return previous;

        const delta = current.length - old.length;
        let { from, to } = changedSpan(old, current, opts.change);
        const isBreak = previous.length ? oldBreak : baseBreak;
        while (from && (!isBreak(from) || !currentBreak(from))) from--;
        while (to < old.length && (!isBreak(to) || !currentBreak(to + delta))) to++;

        // Enclose all touched suggestions, including zero-width deletions.
        // Only this neighbourhood is diffed against ORIGINAL wording. Rewriting
        // an insertion never adds a second deletion; restoring it removes the
        // suggestion. Outside this window only projection offsets can change.
        let left = 0, right = previous.length;
        while (left < right && previous[left].curEnd < from) left++;
        while (right > left && previous[right - 1].curStart > to) right--;
        if (left < right) {
            from = Math.min(from, previous[left].curStart);
            to = Math.max(to, previous[right - 1].curEnd);
        }
        const shift = n => n ? previous[n - 1].curEnd - previous[n - 1].end : 0;
        let local;
        for (;;) {
            const edits = diffRange(base, current, from - shift(left), to - shift(right), from, to + delta);
            local = cleanEdges(base, current, edits, baseBreak, currentBreak);
            // v1 permits adjacent replacements, but not a pure insertion
            // sharing their boundary. Only widen if a rewrite made one.
            const first = local[0], last = local[local.length - 1];
            if (first && !first.before && first.start === previous[left - 1]?.end) from = previous[--left].curStart;
            else if (last && !last.before && last.end === previous[right]?.start) to = previous[right++].curEnd;
            else break;
        }
        const result = previous.slice(0, left).concat(annotate(local, previous.slice(left, right), opts));
        for (let i = right; i < previous.length; i++) {
            const item = previous[i];
            item.curStart += delta;
            item.curEnd += delta;
            result.push(item);
        }
        // Restoring a deleted word among identical copies can be inferred at
        // the opposite end of the run. Remove cancelling neighbours, even if
        // unrelated revisions elsewhere prevent the base === current shortcut.
        for (let i = Math.max(1, left); i <= left + local.length && i < result.length; i++) {
            const a = result[i - 1], b = result[i];
            if (a.before.length !== a.after.length && b.end - a.start === b.curEnd - a.curStart &&
                base.slice(a.start, b.end) === current.slice(a.curStart, b.curEnd)) {
                result.splice(i - 1, 2);
                i = Math.max(0, i - 2);
            }
        }
        return result;
    }

    function applyDecision(base, current, items, ids, action) {
        if (action !== 'accept' && action !== 'reject') throw new Error(`Unknown review action: ${action}`);
        const selected = new Set(typeof ids === 'string' ? [ids] : ids);
        if (!selected.size) return { base, current, items: [...items] };

        const hydrated = hydrateCurrentOffsets(base, items);
        if (project(base, hydrated) !== current) throw new Error('Review changes do not match the current text');
        const remaining = [];
        let delta = 0;
        for (const it of hydrated) {
            if (selected.has(it.id)) {
                delta += it.after.length - it.before.length;
            } else {
                if (action === 'accept') { it.start += delta; it.end += delta; }
                else { it.curStart -= delta; it.curEnd -= delta; }
                remaining.push(it);
            }
        }
        if (action === 'accept') base = project(base, hydrated.filter(it => selected.has(it.id)));
        else current = project(base, remaining);
        return { base, current, items: remaining };
    }

    return Object.freeze({ compute, applyToBase, hydrateCurrentOffsets, applyDecision });
});
