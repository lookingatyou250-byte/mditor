'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const store = require('../js/core/review-store');
const modulePath = require.resolve('../js/core/review-store');
const read = file => fs.readFileSync(file, 'utf8');
const base = '# Title\r\n\r\nClaims 😀.\r\n', changed = base.replace('Claims', 'Tests');
const item = { id: 'a', start: base.indexOf('Claims'), end: base.indexOf('Claims') + 6, before: 'Claims', after: 'Tests', author: 'local', createdAt: '2026-01-01T00:00:00Z', reason: '', status: 'pending' };
function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mditor-review-test-'));
    t.after(() => { assert.equal(path.dirname(root), os.tmpdir()); assert.ok(path.basename(root).startsWith('mditor-review-test-')); fs.rmSync(root, { recursive: true, force: true }); });
    const file = path.join(root, 'claims.md'), side = file + '.revisions.json', log = side + '.txn';
    fs.writeFileSync(file, base, { mode: 0o640 });
    const load = (source = base) => store.load(file, file, source);
    const save = (token, items, from = base, to = base) => store.save(file, file, token, from, to, items);
    return { file, side, log, root, load, save };
}

function legacy(f) {
    const raw = JSON.stringify({ schemaVersion: 1, documentId: 'old', baseHash: store.hash(base), items: [item] });
    fs.writeFileSync(f.side, raw); return raw;
}
test('single-file portable propose, copy, rename, accept and reject across reopen', t => {
    const { file, side, load, save } = fixture(t), first = load();
    const second = save(first.token, [item]);
    const raw = read(file); assert.ok(raw.includes('Claims</del>')); assert.ok(raw.includes('Tests</ins>'));
    assert.notEqual(first.token, second.token); assert.equal(fs.existsSync(side), false);
    assert.deepEqual(load().items, [item]); assert.equal(load().token, second.token);
    const moved = file + '.md', copy = moved + '.md'; fs.copyFileSync(file, copy); fs.renameSync(copy, moved);
    const opened = store.load(moved, moved, base); assert.deepEqual(opened.items, [item]); assert.notEqual(opened.token, second.token);
    store.save(moved, moved, opened.token, base, base, []); assert.equal(read(moved), base);
    save(second.token, [], base, changed); assert.equal(read(file), changed); assert.deepEqual(load(changed).items, []);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o640);
});
test('bind path, markdown type, raw UTF-8 and stale tokens with identical logical base', t => {
    const { file, load, save } = fixture(t), left = load(), right = load();
    assert.throws(() => store.load(file + '.md', file, base)); assert.throws(() => store.load(file + '.txt', file + '.txt', base));
    const proposed = save(left.token, [item]); assert.throws(() => save(right.token, []));
    assert.throws(() => store.writeOrdinary(file, changed, proposed.diskHash));
    fs.writeFileSync(file, base); assert.throws(() => save(proposed.token, []));
    assert.throws(() => store.guardBaseline(file, store.hash(base), proposed.token));
    fs.writeFileSync(file, Buffer.from([0xff])); assert.throws(() => load('\ufffd'));
});
test('invalid records, edited tags, malformed or competing sidecar fail closed', t => {
    const f = fixture(t), first = f.load();
    for (const broken of [{ before: 'false' }, { status: 'accepted' }, { start: -1 }, { createdAt: null }]) {
        assert.throws(() => f.save(first.token, [{ ...item, ...broken }])); assert.equal(read(f.file), base);
    }
    const saved = f.save(first.token, [item]); legacy(f); assert.throws(() => f.load());
    fs.writeFileSync(f.side, '{'); assert.throws(() => f.save(saved.token, [])); assert.equal(read(f.side), '{');
    const broken = read(f.file).replace('Tests</ins>', 'Rest</ins>'); fs.writeFileSync(f.file, broken);
    assert.throws(() => f.load()); assert.throws(() => store.guardOrdinary(f.file)); assert.equal(read(f.file), broken);
});
test('ordinary saves and rename gates protect source, target, metadata and stale source', t => {
    const { file, side, log, load } = fixture(t); const version = load().token;
    store.guardBaseline(file, store.hash(base), version);
    assert.throws(() => store.writeOrdinary(file, changed, store.hash('stale')));
    fs.writeFileSync(log, 'corrupt');
    for (const f of [file, side, log]) assert.throws(() => store.guardOrdinary(f));
    assert.throws(() => store.writeOrdinary(file, changed, store.hash(base))); assert.equal(read(file), base);
    assert.throws(() => load()); assert.equal(read(log), 'corrupt');
});

