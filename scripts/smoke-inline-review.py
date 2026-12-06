"""Desktop E2E using a disposable document/profile. Usage: python3 scripts/smoke-inline-review.py [Electron executable]
Requires Playwright Python for CDP only; does not need a downloaded browser or model service.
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
binary = Path(sys.argv[1]) if len(sys.argv) > 1 else root / 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'
dev = binary.name in ('Electron', 'electron.exe', 'electron')
source = '# 权利要求书\r\n\r\n' + '\r\n'.join(f'{i}. 所述处理模块处理接收到的数据。' for i in range(1,11)) + '\r\n'
with tempfile.TemporaryDirectory(prefix='mditor-review-e2e-') as tmp, sync_playwright() as pw:
    doc = Path(tmp) / '审阅测试.md'
    side = Path(str(doc) + '.revisions.json')
    doc.write_bytes(source.encode())
    def launch():
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0)); port = sock.getsockname()[1]
        env = os.environ.copy(); env.pop('ELECTRON_RUN_AS_NODE', None)
        args = [str(binary), '--remote-debugging-port='+str(port), '--user-data-dir='+str(Path(tmp)/'profile')]
        if dev: args.append(str(root))
        args.append(str(doc))
        proc = subprocess.Popen(args, cwd=root, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            for _ in range(100):
                if proc.poll() is not None: raise RuntimeError('Electron quit: '+str(proc.returncode))
                try:
                    browser = pw.chromium.connect_over_cdp('http://127.0.0.1:'+str(port), timeout=500)
                    break
                except Exception: time.sleep(.1)
            else: raise RuntimeError('No desktop debug endpoint')
            context = browser.contexts[0]
            page = context.pages[0] if context.pages else context.wait_for_event('page')
            page.wait_for_load_state('domcontentloaded'); page.set_default_timeout(6000)
            expect(page.locator('#file-name')).to_have_text(doc.name)
            return proc, browser, page
        except BaseException:
            proc.terminate(); proc.wait(timeout=10); raise
    def stop(proc,browser):
        browser.close()
        if proc.poll() is None: proc.kill()
        proc.wait(timeout=10)
    def saved(check, timeout=8):
        until=time.monotonic()+timeout
        while time.monotonic()<until:
            raw=doc.read_bytes().decode()
            if check(raw):
                assert not side.exists(), 'unexpected sidecar'; return raw
            time.sleep(.04)
        raise AssertionError('pending changes not found in Markdown')
    original='所述处理模块处理接收到的数据。'
    new='所述处理模块分析接收到的数据。'
    proc,browser,p=launch()
    try:
        expect(p.locator('#review-toggle')).not_to_be_visible();p.locator('#settings-toggle').click()
        p.locator('#review-toggle').click();expect(p.locator('#review-toggle')).to_have_attribute('aria-checked','true');p.locator('#settings-close').click()
        rows=p.locator('#content li'); blocks=rows.locator('.rv-editable');expect(blocks).to_have_count(10)
        block=blocks.nth(4); ink=rows.nth(4).locator('.review-live-projection'); rows.nth(4).click();block.press('ControlOrMeta+a')
        ime=p.context.new_cdp_session(p)
        for candidate in ('f','fen','fenxi'):
            ime.send('Input.imeSetComposition', {'text':candidate,'selectionStart':len(candidate),'selectionEnd':len(candidate)})
        time.sleep(.4)  # intentionally hold a pending composition beyond autosave debounce
        assert doc.read_bytes()==source.encode()
        ime.send('Input.insertText', {'text':new})
        expect(ink.locator('ins')).to_have_text('分析');expect(ink.locator('del')).to_have_count(1);expect(block).to_be_focused()
        assert block.evaluate("el=>el.textContent")==new
        assert 'line-through' in ink.locator('del').evaluate("el=>getComputedStyle(el).textDecorationLine+' '+getComputedStyle(el,'::before').textDecorationLine")
        assert 'underline' in ink.locator('ins').evaluate("el=>getComputedStyle(el).textDecorationLine")
        saved(lambda t:'<del' in t and '>处理</del>' in t and '>分析</ins>' in t)
        expect(p.locator('#review-accept')).not_to_be_visible()
        # Continue typing after the debounce; do not press Enter or open an audit panel.
        block.press('End');p.keyboard.insert_text('补充。');expect(block).to_be_focused();assert block.evaluate('e=>e.textContent')==new+'补充。'
        block.fill(new);blocks.nth(1).focus();blocks.nth(1).fill(original+'另加。');blocks.nth(2).focus();blocks.nth(2).fill(original.replace('接收到的',''))
        expect(rows.nth(1).locator('del')).to_have_count(0);expect(rows.nth(2).locator('ins')).to_have_count(0)
        saved(lambda t:t.count('<del')==2 and t.count('<ins')==2)
        # Select suffix of claim 7, whole claim 8 and prefix of claim 9.
        def select_three():
            def point(i, offset):
                return rows.nth(i).locator('.review-live-projection').evaluate("""(el,i)=>{
                  const t=el.firstChild; const r=document.createRange(); r.setStart(t,i); r.collapse(true);
                  const a=r.getBoundingClientRect(); return [a.left,a.top+a.height/2];}""",offset)
            a,b=point(6,3),point(8,4)
            p.mouse.move(*a);p.mouse.down();p.mouse.move(*b,steps=12);p.mouse.up()
            return p.evaluate('!getSelection().isCollapsed')
        assert select_three();p.keyboard.press('Backspace');saved(lambda t:t.count('<del')==5)
        # Reject the three selections separately on restored DOM and confirm original text returns.
        for idx in (6,7,8):
            rows.nth(idx).locator('del').click();p.locator('#review-reject').click();expect(rows.nth(idx).locator('del')).to_have_count(0)
        saved(lambda t:t.count('<del')==2 and t.count('<ins')==2)
        if out:=os.environ.get('MDITOR_WRITING_SCREENSHOT'):p.screenshot(path=out,animations='disabled')
        with p.expect_event('close'): p.evaluate('window.electronAPI.windowClose()')
    finally: stop(proc,browser)
    folder=Path(tmp)/'only-md';folder.mkdir();copy=folder/'传给AI的权利要求.md';shutil.copyfile(doc,copy);doc=copy;side=Path(str(doc)+'.revisions.json')
    assert list(folder.iterdir())==[doc]
    proc,browser,p=launch()
    try:
        blocks=p.locator('#content li');expect(blocks).to_have_count(10)
        expect(blocks.nth(4).locator('ins')).to_have_text('分析');expect(blocks.nth(4).locator('del')).to_have_count(1)
        p.locator('#settings-toggle').click();expect(p.locator('#review-toggle')).to_have_attribute('aria-checked','false');p.locator('#settings-close').click()
        expect(p.locator('#content [contenteditable="plaintext-only"]')).to_have_count(0)
        expect(blocks.nth(4).locator('ins')).to_have_text('分析')
        audit=p.locator('#review-audit');audit.click();p.locator('#review-next').click()
        expect(p.locator('#review-reject')).to_have_text('拒绝并继续');p.locator('#review-reject').click()
        expect(blocks.nth(1).locator('ins')).to_have_count(0);expect(p.locator('#review-accept')).to_be_visible();p.locator('#review-accept').click()
        expect(blocks.nth(2).locator('del')).to_have_count(0);expect(p.locator('#review-accept')).to_be_visible();p.locator('#review-accept').click()
        expected=source.replace('5. '+original,'5. '+new).replace('3. '+original,'3. '+original.replace('接收到的',''));saved(lambda t:t==expected)
        for action in ['reject','accept']:
            p.locator('#review-undo').click();saved(lambda t:'<ins' in t)
            p.locator('#review-undo').click();saved(lambda t:t.count('<del')==2)
            btn=p.locator('#review-'+action+'-all');p.once('dialog',lambda d:d.dismiss());btn.click();saved(lambda t:t.count('<del')==2)
            p.once('dialog',lambda d:d.accept());btn.click();saved(lambda t:'<del' not in t and '<ins' not in t)
            if action=='reject':
                p.locator('#review-undo').click();saved(lambda t:t.count('<del')==2)
                p.once('dialog',lambda d:d.accept());p.locator('#review-accept-all').click();saved(lambda t:t==expected)
                break
        assert list(folder.iterdir())==[doc]
        print('PASS: composition held across debounce, native commit, tracking defaults off after reopen, marks retained, sequential mixed decisions, cancel/confirm bulk accept/reject, byte-exact Markdown.')
    finally: stop(proc,browser)
