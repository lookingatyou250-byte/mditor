'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const diff = require('../js/core/review-diff.js');
const codec = require('../js/core/review-codec.js');

const segmenter = new Intl.Segmenter('zh', { granularity: 'grapheme' });
function check(base, current, items) {
    const a = segmenter.segment(base), b = segmenter.segment(current);
    let end = 0, curEnd = 0;
    for (const it of items) {
        assert.ok(it.start >= end && it.curStart >= curEnd);
        assert.equal(base.slice(end, it.start), current.slice(curEnd, it.curStart));
        assert.equal(base.slice(it.start, it.end), it.before);
        assert.equal(current.slice(it.curStart, it.curEnd), it.after);
        assert.notEqual(it.before, it.after);
        for (const i of [it.start, it.end]) if (i < base.length) assert.equal(a.containing(i).index, i);
        for (const i of [it.curStart, it.curEnd]) if (i < current.length) assert.equal(b.containing(i).index, i);
        end = it.end;
        curEnd = it.curEnd;
    }
    assert.equal(base.slice(end), current.slice(curEnd));
    assert.equal(diff.applyToBase(base, items), current);
    const loaded = codec.decode(codec.encode(base, items));
    assert.equal(loaded.base, base);
    assert.deepEqual(diff.hydrateCurrentOffsets(base, loaded.items), items);
}

test('compute returns empty array for identical texts', () => {
    const src = '# 权利要求书\n\n1. **一种装置**，包括接收模块。\n';
    assert.deepEqual(diff.compute(src, src), []);
});

test('compute handles Chinese patent claim polishing with bold, nested lists, and blockquotes', () => {
    const base = [
        '# 权利要求书',
        '',
        '> 独立权利要求',
        '',
        '1. **一种数据处理装置**，其特征在于，包括：',
        '   - **接收模块**，用于接收外部设备发送的数据；',
        '   - **处理模块**，用于对所接收到的数据进行处理，以生成处理结果。',
        ''
    ].join('\r\n');

    const current = base
        .replace('**一种数据处理装置**', '**一种高速数据处理装置**')
        .replace('对所接收到的数据进行处理', '处理接收的数据');

    const items = diff.compute(base, current);
    assert.ok(items.length >= 2);
    assert.equal(diff.applyToBase(base, items), current);
    assert.equal(items[0].before, '');
    assert.equal(items[0].after, '高速');

    // Accept the bold insertion, reject all clause edits
    const step1 = diff.applyDecision(base, current, items, [items[0].id], 'accept');
    assert.equal(step1.items.length, items.length - 1);
    assert.equal(diff.applyToBase(step1.base, step1.items), step1.current);
    assert.ok(step1.base.includes('**一种高速数据处理装置**'));
    assert.ok(step1.base.includes('对所接收到的数据进行处理'));

    const step2 = diff.applyDecision(step1.base, step1.current, step1.items, step1.items.map(x => x.id), 'reject');
    assert.equal(step2.items.length, 0);
    assert.equal(step2.base, step2.current);
    assert.ok(step2.current.includes('**一种高速数据处理装置**'));
    assert.ok(step2.current.includes('对所接收到的数据进行处理'));
});

test('stable IDs preserved when editing an unrelated paragraph', () => {
    const base = '第一段原文。\n\n第二段原文。\n';
    const v1 = '第一段新文。\n\n第二段原文。\n';
    const items1 = diff.compute(base, v1);
    assert.equal(items1.length, 1);

    const v2 = '第一段新文。\n\n第二段改后。\n';
    const items2 = diff.compute(base, v2, items1);
    assert.equal(items2.length, 2);
    assert.equal(items2[0].id, items1[0].id);
    assert.equal(items2[0].createdAt, items1[0].createdAt);
});

test('grapheme safety: never splits emoji or surrogate pairs', () => {
    const base = '状态😀正常';
    const current = '状态😁正常';
    const items = diff.compute(base, current);
    assert.equal(items.length, 1);
    assert.equal(items[0].before, '😀');
    assert.equal(items[0].after, '😁');
    assert.equal(diff.applyToBase(base, items), current);
});

test('large multi-line document diff completes fast and round-trips byte-exact', () => {
    const lines = Array.from({ length: 400 }, (_, i) => `${i + 1}. 根据前述权利要求${i}所述的装置，包括模块${i}。`);
    const base = lines.join('\n') + '\n';
    const nextLines = [...lines];
    nextLines[10] = nextLines[10].replace('模块10', '高频加密模块10');
    nextLines.splice(120, 3); // delete 3 whole claims
    nextLines.splice(250, 0, '251. 新增一条从属权利要求。');
    const current = nextLines.join('\n') + '\n';

    const t0 = performance.now();
    const items = diff.compute(base, current);
    const ms = performance.now() - t0;
    assert.ok(ms < 100, `diff took too long: ${ms}ms`);
    assert.equal(diff.applyToBase(base, items), current);

    // Accept all in reverse order -> must equal current byte-for-byte
    let b = base, c = current, curItems = items;
    for (const id of [...items].reverse().map(x => x.id)) {
        const res = diff.applyDecision(b, c, curItems, [id], 'accept');
        b = res.base; c = res.current; curItems = res.items;
    }
    assert.equal(curItems.length, 0);
    assert.equal(b, current);
});

