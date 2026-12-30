'use strict';

// The tagged text is the only copy of the before/after wording. The trailer is
// deliberately outside the original (including its final newline, if any).
const { createHash } = require('node:crypto');

const prefix = '<!--mditor-review:', trailer = '\n' + prefix + 'v1:';
const reserved = text => typeof text === 'string' && (text.includes(prefix) || /<(?:ins|del)\s+data-mditor-rv\b/i.test(text));
const invalid = () => { throw new Error('修订标记不完整、已被更改或版本未知；已保留原文件。'); };
const hash = (body, rows) => createHash('sha256').update(body).update('\0').update(JSON.stringify(rows)).digest('hex');
const escape = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unescape = s => s.replace(/&(?:amp|lt|gt);/g, x => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>' })[x]);
const badUnicode = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const splitsPair = (s, n) => /[\uD800-\uDBFF]/.test(s.charAt(n - 1)) && /[\uDC00-\uDFFF]/.test(s.charAt(n));

function validateItems(base, items) {
    // UTF-8 encoding silently writes U+FFFD for unpaired surrogates. Protect
    // both halves of every revision, including a clean/fully accepted draft.
    if (typeof base !== 'string' || base.includes('\0') || badUnicode.test(base)) invalid();
    if (!Array.isArray(items) || items.length > 10000) invalid();
    const sorted = [...items].sort((a, b) => (a?.start ?? -1) - (b?.start ?? -1) || (a?.end ?? -1) - (b?.end ?? -1));
    const ids = new Set();
    let prev = null;
    for (const i of sorted) {
        if (!i || typeof i.id !== 'string' || !i.id || ids.has(i.id) ||
            i.status !== 'pending' ||
            typeof i.author !== 'string' || !i.author ||
            typeof i.reason !== 'string' ||
            typeof i.createdAt !== 'string' || !Number.isFinite(Date.parse(i.createdAt)) ||
            !Number.isSafeInteger(i.start) || !Number.isSafeInteger(i.end) ||
            i.start < 0 || i.end < i.start || i.end > base.length ||
            typeof i.before !== 'string' || typeof i.after !== 'string' ||
            base.slice(i.start, i.end) !== i.before || i.before === i.after ||
            i.after.includes('\0') || badUnicode.test(i.after) || reserved(i.after) ||
            splitsPair(base, i.start) || splitsPair(base, i.end)) {
            invalid();
        }
        if (prev && (i.start < prev.end || (i.start === prev.end && (i.start === i.end || prev.before === '')))) {
            invalid();
        }
        ids.add(i.id);
        prev = i;
    }
}

function encode(base, items) {
    if (reserved(base)) invalid();
    validateItems(base, items);
    if (!items.length) return base;
    const rows = [], chunks = [];
    let pos = 0;
    for (const [index, item] of Array.from(items.entries()).sort((a, b) => a[1].start - b[1].start || a[1].end - b[1].end)) {
        const { start, end, curStart, curEnd, before, after, ...meta } = item;
        chunks.push(base.slice(pos, start));
        if (before) chunks.push(`<del data-mditor-rv="1:${index}">${escape(before)}</del>`);
        if (after) chunks.push(`<ins data-mditor-rv="1:${index}">${escape(after)}</ins>`);
        rows[index] = meta;
        pos = end;
    }
    chunks.push(base.slice(pos));
    const body = chunks.join('');
    const info = JSON.stringify({ rows, checksum: hash(body, rows) });
    return body + trailer + Buffer.from(info).toString('base64') + '-->';
}

function decode(raw) {
    if (!reserved(raw)) return { base: raw, items: [] };
    const split = raw.lastIndexOf(trailer);
    if (split < 0 || !raw.endsWith('-->')) invalid();
    const body = raw.slice(0, split), encoded = raw.slice(split + trailer.length, -3);
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.toString('base64') !== encoded) invalid();
    let info;
    try { info = JSON.parse(bytes.toString('utf8')); } catch { invalid(); }
    if (!Array.isArray(info?.rows) || !info.rows.length || info.rows.length > 10000 || hash(body, info.rows) !== info.checksum) invalid();
    const tags = /<(del|ins) data-mditor-rv="1:(\d+)">([^<]*)<\/\1>/g;
    const chunks = [], items = Array(info.rows.length);
    let pos = 0, length = 0, match;
    while ((match = tags.exec(body))) {
        const [, tag, key, payload] = match, index = Number(key);
        if (index >= items.length || String(index) !== key || !info.rows[index]) invalid();
        const gap = body.slice(pos, match.index), text = unescape(payload);
        chunks.push(gap); length += gap.length;
        const item = items[index] ||= { ...info.rows[index], start: length, end: length, before: '', after: '' };
        if (!text || escape(text) !== payload || item.end !== length || item.after || (tag === 'del' && item.before)) invalid();
        if (tag === 'del') { item.before = text; chunks.push(text); length += text.length; item.end = length; }
        else item.after = text;
        pos = tags.lastIndex;
    }
    chunks.push(body.slice(pos));
    const base = chunks.join('');
    // Require a canonical document. This also rejects stray tags, duplicate
    // trailers, orphaned metadata and non-adjacent halves of a revision.
    if (items.includes(undefined) || encode(base, items) !== raw) invalid();
    return { base, items };
}

module.exports = { encode, decode, reserved, validateItems };
