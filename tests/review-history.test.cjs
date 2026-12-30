'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const review = require('../js/core/review-store');
const codec = require('../js/core/review-codec');
const { createHistory } = require('../js/core/review-history');

const base = '\uFEFF# 私密草案\r\n第一项 😀\n';
const item = { start: base.indexOf('第一项'), end: base.indexOf('第一项') + 3, before: '第一项', after: '修改后的第一项',
    id: 'one', createdAt: '2026-01-01T00:00:00Z', reason: '', author: 'local', status: 'pending' };
const changed = base.replace(item.before, item.after);
const marked = codec.encode(base, [item]);
const read = file => fs.readFileSync(file, 'utf8');

function fixture(t) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mditor-qa-'));
    t.after(() => {
        assert.equal(path.dirname(tmp), os.tmpdir());
        assert.ok(/^mditor-qa-\w+$/.test(path.basename(tmp)));
        fs.rmSync(tmp, { recursive: true, force: true });
    });
    const docs = path.join(tmp, 'documents'), profile = path.join(tmp, 'profile');
    fs.mkdirSync(docs); fs.mkdirSync(profile);
    const file = path.join(docs, '草案.md'), other = path.join(docs, 'other.MD');
    fs.writeFileSync(file, base); fs.writeFileSync(other, marked);
    const history = createHistory(profile), root = path.join(profile, 'review-history');
    return { tmp, docs, profile, file, other, history, root, dir: path.join(root, review.hash(file)) };
}

function main(f, args = []) {
    const handlers = {}, frame = {}, event = { sender: { id: 1, mainFrame: frame }, senderFrame: frame };
    const state = { filePath: f.file }, recent = [], paths = { userData: f.profile, temp: f.tmp };
    const win = { isDestroyed: () => false };
    const app = {
        requestSingleInstanceLock: () => true, on() {}, whenReady: () => ({ then() {} }),
        getPath: name => paths[name], setPath: (name, value) => { paths[name] = value; },
        commandLine: { getSwitchValue: name => args.find(v => v.startsWith(`--${name}=`))?.split('=')[1] || '' },
        addRecentDocument: name => recent.push(name), exit: code => { throw new Error(`exit:${code}`); }, dock: { hide() {} }
    };
    const dialog = { showOpenDialog: async () => ({ filePaths: [f.other] }) };
    const electron = { app, dialog, ipcMain: { handle: (name, fn) => { handlers[name] = fn; }, on() {} },
        BrowserWindow: { getAllWindows: () => [], fromWebContents: () => win } };
    const script = require.resolve('../main'), local = require('node:module').createRequire(script);
    const api = vm.runInNewContext(read(script) + '\n;({windowStates, hiddenQA, recordRecent})', {
        require: n => n === 'electron' ? electron : local(n),
        process: { argv: ['mditor', ...args], platform: process.platform, getuid: process.getuid, cwd: process.cwd },
        Buffer, __dirname: path.dirname(script)
    });
    api.windowStates.set(event.sender.id, state);
    const call = (name, ...args) => handlers['review-' + name](event, ...args);
    return { ...api, event, handlers, call, state, dialog, paths, recent };
}

test('real IPC: rapid propose → accept all → restore → reject all; preserves each exact preimage, newest unique first', t => {
    const f = fixture(t), { call, state } = main(f);
    const versions = () => call('versions', f.file).versions;
    const save = (old, next, items) => call('save', f.file, state.reviewToken, old, next, items);
    assert.equal(call('load', f.file, base).ok, true);
    assert.equal(save(base, base, []).ok, true);
    assert.equal(versions().length, 0);
    assert.equal(fs.existsSync(f.root), false);
    assert.equal(save(base, base, [item]).ok, true);
    assert.equal(read(f.file), marked);
    assert.equal(save(base, changed, []).ok, true);
    assert.equal(read(f.file), changed);
    const [beforeAccept, original] = versions();
    assert.equal(beforeAccept.count, 1); assert.equal(beforeAccept.bytes, Buffer.byteLength(marked));
    assert.equal(original.bytes, Buffer.byteLength(base)); assert.equal(original.count, 0);
    assert.ok(beforeAccept.createdAt > original.createdAt);
    assert.equal(new Date(beforeAccept.createdAt).toISOString(), beforeAccept.createdAt);
    const restored = call('version', f.file, beforeAccept.id);
    assert.equal(restored.base, base); assert.deepEqual(restored.items, [item]);
    assert.equal(save(changed, restored.base, restored.items).ok, true);
    assert.equal(read(f.file), marked);
    assert.equal(save(base, base, []).ok, true);
    assert.equal(read(f.file), base);
    assert.equal(versions().length, 3);
    assert.deepEqual(versions().map(v => call('version', f.file, v.id).base), [base, changed, base]);
    assert.equal(versions()[0].count, 1);
    assert.deepEqual(fs.readdirSync(f.docs).sort(), [path.basename(f.file), path.basename(f.other)].sort());
    assert.deepEqual(fs.readdirSync(f.root), [review.hash(f.file)]);
    assert.ok(fs.readdirSync(f.dir).every(name => name.endsWith('.rv')));
    if (process.platform !== 'win32') {
        assert.equal(fs.statSync(f.dir).mode & 0o077, 0);
        assert.equal(fs.statSync(path.join(f.dir, versions()[0].id + '.rv')).mode & 0o077, 0);
    }
});

