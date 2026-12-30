'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { test } = require('node:test');
const { EditorState, EditorSelection } = require('@codemirror/state');
const { markdownLanguage } = require('@codemirror/lang-markdown');
const diff = require('../js/core/review-diff.js');
const { plainText, copyAll } = require('../js/modules/review-copy.js');
const script = fs.readFileSync(require.resolve('../js/modules/review-copy.js'), 'utf8');

function review(source, currentDoc) {
    const writes = [], notices = [];
    return {
        path: 'review.md', source, currentDoc, items: diff.compute(source, currentDoc), writes, notices,
        app: { async _copyPlainText(text) { writes.push(text); return true; } },
        _notify(text) { notices.push(text); }
    };
}

// Exercise the renderer entry point, including the capture phase that runs before CM.
function install(ui) {
    const listeners = {};
    const document = {
        addEventListener(name, listener, capture) { assert.equal(capture, true); listeners[name] = listener; }
    };
    const sandbox = {
        document, getSelection: () => ui.selection,
        MditorReviewEditor: { parseMarkdown: text => markdownLanguage.parser.parse(text) }
    };
    vm.runInNewContext(script, sandbox);
    sandbox.ReviewCopy.install(ui);
    return (opts = {}) => {
        const e = {
            type: 'keydown', target: ui.editor?.view.contentDOM || ui.root, key: 'c', metaKey: true,
            preventDefault() { this.defaultPrevented = true; },
            stopImmediatePropagation() { this.stopped = true; },
            ...opts
        };
        listeners[e.type](e);
        assert.equal(e.stopped, e.defaultPrevented);
        return !!e.defaultPrevented;
    };
}

function live(ui, ...ranges) {
    const lf = s => s.replace(/\r\n/g, '\n');
    const state = EditorState.create({
        doc: lf(ui.currentDoc), selection: EditorSelection.create(ranges.map(([a, b]) => EditorSelection.range(a, b))),
        extensions: [EditorState.allowMultipleSelections.of(true)]
    });
    const contentDOM = el('div');
    ui.editing = true;
    ui.editor = {
        view: { state, contentDOM, hasFocus: true }, items: diff.compute(lf(ui.source), lf(ui.currentDoc)),
        isComposing: () => false, getSelection: () => state.selection.main
    };
    return install(ui);
}

test('plain prose removes real markup but not punctuation, ordered claims, code or whitespace', () => {
    const text = '# **标题**  \r\n\r\n1. **一种装置**，包括：\n   - *接收*模块和[链接](https://x/y)\t  \n\n' +
        '>   前**（加粗）**后 ==高亮==、~~着重~~ `a_b * b`，2 ** 3 ** 4  \n\n' +
        '```md\r\n# 不是标题\r\n**不是粗体**\r\n```\r\n';
    assert.equal(plainText(text), '标题  \r\n\r\n1. 一种装置，包括：\n   接收模块和链接\t  \n\n' +
        '  前（加粗）后 高亮、着重 a_b * b，2 ** 3 ** 4  \n\n# 不是标题\r\n**不是粗体**\r\n');
    assert.equal(plainText(' \n\t\n\r\n   '), ' \n\t\n\r\n   ');
    assert.equal(plainText('内部含代码**「运行 `npm **test**` 命令」**后继续'), '内部含代码「运行 npm **test** 命令」后继续');
    assert.equal(plainText(''), '');
});

test('plain prose preserves visible labels, literals, escaped punctuation and entities', () => {
    assert.equal(plainText('![图](photo) [**链接**][ref] [附录] <https://a.com> \\* &amp; &#x3c; <br>好\n\n[ref]: https://x'),
        '图 链接 [附录] https://a.com * & < \n好\n\n');
    assert.equal(plainText('|a|b|\r\n|---|---|\r\n|1|**2**|\r\n'), 'a\tb\r\n1\t2\r\n');
    assert.equal(plainText('a [not link]\n\n```text\n[not link]: test\n```'), 'a [not link]\n\n[not link]: test');
});

test('copyAll uses latest and marked Markdown independently of original/preview display and CRLF offsets', async () => {
    const ui = review('# 标题\r\n\r\n**旧稿**\r\n结尾', '# 标题\r\n\r\n**新文**\r\n');
    ui.showOriginal = true;
    assert.equal(await copyAll(ui, false), true);
    ui.previewClean = true;
    assert.equal(await copyAll(ui, true), true);
    assert.deepEqual(ui.writes, ['标题\r\n\r\n新文\r\n', '# 标题\r\n\r\n**<del>旧稿</del><ins>新文</ins>**\r\n<del>结尾</del>']);
    const empty = review('删掉 <全部> &', '');
    await copyAll(empty, true);
    assert.deepEqual(empty.writes, ['<del>删掉 &lt;全部&gt; &amp;</del>']);
    ui.app.isEditMode = true;
    assert.equal(await copyAll(ui, false), false);
});

