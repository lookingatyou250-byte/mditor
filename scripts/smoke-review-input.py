#!/usr/bin/env python3
"""Input, IME, rapid deletion, cross-paragraph delete, and Cmd+Z/Redo regression
checks for packaged macOS mditor.app (v4.4.0 CodeMirror 6 Live-Preview review engine).
"""
import os
import sys
import socket
import subprocess
import tempfile
import time
import plistlib
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

app = Path(sys.argv[1]) if len(sys.argv) > 1 else Path('/Applications/mditor.app')
info = plistlib.loads((app / 'Contents/Info.plist').read_bytes())
assert (info['CFBundleIdentifier'], info['CFBundleExecutable']) == ('com.mditor.app', 'mditor'), 'Refusing non-mditor package'
exe = app / 'Contents/MacOS/mditor'
mod = 'Meta' if sys.platform == 'darwin' else 'Control'

source = (
    '# 权利要求书\n\n'
    '## 一、独立权利要求\n\n'
    '1. **甲乙丙丁戊己庚辛**\n'
    '2. 甲乙丙丁戊己庚辛\n'
    '3. 甲乙丙丁戊己庚辛\n'
    '4. 甲乙丙丁戊己庚辛\n\n'
    '### 补充说明\n\n'
    '5. 结束段落。\n'
)

