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

test('v1 checksum remains compatible; transient projection coordinates never reach disk', () => {
    const item = make('a', 'Claims', 'Facts');
    const info = { rows: [{ id: 'a', author: '本地', createdAt: '2026-01-01T00:00:00Z', reason: '', status: 'pending' }],
        checksum: 'bba701f0fd00ba11b2ad621c5b2719d32327f96bd45fb528932f026e213e240e' };
    const body = base.replace('Claims', '<del data-mditor-rv="1:0">Claims</del><ins data-mditor-rv="1:0">Facts</ins>');
    const fixture = `${body}\n<!--mditor-review:v1:${Buffer.from(JSON.stringify(info)).toString('base64')}-->`;
    assert.deepEqual(decode(fixture), { base, items: [item] });
    assert.equal(encode(base, [{ ...item, curStart: item.start, curEnd: item.start + 5 }]), fixture);
});

test('preserve mixed endings, BOM and extension metadata; refuse lossy UTF-8 conversions', () => {
    const original = '\uFEFF甲\r\n乙\r丙\n😀\r\n';
    const item = { ...make('one', '乙', '🧑🏿‍🚀\r\n\n乙', original.indexOf('乙')), thread: ['一', '二'] };
    const encoded = encode(original, [item]);
    assert.deepEqual(decode(Buffer.from(encoded, 'utf8').toString('utf8')), { base: original, items: [item] });
    for (const broken of ['\ud800', '\udc00', 'a\ud800b', '😀\udc00']) {
        assert.throws(() => encode(broken, []));
        assert.throws(() => encode(original, [{ ...item, after: broken }]));
    }
    const start = original.indexOf('😀') + 1;
    assert.throws(() => encode(original, [make('broken', '', '插入', start)]));
});

test('supports rich AI Markdown (bold, nested lists, blockquotes, multiline edits, HTML)', () => {
    const rich = '# 权利要求书\r\n\r\n> 摘要说明\r\n\r\n1. **一种装置**，包括：\r\n   - **接收模块**；<br>\r\n   - **处理模块**。\r\n';
    const boldAt = rich.indexOf('一种装置');
    const multiAt = rich.indexOf('   - **接收模块**');
    const multiText = '   - **接收模块**；<br>\r\n';
    const items = [
        { id: 'r1', start: boldAt, end: boldAt + 4, before: '一种装置', after: '一种高速装置', author: 'local', createdAt: '2026-12-06T00:00:00Z', reason: '', status: 'pending' },
        { id: 'r2', start: multiAt, end: multiAt + multiText.length, before: multiText, after: '', author: 'local', createdAt: '2026-12-06T00:00:00Z', reason: '', status: 'pending' }
    ];
    const encoded = encode(rich, items);
    assert.ok(encoded.includes('<del data-mditor-rv="1:0">一种装置</del><ins data-mditor-rv="1:0">一种高速装置</ins>'));
    assert.deepEqual(decode(encoded), { base: rich, items });
});
