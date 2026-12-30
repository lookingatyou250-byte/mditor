'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const diff = require('../js/core/review-diff.js');

let api, EditorSelection;
const previousWindow = globalThis.window;
before(async () => {
    api = await import('../js/modules/review-editor.src.js');
    ({ EditorSelection } = await import('@codemirror/state'));
    globalThis.window = { ReviewDiff: diff };
});
after(() => {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
});

// Use the production CM6 state, Markdown parser, history, effects and change
// sets. Only the rendering surface and browser input coordinates are stubbed.
function editor(base, current = base, items = []) {
    const ed = new api.MditorReviewEditor();
    ed.events = [];
    ed.onStateChange = event => ed.events.push(event);
    const view = ed.view = {
        state: ed._createState(base, current, items),
        dispatch(spec) {
            const tr = spec.startState ? spec : view.state.update(spec);
            view.state = tr.state;
            ed._updateSnapshot({ state: tr.state, docChanged: tr.docChanged, changes: tr.changes, transactions: [tr] }, false);
        },
        setState(state) { view.state = state; },
        // Test fixtures for horizontal motion use single-unit LTR characters.
        moveByChar(range, forward) { return EditorSelection.cursor(range.head + (forward ? 1 : -1)); },
        posAndSideAtCoords({ x, y }) { return { pos: x, assoc: y }; },
        get viewport() { return { from: 0, to: view.state.doc.length }; }
    };
    return ed;
}

function checkProjections(ed) {
    const raw = ed.getCurrentDoc(), lf = ed.view.state.sliceDoc();
    assert.equal(raw.replace(/\r\n?/g, '\n'), lf);
    assert.equal(diff.applyToBase(ed.getBaseDoc(), ed.getItems()), raw);
    assert.equal(diff.applyToBase(ed.getBaseDoc().replace(/\r\n?/g, '\n'), ed.items), lf);
    for (let i = 0; i <= lf.length; i++) {
        const rawPos = ed.toExternalOffset(i);
        assert.equal(ed.toInternalOffset(rawPos), i);
        assert.equal(raw.slice(0, rawPos).replace(/\r\n?/g, '\n'), lf.slice(0, i));
    }
    for (const it of ed.items) assert.equal(lf.slice(it.curStart, it.curEnd), it.after);
    for (const it of ed.getItems()) assert.equal(raw.slice(it.curStart, it.curEnd), it.after);
}

test('double click selects Chinese words and technical compounds on either half of each glyph', () => {
    for (const [text, word] of [
        ['其中所述接收模块用于获取信号。', '接收模块'], ['- **接收模块**，用于接收数据；', '接收模块'],
        ['通过***接收模块***，获取', '接收模块'], ['[接收模块](somewhere)', '接收模块'],
        ['处理模块与存储器连接', '处理模块'], ['根据权利要求1所述', '权利要求'],
        ['今天我们一起学习中文。', '学习'], ['天气晴朗，适合散步', '，'], ['请使用API_42。', 'API_42'],
        ['你好👩‍💻，世界。', '👩‍💻'], ['段落内容。'.repeat(20000) + '接收模块。', '接收模块']
    ]) {
        const ed = editor(text), view = ed.view;
        const { atoms } = api.buildLivePreviewDecos(view, []);
        const first = text.indexOf(word);
        for (let i = first; i < first + word.length; i++) {
            for (const assoc of [-1, 1]) {
                const range = api.wordAt(view.state, { pos: i + (assoc < 0 ? 1 : 0), assoc }, atoms);
                assert.deepEqual([range.from, range.to], [first, first + word.length], word);
            }
        }
    }
});

test('double-click drag extends in both directions; plain drag and triple click stay native', () => {
    const text = '发送模块、接收模块、检测模块';
    const { view } = editor(text);
    const event = (clientX, detail = 2) => ({ clientX, clientY: 1, detail, button: 0 });
    const { atoms } = api.buildLivePreviewDecos(view, []);
    for (const count of [1, 3]) assert.equal(api.mouseSelection(view, event(6, count), atoms, []), null);
    const start = event(6), style = api.mouseSelection(view, start, atoms, []);
    for (const [hit, anchor, head] of [[start, 5, 9], [event(1), 9, 0], [event(11), 5, text.length]]) {
        const range = style.get(hit, false, false).main;
        assert.deepEqual([range.anchor, range.head], [anchor, head]);
    }
    const extended = style.get(start, true, false).main;
    assert.deepEqual([extended.anchor, extended.head], [0, 9]);
    view.compositionStarted = true;
    assert.equal(api.mouseSelection(view, start, atoms, []), null);
});

test('a gesture starting on a red widget anchors exactly to its source position', () => {
    const { view } = editor('一种装置');
    const del = { dataset: { rvId: 'd' }, contains: node => node === del, closest: () => del };
    const event = { target: del, button: 0, detail: 2, clientX: 1, clientY: 1 };
    const { atoms } = api.buildLivePreviewDecos(view, []);
    const style = api.mouseSelection(view, event, atoms, [{ id: 'd', curStart: 2 }]);
    const start = style.get(event, false, false).main;
    assert.ok(start.empty && start.head === 2);
    const drag = style.get({ clientX: 4, clientY: 1 }, false, false).main;
    assert.deepEqual([drag.anchor, drag.head], [2, 4]);
});