with tempfile.TemporaryDirectory(prefix='mditor-v440-input-') as tmp, sync_playwright() as pw:
    doc = Path(tmp) / 'input-regression.md'
    doc.write_text(source)
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        port = s.getsockname()[1]
    env = os.environ.copy()
    env.pop('ELECTRON_RUN_AS_NODE', None)
    proc = subprocess.Popen(
        [str(exe), f'--remote-debugging-port={port}', f'--user-data-dir={tmp}/profile', str(doc)],
        env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
    )
    try:
        for _ in range(100):
            try:
                browser = pw.chromium.connect_over_cdp(f'http://127.0.0.1:{port}', timeout=500)
                break
            except Exception:
                time.sleep(.1)
        else:
            raise RuntimeError('No debugger endpoint')

        p = browser.contexts[0].pages[0]
        p.wait_for_load_state('domcontentloaded')
        p.wait_for_timeout(300)
        ime = p.context.new_cdp_session(p)
        ime.send('Emulation.setFocusEmulationEnabled', {'enabled': True})

        # Open revision mode via Option+Cmd+R
        p.keyboard.press('Alt+Meta+r')
        expect(p.locator('#review-canvas .cm-content')).to_be_visible()

        def set_cursor(needle, offset=0):
            p.evaluate("""([needle, off]) => {
                const ed = window.app.review.editor;
                const i = ed.view.state.doc.toString().indexOf(needle);
                if (i < 0) throw Error('missing ' + needle);
                ed.view.dispatch({ selection: { anchor: i + off } });
                ed.focus();
            }""", [needle, offset])

        # 1. Rapid 6x Backspace inside **bold**
        set_cursor('甲乙丙丁戊己庚辛**', 8)
        for _ in range(6):
            p.keyboard.press('Backspace')
            p.wait_for_timeout(12)
        assert '1. **甲乙**' in p.evaluate('() => window.app.review.editor.getCurrentDoc()')
        expect(p.locator('#review-canvas .cm-rv-del').filter(has_text='丙丁戊己庚辛')).to_have_count(1)
        print('PASS rapid Backspace inside bold')

        # 2. Multi-stage Chinese IME immediately adjacent to red deletion
        for cand in ('c', 'ch', 'chu', 'chuli'):
            ime.send('Input.imeSetComposition', {'text': cand, 'selectionStart': len(cand), 'selectionEnd': len(cand)})
            p.wait_for_timeout(15)
        ime.send('Input.insertText', {'text': '处理'})
        p.wait_for_timeout(60)
        doc2 = p.evaluate('() => window.app.review.editor.getCurrentDoc()')
        assert '1. **甲乙处理**' in doc2 and 'chuli' not in doc2 and 'c处' not in doc2
        expect(p.locator('#review-canvas .cm-rv-ins').filter(has_text='处理')).to_have_count(1)
        print('PASS multi-stage Chinese IME adjacent to red deletion (zero pinyin leak)')

        # 3. Cancelled composition leaves zero residue
        for cand in ('n', 'ni', 'nihao'):
            ime.send('Input.imeSetComposition', {'text': cand, 'selectionStart': len(cand), 'selectionEnd': len(cand)})
        ime.send('Input.imeSetComposition', {'text': '', 'selectionStart': 0, 'selectionEnd': 0})
        p.wait_for_timeout(40)
        assert p.evaluate('() => window.app.review.editor.getCurrentDoc()') == doc2
        print('PASS cancelled Chinese IME leaves zero residue')

        # 4. Forward Delete x5
        set_cursor('2. 甲乙丙丁戊己庚辛', 3)
        for _ in range(5):
            p.keyboard.press('Delete')
            p.wait_for_timeout(12)
        assert '2. 己庚辛' in p.evaluate('() => window.app.review.editor.getCurrentDoc()')
        print('PASS rapid forward Delete')

        # 5. Cross-paragraph selection delete
        p.evaluate("""() => {
            const ed = window.app.review.editor;
            const s = ed.view.state.doc.toString();
            ed.view.dispatch({ selection: { anchor: s.indexOf('3. 甲乙'), head: s.indexOf('4. 甲乙丙丁') + 7 } });
            ed.focus();
        }""")
        p.keyboard.press('Backspace')
        p.wait_for_timeout(50)
        doc5 = p.evaluate('() => window.app.review.editor.getCurrentDoc()')
        assert '3. 甲乙' not in doc5 and '戊己庚辛' in doc5
        print('PASS cross-paragraph deletion')

        # 6. Full Cmd+Z recovery back to clean source & Cmd+Shift+Z Redo
        for step in range(15):
            if p.evaluate('() => window.app.review.editor.getCurrentDoc()') == source:
                break
            p.keyboard.press(f'{mod}+z')
            p.wait_for_timeout(30)
        assert p.evaluate('() => window.app.review.editor.getCurrentDoc()') == source
        expect(p.locator('#review-canvas .cm-rv-del')).to_have_count(0)
        expect(p.locator('#review-canvas .cm-rv-ins')).to_have_count(0)
        print('PASS full Cmd+Z recovery back to original')

        for _ in range(step):
            p.keyboard.press(f'{mod}+Shift+z' if sys.platform == 'darwin' else 'Control+y')
            p.wait_for_timeout(30)
        assert p.evaluate('() => window.app.review.editor.getCurrentDoc()') == doc5
        print('PASS full Cmd+Shift+Z Redo')

        # 7. Exhaustive ArrowDown & ArrowUp across H1/H2/H3 + revisions (must step line-by-line, NEVER teleport!)
        total_lines = p.evaluate('() => window.app.review.editor.view.state.doc.lines')
        p.evaluate('() => { const v=window.app.review.editor.view; v.dispatch({selection:{anchor:2}}); v.focus(); }')
        down = [1]
        for _ in range(total_lines + 6):
            p.keyboard.press('ArrowDown')
            ln = p.evaluate('() => { const s=window.app.review.editor.view.state; return s.doc.lineAt(s.selection.main.head).number; }')
            if ln != down[-1]:
                assert ln == down[-1] + 1, f'ArrowDown skipped: {down[-1]} -> {ln}'
                down.append(ln)
            if ln == total_lines:
                break
        assert down == list(range(1, total_lines + 1)), f'ArrowDown incomplete: {down}'
        up = [total_lines]
        for _ in range(total_lines + 6):
            p.keyboard.press('ArrowUp')
            ln = p.evaluate('() => { const s=window.app.review.editor.view.state; return s.doc.lineAt(s.selection.main.head).number; }')
            if ln != up[-1]:
                assert ln == up[-1] - 1, f'ArrowUp teleported: {up[-1]} -> {ln}'
                up.append(ln)
            if ln == 1:
                break
        assert up == list(range(total_lines, 0, -1)), f'ArrowUp incomplete: {up}'
        print('PASS ArrowDown/ArrowUp stepped line-by-line across H1/H2/H3 + revisions with zero teleports')

        # 8. Mouse drag selection starting directly on red <del> widget (must select smoothly, not freeze!)
        del_box = p.locator('#review-canvas .cm-rv-del').first.bounding_box()
        p.mouse.move(del_box['x'] + del_box['width'] / 2, del_box['y'] + del_box['height'] / 2)
        p.mouse.down()
        p.mouse.move(del_box['x'] + del_box['width'] + 60, del_box['y'] + del_box['height'] / 2, steps=10)
        p.mouse.up()
        drag_text = p.evaluate('() => { const v=window.app.review.editor.view; const m=v.state.selection.main; return v.state.sliceDoc(m.from, m.to); }')
        assert '处理' in drag_text, f'Mouse drag from <del> failed: {drag_text!r}'
        print('PASS mouse drag selection across red <del> and bold succeeded cleanly')

        browser.close()
    finally:
        if proc.poll() is None:
            proc.kill()
        proc.wait(timeout=10)
