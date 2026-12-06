'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const model = require('../js/modules/review-model.js');

// Independent reading-tree fixture, implementing only the DOM fields/mutations used here.
const doc = { createElement: tag => el(tag.toUpperCase()) };
function replaceWith(...nodes) {
    const parent = this.parentNode;
    parent.childNodes.splice(parent.childNodes.indexOf(this), 1, ...nodes);
    nodes.forEach(n => { n.parentNode = parent; }); this.parentNode = null;
}
const text = textContent => ({ nodeType: 3, textContent, ownerDocument: doc, replaceWith });
function el(tagName, ...children) {
    const node = { tagName, nodeType: 1, ownerDocument: doc, childNodes: [], replaceWith,
        get children() { return this.childNodes.filter(n => n.nodeType === 1); },
        get firstChild() { return this.childNodes[0]; },
        get textContent() { return this.childNodes.map(n => n.textContent).join(''); },
        append(child) { child.parentNode = this; this.childNodes.push(child); },
        querySelectorAll(selector) {
            assert.equal(selector, 'span.rv-line');
            return this.children.flatMap(n => [...(n.className === 'rv-line' ? [n] : []), ...n.querySelectorAll(selector)]);
        }
    };
    children.forEach(n => node.append(typeof n === 'string' ? text(n) : n)); return node;
}
const root = (...nodes) => el('DIV', ...nodes);
const p = s => el('P', s);
const b = s => ({ start: 0, end: s.length, text: s });
const accept = (src, items, ids = items.map(i => i.id)) => model.resolve(src, items, ids, 'accept');

test('ordinal alignment, CRLF, repeated paragraphs and preserved ATX/list delimiters', () => {
    const src = '##   重复。  ###  \r\n\r\n  重复。 \r\n\r\n  3.  重复。\r\n  4.  重复。  \r\n\r\n重复。';
    const h = el('H2', '重复。'), a = p('  重复。 '), li1 = el('LI', '重复。'), li2 = el('LI', '重复。'), z = p('重复。');
    const map = model.mapBlocks(src, root(h, a, el('OL', li1, li2), z));
    assert.equal(map.size, 5);
    for (const [node, block] of map) assert.equal(src.slice(block.start, block.end), node.textContent);
    const items = model.propose(src, [], map.get(li2), '修改。');
    assert.equal(items[0].before, '重复'); assert.equal(items[0].after, '修改');
    assert.equal(accept(src, items).source, src.replace('4.  重复', '4.  修改'));
});

test('blank-line-separated patent claims address the exact nested paragraph', () => {
    const claim = '一种装置，其特征在于，包括存储器。';
    const src = `1.  ${claim}\r\n\r\n2.  ${claim}\r\n`;
    const first = p(claim), second = p(claim);
    const map = model.mapBlocks(src, root(el('OL', el('LI', first, '\n'), el('LI', second, '\n'))));
    assert.equal(map.size, 2); assert.equal(map.get(second).start, src.lastIndexOf(claim));
    const items = model.propose(src, [], map.get(second), claim.replace('存储', '控制'));
    assert.equal(accept(src, items).source, `1.  ${claim}\r\n\r\n2.  一种装置，其特征在于，包括控制器。\r\n`);
});

test('exact DOM validation: no guessing after missing, reordered, nested or transformed nodes', () => {
    const src = '段落\n\n> 段落\n\n段落';
    const a = p('段落'), z = p('段落'), nested = p('段落');
    assert.deepEqual([...model.mapBlocks(src, root(a, el('BLOCKQUOTE', nested), z)).keys()], [a, z]);
    assert.equal(model.mapBlocks(src, root(a, z)).size, 0);
    assert.equal(model.mapBlocks(src, root(a, z, el('BLOCKQUOTE', nested))).size, 0);
    assert.equal(model.mapBlocks('段落', root(el('P', el('MARK', '段落')))).size, 0);
    assert.equal(model.mapBlocks('这是原文', root(p('不一样'))).size, 0);
    assert.equal(model.mapBlocks('段落\n\n<p>段落</p>', root(a, z)).size, 0);
    assert.equal(model.mapBlocks('[ref]: /url\n\n段落', root(a)).size, 0);
});