test('editing or selecting bold text never reveals delimiters; syntax edits do remain accessible', () => {
    const text = '通过**接收模块**，获取';
    const { view } = editor(text);
    const hidden = items => {
        const { atoms } = api.buildLivePreviewDecos(view, items);
        const result = [];
        atoms.between(0, text.length, (from, to) => result.push([from, to]));
        return result;
    };
    for (const selection of [{ anchor: 5 }, { anchor: 4, head: 8 }]) {
        view.dispatch({ selection });
        assert.deepEqual(hidden([]), [[2, 4], [8, 10]]);
        assert.deepEqual(hidden([{ curStart: 4, curEnd: 8 }]), [[2, 4], [8, 10]]);
        assert.deepEqual(hidden([{ curStart: 8, curEnd: 8 }]), [[2, 4], [8, 10]]);
        assert.deepEqual(hidden([{ curStart: 3, curEnd: 4 }]), [[8, 10]]);
    }
    assert.match(api.MditorReviewEditor.parseMarkdown(text).toString(), /StrongEmphasis/);
});

test('arrows cross one visible glyph at a time, Shift maintains anchor, backspace preserves the pair', () => {
    const ed = editor('通过**接收模块**，获取');
    const { view } = ed, { atoms } = api.buildLivePreviewDecos(view, []);
    const noDel = () => false;
    for (const [pos, dir, expected] of [[8, 1, 11], [11, -1, 8], [4, -1, 1], [1, 1, 4]]) {
        view.dispatch({ selection: { anchor: pos } });
        assert.ok(api.moveAcrossSyntax(view, atoms, dir, noDel, false));
        assert.equal(ed.getSelection().head, expected);
    }
    view.dispatch({ selection: { anchor: 4 } });
    for (let i = 0; i < 4; i++) api.moveAcrossSyntax(view, atoms, 1, noDel, true);
    assert.equal(ed.getSelection().text, '接收模块');
    assert.equal(ed.getSelection().anchor, 4);
    view.dispatch({ selection: { anchor: 4 } });
    assert.ok(api.deleteAcrossSyntax(view, atoms, -1, noDel));
    assert.equal(ed.getCurrentDoc(), '通**接收模块**，获取');
    assert.ok(ed.undo());
    view.dispatch({ selection: { anchor: 8 } });
    assert.ok(api.deleteAcrossSyntax(view, atoms, 1, noDel));
    assert.equal(ed.getCurrentDoc(), '通过**接收模块**获取');
});

test('replaceRange consumes LF offsets, never persists composition, and isolates a single undo step', () => {
    const ed = editor('开头\r\n通过**接收模块**。\n下一行\r末行');
    const { view } = ed;
    const from = view.state.sliceDoc().indexOf('接收');
    view.dispatch({ selection: { anchor: from + 4, head: from } });
    assert.equal(ed.getSelection().text, '接收模块');
    assert.equal(ed.toExternalOffset(from), from + 1);
    view.compositionStarted = true;
    assert.equal(ed.replaceRange(from, from + 4, '临时'), false);
    assert.equal(ed.restoreSnapshot('变更', []), false);
    view.compositionStarted = false;
    assert.equal(ed.replaceRange(-1, 0, 'x'), false);
    assert.equal(ed.replaceRange(from, from + 4, '接收模块'), false);
    assert.ok(ed.replaceRange(from, from + 4, '处理模块'));
    assert.equal(ed.getCurrentDoc(), '开头\r\n通过**处理模块**。\n下一行\r末行');
    checkProjections(ed);
    view.dispatch({ changes: { from: from + 4, insert: 'A' }, userEvent: 'input.type' });
    assert.ok(ed.undo());
    assert.ok(ed.getCurrentDoc().includes('**处理模块**'));
    assert.ok(ed.undo());
    assert.equal(ed.getCurrentDoc(), ed.getBaseDoc());
    assert.equal(ed.getSelection().text, '接收模块');
    assert.ok(!ed.canUndo());
    assert.ok(ed.redo());
    assert.ok(ed.getCurrentDoc().includes('**处理模块**'));
    assert.ok(ed.events.at(-1).isHistory);
});

