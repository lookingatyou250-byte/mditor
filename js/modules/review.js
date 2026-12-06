(() => {
    'use strict';

    // Keep the terminator on each line: resolving a hunk must never normalize the file.
    const lines = text => text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) || [];

    function diff(base, draft) {
        const a = lines(base), b = lines(draft), matches = [];
        let budget = 1000000;
        function align(i, end, j, stop, anchorsAllowed) {
            while (i < end && j < stop && a[i] === b[j]) matches.push([i++, j++]);
            const tail = end;
            while (i < end && j < stop && a[end - 1] === b[stop - 1]) { end--; stop--; }
            const n = end - i, m = stop - j, cells = (n + 1) * (m + 1);
            if (n && m && cells <= budget && cells <= 250000) {
                budget -= cells;
                const width = m + 1, table = new Uint32Array(cells);
                for (let x = n - 1; x >= 0; x--) for (let y = m - 1; y >= 0; y--) {
                    const k = x * width + y;
                    table[k] = a[i + x] === b[j + y] ? table[k + width + 1] + 1 : Math.max(table[k + width], table[k + 1]);
                }
                for (let x = 0, y = 0; x < n && y < m;) {
                    const k = x * width + y;
                    if (a[i + x] === b[j + y]) matches.push([i + x++, j + y++]);
                    else if (table[k + width] >= table[k + 1]) x++; else y++;
                }
            } else if (n && m && anchorsAllowed) {
                // Patience anchors separate distant edits without a quadratic document-sized table.
                const positions = (arr, lo, hi) => {
                    const map = new Map();
                    for (let k = lo; k < hi; k++) map.set(arr[k], map.has(arr[k]) ? -1 : k);
                    return map;
                };
                const left = positions(a, i, end), right = positions(b, j, stop), tails = [];
                for (const [line, x] of left) {
                    const y = right.get(line);
                    if (x < 0 || y == null || y < 0) continue;
                    let lo = 0, hi = tails.length;
                    while (lo < hi) { const mid = (lo + hi) >>> 1; if (tails[mid].y < y) lo = mid + 1; else hi = mid; }
                    tails[lo] = { x, y, prev: tails[lo - 1] };
                }
                const anchors = [];
                for (let p = tails[tails.length - 1]; p; p = p.prev) anchors.push(p);
                for (const { x, y } of anchors.reverse()) {
                    align(i, x, j, y, false); matches.push([x, y]); i = x + 1; j = y + 1;
                }
                align(i, end, j, stop, false);
            }
            for (let k = 0; k < tail - end; k++) matches.push([end + k, stop + k]);
        }
        align(0, a.length, 0, b.length, true);
        const changes = [];
        let i = 0, j = 0;
        matches.push([a.length, b.length]);
        for (const [x, y] of matches) {
            if (x > i || y > j) changes.push({ start: i, end: x, before: a.slice(i, x).join(''), after: b.slice(j, y).join('') });
            i = x + 1; j = y + 1;
        }
        return { original: a, changes };
    }

    function resolve({ original, changes }, votes) {
        const parts = []; let pos = 0;
        changes.forEach((change, i) => {
            if (votes[i] !== 'accept' && votes[i] !== 'reject') throw new Error('未完成审阅');
            parts.push(original.slice(pos, change.start).join(''), votes[i] === 'accept' ? change.after : change.before);
            pos = change.end;
        });
        parts.push(original.slice(pos).join('')); return parts.join('');
    }

    function open(base, draft, callbacks) {
        const model = diff(base, draft), changes = model.changes, votes = Array(changes.length).fill(null);
        const el = (tag, cls, text) => {
            const node = document.createElement(tag);
            if (cls) node.className = cls;
            if (text != null) node.textContent = text;
            return node;
        };
        const btn = (label, fn) => {
            const node = el('button', '', label); node.type = 'button'; node.addEventListener('click', fn); return node;
        };
        const dialog = el('dialog', 'md-review'); dialog.setAttribute('aria-label', '审阅修订');
        let closed = false, pending = changes.length, page = 0;
        function finish(fn, ...args) {
            if (closed) return;
            closed = true; dialog.close(); dialog.remove(); fn?.(...args);
        }
        const head = el('header', 'md-review-bar'), status = el('span', 'md-review-status');
        status.setAttribute('role', 'status');
        head.append(el('h2', '', '审阅修订'), status);
        const tools = el('div', 'md-review-tools'), list = el('div', 'md-review-list'), foot = el('footer', 'md-review-bar');
        const apply = btn('应用修订', () => {
            if (!pending && typeof callbacks.onApply === 'function') finish(callbacks.onApply, resolve(model, votes));
        });
        apply.className = 'md-review-primary';
        function refresh() {
            status.textContent = changes.length ? `${changes.length - pending} / ${changes.length} 已审阅` : '无修订';
            apply.disabled = !!pending || typeof callbacks.onApply !== 'function';
        }
        function all(value) { votes.fill(value); pending = 0; render(); }
        const pageSize = 30, pages = Math.ceil(changes.length / pageSize);
        const prev = btn('上一页', () => { page--; render(); }), next = btn('下一页', () => { page++; render(); });
        const number = el('span', 'md-review-page');
        if (changes.length) tools.append(btn('全部接受', () => all('accept')), btn('全部拒绝', () => all('reject')));
        if (pages > 1) tools.append(prev, number, next);
        function render() {
            refresh(); list.replaceChildren(); list.scrollTop = 0;
            prev.disabled = page === 0; next.disabled = page >= pages - 1; number.textContent = `${page + 1} / ${pages}`;
            changes.slice(page * pageSize, (page + 1) * pageSize).forEach((change, local) => {
                const i = page * pageSize + local, card = el('section', 'md-review-change'), bar = el('div', 'md-review-changebar');
                const kind = change.before && change.after ? '替换' : change.before ? '删除' : '插入';
                bar.append(el('strong', '', `${kind} · 第 ${change.start + 1} 行`));
                const controls = {};
                function mark() {
                    for (const key of Object.keys(controls)) controls[key].setAttribute('aria-pressed', String(votes[i] === key));
                }
                for (const [key, label] of [['accept', '接受'], ['reject', '拒绝']]) {
                    controls[key] = btn(label, () => { if (!votes[i]) pending--; votes[i] = key; mark(); refresh(); });
                    bar.append(controls[key]);
                }
                mark(); card.append(bar);
                for (const [value, name, sign] of [[change.before, 'del', '−'], [change.after, 'add', '+']]) {
                    if (!value) continue;
                    const row = el('div', `md-review-row md-review-${name}`), code = el('pre');
                    const eolOnly = change.before.replace(/\r\n|\r|\n/g, '') === change.after.replace(/\r\n|\r|\n/g, '');
                    const display = eolOnly ? value.replace(/\r\n|\r|\n/g, s => ({'\r\n':'␍␊\n','\n':'␊\n','\r':'␍\n'})[s]) : value;
                    code.textContent = display.length > 5000 ? display.slice(0, 5000) + '…' : display;
                    row.append(el('span', 'md-review-sign', sign), code); card.append(row);
                    if (display.length > 5000) {
                        const more = btn('展开全文', () => { code.textContent = display; more.remove(); }); card.append(more);
                    }
                }
                list.append(card);
            });
        }
        const back = btn('继续编辑', () => finish(callbacks.onBack)); back.className = 'md-review-back';
        foot.append(back, btn('取消修订', () => finish(callbacks.onCancel)), apply);
        dialog.addEventListener('cancel', event => { event.preventDefault(); finish(callbacks.onBack); });
        dialog.append(head, tools, list, foot); render(); document.body.append(dialog); dialog.showModal();
        return dialog;
    }
    function restoreLineEndings(base, normalized, eol) {
        const original = lines(base), model = diff(base.replace(/\r\n?/g, '\n'), normalized);
        const parts = []; let from = 0;
        for (const change of model.changes) {
            parts.push(original.slice(from, change.start).join(''), change.after.replace(/\n/g, eol));
            from = change.end;
        }
        return parts.concat(original.slice(from)).join('');
    }
    const api = { restoreLineEndings, create: base => ({ base, open: (draft, callbacks = {}) => open(base, draft, callbacks) }) };
    if (typeof window !== 'undefined') window.MditorReview = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = { ...api, diff, resolve };
})();