test('stale, bad/forged and no-op saves never snapshot; snapshots publish before document rename', t => {
    const f = fixture(t), ipc = main(f), { call, event, handlers } = ipc;
    const { token } = call('load', f.file, base);
    assert.equal(call('save', f.other, token, base, changed, []).ok, false);
    assert.equal(call('save', f.file, token + 'x', base, changed, []).ok, false);
    assert.equal(call('save', f.file, token, changed, changed, []).ok, false);
    assert.equal(call('save', f.file, token, base, base, [{ ...item, start: -1 }]).ok, false);
    assert.equal(handlers['review-save']({ ...event, senderFrame: {} }, f.file, token, base, changed, []).ok, false);
    fs.writeFileSync(f.file, marked);
    assert.equal(call('save', f.file, token, base, changed, []).ok, false);
    assert.equal(fs.existsSync(f.root), false);
    fs.writeFileSync(f.file, base);
    const rename = fs.renameSync;
    let checked = false;
    t.mock.method(fs, 'renameSync', (src, dst) => {
        if (dst === f.file) {
            checked = true;
            assert.equal(f.history.read(f.file, f.history.list(f.file)[0].id).base, base);
        }
        return rename(src, dst);
    });
    // An additional renderer argument must not override the pre-write hook.
    assert.equal(call('save', f.file, token, base, changed, [], null).ok, true);
    assert.equal(checked, true);
});

test('snapshot publication failure is fail-closed and redacted; an intervening write is never overwritten', t => {
    const f = fixture(t), { call } = main(f);
    const { token } = call('load', f.file, base);
    const rename = fs.renameSync;
    const hook = t.mock.method(fs, 'renameSync', (src, dst) => {
        if (dst.endsWith('.rv')) throw new Error('private text ' + base + f.file);
        return rename(src, dst);
    });
    const result = call('save', f.file, token, base, changed, []);
    assert.equal(result.ok, false); assert.ok(!result.error.includes(base) && !result.error.includes(f.file));
    assert.equal(read(f.file), base); assert.deepEqual(fs.readdirSync(f.dir), []);
    hook.mock.restore();
    assert.throws(() => review.save(f.file, f.file, token, base, changed, [], () => fs.writeFileSync(f.file, 'external')));
    assert.equal(read(f.file), 'external');
});

test('per-path limits, dedup, expiry and explicit clear; reads never create or prune', t => {
    const f = fixture(t), history = createHistory(f.profile, { maxVersions: 3, maxBytes: 8, maxAgeMs: 5000 });
    let now = Date.now(); t.mock.method(Date, 'now', () => now);
    const list = () => history.list(f.file), texts = () => list().map(e => history.read(f.file, e.id).base);
    for (const raw of ['a', 'b', 'c', 'd', 'b']) history.snapshot(f.file, raw, 0);
    assert.deepEqual(texts(), ['b', 'd', 'c']);
    history.snapshot(f.file, '中文', 0); assert.deepEqual(texts(), ['中文', 'b', 'd']);
    history.snapshot(f.file, 'e', 0); assert.deepEqual(texts(), ['e', '中文', 'b']);
    assert.throws(() => history.snapshot(f.file, '123456789', 0));
    history.snapshot(f.other, 'e', 0);
    const old = list()[0].id;
    assert.throws(() => history.read(f.other, old)); assert.throws(() => history.read(f.file, '../../bad'));
    now += 6000;
    assert.deepEqual(list(), []); assert.throws(() => history.read(f.file, old));
    assert.equal(fs.readdirSync(f.dir).length, 3);
    history.snapshot(f.file, 'new', 0); assert.equal(fs.readdirSync(f.dir).length, 1);
    history.snapshot(f.other, 'other', 0);
    const { call, handlers, event } = main(f);
    assert.equal(call('versions', f.other).ok, false); assert.equal(call('clear-versions', f.other).ok, false);
    assert.equal(handlers['review-clear-versions']({ ...event, senderFrame: {} }, f.file).ok, false);
    assert.equal(call('version', f.file, list()[0].id).ok, true);
    assert.equal(call('clear-versions', f.file).ok, true); assert.deepEqual(list(), []);
    assert.equal(history.list(f.other).length, 1); assert.equal(read(f.file), base);
});

