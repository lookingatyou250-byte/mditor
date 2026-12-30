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

with tempfile.TemporaryDirectory(prefix='mditor-qa-') as tmp, sync_playwright() as pw:
    doc = Path(tmp) / 'input-regression.md'
    doc.write_text(source)
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        port = s.getsockname()[1]
    env = os.environ.copy()
    env.pop('ELECTRON_RUN_AS_NODE', None)
    proc = subprocess.Popen(
        [str(exe), f'--remote-debugging-port={port}', f'--user-data-dir={tmp}/profile', '--mditor-qa-hidden',
         '--remote-debugging-address=127.0.0.1', '--disable-renderer-backgrounding', '--disable-background-timer-throttling', str(doc)],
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
        p.wait_for_load_state('networkidle')
        p.set_default_timeout(6000)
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

        # 9. Word-exact already-deleted protection & dual-side caret tests!
        clean_src = '# 测试\n\n一种数据处理装置。\n'
        p.evaluate('(s) => { window.app.review.editor.reset(s, s, []); window.app.review.source = s; window.app.review.savedBase = s; }', clean_src)
        p.wait_for_timeout(120)

        def caret_vs_del():
            return p.evaluate("""() => {
                const v = window.app.review.editor.view;
                const d = document.querySelector('#review-canvas .cm-rv-del')?.getBoundingClientRect();
                const c = document.querySelector('#review-canvas .cm-cursor-primary')?.getBoundingClientRect();
                return {
                    doc: v.state.doc.toString(),
                    head: v.state.selection.main.head,
                    delLeft: d ? Math.round(d.left) : null,
                    delRight: d ? Math.round(d.right) : null,
                    caretLeft: c ? Math.round(c.left) : null
                };
            }""")

        # 9a. Continuous Backspace x4 on "数据处理" -> caret MUST sit to the LEFT of red <del> (just like Word!)
        set_cursor('装置。', 0)
        for _ in range(4):
            p.keyboard.press('Backspace')
            p.wait_for_timeout(20)
        st = caret_vs_del()
        assert st['doc'] == '# 测试\n\n一种装置。\n', f'9a doc mismatch: {st}'
        assert st['caretLeft'] <= st['delLeft'] + 3, f'9a caret should be LEFT of <del>, got {st}'

        # 9b. Forward Delete while caret is LEFT of <del> ("一种|[数据处理]装置") MUST NOT delete "装"!
        p.keyboard.press('Delete')
        p.wait_for_timeout(40)
        st2 = caret_vs_del()
        assert st2['doc'] == '# 测试\n\n一种装置。\n', f'9b Delete ate undeleted char after <del>!: {st2}'
        assert st2['caretLeft'] >= st2['delRight'] - 3, f'9b Delete should step caret to RIGHT of <del>, got {st2}'

        # 9c. Backspace while caret is RIGHT of <del> ("一种[数据处理]|装置") MUST NOT delete "种"!
        p.keyboard.press('Backspace')
        p.wait_for_timeout(40)
        st3 = caret_vs_del()
        assert st3['doc'] == '# 测试\n\n一种装置。\n', f'9c Backspace ate undeleted char before <del>!: {st3}'
        assert st3['caretLeft'] <= st3['delLeft'] + 3, f'9c Backspace should step caret to LEFT of <del>, got {st3}'

        # 9d. Wait past history newGroupDelay (350ms) so this Backspace is its own undo group,
        #     then press Backspace AGAIN now that caret is truly LEFT of <del> -> DOES delete "种"!
        p.wait_for_timeout(420)
        p.keyboard.press('Backspace')
        p.wait_for_timeout(40)
        st4 = caret_vs_del()
        assert st4['doc'] == '# 测试\n\n一装置。\n', f'9d Second Backspace should delete 种, got {st4}'
        assert st4['caretLeft'] <= st4['delLeft'] + 3, f'9d caret stays LEFT of growing <del>, got {st4}'

        # Undo back to "一种装置。"
        p.keyboard.press(f'{mod}+z')
        p.wait_for_timeout(60)
        assert p.evaluate('() => window.app.review.editor.view.state.doc.toString()') == '# 测试\n\n一种装置。\n'

        # 9e. Dragging ONLY across red <del> and pressing Backspace OR Delete MUST NOT eat "种" or "装"!
        box = p.locator('#review-canvas .cm-rv-del').first.bounding_box()
        p.mouse.move(box['x'] - 2, box['y'] + box['height'] / 2)
        p.mouse.down()
        p.mouse.move(box['x'] + box['width'] + 2, box['y'] + box['height'] / 2, steps=8)
        p.mouse.up()
        p.wait_for_timeout(40)
        p.keyboard.press('Backspace')
        p.wait_for_timeout(40)
        assert p.evaluate('() => window.app.review.editor.view.state.doc.toString()') == '# 测试\n\n一种装置。\n', '9e Drag-on-<del> + Backspace ate undeleted text!'

        # 9f. Clicking directly ON red <del> and pressing Backspace OR Delete MUST NOT eat "种" or "装"!
        box = p.locator('#review-canvas .cm-rv-del').first.bounding_box()
        p.mouse.click(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2)
        p.wait_for_timeout(40)
        p.keyboard.press('Backspace')
        p.wait_for_timeout(40)
        assert p.evaluate('() => window.app.review.editor.view.state.doc.toString()') == '# 测试\n\n一种装置。\n', '9f Click-on-<del> + Backspace ate undeleted text!'
        p.mouse.click(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2)
        p.wait_for_timeout(40)
        p.keyboard.press('Delete')
        p.wait_for_timeout(40)
        assert p.evaluate('() => window.app.review.editor.view.state.doc.toString()') == '# 测试\n\n一种装置。\n', '9f Click-on-<del> + Delete ate undeleted text!'

        # 9g. Backspacing a green replacement down to empty ("一种[数据处理][新]|装置") + 1 extra Backspace MUST NOT eat "种"!
        p.keyboard.insert_text('新')
        p.wait_for_timeout(40)
        assert p.evaluate('() => window.app.review.editor.view.state.doc.toString()') == '# 测试\n\n一种新装置。\n'
        p.keyboard.press('Backspace')  # deletes "新" -> leaves "一种[数据处理]|装置"
        p.wait_for_timeout(40)
        p.keyboard.press('Backspace')  # reflex extra Backspace -> MUST NOT eat "种"!
        p.wait_for_timeout(40)
        assert p.evaluate('() => window.app.review.editor.view.state.doc.toString()') == '# 测试\n\n一种装置。\n', '9g Extra Backspace after deleting replacement ate undeleted text!'

        # 9h. ArrowRight / ArrowLeft step visually across <del> (left <-> right) and never stall!
        st_l = caret_vs_del()
        assert st_l['caretLeft'] <= st_l['delLeft'] + 3
        p.keyboard.press('ArrowRight')  # crosses <del> to right side
        p.wait_for_timeout(40)
        st_r = caret_vs_del()
        assert st_r['caretLeft'] >= st_r['delRight'] - 3 and st_r['head'] == st_l['head']
        p.keyboard.press('ArrowRight')  # moves past "装"
        p.wait_for_timeout(40)
        assert caret_vs_del()['head'] == st_l['head'] + 1
        p.keyboard.press('ArrowLeft')   # lands on right side of <del>
        p.wait_for_timeout(40)
        assert caret_vs_del()['caretLeft'] >= st_r['delRight'] - 3
        p.keyboard.press('ArrowLeft')   # crosses <del> to left side
        p.wait_for_timeout(40)
        assert caret_vs_del()['caretLeft'] <= st_l['delLeft'] + 3
        print('PASS Word-exact <del> dual-side caret & already-deleted Backspace/Delete protection (9a-9h)!')

        browser.close()
    finally:
        if proc.poll() is None:
            proc.kill()
        proc.wait(timeout=10)
