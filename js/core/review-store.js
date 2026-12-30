'use strict';

// Main-process only. All checks and commits run synchronously, so a second
// window in this single-instance app cannot interleave a write between them.
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const codec = require('./review-codec');
const { isBinaryBuffer } = require('./fileTypes');

const MiB = 1024 * 1024;
const SOURCE_LIMIT = 20 * MiB, SIDE_LIMIT = 8 * MiB, JOURNAL_LIMIT = 2 * SIDE_LIMIT + MiB;
const hash = data => createHash('sha256').update(data).digest('hex');
const digest = data => data === null ? null : hash(data);
const isMarkdown = file => typeof file === 'string' && /\.(md|markdown|mkd|mdown|mdx)$/i.test(file);
const isMetadata = file => /\.revisions\.json(?:\.txn)?$/i.test(file) || /^\.mditor-review-.*\.tmp$/i.test(path.basename(file));
const side = file => file + '.revisions.json';
const journal = file => side(file) + '.txn';
const fail = message => { throw new Error(message); };
const conflict = () => fail('文件或修订已变更。为保护数据，已停止写入；请重新打开并检查。');

function stat(file) {
    try { return fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
function regular(info) {
    if (!info?.isFile() || info.nlink !== 1) fail('为了安全，修订不支持目录、符号链接或多重硬链接。');
}
function read(file, limit, optional = false) {
    const info = stat(file);
    if (optional && !info) return null;
    // A crash between link(tmp, metadata) and unlink(tmp) can leave two names.
    // Metadata is only ever replaced/unlinked, never modified through a hardlink.
    if (!isMetadata(file) || !info?.isFile()) regular(info);
    if (info.size > limit) fail('文件超过修订存储大小限制。');
    const bytes = fs.readFileSync(file);
    const text = bytes.toString('utf8');
    if (bytes.length > limit || !Buffer.from(text).equals(bytes) || text.includes('\0')) fail('文件不是有效的 UTF-8 文本，已保留原文件。');
    return text;
}
function checkText(text) {
    if (typeof text !== 'string' || Buffer.byteLength(text) > SOURCE_LIMIT || text.includes('\0') || Buffer.from(text).toString('utf8') !== text) fail('正文必须为有效的 UTF-8 文本（最多 20 MB）。');
}
function syncDir(file) {
    if (process.platform === 'win32') return; // Node cannot fsync a directory handle on Windows.
    const fd = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function checkHash(file, expected, limit) {
    if (digest(read(file, limit, true)) !== expected) conflict();
}
// expected=null means create, never overwrite. Stage and fsync in the same
// directory; never accept temp/backup/destination paths from the journal.
function replace(file, text, expected, limit) {
    checkHash(file, expected, limit);
    if (expected !== null) fs.accessSync(file, fs.constants.W_OK);
    if (text === null) {
        if (expected !== null) { fs.unlinkSync(file); syncDir(file); }
        return;
    }
    const tmp = path.join(path.dirname(file), `.mditor-review-${randomUUID()}.tmp`);
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
        try {
            fs.writeFileSync(fd, text, 'utf8');
            if (expected !== null) fs.fchmodSync(fd, stat(file).mode & 0o777);
            fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        checkHash(file, expected, limit);
        if (expected === null) fs.linkSync(tmp, file); else fs.renameSync(tmp, file);
    } finally {
        try { fs.unlinkSync(tmp); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    syncDir(file);
}
function document(file, base, raw) {
    if (raw === null) return { items: [], documentId: null };
    const data = JSON.parse(raw);
    if (!data || data.schemaVersion !== 1 || typeof data.documentId !== 'string' || !data.documentId || data.baseHash !== hash(base)) fail(`修订格式无效或正文哈希不匹配：${path.basename(side(file))}。请保留两个文件并人工检查。`);
    codec.validateItems(base, data.items);
    return data;
}
function makeToken(file, base, raw) { return hash(JSON.stringify([path.resolve(file), hash(base), digest(raw)])); }
function bound(current, file) {
    if (!isMarkdown(file) || !path.isAbsolute(file) || !current || path.resolve(current) !== path.resolve(file)) fail('只能操作当前窗口已打开的 Markdown 文件。');
    return path.resolve(file);
}
// Recovery never writes Markdown. Before the document rename the old pair is
// authoritative. After it, roll forward only a matching sidecar, or stop on
// any ambiguous third version. Read the document normally even on conflict.
function recover(file, source) {
    const raw = read(journal(file), JOURNAL_LIMIT, true);
    if (raw === null) return;
    const envelope = JSON.parse(raw), j = envelope.record;
    const sha = s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
    if (!j || envelope.checksum !== hash(JSON.stringify(j)) || j.version !== 1 || j.name !== path.basename(file) || !sha(j.oldDoc) || !sha(j.newDoc) || j.oldDoc === j.newDoc || !(j.oldSide === null || sha(j.oldSide)) || !(j.next === null || (typeof j.next === 'string' && Buffer.byteLength(j.next) <= SIDE_LIMIT))) fail('修订事务日志无效，已保留全部文件。');
    const docHash = hash(source), currentSide = digest(read(side(file), SIDE_LIMIT, true));
    if (docHash === j.oldDoc && currentSide === j.oldSide) {
        // Transaction never reached the Markdown rename; nothing to undo.
    } else if (docHash === j.newDoc && (currentSide === j.oldSide || currentSide === digest(j.next))) {
        document(file, source, j.next);
        if (currentSide !== digest(j.next)) replace(side(file), j.next, currentSide, SIDE_LIMIT);
    } else { conflict(); }
    replace(journal(file), null, hash(raw), JOURNAL_LIMIT);
}
// Consume a validated v4.1.x sidecar only after its portable replacement is
// durable. Reuse the old transaction envelope (new side = absent), so recovery
// recognizes precisely the old and committed pairs, never a third version.
function migrate(file, disk, sideRaw, items) {
    const next = codec.encode(disk, items);
    checkText(next);
    const oldDoc = hash(disk), oldSide = hash(sideRaw);
    const record = { version: 1, name: path.basename(file), oldDoc, newDoc: hash(next), oldSide, next: null };
    const log = JSON.stringify({ record, checksum: hash(JSON.stringify(record)) });
    checkHash(file, oldDoc, SOURCE_LIMIT);
    checkHash(side(file), oldSide, SIDE_LIMIT);
    if (next !== disk) {
        replace(journal(file), log, null, JOURNAL_LIMIT);
        checkHash(side(file), oldSide, SIDE_LIMIT);
        replace(file, next, oldDoc, SOURCE_LIMIT);
    }
    checkHash(file, hash(next), SOURCE_LIMIT);
    replace(side(file), null, oldSide, SIDE_LIMIT);
    if (next !== disk) replace(journal(file), null, hash(log), JOURNAL_LIMIT);
    return next;
}
function loaded(file, disk, items) {
    return { ok: true, token: makeToken(file, disk, null), diskHash: hash(disk), items };
}
function load(current, requested, source) {
    const file = bound(current, requested);
    checkText(source);
    let disk = read(file, SOURCE_LIMIT);
    const decoded = codec.decode(disk);
    if (decoded.base !== source) conflict();
    recover(file, disk);
    const legacy = read(side(file), SIDE_LIMIT, true);
    if (legacy === null) return loaded(file, disk, decoded.items);
    if (decoded.items.length) conflict();
    const { items } = document(file, source, legacy);
    disk = migrate(file, disk, legacy, items);
    return loaded(file, disk, items);
}
// Unlike load(), a comparison must never recover a journal or migrate a sidecar.
function readForComparison(file) {
    file = bound(file, file);
    if (stat(journal(file))) fail('比较稿有待恢复的事务，请先单独打开该文件。');
    const raw = read(file, SOURCE_LIMIT);
    if (isBinaryBuffer(Buffer.from(raw))) fail('不能比较二进制文件。');
    const decoded = codec.decode(raw);
    const legacy = read(side(file), SIDE_LIMIT, true);
    if (legacy === null) return decoded;
    if (decoded.items.length) conflict();
    return { base: decoded.base, items: document(file, decoded.base, legacy).items };
}
function save(current, requested, token, oldSource, newSource, items, beforeWrite) {
    const file = bound(current, requested);
    checkText(oldSource); checkText(newSource);
    if (stat(journal(file)) || stat(side(file))) conflict();
    const disk = read(file, SOURCE_LIMIT);
    if (token !== makeToken(file, disk, null)) conflict();
    const previous = codec.decode(disk);
    if (previous.base !== oldSource) conflict();
    const next = codec.encode(newSource, items);
    checkText(next);
    if (disk !== next) {
        // Only validated, changed review saves have a preimage. replace() still
        // checks the disk hash after the snapshot and again before the rename.
        beforeWrite?.(file, disk, previous.items.length);
        if (stat(journal(file)) || stat(side(file))) conflict();
        replace(file, next, hash(disk), SOURCE_LIMIT);
    }
    return { ok: true, token: makeToken(file, next, null), diskHash: hash(next) };
}
// Every non-review write/rename checks BOTH ends, including malformed or
// dangling metadata. Don't migrate, fork, detach, or 'repair' a review implicitly.
function guardOrdinary(file, allowEmbedded = false) {
    if (!file) return;
    if (isMetadata(file) || stat(side(file)) || stat(journal(file))) fail('存在修订记录或恢复日志；请先处理修订，再保存、另存或重命名。');
    const info = stat(file);
    if (info && (isMarkdown(file) || info.isSymbolicLink() || info.nlink !== 1)) {
        // A symlink named notes.txt can still point to claims.md or a sidecar.
        // Leave unrelated code/log symlinks alone; hardlinks cannot be resolved
        // to a unique other name, but atomic Markdown writes never follow one.
        if (isMarkdown(file)) {
            regular(info);
            if (!allowEmbedded && codec.reserved(read(file, SOURCE_LIMIT))) fail('存在内嵌修订；请先接受或拒绝修订，再改写正文。');
        }
        else if (info.isSymbolicLink()) {
            const target = fs.realpathSync(file);
            if (isMetadata(target) || isMarkdown(target) || stat(side(target)) || stat(journal(target))) fail('不能通过链接改写 Markdown 或修订文件。');
        } else if (info.nlink !== 1) fail('多重硬链接可能与修订文档共享数据，已停止写入。');
    }
}
function guardBaseline(file, expectedHash, token) {
    if (!isMarkdown(file)) return;
    checkHash(file, expectedHash, SOURCE_LIMIT);
    // A sidecar that was removed externally is a conflict too. guardOrdinary
    // already established that neither metadata file exists on disk now.
    if (token && token !== hash(JSON.stringify([path.resolve(file), expectedHash, null]))) conflict();
}
function writeOrdinary(file, source, expectedHash) {
    guardOrdinary(file);
    if (!isMarkdown(file)) { fs.writeFileSync(file, source, 'utf8'); return; }
    checkText(source);
    if (codec.reserved(source)) fail('不能以普通保存创建或覆盖修订标记。');
    // For Save As, the native dialog explicitly approved replacing the target.
    if (expectedHash === undefined) expectedHash = ordinaryTargetHash(file);
    replace(file, source, expectedHash, SOURCE_LIMIT);
}
// Only an unmodified logical view with a current, path-bound token may copy
// or rename marked bytes. Never overwrite a marked destination.
function transferSource(file, expectedHash, token, logical) {
    guardOrdinary(file, true);
    guardBaseline(file, expectedHash, token);
    if (!isMarkdown(file)) return null;
    const disk = read(file, SOURCE_LIMIT), decoded = codec.decode(disk);
    if (hash(disk) !== expectedHash) conflict();
    if (!decoded.items.length) return null;
    if (token !== makeToken(file, disk, null) || (logical !== undefined && decoded.base !== logical)) conflict();
    return disk;
}
function ordinaryTargetHash(file) {
    const raw = read(file, SOURCE_LIMIT, true);
    if (raw !== null && codec.reserved(raw)) conflict();
    return digest(raw);
}
function copyMarked(file, dest, raw) {
    if (!isMarkdown(dest)) fail('带修订文档必须保存为 Markdown 文件。');
    if (path.resolve(file) !== path.resolve(dest)) {
        guardOrdinary(dest);
        replace(dest, raw, ordinaryTargetHash(dest), SOURCE_LIMIT);
    }
    return makeToken(dest, raw, null);
}
module.exports = { load, save, bound, readForComparison, decode: codec.decode, transferSource, copyMarked, guardOrdinary, guardBaseline, writeOrdinary, hash, isMarkdown, isMetadata };
