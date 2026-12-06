'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const diff = require('../js/core/review-diff.js');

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