test('skip unsupported blocks while keeping nearby single-line plain blocks', () => {
    const src = '# 安全\n\n```foo\n安全\n```\n\n|甲|乙|\n|-|-|\n|安|全|\n\n[链接](url)\n\n- [x] 任务\n- 安全\n\n多行\n正文';
    const head = el('H1', '安全'), li = el('LI', '安全');
    const dom = root(head, el('PRE'), el('DIV', el('TABLE')), el('P', el('A', '链接')),
        el('UL', el('LI', el('INPUT'), '任务'), li), el('P', '多行', el('BR'), '正文'));
    assert.deepEqual([...model.mapBlocks(src, dom).keys()], [head, li]);
    for (const s of ['**强调**', 'a &amp; b', '`code`', 'https://example.com', '==高亮==', '$x$', '\\*escaped']) {
        assert.equal(model.mapBlocks(s, root(p(s))).size, 0, s);
    }
});

test('never writes structural syntax (including Markdown introduced at span boundaries)', () => {
    const src = 'alpha';
    for (const s of ['# head', '> quote', '- list', '2. list', '---', '```', '    indented', '[x](url)', '`code`',
        '<img src=x>', '&amp;', 'hello\rworld', '$formula$', '==mark==', '**bold**', '~~del~~', 'www.example.com',
        '   ', 'nul\x00here', 'invalid\uD800']) {
        assert.throws(() => model.propose(src, [], b(src), s), s);
    }
    const itemSrc = '- normal';
    for (const s of ['[x] task', '# heading', '- nested']) assert.throws(() => model.propose(itemSrc, [], {start:2,end:8,text:'normal'}, s));
    // Harmless punctuation, plain ampersands, Chinese IME output and decomposed accents are not syntax.
    const after = '变量_A；甲 & 乙，"e\u0301"！';
    assert.equal(accept(src, model.propose(src, [], b(src), after)).source, after);
});

test('accept, reject, projected combinations and reanchor without mutating inputs', () => {
    const src = 'foo 123 end';
    let items = model.propose(src, [], b(src), '!foo 123 end');
    const ins = items[0].id;
    items = model.propose(src, items, b(src), 'foo 1 end');
    const del = items[1].id;
    items = model.propose(src, items, b(src), 'foo 123 END');
    const rep = items[2].id, snapshot = JSON.stringify(items);
    const one = accept(src, items, [ins]);
    assert.deepEqual(one.items.map(i => one.source.slice(i.start, i.end)), ['23', 'end']);
    const two = model.resolve(one.source, one.items, [rep], 'reject');
    assert.equal(accept(two.source, two.items, [del]).source, '!foo 1 end');
    assert.equal(accept(src, items).source, '!foo 1 END');
    assert.deepEqual(model.resolve(src, items, [ins,del,rep], 'reject'), {source:src,items:[]});
    assert.equal(JSON.stringify(items), snapshot);
    assert.throws(() => model.propose(src, items, b(src), 'foo 103 end'));
    assert.throws(() => model.propose(src, items, b(src), 'foo 123 xend'));
    assert.throws(() => model.resolve(src, items, ['wrong-id'], 'reject'));
    assert.throws(() => accept('foX NEW end', items));
    assert.throws(() => model.propose(src, [], {start:0,end:3,text:'foo'}, 'x'));
});

test('source validation rejects tampered ranges, duplicates, and unsafe combined patches', () => {
    const item = { id:'x', before:'', after:'X', start:0, end:0 };
    for (const changes of [{start:-1}, {start:0.5}, {end:9}, {before:'A'}, {start:2,end:2}, {id:''}, {after:123}]) {
        assert.throws(() => model.validate('a😀z', [{...item, ...changes}]));
    }
    assert.throws(() => model.validate('# aaa', [item]));
    assert.throws(() => model.validate('A', [item,item]));
    const src = 'xwordy';
    const items = model.propose(src, [], b(src), '*wordy');
    assert.throws(() => model.propose(src, items, b(src), 'xword*'));
});

