const { test } = require('node:test');
const assert = require('node:assert/strict');
const { diff, resolve, create } = require('../js/modules/review.js');

function roundTrip(base, draft) {
    const model = diff(base, draft);
    assert.equal(resolve(model, model.changes.map(() => 'accept')), draft);
    assert.equal(resolve(model, model.changes.map(() => 'reject')), base);
    return model;
}

test('preserves mixed EOLs, empty files, duplicate lines and trailing whitespace', () => {
    const inputs = ['', '\r\n', 'x', 'x\n', 'x\nx\nx', ' \n\r\r\n', 'z\r\nx\r\nx\n😀  '];
    for (const base of inputs) for (const draft of inputs) roundTrip(base, draft);
});

test('allows independent decisions but never interprets a pending change as an acceptance', () => {
    const model = roundTrip('a\nx\nb\nx\nc', 'a\ny\nb\nx\nz');
    assert.equal(model.changes.length, 2);
    assert.throws(() => resolve(model, ['reject']), /未完成/);
    assert.equal(resolve(model, ['accept', 'reject']), 'a\ny\nb\nx\nc');
});

test('large sparse edits stay independent, large unrelated blocks still round trip', () => {
    const a = Array.from({ length: 25000 }, (_, i) => `line ${i}\n`), b = [...a];
    for (const i of [3, 11111, 24000]) b[i] = `edit ${i}\n`;
    assert.equal(roundTrip(a.join(''), b.join('')).changes.length, 3);
    assert.equal(roundTrip('a\n'.repeat(25000), 'b\n'.repeat(25000)).changes.length, 1);
});

// Minimal DOM doubles to exercise the callbacks without starting Electron or saving a file.
class Element {
    constructor(tag) { this.tag = tag; this.children = []; this.events = {}; this.attrs = {}; }
    setAttribute(key, value) { this.attrs[key] = value; }
    addEventListener(name, fn) { this.events[name] = fn; }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren() { this.children.length = 0; }
    remove() { this.removed = true; }
    close() { this.open = false; }
    showModal() { this.open = true; }
    find(text) { return this.textContent === text ? this : this.children.map(n => n.find(text)).find(Boolean); }
}
test('dialog gates apply, supports changing all votes, back, cancel and identical drafts', t => {
    global.document = { body: new Element('body'), createElement: tag => new Element(tag) };
    t.after(() => { delete global.document; });
    const review = create('old\nkeep\nend'), calls = [];
    const callbacks = { onApply: value => calls.push(value), onBack: () => calls.push('back'), onCancel: () => calls.push('cancel') };
    const draft = '<b>literal</b>\nkeep\nchanged';
    let dialog = review.open(draft, callbacks);
    assert.equal(dialog.find('<b>literal</b>\n').children.length, 0);
    const apply = dialog.find('应用修订');
    assert.equal(apply.disabled, true); apply.events.click();
    dialog.find('接受').events.click(); assert.equal(apply.disabled, true);
    dialog.find('全部接受').events.click(); assert.equal(apply.disabled, false);
    dialog.find('全部拒绝').events.click(); apply.events.click(); apply.events.click();
    assert.deepEqual(calls, [review.base]);
    dialog = review.open(draft, callbacks); dialog.find('全部接受').events.click(); dialog.find('应用修订').events.click();
    dialog = review.open(draft, callbacks); dialog.find('继续编辑').events.click();
    dialog = review.open(draft, callbacks); dialog.find('取消修订').events.click();
    dialog = review.open(review.base, callbacks); dialog.find('应用修订').events.click();
    assert.deepEqual(calls, [review.base, draft, 'back', 'cancel', review.base]);
    assert.equal(review.open(review.base, {}).find('应用修订').disabled, true);
});