test('marked text reconstructs both versions without private review metadata', async () => {
    const docs = ['', '# **头**\r\na', ' a\n\n中\t  \r\n尾', 'a😀b', 'A短B\nC\rD', '<literal>&', '4. # foo', '新稿\n\n\r\n', '\r\n', '\n'];
    for (const source of docs) for (const current of docs) {
        const ui = review(source, current);
        await copyAll(ui, true);
        const reconstruct = keep => ui.writes[0].replace(/<(ins|del)>([\s\S]*?)<\/\1>/g, (_, tag, text) =>
            tag === keep ? text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&') : '');
        assert.equal(reconstruct('del'), source);
        assert.equal(reconstruct('ins'), current);
    }
});

test('Cmd+C, Ctrl+Shift+C and a native copy use logical CM offsets through deleted widgets', () => {
    const ui = review('# 标题\r\n\r\n**正文旧稿**与已删除的段落。', '# 标题\r\n\r\n**正文新文**与段落。');
    const doc = ui.currentDoc.replace(/\r\n/g, '\n');
    const key = live(ui, [doc.indexOf('。'), doc.indexOf('文')]); // backward selection starts in bold
    assert.equal(key(), true);
    assert.equal(key({ key: 'C', ctrlKey: true, metaKey: false, shiftKey: true }), true);
    assert.deepEqual(ui.writes, ['文新文与段落', '文<del>旧稿</del><ins>新文</ins>**与<del>已删除的</del>段落']);
    const data = new Map();
    assert.equal(key({ type: 'copy', clipboardData: { setData: data.set.bind(data) } }), true);
    assert.deepEqual([...data], [['text/plain', '文新文与段落']]);
    assert.equal(ui.writes.length, 2);
});

test('multi-range and partially selected revisions never expand to the rest of the document', () => {
    const ui = review('头 旧段落 尾部 [链接](https://x.com)', '头 新增内容 尾部 [链接](https://x.com)');
    const key = live(ui, [3, 5], [ui.currentDoc.indexOf('链'), ui.currentDoc.length]);
    key(); key({ shiftKey: true });
    assert.deepEqual(ui.writes, ['增内\n链接', '<ins>增内</ins>\n链接](https://x.com)']);
    live(ui, [2, 3])({ shiftKey: true });
    assert.equal(ui.writes.at(-1), '<ins>新</ins>');
    live(ui, [2, 6])({ shiftKey: true });
    assert.equal(ui.writes.at(-1), '<del>旧段落</del><ins>新增内容</ins>');
    const edge = review('前选中后', '选中');
    live(edge, [0, 1])({ shiftKey: true });
    live(edge, [1, 2])({ shiftKey: true });
    live(edge, [0, 2])({ shiftKey: true });
    assert.deepEqual(edge.writes, ['选', '中', '<del>前</del>选中<del>后</del>']);
});

test('a protected deletion only is not a request for CM to copy its entire line', () => {
    const ui = review('头删尾', '头尾');
    const key = live(ui, [1, 1]);
    assert.equal(key(), false);
    ui.editor.getSelection = () => ({ from: 1, to: 1, protectedDel: true });
    assert.equal(key(), true);
    assert.equal(key({ shiftKey: true }), true);
    assert.deepEqual(ui.writes, ['', '<del>删</del>']);
});

test('unrelated inputs, source editing, IME and non-copy shortcuts are never intercepted', () => {
    const ui = review('旧', '新');
    const key = live(ui, [0, 1]);
    for (const opts of [{ key: 'x' }, { altKey: true }, { isComposing: true }, { metaKey: false },
        { target: el('textarea') }, { target: { ...el('div'), isContentEditable: true } }]) {
        assert.equal(key(opts), false);
    }
    ui.editor.isComposing = () => true;
    assert.equal(key(), false);
    ui.editor.isComposing = () => false;
    ui.editor.view.hasFocus = false;
    assert.equal(key({ target: el('div') }), false);
    ui.app.isEditMode = true;
    assert.equal(key(), false);
    assert.deepEqual(ui.writes, []);
});

// Minimal DOM shape for read-only range clipping, including selections entirely
// within one revision, where a browser Range's common ancestor is a text node.
function el(name, ...children) {
    const [localName, cls] = name.split('.');
    const node = {
        nodeType: 1, tagName: localName.toUpperCase(), localName,
        matches(selector) { return selector.split(', ').includes(cls ? `${name}[data-rv-id]` : name); },
        closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector); },
        contains(child) { return !!child && (this === child || this.contains(child.parentElement)); },
        childNodes: children.map(child => typeof child === 'string' ? { nodeType: 3, data: child } : child)
    };
    for (const child of node.childNodes) child.parentElement = node;
    return node;
}

test('read-only ranges clip boundary text nodes, retain normal strikethrough and omit deleted words', () => {
    const ui = review('旧', '新');
    const removed = el('del.rv-del', el('strong', '旧文'));
    const inserted = el('ins.rv-added', '新 & 文');
    removed.dataset = inserted.dataset = { rvId: ui.items[0].id };
    const first = el('p', '开头  ', removed, inserted, el('del', '普通删除线'));
    const last = el('p', '结尾。');
    ui.root = el('div', first, '\n', last);
    const range = {
        commonAncestorContainer: ui.root, intersectsNode: () => true,
        startContainer: first.childNodes[0], startOffset: 1,
        endContainer: last.childNodes[0], endOffset: 1
    };
    ui.selection = { rangeCount: 1, getRangeAt: () => range };
    const key = install(ui);
    key(); key({ shiftKey: true });
    assert.deepEqual(ui.writes, ['头  新 & 文普通删除线\n\n结', '头  <del>旧文</del><ins>新 &amp; 文</ins>普通删除线\n\n结']);
    range.commonAncestorContainer = range.startContainer = range.endContainer = removed.childNodes[0].childNodes[0];
    range.endOffset = 2;
    key(); key({ shiftKey: true });
    assert.deepEqual(ui.writes.slice(2), ['', '<del>文</del>']);
    ui.showOriginal = true;
    assert.equal(key(), false);
    ui.showOriginal = false;
    ui.previewClean = true;
    range.commonAncestorContainer = range.startContainer = range.endContainer = last.childNodes[0];
    key({ shiftKey: true });
    assert.equal(ui.writes.at(-1), '尾');
    assert.equal(ui.notices.length, 1);
    range.commonAncestorContainer = el('div');
    assert.equal(key(), false);
});
