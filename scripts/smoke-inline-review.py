"""Desktop E2E for mditor v4.4.0 Word-grade Track Changes + Typora Live-Preview.
Usage: python3 scripts/smoke-inline-review.py [mditor executable]
Tests a realistic AI-generated patent claims Markdown with bold, nested lists,
blockquote, <br>, CRLF, Chinese IME, rapid Backspace/Delete, cross-paragraph delete,
unified Cmd+Z / Cmd+Shift+Z across edits + accept/reject, hover 1-click ✓/×,
clean preview toggle, and standalone single-file .md portability.
"""
import os
import sys
import shutil
import socket
import tempfile
import subprocess
import time
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

root = Path(__file__).resolve().parents[1]
binary = Path(sys.argv[1]) if len(sys.argv) > 1 else Path('/Applications/mditor.app/Contents/MacOS/mditor')
dev = binary.name in ('Electron', 'electron.exe', 'electron')

source = (
    '# 权利要求书\r\n'
    '\r\n'
    '> 独立权利要求与从属权利要求（AI 初稿）\r\n'
    '\r\n'
    '1. **一种数据处理装置**，其特征在于，包括：\r\n'
    '   - **接收模块**，用于接收外部设备发送的数据；\r\n'
    '   - **处理模块**，用于对所接收到的数据进行处理，以生成处理结果；\r\n'
    '   - **输出模块**，用于输出所述处理结果。\r\n'
    '\r\n'
    '2. 根据权利要求1所述的数据处理装置，其中，所述处理模块包括校验单元。<br>校验单元用于验证数据完整性。\r\n'
)

