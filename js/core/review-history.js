'use strict';

// Main process only. Each immutable snapshot is the exact, already validated
// Markdown preimage. No manifest to get out of sync, and no paths in the store.
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const review = require('./review-store');

const MAX_SNAPSHOT = 20 * 1024 * 1024;
const NAME = /^(\d{13})-(\d{1,5})-(\d{1,8})-([a-f0-9]{64})\.rv$/;
const TMP = /^\.[a-f0-9-]{36}\.tmp$/;
const digest = (key, raw) => createHash('sha256').update(key).update(raw).digest('hex');
const invalid = () => { throw new Error('本地版本不可用或已损坏。'); };

function directory(dir, create) {
    let info = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!info && create) {
        fs.mkdirSync(dir, { mode: 0o700 });
        info = fs.lstatSync(dir);
        syncDirectory(path.dirname(dir));
    }
    if (!info) return false;
    if (!info.isDirectory() || info.isSymbolicLink()) invalid();
    if (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077))) invalid();
    return true;
}

function syncDirectory(dir) {
    if (process.platform === 'win32') return;
    const fd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function publish(dir, name, raw) {
    const tmp = path.join(dir, `.${randomUUID()}.tmp`);
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
        try {
            fs.writeFileSync(fd, raw, 'utf8');
            fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        fs.renameSync(tmp, path.join(dir, name));
    } finally {
        try { fs.unlinkSync(tmp); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    syncDirectory(dir);
}

function createHistory(userData, { maxVersions = 50, maxBytes = 64 * 1024 * 1024, maxAgeMs = 30 * 86400000 } = {}) {
    const root = path.join(userData, 'review-history');

    function scan(file, create = false) {
        const key = review.hash(review.bound(file, file));
        const dir = path.join(root, key), entries = [], temps = [];
        if (directory(root, create) && directory(dir, create)) {
            for (const name of fs.readdirSync(dir)) {
                const match = NAME.exec(name);
                if (match) {
                    const [, time, count, bytes, hash] = match;
                    entries.push({ name, time: Number(time), count: Number(count), bytes: Number(bytes), hash });
                } else if (TMP.test(name)) temps.push(name);
            }
            entries.sort((a, b) => b.time - a.time);
        }
        return { key, dir, entries, temps };
    }

    // Listing/reading only hides expired entries. Reclaim space and interrupted
    // writes on the next real save (or explicit clear), never on a read.
    function retained(entries) {
        const now = Date.now(), seen = new Set();
        let size = 0;
        return entries.filter(e => {
            if (e.time < now - maxAgeMs || e.time > now + 60000 || e.count > 10000 || e.bytes > MAX_SNAPSHOT || seen.has(e.hash)) return false;
            seen.add(e.hash);
            size += e.bytes;
            return seen.size <= maxVersions && size <= maxBytes;
        });
    }

    function snapshot(file, raw, count) {
        try {
            const bytes = Buffer.byteLength(raw);
            if (bytes > Math.min(MAX_SNAPSHOT, maxBytes)) invalid();
            const { key, dir, entries, temps } = scan(file, true);
            // Multiple decisions/undo/restore can finish within one millisecond.
            const latest = retained(entries)[0];
            const time = Math.max(Date.now(), (latest?.time || 0) + 1);
            const hash = digest(key, raw);
            const name = `${time}-${count}-${bytes}-${hash}.rv`;
            publish(dir, name, raw);
            const keep = new Set(retained([{ name, time, count, bytes, hash }, ...entries]).map(e => e.name));
            for (const e of entries) if (!keep.has(e.name)) fs.unlinkSync(path.join(dir, e.name));
            for (const tmp of temps) fs.unlinkSync(path.join(dir, tmp));
        } catch {
            // Neither filesystem diagnostics nor document text crosses the IPC boundary.
            throw new Error('无法保存本地版本，请检查应用数据目录权限和可用空间。原文件未改动。');
        }
    }

    function list(file) {
        return retained(scan(file).entries).map(({ name, time, bytes, count }) => ({
            id: name.slice(0, -3), createdAt: new Date(time).toISOString(), bytes, count
        }));
    }

    function read(file, id) {
        const { key, dir, entries } = scan(file);
        // Never construct a filesystem path from a renderer-supplied id.
        const e = retained(entries).find(entry => entry.name.slice(0, -3) === id);
        if (!e) invalid();
        const target = path.join(dir, e.name), stat = fs.lstatSync(target);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size !== e.bytes) invalid();
        const bytes = fs.readFileSync(target);
        if (bytes.length !== e.bytes || digest(key, bytes) !== e.hash) invalid();
        const raw = bytes.toString('utf8');
        if (!Buffer.from(raw).equals(bytes) || raw.includes('\0')) invalid();
        const decoded = review.decode(raw);
        if (decoded.items.length !== e.count) invalid();
        return decoded;
    }

    function clear(file) {
        const { dir, entries, temps } = scan(file);
        for (const e of entries) fs.unlinkSync(path.join(dir, e.name));
        for (const tmp of temps) fs.unlinkSync(path.join(dir, tmp));
        if (entries.length || temps.length) syncDirectory(dir);
    }

    return { snapshot, list, read, clear };
}

module.exports = { createHistory };