test('mixed endings survive multiline paste, joined typing, comparison, undo and redo', () => {
    const base = '甲\r\n乙\n丙\r丁\r\n戊';
    const ed = editor(base), { view } = ed;
    assert.ok(ed.replaceRange(2, 3, '乙\r\n增'));
    assert.equal(ed.getCurrentDoc(), '甲\r\n乙\n增\n丙\r丁\r\n戊');
    checkProjections(ed);
    assert.ok(ed.undo());
    assert.equal(ed.getCurrentDoc(), base);
    assert.ok(ed.replaceRange(0, view.state.doc.length, '序言\n甲\n乙\n丙\n丁\n戊'));
    assert.equal(ed.getCurrentDoc(), '序言\r\n' + base);
    checkProjections(ed);
    assert.ok(ed.undo());
    assert.ok(ed.replaceRange(0, view.state.doc.length, '甲\n乙\n新\n丁\n戊'));
    assert.equal(ed.getCurrentDoc(), base.replace('丙', '新'));
    checkProjections(ed);
    assert.ok(ed.undo());
    for (const from of [0, 1]) view.dispatch({ changes: { from, insert: '\n' }, userEvent: 'input.type' });
    const typed = '\r\n\r\n' + base;
    assert.equal(ed.getCurrentDoc(), typed);
    assert.ok(ed.undo());
    assert.equal(ed.getCurrentDoc(), base);
    assert.ok(ed.redo());
    assert.equal(ed.getCurrentDoc(), typed);
    checkProjections(ed);
});

test('adjacent lone CR and LF may not fuse into a single break when text between them is deleted', () => {
    const base = '甲\r乙\n丙';
    const ed = editor(base);
    assert.ok(ed.replaceRange(2, 3, ''));
    assert.equal(ed.view.state.sliceDoc(), '甲\n\n丙');
    assert.equal(ed.getCurrentDoc(), '甲\r\r\n丙');
    checkProjections(ed);
    assert.ok(ed.undo());
    assert.equal(ed.getCurrentDoc(), base);
});

test('undoing replacement into clean text restores prior IDs, author and reason', () => {
    const base = '甲\r\n乙', current = '甲\r\n乙方';
    const items = diff.compute(base, current).map(it => ({ ...it, author: '作者', reason: '合同主体' }));
    const ed = editor(base, current, items);
    assert.ok(ed.replaceRange(0, ed.view.state.doc.length, base));
    assert.deepEqual(ed.getItems(), []);
    assert.ok(ed.undo());
    assert.deepEqual(ed.getItems(), items);
    assert.ok(ed.redo());
    assert.equal(ed.getCurrentDoc(), base);
});

test('snapshot + base-only accept are independent history events with exact review metadata and notifications', () => {
    const base = '第一段\r\n第二段\n末段', current = base.replace('第二', '另一个');
    const ed = editor(base, current);
    const originalItems = structuredClone(ed.getItems());
    assert.equal(ed.restoreSnapshot(base, originalItems), false);
    assert.equal(ed.events.length, 0);
    assert.ok(ed.restoreSnapshot(current, []));
    assert.equal(ed.getCurrentDoc(), current);
    assert.equal(ed.getBaseDoc(), current);
    assert.ok(ed.events.at(-1).baseChanged);
    assert.ok(ed.undo());
    assert.deepEqual(ed.getItems(), originalItems);
    assert.equal(ed.getBaseDoc(), base);
    assert.equal(ed.events.length, 2);
    const nextBase = '另存\n的文稿\r\n', nextText = nextBase.replace('文稿', '文字');
    const nextItems = diff.compute(nextBase, nextText).map(it => ({ ...it, author: '测试', reason: '术语' }));
    assert.ok(ed.restoreSnapshot(nextBase, nextItems));
    assert.equal(ed.getCurrentDoc(), nextText);
    ed.applyDecision(nextItems.map(it => it.id), 'accept');
    assert.equal(ed.getBaseDoc(), nextText);
    assert.equal(ed.getItems().length, 0);
    assert.ok(ed.undo());
    assert.deepEqual(ed.getItems(), nextItems);
    assert.ok(ed.undo());
    assert.deepEqual(ed.getItems(), originalItems);
    assert.ok(ed.redo());
    ed.applyDecision(nextItems.map(it => it.id), 'reject');
    assert.equal(ed.getCurrentDoc(), nextBase);
    assert.ok(ed.undo());
    assert.deepEqual(ed.getItems(), nextItems);
    checkProjections(ed);
    ed.reset('新文件', '新文件');
    assert.equal(ed.canUndo(), false);
    assert.equal(ed.canRedo(), false);
});

test('large CRLF documents index all item endpoints and bound decoration work to the viewport', () => {
    const line = '0123456789 接收模块 abcdefghij\r\n';
    const count = 4000, base = line.repeat(count);
    const items = Array.from({ length: count }, (_, i) => ({ id: `r${i}`, start: i * line.length, end: i * line.length + 1, before: '0', after: '甲' }));
    const ed = editor(base, diff.applyToBase(base, items), items);
    const visible = api.buildReviewDecos({ state: ed.view.state, viewport: { from: 50000, to: 50700 } }, ed.items);
    assert.ok(visible.size > 10 && visible.size < 150);
    for (let i = 0; i < count; i++) {
        assert.equal(ed.items[i].curStart, i * (line.length - 1));
        assert.equal(ed.toExternalOffset(ed.items[i].curEnd), items[i].end);
    }
    const fence = '```\n' + 'abc\n'.repeat(25000) + '```';
    const { view } = editor(fence);
    const decos = api.buildLivePreviewDecos({ state: view.state, viewport: { from: 0, to: 400 } }, []);
    assert.ok(decos.decorations.size <= 230);
});