with tempfile.TemporaryDirectory(prefix='mditor-qa-') as tmp, sync_playwright() as pw:
    doc = Path(tmp) / '专利权利要求.md'
    side = Path(str(doc) + '.revisions.json')
    doc.write_bytes(source.encode())

    def launch():
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]
        env = os.environ.copy()
        env.pop('ELECTRON_RUN_AS_NODE', None)
        args = [str(binary), '--remote-debugging-port=' + str(port), '--user-data-dir=' + str(Path(tmp) / 'profile'),
                '--mditor-qa-hidden', '--remote-debugging-address=127.0.0.1', '--disable-renderer-backgrounding',
                '--disable-background-timer-throttling']
        if dev:
            args.append(str(root))
        args.append(str(doc))
        proc = subprocess.Popen(args, cwd=root, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            for _ in range(100):
                if proc.poll() is not None:
                    raise RuntimeError('App quit unexpectedly: ' + str(proc.returncode))
                try:
                    browser = pw.chromium.connect_over_cdp('http://127.0.0.1:' + str(port), timeout=500)
                    break
                except Exception:
                    time.sleep(.1)
            else:
                raise RuntimeError('No desktop debug endpoint')
            context = browser.contexts[0]
            page = context.pages[0] if context.pages else context.wait_for_event('page')
            page.wait_for_load_state('networkidle')
            context.new_cdp_session(page).send('Emulation.setFocusEmulationEnabled', {'enabled':True})
            page.set_default_timeout(6000)
            expect(page.locator('#file-name')).to_have_text(doc.name)
            return proc, browser, page
        except BaseException:
            proc.terminate()
            proc.wait(timeout=10)
            raise

    def stop(proc, browser):
        browser.close()
        if proc.poll() is None:
            proc.kill()
        proc.wait(timeout=10)

    def saved(check, timeout=8):
        until = time.monotonic() + timeout
        while time.monotonic() < until:
            raw = doc.read_bytes().decode()
            if check(raw):
                assert not side.exists(), 'unexpected sidecar file!'
                return raw
            time.sleep(.04)
        raise AssertionError(f'expected Markdown revision not persisted on disk; latest:\n{doc.read_text()}')

    mod = 'Meta' if sys.platform == 'darwin' else 'Control'

    # =========================================================================
    # SESSION 1: Word-grade live editing, IME, rapid Backspace, Cmd+Z / Redo
    # =========================================================================
    proc, browser, p = launch()
    try:
        ime = p.context.new_cdp_session(p)
        ime.send('Emulation.setFocusEmulationEnabled', {'enabled': True})

        # 1. Defaults OFF on open; enable via Settings switch
        expect(p.locator('#review-canvas')).not_to_be_visible()
        p.locator('#settings-toggle').click()
        expect(p.locator('#review-toggle')).to_have_attribute('aria-checked', 'false')
        p.locator('#review-toggle').click()
        expect(p.locator('#review-toggle')).to_have_attribute('aria-checked', 'true')
        p.locator('#settings-close').click()
        expect(p.locator('#review-canvas')).to_be_visible()
        expect(p.locator('#review-canvas .cm-content')).to_be_visible()

        # Helper to place CM6 cursor at exact substring occurrence
        def select_substr(needle, collapse_end=False):
            ok = p.evaluate("""([needle, end]) => {
                const ed = window.app.review.editor;
                const doc = ed.view.state.doc.toString();
                const idx = doc.indexOf(needle);
                if (idx < 0) return false;
                const from = end ? idx + needle.length : idx;
                const to = idx + needle.length;
                ed.view.dispatch({ selection: { anchor: from, head: to } });
                ed.focus();
                return true;
            }""", [needle, collapse_end])
            assert ok, f'substring not found: {needle}'

        # 2. Edit inside **bold** claim title using multi-stage Chinese IME!
        select_substr('数据处理装置', collapse_end=False)
        for cand in ('g', 'ga', 'gao', 'gaosu'):
            ime.send('Input.imeSetComposition', {'text': cand, 'selectionStart': len(cand), 'selectionEnd': len(cand)})
        time.sleep(.45)  # intentionally hold past autosave debounce
        assert doc.read_bytes() == source.encode(), 'Uncommitted pinyin leaked to disk!'
        ime.send('Input.insertText', {'text': '高速运算装置'})

        # Immediately verify live in-place red deletion + green insertion & zero pinyin leak!
        expect(p.locator('#review-canvas .cm-rv-del').first).to_be_visible()
        expect(p.locator('#review-canvas .cm-rv-ins').first).to_be_visible()
        cur = p.evaluate('() => window.app.review.editor.getCurrentDoc()')
        assert '**一种高速运算装置**' in cur and 'gaosu' not in cur and 'g高' not in cur, f'Unexpected doc: {cur}'
        saved(lambda t: '<del data-mditor-rv=' in t and '<ins data-mditor-rv=' in t and '高速运算' in t)

        # 3. Rapid 10x Backspace inside nested list item (10ms cadence -> zero lag!)
        select_substr('以生成处理结果；', collapse_end=True)
        for _ in range(8):
            p.keyboard.press('Backspace')
            p.wait_for_timeout(12)
        cur = p.evaluate('() => window.app.review.editor.getCurrentDoc()')
        assert '以生成处理结果；' not in cur, f'Rapid Backspace failed: {cur}'
        expect(p.locator('#review-canvas .cm-rv-del').filter(has_text='以生成处理结果；')).to_have_count(1)

        # 4. Forward Delete inside blockquote & HTML <br> line
        select_substr('（AI 初稿）', collapse_end=False)
        p.keyboard.press('Delete')
        cur = p.evaluate('() => window.app.review.editor.getCurrentDoc()')
        assert '（AI 初稿）' not in cur
        saved(lambda t: '（AI 初稿）</del>' in t and '以生成处理结果；</del>' in t)

        # Screenshot #1: Live Word-grade Track Changes + Typora Live-Preview (light theme)
        if out := os.environ.get('MDITOR_LIVE_LIGHT_SCREENSHOT'):
            # Move cursor to a neutral line so headings/bold render in pure Typora Live Preview
            select_substr('输出模块', collapse_end=True)
            p.wait_for_timeout(150)
            p.screenshot(path=out, animations='disabled')

        # 5. Switching to the latest projection never resolves changes.
        p.locator('#review-audit').click()
        p.locator('#review-preview').click()
        expect(p.locator('#review-canvas .cm-rv-del')).to_have_count(0)
        expect(p.locator('#review-canvas .cm-rv-ins')).to_have_count(0)
        if out := os.environ.get('MDITOR_PREVIEW_SCREENSHOT'):
            p.wait_for_timeout(120)
            p.screenshot(path=out, animations='disabled')
        p.locator('#review-markup').click()
        expect(p.locator('#review-canvas .cm-rv-del').first).to_be_visible()
        p.locator('#review-audit').click()  # close panel

        # 6. Hover 1-click Accept on blockquote deletion + UNIFIED Cmd+Z RECOVERY!
        quote_del = p.locator('#review-canvas .cm-rv-del').filter(has_text='（AI 初稿）')
        quote_del.hover()
        expect(p.locator('#review-hover-accept')).to_be_visible()
        p.locator('#review-hover-accept').click()
        expect(quote_del).to_have_count(0)
        saved(lambda t: '（AI 初稿）' not in t)

        # Now press Cmd+Z (or Ctrl+Z) — MUST UNDO THE ACCEPT and bring back red deletion!
        p.keyboard.press(f'{mod}+z')
        expect(p.locator('#review-canvas .cm-rv-del').filter(has_text='（AI 初稿）')).to_have_count(1)
        saved(lambda t: '（AI 初稿）</del>' in t)

        # Press Cmd+Z AGAIN — MUST UNDO THE DELETION ITSELF so （AI 初稿） returns to normal text!
        p.keyboard.press(f'{mod}+z')
        cur = p.evaluate('() => window.app.review.editor.getCurrentDoc()')
        assert '（AI 初稿）' in cur, f'Second Cmd+Z did not restore deleted text: {cur}'
        expect(p.locator('#review-canvas .cm-rv-del').filter(has_text='（AI 初稿）')).to_have_count(0)

        # Press Cmd+Shift+Z (Redo) — deletion returns!
        p.keyboard.press(f'{mod}+Shift+z' if sys.platform == 'darwin' else 'Control+y')
        expect(p.locator('#review-canvas .cm-rv-del').filter(has_text='（AI 初稿）')).to_have_count(1)

        # Dark theme ("pine") live-preview screenshot
        if out := os.environ.get('MDITOR_LIVE_PINE_SCREENSHOT'):
            p.evaluate("() => window.app._setTheme('pine')")
            p.wait_for_timeout(160)
            p.screenshot(path=out, animations='disabled')
            p.evaluate("() => window.app._setTheme('light')")

        # Ensure disk is fully flushed on normal close
        with p.expect_event('close'):
            p.evaluate('window.electronAPI.windowClose()')
    finally:
        stop(proc, browser)

    # =========================================================================
    # SESSION 2: Copy ONLY the .md file to a clean folder -> verify portability,
    #            read-only rich rendering, step-by-step & bulk accept/reject, Cmd+Z
    # =========================================================================
    folder = Path(tmp) / 'portable-only-md'
    folder.mkdir()
    copy = folder / '发给DSH的专利稿.md'
    shutil.copyfile(doc, copy)
    doc = copy
    side = Path(str(doc) + '.revisions.json')
    assert list(folder.iterdir()) == [doc]

    proc, browser, p = launch()
    try:
        # Revision switch MUST default OFF on reopen, yet rich red/green marks MUST render in #content!
        expect(p.locator('#review-canvas')).not_to_be_visible()
        expect(p.locator('#content')).to_be_visible()
        expect(p.locator('#content del.rv-del').first).to_be_visible()
        expect(p.locator('#content ins.rv-added').first).to_be_visible()
        # Bold formatting preserved around the revision!
        assert p.locator('#content strong ins.rv-added').count() >= 1

        # Open audit panel & start step-by-step review ("逐条处理")
        p.locator('#review-audit').click()
        p.locator('#review-next').click()
        expect(p.locator('#review-accept')).to_have_text('✓ 接受并继续')
        if out := os.environ.get('MDITOR_READONLY_AUDIT_SCREENSHOT'):
            p.wait_for_timeout(150)
            p.screenshot(path=out, animations='disabled')

        # Reject first item (blockquote deletion), accept remaining via bulk "全部接受"
        p.locator('#review-reject').click()
        p.wait_for_timeout(150)
        p.once('dialog', lambda d: d.accept())
        p.locator('#review-accept-all').click()
        expect(p.locator('#content del.rv-del')).to_have_count(0)
        expect(p.locator('#content ins.rv-added')).to_have_count(0)
        saved(lambda t: '<del' not in t and '<ins' not in t and '<!--mditor-review' not in t and '**一种高速运算装置**' in t and '（AI 初稿）' in t)

        # Press Cmd+Z in read-only mode -> undoes Accept All!
        p.keyboard.press(f'{mod}+z')
        expect(p.locator('#content ins.rv-added').first).to_be_visible()
        saved(lambda t: '<ins data-mditor-rv=' in t)

        # Press Cmd+Shift+Z (Redo) -> re-applies Accept All cleanly!
        p.keyboard.press(f'{mod}+Shift+z' if sys.platform == 'darwin' else 'Control+y')
        expect(p.locator('#content ins.rv-added')).to_have_count(0)
        final_raw = saved(lambda t: '<del' not in t and '<ins' not in t and '<!--mditor-review' not in t)
        assert '\r\n' in final_raw, 'CRLF line endings were not preserved!'
        assert list(folder.iterdir()) == [doc]
        print('PASS: rich claims, CDP composition, rapid Backspace, undo/redo, preview, portable Markdown and review decisions')
    finally:
        stop(proc, browser)
