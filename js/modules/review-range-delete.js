/* Native input owns all single-block deletions. For a genuine cross-block DOM selection,
 * compute exact logical slices across mapped, contiguous visible prose blocks and commit
 * them atomically via ReviewUI.deleteSelectedBlocks(). */
(() => {
    function slices(review, range) {
        const hosts = [...review.blocks.keys()];
        const owner = node => {
            const el = node.nodeType === 1 ? node : node.parentElement;
            const host = el?.closest('.rv-editable');
            return review.blocks.has(host) ? host : null;
        };
        const first = owner(range.startContainer), last = owner(range.endContainer);
        if (first === last && first) return null; // single-block native deletion handles this directly
        if (!first || !last) throw new Error('选区包含非纯文本区域，未删除。');
        const start = hosts.indexOf(first), end = hosts.indexOf(last);
        if (end < start || end - start >= 100) throw new Error('请分次选择要删除的正文。');
        const selected = hosts.slice(start, end + 1);
        const allowed = new Set(selected);

        // Verify there are no unmapped text/structural nodes between endpoints
        const walk = document.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
        for (let n = walk.nextNode(); n; n = walk.nextNode()) {
            if (!range.intersectsNode(n) || allowed.has(owner(n))) continue;
            if (n.nodeType === 3 ? n.data.trim() : n.matches('img,table,pre,hr,iframe,input,button,svg,.math-block,.mermaid-block')) {
                throw new Error('选区含复杂 Markdown，已保留原文。');
            }
        }

        function endpoint(host, n, off) {
            if (!host.contains(n)) throw new Error('选区已变化，请重新选择。');
            const r = document.createRange();
            r.selectNodeContents(host);
            r.setEnd(n, off);
            return r.toString().length;
        }

        return selected.map(h => {
            const text = h.textContent;
            const a = h === first ? endpoint(h, range.startContainer, range.startOffset) : 0;
            const b = h === last ? endpoint(h, range.endContainer, range.endOffset) : text.length;
            return a < b ? { block: review.blocks.get(h), text: text.slice(0, a) + text.slice(b) } : null;
        }).filter(Boolean);
    }

    /* Because each editable paragraph is its own `contenteditable="plaintext-only"` host,
     * Chromium clamps native mouse drags inside a single contenteditable boundary.
     * Support smooth cross-block drag selection cleanly: when pointer leaves the origin
     * editable host while primary button is held over another editable host, extend the
     * DOM Selection across blocks transparently without altering single-block editing! */
    let dragAnchor = null;

    function caretFromPoint(x, y) {
        if (document.caretRangeFromPoint) {
            const r = document.caretRangeFromPoint(x, y);
            return r ? { node: r.startContainer, offset: r.startOffset } : null;
        }
        return null;
    }

    let crossRange = null;

    function restoreSuspendedHosts(anchor) {
        if (!anchor?.suspended) return;
        for (const h of anchor.suspended) {
            if (h.isConnected) h.setAttribute('contenteditable', 'plaintext-only');
        }
        anchor.suspended = null;
    }

    function clearCrossSelection(review) {
        crossRange = null;
        if (typeof CSS !== 'undefined' && CSS.highlights) {
            CSS.highlights.delete('rv-cross-sel');
        }
        if (review?.root) {
            review.root.querySelectorAll('.rv-cross-selected').forEach(el => el.classList.remove('rv-cross-selected'));
        }
    }

    document.addEventListener('mousedown', e => {
        clearCrossSelection(window.app?.review);
        dragAnchor = null;
        if (e.button !== 0 || e.shiftKey) return;
        const review = window.app?.review;
        if (!review?.editing || review.audit || review.composing.size) return;
        const host = (e.target.nodeType === 1 ? e.target : e.target.parentElement)?.closest('.rv-editable');
        if (!host || !review.blocks.has(host)) return;
        const pt = caretFromPoint(e.clientX, e.clientY);
        if (pt && host.contains(pt.node)) {
            dragAnchor = { host, node: pt.node, offset: pt.offset, crossed: false };
        }
    }, false);

    document.addEventListener('mousemove', e => {
        if (!dragAnchor || !(e.buttons & 1)) return;
        const review = window.app?.review;
        if (!review?.editing || review.audit || review.composing.size) { dragAnchor = null; return; }
        const over = (e.target.nodeType === 1 ? e.target : e.target.parentElement)?.closest('.rv-editable');
        if (!over || !review.blocks.has(over)) return;
        if (over !== dragAnchor.host) dragAnchor.crossed = true;
        if (!dragAnchor.crossed) return;
        const pt = caretFromPoint(e.clientX, e.clientY);
        if (!pt || !over.contains(pt.node) || !dragAnchor.node.isConnected) return;
        const sel = window.getSelection();
        if (!sel) return;
        e.preventDefault();
        try {
            if (!dragAnchor.suspended) {
                dragAnchor.suspended = [];
                for (const h of review.blocks.keys()) {
                    if (h.getAttribute('contenteditable') === 'plaintext-only') {
                        h.removeAttribute('contenteditable');
                        dragAnchor.suspended.push(h);
                    }
                }
            }
            sel.setBaseAndExtent(dragAnchor.node, dragAnchor.offset, pt.node, pt.offset);
            if (sel.rangeCount) crossRange = sel.getRangeAt(0).cloneRange();
        } catch { /* ignore invalid transient range */ }
    }, true);

    document.addEventListener('mouseup', e => {
        if (!dragAnchor) return;
        const anchor = dragAnchor;
        dragAnchor = null;
        const review = window.app?.review;
        if (anchor.crossed) {
            e.preventDefault();
            const sel = window.getSelection();
            if (sel?.rangeCount) crossRange = sel.getRangeAt(0).cloneRange();
            restoreSuspendedHosts(anchor);
            if (crossRange && typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight === 'function') {
                try { CSS.highlights.set('rv-cross-sel', new Highlight(crossRange)); } catch { /* ignore */ }
            }
            if (sel && crossRange) {
                try { sel.removeAllRanges(); sel.addRange(crossRange); } catch { /* ignore */ }
            }
        } else {
            restoreSuspendedHosts(anchor);
        }
    }, true);

    document.addEventListener('keydown', e => {
        if (e.key === 'Escape' && crossRange) {
            clearCrossSelection(window.app?.review);
            return;
        }
        if (!['Backspace', 'Delete'].includes(e.key) || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
        const review = window.app?.review, selection = window.getSelection();
        if (!review?.editing || review.audit || review.composing.size) return;
        const activeRange = (selection && !selection.isCollapsed && selection.rangeCount)
            ? selection.getRangeAt(0)
            : crossRange;
        if (!activeRange || activeRange.collapsed) return;
        if (!review.root.contains(activeRange.startContainer) || !review.root.contains(activeRange.endContainer) ||
            (document.activeElement !== document.body && !review.root.contains(document.activeElement))) return;
        try {
            const edits = slices(review, activeRange);
            if (!edits || edits.length === 0) return;
            e.preventDefault();
            e.stopImmediatePropagation();
            clearCrossSelection(review);
            review.deleteSelectedBlocks(edits).catch(err => review._notify(err.message, true));
        } catch (err) {
            clearCrossSelection(review);
            e.preventDefault();
            e.stopImmediatePropagation();
            review._notify(err.message, true);
        }
    }, true);
})();
