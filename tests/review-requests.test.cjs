'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequests } = require('../js/core/review-requests');

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mditor-qa-'));
    t.after(() => {
        assert.equal(path.dirname(root), os.tmpdir());
        assert.match(path.basename(root), /^mditor-qa-\w+$/);
        fs.rmSync(root, { recursive: true, force: true });
    });
    const file = path.join(root, 'Secret original.md'), selection = '修改其中这一句。\n「保留」';
    fs.writeFileSync(file, 'Private unrelated sentence\n' + selection);
    return { root, file, selection };
}

// Actual main IPC with local mock Electron and a disposable homedir. Neither a
// DSH instance nor a clipboard implementation is provided to these tests.
function harness(t, hidden = false) {
    const { root, file, selection } = fixture(t);
    const profile = path.join(root, 'profile'); fs.mkdirSync(profile);
    const frame = {}, event = { senderFrame: frame, sender: { id: 1, mainFrame: frame } };
    const other = { ...event, sender: { ...event.sender, id: 2 } }, handlers = {}, listeners = {}, launched = [];
    const args = hidden ? ['--mditor-qa-hidden', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=47123', '--user-data-dir=' + profile] : [];
    const paths = { temp: root, userData: profile };
    const electron = {
        app: {
            requestSingleInstanceLock: () => true, on: (name, cb) => { listeners[name] = cb; }, whenReady: () => ({ then() {} }),
            commandLine: { getSwitchValue: name => args.find(v => v.startsWith(`--${name}=`))?.split('=')[1] || '' },
            getPath: name => paths[name], setPath: (name, value) => { paths[name] = value; }, dock: { hide() {} }
        },
        shell: { openExternal: async url => { launched.push(url); } },
        ipcMain: { on() {}, handle: (name, fn) => { handlers[name] = fn; } }
    };
    const entry = require.resolve('../main'), local = require('node:module').createRequire(entry);
    const modules = { electron, os: { ...os, homedir: () => root }, child_process: { execFile: assert.fail } };
    const api = vm.runInNewContext(fs.readFileSync(entry, 'utf8') + '\n;({windowStates, bindFile})', {
        require: name => modules[name] || local(name), __dirname: path.dirname(entry), Buffer,
        process: { argv: ['mditor', ...args], cwd: process.cwd, getuid: process.getuid, platform: process.platform }
    });
    const state = { filePath: file };
    api.windowStates.set(1, state); api.windowStates.set(2, { filePath: file });
    const quit = listeners['will-quit']; t.after(quit);
    const inbox = path.join(hidden ? profile : path.join(root, '.mditor'), 'dsh-inbox');
    const call = (op, ...args) => handlers['review-' + op](event, file, ...args);
    const queued = id => path.join(inbox, id + '.json');
    const payload = id => JSON.parse(fs.readFileSync(queued(id), 'utf8'));
    return { root, file, selection, inbox, call, event, other, handlers, state, launched, queued, payload, api, quit };
}

test('main sends only the quoted selection and instruction as a draft; poll and cancel are window/path scoped', async t => {
    const f = harness(t), { call, file, selection, handlers, event, other } = f;
    assert.equal((await handlers['review-ask']({ ...event, senderFrame: {} }, file, selection)).ok, false);
    assert.equal((await handlers['review-ask'](event, file + '.md', selection)).ok, false);
    for (const text of ['', ' \n', '\0', '\ud800', 'a'.repeat(256 * 1024 + 1)]) assert.equal((await call('ask', text)).ok, false);
    assert.equal((await call('ask', selection, 'i'.repeat(8193))).ok, false);
    assert.equal(fs.existsSync(f.inbox), false);
    const response = await call('ask', selection, '保留数字');
    assert.equal(response.ok, true); assert.equal(response.opened, true);
    assert.deepEqual(f.launched, ['dsh://open']);
    const { id } = response, data = f.payload(id), result = path.join(data.cwd, 'result.md');
    assert.equal(data.filePath, null); assert.equal(data.id, id);
    assert.equal(path.dirname(data.cwd), f.root); assert.match(path.basename(data.cwd), /^mditor-rv-/);
    assert.ok(data.prompt.includes(JSON.stringify(selection)) && data.prompt.includes('保留数字') && data.prompt.includes(result));
    assert.ok(!JSON.stringify(data).includes('Secret original') && !data.prompt.includes('Private unrelated sentence'));
    if (process.platform !== 'win32') {
        assert.equal(fs.statSync(data.cwd).mode & 0o777, 0o700);
        assert.equal(fs.statSync(f.queued(id)).mode & 0o077, 0);
    }
    assert.deepEqual(await call('reply', id), { ok: true, pending: true });
    assert.equal((await call('reply', '../../bad')).ok, false);
    assert.equal((await handlers['review-reply'](other, file, id)).ok, false);
    assert.equal((await handlers['review-cancel'](other, file, id)).ok, false);
    const text = ' 新版本 😀。\r\n'; fs.writeFileSync(result, text);
    assert.deepEqual(await call('reply', id), { ok: true, text });
    assert.deepEqual(await call('reply', id), { ok: true, text });
    assert.equal(fs.readFileSync(file, 'utf8'), 'Private unrelated sentence\n' + selection);
    assert.equal((await call('cancel', id)).ok, true);
    assert.equal((await call('reply', id)).ok, false);
    assert.equal(fs.existsSync(data.cwd), false); assert.equal(fs.existsSync(f.queued(id)), false);
});

test('reply rejects invalid data, oversized file, directory, links and reserved markup; cleanup is nonrecursive', async t => {
    const { call, selection, payload } = harness(t);
    const { id } = await call('ask', selection), { cwd } = payload(id);
    const result = path.join(cwd, 'result.md'), unrelated = path.join(cwd, 'notes.md');
    fs.writeFileSync(unrelated, 'untouched');
    for (const text of ['\0', Buffer.from([0xff]), 'a'.repeat(1024 * 1024 + 1), '<!--mditor-review:v1:']) {
        fs.writeFileSync(result, text); assert.equal((await call('reply', id)).ok, false);
    }
    fs.unlinkSync(result); fs.mkdirSync(result);
    assert.equal((await call('reply', id)).ok, false); fs.rmdirSync(result);
    fs.linkSync(unrelated, result); assert.equal((await call('reply', id)).ok, false); fs.unlinkSync(result);
    if (process.platform !== 'win32') {
        fs.symlinkSync(unrelated, result); assert.equal((await call('reply', id)).ok, false); fs.unlinkSync(result);
    }
    fs.writeFileSync(result, ''); assert.equal((await call('reply', id)).pending, true);
    assert.equal((await call('cancel', id)).ok, true);
    assert.equal(fs.existsSync(result), false); assert.equal(fs.readFileSync(unrelated, 'utf8'), 'untouched');
});

test('switch and quit clean only owned requests; an altered draft is never unlinked', async t => {
    const f = harness(t), first = await f.call('ask', f.selection), second = await f.handlers['review-ask'](f.other, f.file, f.selection);
    const one = f.payload(first.id), two = f.payload(second.id);
    assert.notEqual(one.cwd, two.cwd);
    fs.writeFileSync(f.queued(first.id), 'changed');
    f.api.bindFile(f.state, null, null);
    assert.equal(fs.existsSync(one.cwd), false); assert.equal(fs.existsSync(two.cwd), true);
    assert.equal(fs.readFileSync(f.queued(first.id), 'utf8'), 'changed');
    f.quit(); assert.equal(fs.existsSync(two.cwd), false); assert.equal(fs.existsSync(f.queued(second.id)), false);
});

test('hidden QA sends only into the isolated profile without opening a URL', async t => {
    const f = harness(t, true), result = await f.call('ask', f.selection);
    assert.equal(result.ok, true); assert.equal(result.opened, false); assert.deepEqual(f.launched, []);
    assert.equal(f.payload(result.id).id, result.id); assert.equal(fs.existsSync(path.join(f.root, '.mditor')), false);
    f.quit(); assert.equal(fs.existsSync(f.queued(result.id)), false);
});

test('expiry invalidates polling; failed delivery never exposes diagnostics or leaves a result directory', async t => {
    const { root, file, selection } = fixture(t), owner = {};
    const registry = createRequests(root, async () => ({ success: true, opened: false }));
    const { id } = await registry.ask(owner, file, selection);
    assert.equal(registry.reply(owner, file + '.md', id).ok, false);
    const future = Date.now() + 31 * 60 * 1000; t.mock.method(Date, 'now', () => future);
    assert.equal(registry.reply(owner, file, id).ok, false); registry.close();
    const fail = createRequests(root, async () => { throw new Error(selection + file); });
    const bad = await fail.ask(owner, file, selection);
    assert.equal(bad.ok, false); assert.ok(!bad.error.includes(file) && !bad.error.includes(selection));
    assert.deepEqual(fs.readdirSync(root), [path.basename(file)]);
});
