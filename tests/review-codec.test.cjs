'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { encode, decode } = require('../js/core/review-codec');
const base = '\uFEFF# Title\r\n\r\nClaims 😀.\r\n\r\nNext line.\r\n';
const make = (id, before, after, start = base.indexOf(before)) => ({ id, before, after, start, end: start + before.length, author: '本地', createdAt: '2026-01-01T00:00:00Z', reason: '', status: 'pending' });
test('readable inline pairs, exact original bytes, unsorted metadata, pure insertion and deletion', () => {
    const items = [make('c', 'line', ''), make('a', 'Claims', 'Facts & figures'), make('b', '', 'fine ', base.indexOf('😀'))];
    const raw = encode(base, items);
    assert.ok(raw.includes('<del data-mditor-rv="1:1">Claims</del><ins data-mditor-rv="1:1">Facts &amp; figures</ins>'));
    assert.deepEqual(decode(raw), { base, items }); assert.equal(encode(base, []), base);
});
test('reject damaged or unsupported records, not ordinary semantic HTML / CriticMarkup', () => {
    const raw = encode(base, [make('a', 'Claims', 'Facts')]);
    for (const broken of [raw.replace('Facts', 'Fact'), raw.replace(':v1:', ':v2:'), raw.slice(0,-1), raw.split('\n<!--mditor-review:')[0], raw.replace('<del ', '<DEL ')]) assert.throws(() => decode(broken));
    const ordinary = '<del>a</del> <ins class="new">b</ins> {++rev++}';
    assert.deepEqual(decode(ordinary), { base: ordinary, items: [] });
});
