/* Native input owns all single-host deletions. For a genuine cross-block DOM selection,
 * only edit mapped, contiguous visible prose; never infer a Markdown offset by text search. */
(() => {
    function slices(review, range) {
        const hosts = [...review.blocks.keys()];
        const owner = node => {
            const el = node.nodeType === 1 ? node : node.parentElement;
            const host = el?.closest('.rv-editable');
            if (review.blocks.has(host)) return host;
            const sibling = el?.closest('.review-live-projection')?.previousElementSibling;
            return review.blocks.has(sibling) ? sibling : null;
        };
        const first = owner(range.startContainer), last = owner(range.endContainer);
        if (first === last && first) return null;
        if (!first || !last) throw new Error('选区包含非纯文本区域，未删除。');
        const start = hosts.indexOf(first), end = hosts.indexOf(last);
        if (end < start || end - start >= 100) throw new Error('请分次选择要删除的正文。');
        const selected = hosts.slice(start, end + 1);
        const allowed = new Set(selected);
        // Verify there are no unmapped text/structural nodes between the endpoints.
        const walk = document.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
        for (let n = walk.nextNode(); n; n = walk.nextNode()) {
            if (!range.intersectsNode(n) || allowed.has(owner(n))) continue;
            if (n.nodeType === 3 ? n.data.trim() : n.matches('img,table,pre,hr,iframe,input,button,svg,.math-block,.mermaid-block')) throw new Error('选区含复杂 Markdown，已保留原文。');
        }
        function endpoint(host,n,off) {
            const basis = host.contains(n) ? host : host.nextElementSibling;
            if (!basis?.contains(n) || host.textContent !== basis.textContent) throw new Error('选区已变化，请重新选择。');
            const r = document.createRange(); r.selectNodeContents(basis); r.setEnd(n,off); return r.toString().length;
        }
        return selected.map(h => {
            const text = h.textContent;
            const a = h === first ? endpoint(h,range.startContainer,range.startOffset) : 0;
            const b = h === last ? endpoint(h,range.endContainer,range.endOffset) : text.length;
            return a < b ? {block:review.blocks.get(h), text:text.slice(0,a)+text.slice(b)} : null;
        }).filter(Boolean);
    }
    document.addEventListener('keydown', e => {
        if (!['Backspace','Delete'].includes(e.key) || e.defaultPrevented || e.isComposing || e.keyCode===229) return;
        const review = window.app?.review, selection = window.getSelection();
        if (!review?.editing || review.audit || review.composing.size || selection?.isCollapsed || !selection?.rangeCount) return;
        const r = selection.getRangeAt(0);
        if (!review.root.contains(r.startContainer) || !review.root.contains(r.endContainer) ||
            (document.activeElement !== document.body && !review.root.contains(document.activeElement))) return;
        try {
            const edits = slices(review, r);
            if (!edits) return;
            e.preventDefault(); e.stopImmediatePropagation();
            review.deleteSelectedBlocks(edits).catch(err => review._notify(err.message,true));
        } catch (err) { e.preventDefault(); e.stopImmediatePropagation(); review._notify(err.message,true); }
    }, true);
})();