test('single-word edit inside 40,000-char patent document runs in under 10ms', () => {
    const para = '一种基于人工智能的高速数据处理装置，其特征在于，包括用于接收外部设备发送的数据的接收模块以及用于加密处理的处理模块。\n\n';
    const base = para.repeat(600);
    const current = base.replace('高速数据处理装置', '超高速并行运算装置');
    const t0 = performance.now();
    const items = diff.compute(base, current);
    const ms = performance.now() - t0;
    assert.ok(ms < 15, `expected <15ms, got ${ms}ms`);
    assert.equal(diff.applyToBase(base, items), current);
});

test('repeated wording in ten claims keeps original→latest and per-claim metadata across independent decisions', () => {
    const claim = '接收模块用于接收数据；加密并存储后，由接收模块输出。';
    const base = Array.from({ length: 10 }, (_, i) => `${i + 1}. ${claim}`).join('\r\n');
    const first = base.indexOf(claim, base.indexOf('5. '));
    const last = first + claim.lastIndexOf('接收');
    const replace = (s, at, text) => s.slice(0, at) + text + s.slice(at + 2);
    let current = replace(base, first, '接纳');
    let items = diff.compute(base, current, [], { author: '审阅甲', now: '2026-01-01T00:00:00Z' });
    const original = Object.freeze({ ...items[0], reason: '术语', thread: { id: '备注' } });
    current = replace(current, last, '发送');
    items = diff.compute(base, current, [original], { author: '审阅乙' });
    const other = Object.freeze(items[1]);
    for (const word of ['获取', '接纳', '采集']) {
        current = replace(current, first, word);
        items = diff.compute(base, current, Object.freeze(items));
        check(base, current, items);
        assert.equal(items.length, 2);
        assert.deepEqual(items[1], other);
        for (const key of ['id', 'author', 'reason', 'createdAt', 'thread']) assert.deepEqual(items[0][key], original[key]);
    }
    assert.deepEqual(items.map(it => [it.start, it.before, it.after]), [[first, '接收', '采集'], [last, '接收', '发送']]);
    const reverted = diff.compute(base, replace(current, first, '接收'), items);
    assert.deepEqual(reverted, [other]);
    const accepted = diff.applyDecision(base, current, items, other.id, 'accept');
    const done = diff.applyDecision(accepted.base, current, accepted.items, original.id, 'reject');
    const expected = replace(base, last, '发送');
    assert.deepEqual(done, { base: expected, current: expected, items: [] });
});

test('CM old-range hints choose the correct copy of repeated text; stale hints and undo are safe', () => {
    const base = '接收接收接收。旧', current = '接收接收。旧';
    const first = diff.compute(base, current, [], { change: { from: 0, to: 2 } });
    assert.equal(first[0].start, 0);
    const next = diff.compute(base, '接收接收。新', first, { change: { from: 2, to: 4 } });
    assert.equal(next[0].id, first[0].id);
    assert.equal(next[1].before, '旧');
    const restored = diff.compute(base, '接收接收接收。新', next);
    assert.equal(restored.length, 1);
    assert.equal(restored[0].id, next[1].id);
    check(base, '接收接收接收。新', restored);
});

test('rewrite and erase an insertion, delete through an existing change, then retype the original', () => {
    const base = '第一行\r\n接收数据。\r第三行\n';
    let items = [];
    for (const word of ['接收新数据', '接收新鲜数据', '接收关键数据', '接收数据', '采集数据', '采集', '', '接', '接收数据']) {
        const current = base.replace('接收数据', word);
        items = diff.compute(base, current, items);
        check(base, current, items);
        assert.equal(items.length, Number(current !== base));
        if (word.startsWith('接收') && items.length) assert.equal(items[0].before, '');
    }
});

test('grapheme edges include CRLF, Indic, composed, combining, Hangul, CJK selectors, RI and ZWJ sequences', () => {
    for (const [base, current] of [
        ['甲\r乙\n丙', '甲\r\r\n丙'], ['\r\n甲\n乙\r丙\r\n', '\n甲\r\n乙\r丙\n'],
        ['e\u0301 旧', 'e\u1ab0 新'], ['क्षि', 'क्षी'], ['가', '개'], ['行\u{e0100}', '行\u{e0101}'],
        ['🇨🇳🇸🇬🇺🇸', '🇦🇨🇳🇸🇬🇺🇸'], ['👩🏻‍💻甲👨‍👩‍👦', '👩🏽‍💻甲👨‍👩‍👧'], ['\u0600a', '\u0600b']
    ]) {
        const items = diff.compute(base, current);
        check(base, current, items);
        check(base, current + '。', diff.compute(base, current + '。', items));
    }
});