test('reject document/metadata symlinks, including dangling ones', { skip: process.platform === 'win32' }, t => {
    const { file, side, save, load } = fixture(t), token = load().token;
    fs.symlinkSync(file + '.missing', side); assert.throws(() => save(token, [item])); assert.throws(() => store.guardOrdinary(file));
    const alias = file + '.md'; fs.symlinkSync(file, alias); assert.throws(() => store.load(alias, alias, base)); assert.equal(read(file), base);
    const disguised = file + '.txt'; fs.symlinkSync(file, disguised); assert.throws(() => store.guardOrdinary(disguised));
    const log = file + '.log', logAlias = log + '.txt'; fs.writeFileSync(log, 'old'); fs.symlinkSync(log, logAlias);
    store.writeOrdinary(logAlias, 'new'); assert.equal(read(log), 'new');
});

// Terminate a separate process at actual publication boundaries (no injected
// alternate store implementation). No finally blocks or cleanup run on exit.
function interrupt(f, stage) {
    legacy(f);
    const script = `const fs=require('node:fs'), [mod,file,stage,base]=process.argv.slice(1), store=require(mod);
      const side=file+'.revisions.json', journal=side+'.txn';
      for(const op of ['linkSync','renameSync','unlinkSync']) { const fn=fs[op]; fs[op]=(...args)=>{
        const value=fn(...args); if ((stage==='journal' && op==='linkSync' && args[1]===journal) ||
        (stage==='doc' && op==='renameSync' && args[1]===file) || (stage==='side' && op==='unlinkSync' && args[0]===side)) process.exit(72); return value; }; }
      store.load(file,file,base);`;
    const p = spawnSync(process.execPath, ['-e', script, modulePath, f.file, stage, base], { encoding: 'utf8' });
    assert.equal(p.status, 72, p.stderr); assert.ok(fs.existsSync(f.log));
}
for (const stage of ['journal', 'doc', 'side']) test('crash/restart immediately after publishing ' + stage, t => {
    const f = fixture(t); interrupt(f, stage);
    const reopened = f.load(); assert.deepEqual(reopened.items, [item]); assert.equal(store.decode(read(f.file)).base, base);
    assert.equal(fs.existsSync(f.log), false); assert.equal(fs.existsSync(f.side), false); assert.deepEqual(f.load(), reopened);
});
test('recover original v4.1.x journal before migrating or accepting', t => {
    const f = fixture(t), oldSide = store.hash(legacy(f)); fs.writeFileSync(f.file, changed);
    const record = { version: 1, name: path.basename(f.file), oldDoc: store.hash(base), newDoc: store.hash(changed), oldSide, next: null };
    fs.writeFileSync(f.log, JSON.stringify({ record, checksum: store.hash(JSON.stringify(record)) }));
    assert.deepEqual(f.load(changed).items, []); assert.equal(read(f.file), changed); assert.equal(fs.existsSync(f.side), false); assert.equal(fs.existsSync(f.log), false);
});
test('actual main IPC handlers bind tokens and ordinary writes to the sending window', async t => {
    const f = fixture(t), handlers = new Map(), frame = {};
    const event = { sender: { id: 3, mainFrame: frame }, senderFrame: frame }, other = { ...event, sender: { ...event.sender, id: 4 } };
    const main = require.resolve('../main'), localRequire = require('node:module').createRequire(main);
    const notices = [];
    const mockElectron = {
        app: { on() {}, requestSingleInstanceLock: () => true, getPath: () => f.root, whenReady: () => ({ then() {} }), addRecentDocument() {} },
        BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [3, 4, 5].map(id => ({ isDestroyed: () => false, webContents: { id, send: (topic, data) => notices.push([id, topic, data.filePath]) } })) },
        ipcMain: { on() {}, handle: (name, fn) => handlers.set(name, fn) },
        dialog: { showSaveDialog: async () => ({ filePath: path.join(f.root, 'copy.md') }) }
    };
    const states = require('node:vm').runInNewContext(read(main) + '\n;windowStates', {
        require: name => name === 'electron' ? mockElectron : localRequire(name), process, Buffer, console, __dirname: path.dirname(main)
    });
    states.set(3, {}); states.set(4, {});
    const call = (name, ...args) => handlers.get(name)(event, ...args);
    await call('read-file', f.file);
    const l = await call('review-load', f.file, base); assert.equal(l.ok, true);
    assert.equal((await handlers.get('review-load')({ ...event, senderFrame: {} }, f.file, base)).ok, false);
    await handlers.get('read-file')(other, f.file);
    assert.equal((await handlers.get('review-save')(other, f.file, l.token, base, base, [item])).ok, false);
    const saved = await call('review-save', f.file, l.token, base, base, [item]); assert.equal(saved.ok, true);
    assert.deepEqual(notices, [[4, 'review-changed', f.file]]);
    for (const forceDialog of [false, true]) assert.equal((await call('save-file', { content: changed, forceDialog })).success, false);
    const raw = read(f.file); assert.deepEqual(store.decode(raw).items, [item]);
    const copy = path.join(f.root, 'copy.md'); fs.writeFileSync(copy, raw);
    assert.equal((await call('save-file', { content: base, forceDialog: true })).success, false); fs.unlinkSync(copy);
    assert.equal((await call('save-file', { content: base, forceDialog: true })).success, true);
    assert.equal(read(copy), raw); assert.equal(read(f.file), raw);
    assert.equal((await call('rename-file', { oldPath: copy, newName: 'renamed.md' })).success, true);
    assert.equal(read(path.join(f.root, 'renamed.md')), raw);
    assert.equal((await call('read-file', f.file)).content, base);
    const reopened = await call('review-load', f.file, base);
    assert.equal((await call('review-save', f.file, reopened.token, base, changed, [])).ok, true);
    assert.equal((await call('save-file', { content: base, expectedPath: f.file + '.md' })).success, false);
    assert.equal((await call('save-file', { content: base, expectedPath: f.file })).success, true);
    assert.equal(read(f.file), base);
});
test('watcher emits logical text, notices pending-only edits and never forwards malformed markup', t => {
    const f = fixture(t), main = require.resolve('../main'), localRequire = require('node:module').createRequire(main);
    const initial = f.load(), notices = [], callbacks = {};
    const win = { isDestroyed: () => false, webContents: { id: 1, send: (topic, data) => notices.push([topic, data]) } };
    const fakeFs = { ...fs, watch: (_dir, _opts, cb) => { callbacks.watch = cb; return { on() {}, close() {} }; } };
    const electron = { app: { on() {}, requestSingleInstanceLock: () => true, getPath: () => f.root, whenReady: () => ({ then() {} }) }, ipcMain: { handle() {}, on() {} } };
    const api = require('node:vm').runInNewContext(read(main) + '\n;({windowStates, watchWindowFile, bindFile})', {
        require: n => n === 'electron' ? electron : n === 'fs' ? fakeFs : localRequire(n), process, Buffer, console,
        __dirname: path.dirname(main), setTimeout: fn => { callbacks.timer = fn; return 1; }, clearTimeout() {}
    });
    const state = {}; api.windowStates.set(1, state); api.bindFile(state, f.file, base); api.watchWindowFile(win, f.file);
    const event = () => { callbacks.watch('change', path.basename(f.file)); callbacks.timer(); return notices.pop(); };
    const pending = f.save(initial.token, [item]); assert.equal(event()[0], 'review-changed');
    const next = base.replace('Title', 'Title 2');
    f.save(pending.token, [{ ...item, start: item.start + 2, end: item.end + 2 }], base, next);
    const [topic, data] = event(); assert.equal(topic, 'file-externally-changed'); assert.equal(data.content, next);
    fs.writeFileSync(f.file, read(f.file).slice(0, -1)); assert.equal(event()[0], 'review-changed');
    assert.equal(state.fileHash, initial.diskHash);
});
test('independent sidecar change during recovery stops without repairing anything', t => {
    const f = fixture(t); interrupt(f, 'doc'); fs.writeFileSync(f.side, 'human changes'); const log = read(f.log);
    const disk = read(f.file); assert.throws(() => f.load()); assert.equal(read(f.side), 'human changes'); assert.equal(read(f.log), log); assert.equal(read(f.file), disk);
});