test('multiline plain claims preserve indentation, trailing break spaces, CRLF and repeated lines', () => {
    for (const kind of ['paragraph', 'tight', 'loose']) {
        const first = '一种装置，包括：', next = '接收模块；';
        const lines = el(kind === 'tight' ? 'LI' : 'P', first, el('BR'), next, el('BR'), next);
        const indent = kind === 'paragraph' ? '' : '   ';
        let src = `${first}  \r\n${indent}${next}\r\n${indent}${next}`, dom;
        if (kind === 'paragraph') dom = root(lines);
        else {
            src = '1. ' + src;
            if (kind === 'loose') { src += '\r\n\r\n2. 末项'; dom = root(el('OL',el('LI', lines, '\n'),el('LI', p('末项'),'\n'))); }
            else dom = root(el('OL', lines));
        }
        const defaultMap = model.mapBlocks(src, dom), pristine = [...lines.childNodes];
        assert.equal(defaultMap.size, kind === 'loose' ? 1 : 0);
        const map = model.mapBlocks(src, dom, {wrapLines:true});
        const spans = lines.children.filter(n => n.tagName === 'SPAN');
        assert.equal(spans.length, 3);
        assert.equal(map.get(spans[2]).start, src.lastIndexOf(next));
        assert.equal(model.mapBlocks(src, dom, {wrapLines:true}).has(spans[2]), true);
        assert.equal(lines.childNodes.length, 5);
        let items = model.propose(src, [], map.get(spans[0]), '一种电子装置，包括：');
        items = model.propose(src, items, map.get(spans[2]), '输出模块；');
        assert.equal(accept(src,items).source, src.replace('一种装置','一种电子装置').replace(/接收模块；(?![\s\S]*接收模块；)/,'输出模块；'));
        for (const unsafe of ['# heading', '- nested', '---']) assert.throws(() => model.propose(src,[],map.get(spans[2]),unsafe));
        model.mapBlocks(src, dom); assert.deepEqual(lines.childNodes, pristine);
    }
});

test('multiline mapping refuses authored wrappers, unknown markup, or incomplete trees', () => {
    const forged = el('SPAN', '一'); forged.className = 'rv-line';
    const para = el('P', forged, el('BR'), '二');
    assert.equal(model.mapBlocks('一\n二',root(para),{wrapLines:true}).size, 0);
    model.unwrapLines(root(para)); assert.equal(para.firstChild, forged);
    const mixed = el('P', '一', el('BR'), el('EM', '二'));
    assert.equal(model.mapBlocks('一\n*二*',root(mixed),{wrapLines:true}).size, 0);
    const clean = el('P', '一', el('BR'), '二');
    assert.equal(model.mapBlocks('一\n二\n\n# 三',root(clean,el('PRE')),{wrapLines:true}).size, 0);
    assert.equal(clean.firstChild.nodeType,3);
});

test('UTF-16 minimal edit keeps a complete emoji including shared surrogate half', () => {
    const src = 'a😀z', after = 'a😁z';
    const [item] = model.propose(src, [], b(src), after);
    assert.deepEqual([item.start,item.end,item.before,item.after], [1,3,'😀','😁']);
    assert.equal(accept(src,[item]).source, after);
});

test('revising a projected line merges legacy edits, preserves ID and other anchors, and undoes to zero', () => {
    const src = '1. same  \r\n   same\r\n\r\n2. same\r\n';
    const row = el('P', 'same', el('BR'), 'same'), last = p('same');
    const map = model.mapBlocks(src, root(el('OL', el('LI', row), el('LI', last))), {wrapLines:true});
    const base = map.get(row.children[2]), other = map.get(last), earlier = map.get(row.children[0]);
    let items = model.propose(src, [], base, '!same');
    const legacy = items[0];
    items = model.propose(src, items, base, 'same?');
    items = model.revise(src, items, other, 'tail');
    items = model.revise(src, items, earlier, 'longer same');
    const old = JSON.stringify(items), a = items[0], z = items.at(-1);
    for (const draft of ['!same?!', 'entirely different', 'same?', 'same?']) {
        const revised = model.revise(src, items, base, draft);
        assert.equal(revised.length, 3);
        assert.equal(revised[1].id, legacy.id); assert.equal(revised[1].createdAt, legacy.createdAt);
        assert.equal(revised[0], a); assert.equal(revised[2], z);
        assert.equal(accept(src, revised).source, `1. longer same  \r\n   ${draft}\r\n\r\n2. tail\r\n`);
        if (items.length === 4) assert.equal(JSON.stringify(items), old);
        items = revised;
    }
    assert.deepEqual(model.revise(src, items, base, 'same'), [a,z]);
    assert.deepEqual(model.revise(src, [a,z], base, 'same'), [a,z]);
});