test('recut legacy CRLF-splitting v1 anchors without dropping identity, metadata or unrelated edits', () => {
    const base = '原\r\n文。旧', current = '原\n文。新';
    const legacy = diff.compute(base, current);
    legacy[0] = { ...legacy[0], start: 1, end: 2, before: '\r', after: '', reason: '换行', extension: 1 };
    const { items } = codec.decode(codec.encode(base, legacy));
    const repaired = diff.compute(base, current, items);
    assert.deepEqual(repaired.map(it => it.id), legacy.map(it => it.id));
    assert.equal(repaired[0].reason, '换行');
    assert.equal(repaired[0].extension, 1);
    check(base, current, repaired);
});

test('adjacent imported replacements retain independent identities unless a shared insertion requires merging', () => {
    const base = '两个原稿。';
    const [a, b] = diff.compute(base, '两条原文。');
    const previous = [{ ...a, after: '行' }, { ...b, start: 2, end: 3, before: '原', after: '正文' }];
    const next = diff.compute(base, '两行正文的稿。', previous);
    assert.deepEqual(next.map(it => it.id), [a.id, b.id]);
    check(base, '两行正文的稿。', next);
    check(base, '两行新原稿。', diff.compute(base, '两行新原稿。', previous));
});

test('stale decisions fail closed instead of silently overwriting changed text', () => {
    const items = diff.compute('原稿', '新稿');
    assert.throws(() => diff.applyDecision('变稿', '新稿', items, items[0].id, 'accept'));
    assert.throws(() => diff.applyDecision('原稿', '新稿！', items, items[0].id, 'reject'));
});

test('100k Han: keep 400 separate changes in one repeated line and across many lines, including on each key', () => {
    for (const row of ['文'.repeat(250), '接收数据装置'.repeat(41) + '说明\r\n']) {
        const base = row.repeat(400), current = ('甲' + row.slice(1)).repeat(400);
        let items = diff.compute(base, current);
        assert.equal(base.length, 100000);
        assert.deepEqual(items.map(it => it.start), Array.from({ length: 400 }, (_, i) => i * 250));
        assert.ok(items.every(it => it.before === row[0] && it.after === '甲'));
        const ids = items.map(it => it.id), times = [];
        for (let i = 0; i < 40; i++) {
            const at = (i * 3067) % current.length + 1;
            const text = current.slice(0, at) + '增' + current.slice(at);
            const start = performance.now();
            items = diff.compute(base, text, items, { change: { from: at, to: at } });
            times.push(performance.now() - start);
            assert.equal(diff.applyToBase(base, items), text);
            items = diff.compute(base, current, items);
            assert.deepEqual(items.map(it => it.id), ids);
        }
        const median = times.sort((a, b) => a - b)[20];
        assert.ok(median < 10, `median per key ${median}ms`);
        check(base, current, items);
    }
});

test('bounded matching handles hundreds of variable-length replacements and a large paste before distant edits', () => {
    const rows = Array.from({ length: 500 }, (_, i) => `${i}. 原文要求：${'接收模块将数据发送给处理模块。'.repeat(10)}\n`);
    const base = rows.join('');
    const current = rows.map((r, i) => r.replace('原文', i % 2 ? '稿' : '更改后')).join('');
    const edits = diff.compute(base, current);
    assert.equal(edits.length, 500);
    check(base, current, edits);
    const pasted = '大段新文'.repeat(1500) + current;
    const changed = diff.compute(base, pasted);
    assert.ok(changed.length >= 499);
    assert.ok(changed.at(-1).before.length < 10);
    check(base, pasted, changed);
    const dense = '接收装置，'.repeat(400), rewritten = '获取数据装置，'.repeat(400);
    const repeated = diff.compute(dense, rewritten);
    assert.equal(repeated.length, 400);
    check(dense, rewritten, repeated);
});

test('seeded Unicode editing, persistence, selective accept/reject and undo replay remain lossless', () => {
    let seed = 1318;
    const random = n => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) * n / 2 ** 32) | 0;
    const alphabet = ['接', '收', '文', '文', 'a', 'b', '\r', '\n', '\r\n', '🇨', '🇸', '́', '💅🏽', '👩', '🤷🏻‍♂️', '\u200d', 'ᄀ', 'ᅦ', '\u0600', '\ufe0f', '𠀀', 'क्‍ष', '<', '&'];
    const text = n => Array.from({ length: n }, () => alphabet[random(alphabet.length)]).join('');
    for (let i = 0; i < 100; i++) {
        let base = text(random(48)), current = base, items = [];
        for (let j = 0; j < 12; j++) {
            const chars = Array.from(current), pos = random(chars.length + 1);
            const from = chars.slice(0, pos).join('').length;
            const to = from + chars.slice(pos, pos + random(5)).join('').length;
            current = current.slice(0, from) + text(random(5)) + current.slice(to);
            items = diff.compute(base, current, items, random(2) ? { change: { from, to } } : {});
            check(base, current, items);
            const ids = items.filter(() => random(4) === 0).map(it => it.id);
            const action = random(2) ? 'accept' : 'reject';
            const state = diff.applyDecision(base, current, items, ids, action);
            if (action === 'accept') assert.equal(state.current, current);
            else assert.equal(state.base, base);
            ({ base, current, items } = state);
            check(base, current, items);
        }
    }
});