test('corrupt or linked versions fail closed; a linked history root cannot write beside the document', { skip: process.platform === 'win32' }, t => {
    const f = fixture(t), h = f.history;
    fs.symlinkSync(f.docs, f.root); assert.throws(() => h.snapshot(f.file, base, 0));
    assert.equal(fs.readdirSync(f.docs).length, 2); fs.unlinkSync(f.root);
    h.snapshot(f.file, base, 0);
    const id = h.list(f.file)[0].id, target = path.join(f.dir, id + '.rv');
    fs.writeFileSync(target, base.replace('草', '文')); assert.throws(() => h.read(f.file, id));
    fs.unlinkSync(target); fs.symlinkSync(f.file, target); assert.throws(() => h.read(f.file, id));
    h.clear(f.file); assert.equal(read(f.file), base);
});

test('native picker reads logical latest of portable or legacy revisions without migrating, rebinding or recording recents', async t => {
    const f = fixture(t), { call, state, dialog, recent } = main(f);
    call('load', f.file, base);
    const before = { ...state };
    const compare = () => call('compare-file', f.file);
    let result = await compare();
    assert.equal(result.current, changed); assert.equal(result.fileName, path.basename(f.other));
    assert.deepEqual(Object.keys(result).sort(), ['current', 'fileName', 'ok']);
    assert.deepEqual(state, before); assert.deepEqual(recent, []); assert.equal(read(f.other), marked);
    fs.writeFileSync(f.other, base);
    const side = f.other + '.revisions.json';
    const legacy = JSON.stringify({ schemaVersion: 1, documentId: 'test', baseHash: review.hash(base), items: [item] });
    fs.writeFileSync(side, legacy); assert.equal((await compare()).current, changed);
    assert.equal(read(side), legacy); assert.equal(read(f.other), base);
    fs.writeFileSync(side + '.txn', 'bad'); assert.equal((await compare()).ok, false);
    assert.equal(read(side + '.txn'), 'bad'); assert.deepEqual(state, before);
    assert.equal(fs.existsSync(f.root), false);
    dialog.showOpenDialog = async () => ({ canceled: true }); result = await compare();
    assert.equal(result.ok, false); assert.equal(result.canceled, true);
    dialog.showOpenDialog = async () => ({ filePaths: [f.file] }); assert.equal((await compare()).ok, false);
    dialog.showOpenDialog = async () => { state.filePath = f.other; return { filePaths: [f.other] }; };
    assert.equal((await compare()).ok, false);
});

test('QA mode is explicit, restricted to private temp profiles and loopback; no recent docs', t => {
    const f = fixture(t), normal = main(f);
    assert.equal(normal.hiddenQA, false); normal.recordRecent(f.file); assert.deepEqual(normal.recent, [f.file]);
    const args = ['--mditor-qa-hidden', '--remote-debugging-port=12345', '--remote-debugging-address=127.0.0.1'];
    assert.throws(() => main(f, args), /exit:1/);
    assert.throws(() => main(f, [...args, '--user-data-dir=' + os.tmpdir()]), /exit:1/);
    assert.throws(() => main(f, [...args.slice(0, -1), '--remote-debugging-address=0.0.0.0', '--user-data-dir=' + f.profile]), /exit:1/);
    const isolated = main(f, [...args, '--user-data-dir=' + fs.realpathSync(f.profile)]);
    assert.equal(isolated.hiddenQA, true); isolated.recordRecent(f.file); assert.deepEqual(isolated.recent, []);
    assert.equal(isolated.paths.userData, fs.realpathSync(f.profile));
});

test('preload only exposes one native file from a trusted drop onto the compare target', async t => {
    const f = fixture(t), { handlers, event } = main(f);
    let api, drop, expire;
    const electron = {
        contextBridge: { exposeInMainWorld: (_, value) => { api = value; } },
        ipcRenderer: { invoke: (name, ...args) => handlers[name](event, ...args) }
    };
    vm.runInNewContext(read(require.resolve('../preload')), {
        require: () => electron, process, window: { addEventListener: (_, handler) => { drop = handler; } },
        setTimeout: fn => { expire = fn; }
    });
    const dropped = { isTrusted: true, composedPath: () => [{ id: 'rv-other' }], dataTransfer: { files: [{ path: f.other }] } };
    for (const arg of [f.other, { path: f.other }, true]) assert.equal((await api.reviewCompareFile(f.file, arg)).ok, false);
    drop({ ...dropped, isTrusted: false }); assert.equal((await api.reviewCompareFile(f.file, true)).ok, false);
    drop({ ...dropped, composedPath: () => [] }); assert.equal((await api.reviewCompareFile(f.file, true)).ok, false);
    drop(dropped); expire(); assert.equal((await api.reviewCompareFile(f.file, true)).ok, false);
    drop(dropped); assert.equal((await api.reviewCompareFile(f.file, true)).current, changed);
    assert.equal((await api.reviewCompareFile(f.file, true)).ok, false);
    assert.equal((await api.reviewCompareFile(f.file)).current, changed);
});