test('revise creates UTF-16 anchors outside complete graphemes and rejects invalid drafts and anchors', () => {
    for (const [from, to] of [['e\u0301', 'e\u0308'], ['👩‍💻', '👨‍💻'], ['👍🏻', '👍🏽'], ['🇦🇺', '🇦🇹']]) {
        const src = '🌙' + from + 'z', draft = '🌙' + to + 'z';
        const [item] = model.revise(src, [], b(src), draft);
        assert.deepEqual([item.start,item.end,item.before,item.after], [2,2+from.length,from,to]);
        assert.equal(accept(src,[item]).source, draft);
    }
    const src = 'word', base = b(src), items = model.revise(src, [], base, 'words');
    for (const invalid of ['# heading', 'a\nb', '> quote', '**bold**', '\uDC00'])
        assert.throws(() => model.revise(src, items, base, invalid));
    assert.throws(() => model.revise(src, items, b('words'), 'next'));
    assert.throws(() => model.revise(src, [{...items[0], before:'forged'}], base, src));
    assert.throws(() => model.revise(src, [{...items[0], start:0, end:4, before:src, after:'# title'}], base, src));
});

function located(src, text, start = src.indexOf(text)) { return { start, end:start + text.length, text }; }

test('delete graphemes and ranges to empty, undo, retype and reject against the unchanged CRLF base', () => {
    const original = '甲e\u0301👩‍💻🇨🇳尾', src = `## ${original} ###  \r\n\r\n后记`, base = located(src, original);
    let items = [], id;
    for (const draft of ['甲e\u0301👩‍💻🇨🇳', '甲🇨🇳', '甲', '', '', '改', '', original]) {
        items = model.revise(src, items, base, draft);
        if (draft === original) { assert.deepEqual(items, []); break; }
        id ||= items[0].id; assert.equal(items[0].id, id);
        assert.equal(accept(src, items).source, draft ? `## ${draft} ###  \r\n\r\n后记` : '\r\n后记');
        assert.deepEqual(model.resolve(src, items, [id], 'reject'), {source:src, items:[]});
    }
});

test('pure full-block deletions survive copying only the marked MD, leaving no phantom heading, list or paragraph', () => {
    const codec = require('../js/core/review-codec.js');
    const src = '首段\r\n\r\n标题\r\n===\r\n\r\n  1)  第一项\r\n  2)  第二项\r\n\r\n尾段';
    let items = [];
    for (const text of ['首段','标题','第一项','第二项','尾段']) items = model.revise(src, items, located(src,text), '');
    const bytes = Buffer.from(codec.encode(src, items));
    const {base, items:restored} = codec.decode(Buffer.from(bytes).toString());
    assert.deepEqual(restored, items); assert.equal(base, src);
    assert.deepEqual(model.resolve(base, restored, restored.map(i=>i.id), 'reject'), {source:src,items:[]});
    const result = accept(base, restored);
    assert.deepEqual(result, {source:'\r\n\r\n\r\n', items:[]}); // unrelated blank separators are byte-exact
    assert.equal(codec.encode(result.source, []), result.source);
    for (const plain of ['独段','### 标题 ###','1. 独项','一段\r\n---']) {
        const match = plain.match(/独段|标题|独项|一段/)[0];
        assert.equal(accept(plain, model.propose(plain, [], located(plain,match), '')).source, '');
    }
});

test('promote a list continuation, reanchor other del/ins/replace edits and preserve unrelated source bytes', () => {
    const src = '# 标题\r\n\r\n  3)  头行  \r\n      中行  \r\n      尾行\r\n  4)  尾行\r\n\r\n```txt\r\n原样\r\n```\r\n';
    let items = [];
    const rows = [located(src,'头行'), located(src,'中行'), located(src,'尾行'), located(src,'尾行',src.lastIndexOf('尾行'))];
    for (const [j, draft] of ['', '', '新尾行', '末项'].entries()) items = model.revise(src,items,rows[j],draft);
    const one = accept(src,items,items.slice(0,2).map(i=>i.id));
    assert.equal(one.source, src.replace('头行  \r\n      中行  \r\n      ', ''));
    assert.deepEqual(one.items.map(i=>[i.start,i.before]), [[one.source.indexOf('尾行'),''],[one.source.lastIndexOf('尾行'),'尾行']]);
    assert.equal(accept(one.source,one.items).source,accept(src,items).source);
    assert.deepEqual(model.resolve(one.source,one.items,one.items.map(i=>i.id),'reject'), {source:one.source,items:[]});
});

test('accept last-row deletion without leaving a hard-break marker; earlier full deletion stays actionable', () => {
    for (const [src, after, final] of [['甲  \r\n乙','甲\r\n',''], ['1. 甲  \r\n   乙\r\n2. 丙','1. 甲\r\n2. 丙','2. 丙']]) {
        const first = model.revise(src, [], located(src,'甲'), '');
        const both = model.revise(src,first,located(src,'乙'),'');
        const next = accept(src,both,[both[1].id]);
        assert.equal(next.source, after); assert.equal(accept(next.source,next.items).source,final);
        assert.equal(accept(src,both).source,final);
    }
});

test('deleting a middle loose-list item keeps both CRLF blank separators and neighbour anchors', () => {
    const src = '1. 相同\r\n\r\n2. 中项\r\n\r\n3. 相同\r\n';
    let items = model.revise(src, [], located(src,'中项'), '');
    items = model.revise(src, items, located(src,'相同',src.lastIndexOf('相同')), '末项');
    const partial = accept(src,items,[items[0].id]);
    assert.equal(partial.source,src.replace('2. 中项\r\n',''));
    assert.equal(partial.items[0].start,partial.source.lastIndexOf('相同'));
    assert.equal(accept(partial.source,partial.items).source,accept(src,items).source);
});

test('decline a deletion if it would merge lists or reinterpret neighbouring Markdown', () => {
    const src = '- 前\n\n隔段\n\n- 后';
    assert.throws(() => model.revise(src,[],located(src,'隔段'),''));
    assert.throws(() => model.revise('前\n1. 一\n2. 二',[],located('前\n1. 一\n2. 二','一'),''));
    assert.throws(() => model.revise('- **强调**',[],located('- **强调**','强调'),''));
});

test('diffText computes minimal grapheme-safe diffs in O(N) without full document lexing', () => {
    assert.deepEqual(model.diffText('处理数据', '处理数据'), { changed: false, prefix: 4, oldEnd: 4, newEnd: 4, before: '', after: '' });
    assert.deepEqual(model.diffText('处理数据', '分析数据'), { changed: true, prefix: 0, oldEnd: 2, newEnd: 2, before: '处理', after: '分析' });
    assert.deepEqual(model.diffText('甲😀乙', '甲😁乙'), { changed: true, prefix: 1, oldEnd: 3, newEnd: 3, before: '😀', after: '😁' });
    assert.deepEqual(model.diffText('甲乙丙', ''), { changed: true, prefix: 0, oldEnd: 3, newEnd: 0, before: '甲乙丙', after: '' });
});

test('browser global uses real configured parser including custom math and highlight', () => {
    const env = vm.createContext({crypto: require('node:crypto').webcrypto});
    for (const f of ['lib/marked.min.js', 'js/modules/parser.js', 'js/modules/review-model.js']) {
        vm.runInContext(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'), env);
    }
    vm.runInContext('new MarkdownParser({}, {})', env);
    const src = '$$\nx\n$$\n\n正文。';
    const a = p('正文。'), map = env.ReviewModel.mapBlocks(src, root(el('DIV', 'x'), a));
    const edits = env.ReviewModel.propose(src, [], map.get(a), '新正文。');
    model.validate(src, edits); // sidecar validation in Node, without renderer extensions
    assert.equal(env.ReviewModel.resolve(src, edits, [edits[0].id], 'accept').source, '$$\nx\n$$\n\n新正文。');
});
