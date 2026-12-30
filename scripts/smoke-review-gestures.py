#!/usr/bin/env python3
"""Exercise a packaged macOS mditor.app in a new, hidden, disposable instance.

Requires a build with --mditor-qa-hidden and Python Playwright (CDP only). The optional
--native-pinyin probe uses existing PyObjC and event-post access, only if Apple
Pinyin is already selected. It never requests permission or changes input source.
"""
import argparse
import json
import math
import os
import plistlib
import re
import signal
import socket
import statistics
import struct
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path


SHORT = (
    '# 权利要求书\n'
    '## 技术方案\n'
    '其中所述接收模块用于获取信号。\n'
    '通过**接收模块**，获取数据；\n'
    '- 处理模块用于校验。\n'
    '### 实施例\n'
    '一种数据处理装置。\n'
    '甲乙丙丁戊己庚辛。\n'
    '第一段文字。\n'
    '第二段内容。\n'
    '输入法测试。\n'
)
HOST = '#review-canvas .cm-content'
HIDDEN = '--mditor-qa-hidden'


def require(condition, message):
    if not condition:
        raise AssertionError(message)


def verify_package(app):
    info = plistlib.loads((app / 'Contents/Info.plist').read_bytes())
    require((info['CFBundleIdentifier'], info['CFBundleExecutable']) == ('com.mditor.app', 'mditor'),
            'Refusing non-mditor package')
    require('com.apple.quarantine' not in subprocess.check_output(['/usr/bin/xattr', str(app)], text=True),
            'Refusing quarantined package')
    # macOS open -g -j alone cannot prevent older builds from calling win.show().
    # Check the actual entry point in the ASAR before launching any process.
    with (app / 'Contents/Resources/app.asar').open('rb') as bundle:
        _, header_size, _, json_size = struct.unpack('<IIII', bundle.read(16))
        entry = json.loads(bundle.read(json_size))['files']['main.js']
        bundle.seek(8 + header_size + int(entry['offset']))
        require(HIDDEN.encode() in bundle.read(entry['size']),
                'package lacks hidden QA launch support; refusing launch')
    return info['CFBundleShortVersionString']


def owned_pid(exe, profile_flag):
    """Only consider the exact package executable using our random profile."""
    result = subprocess.run(['/usr/bin/pgrep', '-f', re.escape(profile_flag.split('=', 1)[1])],
                            capture_output=True, text=True)
    if result.returncode == 1:
        return None
    result.check_returncode()
    for pid in result.stdout.split():
        row = subprocess.run(['/bin/ps', '-ww', '-p', pid, '-o', 'command='],
                             capture_output=True, text=True).stdout.strip()
        if (row.startswith(str(exe) + ' ') and f' {profile_flag} ' in f' {row} '
                and f' {HIDDEN} ' in f' {row} '
                and subprocess.run(['/bin/ps', '-ww', '-p', pid, '-o', 'comm='],
                                   capture_output=True, text=True).stdout.strip() == str(exe)):
            return int(pid)
    return None


@contextmanager
def desktop(pw, app, tmp, doc, errors):
    exe = app / 'Contents/MacOS/mditor'
    flag = '--user-data-dir=' + str(tmp / 'profile')
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
    args = ['/usr/bin/open', '-n', '-g', '-j', '-a', str(app), '--args', flag, HIDDEN,
            '--remote-debugging-address=127.0.0.1', f'--remote-debugging-port={port}',
            '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
            '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND', str(doc)]
    env = os.environ.copy()
    env.pop('ELECTRON_RUN_AS_NODE', None)
    browser = None
    subprocess.run(args, check=True, env=env)
    try:
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            pid = owned_pid(exe, flag)
            if pid and subprocess.run(['/usr/sbin/lsof', '-nP', '-a', '-p', str(pid),
                                       f'-iTCP@127.0.0.1:{port}', '-sTCP:LISTEN'],
                                      stdout=subprocess.DEVNULL).returncode == 0:
                break
            time.sleep(.1)
        else:
            raise RuntimeError('No disposable mditor process owning the loopback debugger')
        browser = pw.chromium.connect_over_cdp(f'http://127.0.0.1:{port}', timeout=5000)
        context = browser.contexts[0]
        context.route(re.compile('^https?://'), lambda route: route.abort())
        p = context.pages[0] if context.pages else context.wait_for_event('page', timeout=5000)
        p.set_default_timeout(7000)
        p.on('pageerror', lambda err: errors.append(str(err)))
        p.on('console', lambda msg: errors.append(msg.text) if msg.type == 'error' else None)
        p.on('crash', lambda _: errors.append('renderer crashed'))
        p.wait_for_load_state('networkidle')
        p.wait_for_function('file => window.app?.review?.path === file && '
                            'app.review.token != null && !app.review.load', arg=str(doc))
        try:
            import AppKit
        except ImportError:
            pass  # optional verification in addition to the packaged hidden-mode gate
        else:
            proc = AppKit.NSRunningApplication.runningApplicationWithProcessIdentifier_(pid)
            require(proc and not proc.isActive(), 'QA app unexpectedly active; refusing input')
        cdp = context.new_cdp_session(p)
        cdp.send('Emulation.setFocusEmulationEnabled', {'enabled': True})
        p.keyboard.press('Alt+Meta+r')
        p.locator(HOST).wait_for(state='visible')
        p.wait_for_function('() => window.app.review.editor?.view.hasFocus')
        yield p, cdp, pid, lambda: owned_pid(exe, flag) == pid
    finally:
        # Never quit an app by name, or send a signal to a cached PID alone.
        if child := owned_pid(exe, flag):
            os.kill(child, signal.SIGTERM)
            until = time.monotonic() + 3
            while time.monotonic() < until and owned_pid(exe, flag) == child:
                time.sleep(.05)
            if owned_pid(exe, flag) == child:
                os.kill(child, signal.SIGKILL)
        if browser:
            browser.close()


def point(p, needle, offset=0, side=1):
    """Read coordinates only. Never dispatch a selection or mutate the DOM."""
    return p.evaluate('''([needle, offset, side]) => {
        const v = app.review.editor.view, start = v.state.doc.toString().indexOf(needle);
        if (start < 0) throw Error('Missing ' + needle);
        const r = v.coordsAtPos(start + offset, side);
        if (!r) throw Error('Offscreen: ' + needle);
        return [r.left + 2 * side, (r.top + r.bottom) / 2];
    }''', [needle, offset, side])


def selection(p, expected, reverse=False):
    actual = p.evaluate('''() => {
        const s = app.review.editor.view.state, m = s.selection.main;
        return [s.sliceDoc(m.from, m.to), m.anchor > m.head];
    }''')
    require(actual == [expected, reverse], f'wanted {expected!r} reverse={reverse}, got {actual!r}')


def drag(p, start, end):
    p.mouse.move(*start)
    p.mouse.down()
    p.mouse.move(*end, steps=12)
    p.mouse.up()


def current(p):
    return p.evaluate('() => app.review.editor.getCurrentDoc()')


def check_caret(p, pos):
    anchor, head = p.evaluate('''() => {const s=app.review.editor.view.state.selection.main;
        return [s.anchor,s.head]}''')
    require(anchor == head == pos, f'expected caret at {pos}, got {anchor} → {head}')


def gestures(p, case):

    def double(needle, offset):
        p.mouse.dblclick(*point(p, needle, offset))
        selection(p, '接收模块')

    def bold():
        start = SHORT.index('接收模块**')
        for off, side in [(0, 1), (4, -1)]:
            p.mouse.click(*point(p, '甲乙丙丁'))  # collapse syntax away from the target
            p.mouse.click(*point(p, '接收模块**', off, side))
            check_caret(p, start + off)
            for i in range(1, 5):
                p.keyboard.press('ArrowRight' if side == 1 else 'ArrowLeft')
                check_caret(p, start + off + i * side)
            p.keyboard.press('ArrowRight' if side == 1 else 'ArrowLeft')
            check_caret(p, start + off + 7 * side)  # no stops on invisible **

    def select():
        a, b = point(p, '甲乙丙丁', 1), point(p, '甲乙丙丁', 6)
        drag(p, a, b)
        selection(p, '乙丙丁戊己')
        p.mouse.click(*a)
        drag(p, b, a)
        selection(p, '乙丙丁戊己', reverse=True)
        p.mouse.click(*b)
        for _ in range(5):
            p.keyboard.press('Shift+ArrowLeft')
        selection(p, '乙丙丁戊己', reverse=True)
        p.keyboard.press('Shift+ArrowRight')
        selection(p, '丙丁戊己', reverse=True)

    def vertical():
        p.mouse.click(*point(p, '权利要求书', 2))
        n = SHORT.count('\n')
        for key, lines in [('ArrowDown', range(2, n + 1)), ('ArrowUp', range(n - 1, 0, -1))]:
            for line in lines:
                p.keyboard.press(key)
                actual = p.evaluate('''() => {const s=app.review.editor.view.state;
                    return s.doc.lineAt(s.selection.main.head).number}''')
                require(line == actual, f'{key} expected line {line}, got {actual}')

    def cross_paragraph():
        drag(p, point(p, '第一段', 2), point(p, '第二段', 3))
        selection(p, '段文字。\n第二段')
        p.keyboard.press('Backspace')
        require('第一内容。' in current(p), 'incorrect selection deletion')
        p.keyboard.press('Meta+z')
        require(current(p) == SHORT, 'undo did not restore original document')

    case('plain Chinese double-click', lambda: double('接收模块用于', 1))
    case('bold Chinese double-click', lambda: double('接收模块**', 2))
    case('first/last bold glyph and horizontal arrows', bold)
    case('forward/reverse drag and Shift+arrows', select)
    case('vertical cursor through headings and list', vertical)
    case('cross-paragraph drag, Backspace, undo', cross_paragraph)


def deletion(p):
    start = SHORT.index('数据处理装置')
    expected = SHORT.replace('数据处理装置', '装置')
    mark = p.locator('#review-canvas .cm-rv-del').filter(has_text='数据处理')

    def edge(side):
        check_caret(p, start)
        require(current(p) == expected, f'{side} edge deleted a neighbour: {current(p)!r}')
        # Wait for CodeMirror's separate cursor layer to paint, then check
        # pixels (both sides have the same logical document offset).
        p.wait_for_function('''side => {
            const v = app.review.editor.view;
            const d = v.dom.querySelector('.cm-rv-del')?.getBoundingClientRect();
            const c = v.dom.querySelector('.cm-cursor-primary')?.getBoundingClientRect();
            return d && c && Math.abs(c.left - d[side]) < 5 && c.bottom > d.top && c.top < d.bottom;
        }''', arg=side, timeout=1800)

    p.mouse.click(*point(p, '数据处理装置', 4))
    for _ in range(4):
        p.keyboard.press('Backspace')
    mark.wait_for(state='visible')
    edge('left')
    for key, side in [('Delete', 'right'), ('Backspace', 'left'),
                      ('ArrowRight', 'right'), ('ArrowLeft', 'left')]:
        p.keyboard.press(key)
        edge(side)
    box = mark.bounding_box()
    x, y = box['x'], box['y'] + box['height'] / 2
    drag(p, (x - 2, y), (x + box['width'] + 2, y))
    p.keyboard.press('Backspace')
    edge('left')
    for key, side in [('Backspace', 'left'), ('Delete', 'right')]:
        p.mouse.click(x + box['width'] / 2, y)
        p.keyboard.press(key)
        edge(side)
    p.keyboard.insert_text('新')
    require(current(p) == expected.replace('一种装置', '一种新装置'), 'replacement misplaced')
    drag(p, (x + box['width'] / 2, y), point(p, '新装置', 1, -1))
    selection(p, '新')
    p.keyboard.press('ArrowRight')
    check_caret(p, start + 1)
    p.keyboard.press('Backspace')
    edge('right')
    p.keyboard.press('Backspace')  # extra reflex key after erasing replacement
    edge('left')
    p.keyboard.press('Backspace')
    require(current(p) == expected.replace('一种装置', '一装置'), 'continued deletion stalled')


def saved(p, doc, expected):
    p.wait_for_function('() => app.review.conflict || (!app.review.dirty && !app.review.write)')
    require(not p.evaluate('() => !!app.review.conflict'), 'save conflict')
    # Fixtures have no HTML or escapes. Independently replay the portable marks.
    raw = doc.read_bytes().decode('utf-8').partition('\n<!--mditor-review:')[0]
    text = re.sub(r'<del data-mditor-rv="[^"<>]+">[^<>]*</del>', '', raw)
    text = re.sub(r'<ins data-mditor-rv="[^"<>]+">([^<>]*)</ins>', r'\1', text)
    require(text == expected, 'persisted projection differs from expected text')


def mixed_endings(p, doc, source):
    p.mouse.dblclick(*point(p, '接收模块', 2))
    selection(p, '接收模块')
    p.keyboard.insert_text('采集单元')
    changed = source.replace('接收模块', '采集单元')
    require(current(p) == changed, 'replacement changed unrelated line endings')
    saved(p, doc, changed)
    p.keyboard.press('Meta+z')
    require(current(p) == source, 'undo lost original line endings')
    saved(p, doc, source)
    require(doc.read_bytes() == source.encode(), 'undo did not restore exact mixed-ending bytes')


def preedit(p, original, start, end, word):
    # Marked text belongs only to the live editing surface, not the committed
    # document or the review controller's pending autosave payload.
    shown = p.evaluate('() => app.review.editor.view.state.doc.toString()')
    require(shown == original[:start] + word + original[end:], f'bad preedit {word}')
    require(current(p) == original and p.evaluate('() => app.review.currentDoc') == original,
            'uncommitted Pinyin published to review state')


def compose(p, cdp, doc, kind):
    if kind == 'bold':
        p.mouse.dblclick(*point(p, '接收模块**', 1))
        selection(p, '接收模块')
    elif kind == 'deletion':
        p.mouse.click(*point(p, '甲乙丙丁', 4))
        p.keyboard.press('Backspace')
        p.keyboard.press('Backspace')
        p.locator('#review-canvas .cm-rv-del').filter(has_text='丙丁').wait_for(state='visible')
    else:
        p.mouse.click(*point(p, '输入法测试'))
    original = current(p)
    start = original.index({'bold': '接收模块**', 'deletion': '戊己', 'plain': '输入法测试'}[kind])
    end = start + (4 if kind == 'bold' else 0)
    if start == end:
        check_caret(p, start)
    saved(p, doc, original)
    before = doc.read_bytes()
    for commit in ((False, True) if kind == 'plain' else (True,)):
        for word in ('n', 'ni', 'nih', 'nihao'):
            cdp.send('Input.imeSetComposition', dict(text=word, selectionStart=len(word), selectionEnd=len(word)))
            if word == 'ni':
                p.wait_for_timeout(480)  # hold marked text past the save debounce
            preedit(p, original, start, end, word)
            require(doc.read_bytes() == before, 'uncommitted Pinyin reached disk')
        if commit:
            cdp.send('Input.insertText', {'text': '你好'})
        else:
            cdp.send('Input.imeSetComposition', dict(text='', selectionStart=0, selectionEnd=0))
        p.wait_for_function('() => !app.review.editor.isComposing()')
        expected = original[:start] + ('你好' if commit else '') + original[end:]
        check_caret(p, start + (2 if commit else 0))
        require(current(p) == expected, 'Pinyin residue after cancellation or commit')
        saved(p, doc, expected)


def apple_pinyin():
    """Read just the current keyboard source ID via Carbon. Do not switch it."""
    import ctypes as c
    carbon = c.CDLL('/System/Library/Frameworks/Carbon.framework/Carbon')
    carbon.TISCopyCurrentKeyboardInputSource.restype = c.c_void_p
    carbon.TISGetInputSourceProperty.argtypes = [c.c_void_p, c.c_void_p]
    carbon.TISGetInputSourceProperty.restype = c.c_void_p
    carbon.CFStringGetCString.argtypes = [c.c_void_p, c.c_char_p, c.c_long, c.c_uint32]
    carbon.CFRelease.argtypes = [c.c_void_p]
    source = carbon.TISCopyCurrentKeyboardInputSource()
    if not source:
        return False
    try:
        key = c.c_void_p.in_dll(carbon, 'kTISPropertyInputSourceID')
        value = carbon.TISGetInputSourceProperty(source, key)
        data = c.create_string_buffer(512)
        if not value or not carbon.CFStringGetCString(value, data, len(data), 0x08000100):
            return False
        return data.value.startswith(b'com.apple.inputmethod.') and data.value.endswith((b'ITABC', b'Pinyin'))
    finally:
        carbon.CFRelease(source)


def native_pinyin(p, doc, pid, owns):
    try:
        import AppKit
        import Quartz as q
    except ImportError:
        return 'no existing PyObjC Quartz/AppKit'
    if not hasattr(q, 'CGPreflightPostEventAccess') or not q.CGPreflightPostEventAccess():
        return 'no existing event-post permission (not requested)'
    if not apple_pinyin():
        return 'Apple Pinyin not already selected'

    def post(key):
        require(apple_pinyin() and q.CGPreflightPostEventAccess(), 'native input prerequisites changed')
        for down in (True, False):
            require(p.context.pages == [p] and p.evaluate('''file =>
                app.currentFilePath === file && app.review.path === file &&
                document.activeElement === app.review.editor.view.contentDOM''', str(doc)),
                    'disposable editor lost focus')
            proc = AppKit.NSRunningApplication.runningApplicationWithProcessIdentifier_(pid)
            require(proc and not proc.isActive() and owns(), 'inactive test PID/profile no longer verified')
            event = q.CGEventCreateKeyboardEvent(None, key, down)
            q.CGEventSetFlags(event, 0)
            q.CGEventPostToPid(pid, event)  # never post globally, even on failure
        p.wait_for_timeout(160)

    p.mouse.click(*point(p, '输入法测试'))
    original = current(p)
    start = original.index('输入法测试')
    check_caret(p, start)
    before = doc.read_bytes()
    p.evaluate('''() => {
        window.nativeProbe = [];
        for (const type of ['compositionstart','compositionupdate','compositionend'])
            app.review.editor.view.contentDOM.addEventListener(type, e =>
                nativeProbe.push([e.type,e.data,e.isTrusted]), true);
    }''')
    for cancel in (True, False):
        p.evaluate('() => nativeProbe.length = 0')
        post(45)  # ANSI n; no CDP composition or text injection in this probe
        if not p.evaluate("() => nativeProbe.some(([t,,trusted]) => t==='compositionstart' && trusted)"):
            return 'no trusted system composition reached the hidden window'
        preedit(p, original, start, start, 'n')
        post(34)  # i
        p.wait_for_timeout(480)
        preedit(p, original, start, start, 'ni')
        require(doc.read_bytes() == before, 'system preedit saved prematurely')
        post(53 if cancel else 49)  # Escape or Space
        events = p.evaluate('() => nativeProbe')
        updates = [text for kind, text, trusted in events if kind == 'compositionupdate' and trusted]
        ends = [text for kind, text, _ in events if kind == 'compositionend']
        require(updates[:2] == ['n', 'ni'] and len(ends) == 1, 'incomplete system composition')
        word = ends[0]
        require(not word if cancel else re.fullmatch(r'[\u3400-\u9fff]+', word), 'invalid system commit/cancel')
        expected = original[:start] + word + original[start:]
        require(current(p) == expected, 'system Pinyin residue')
        check_caret(p, start + len(word))
        saved(p, doc, expected)
        print(f'Native trusted updates: {updates!r} → {word!r}', flush=True)


def long_source():
    return ''.join(f'{i:04d}、装置的数据接收模块记录采样参数并检查结果；处理模块将输出数据发送至指定终端并记录状态。\n'
                   for i in range(2000))


def performance(p, doc, source):
    # Seed 250 separate replacements in a single transaction. Only fixture
    # setup uses dispatch; measured keystrokes all travel via Chromium input.
    setup = p.evaluate('''() => {
        const v = app.review.editor.view, changes = [];
        for (let i = 8; i <= 2000; i += 8) {
            const from = v.state.doc.line(i).from + 5;
            changes.push({from, to: from+1, insert: '设'});
        }
        const t = performance.now();
        v.dispatch({changes, userEvent: 'input.type'});
        return performance.now() - t;
    }''')
    lines = source.splitlines(keepends=True)
    for i in range(7, 2000, 8):
        lines[i] = lines[i].replace('装置', '设置', 1)
    edited = ''.join(lines)
    count = p.evaluate('() => app.review.editor.items.length')
    print(f'Long document: chars={len(source)} marks={count} seed={setup:.1f}ms', flush=True)
    require(current(p) == edited and count == 250, 'lost/coalesced independent edits')
    saved(p, doc, edited)
    p.mouse.click(*point(p, '0000、装置', 5))
    check_caret(p, 5)
    elapsed = []
    for i, key in enumerate([*'abcdefghij', *(['Backspace'] * 10)], 1):
        start = time.monotonic()
        p.keyboard.press(key)
        check_caret(p, 5 + min(i, 20 - i))
        elapsed.append(1000 * (time.monotonic() - start))
        require(elapsed[-1] < 2000, f'key stalled for {elapsed[-1]:.1f}ms')
        if i == 10:
            require(current(p) == edited[:5] + 'abcdefghij' + edited[5:], 'long typing lost text')
    require(current(p) == edited, 'long delete changed another passage')
    saved(p, doc, edited)
    p95 = sorted(elapsed)[math.ceil(.95 * len(elapsed)) - 1]
    print(f'{len(elapsed)} Playwright key → CM caret roundtrips (ms): median={statistics.median(elapsed):.1f} '
          f'p95={p95:.1f} max={max(elapsed):.1f}', flush=True)
    # Repeating Chinese phrases far apart must never redirect fresh input to
    # a different occurrence. Scroll to each target, then click its real glyph.
    for row in (1000, 1998):
        p.evaluate('n => app.review.editor.scrollToLine(n)', row + 1)
        p.wait_for_function('n => {const v=app.review.editor.view; const r=v.coordsAtPos(v.state.doc.line(n).from); '
                            'return r && r.top > 0 && r.bottom < innerHeight}', arg=row + 1)
        p.mouse.click(*point(p, f'{row:04d}、装置', 5))
        pos = edited.index(f'{row:04d}、装置') + 5
        check_caret(p, pos)
        p.keyboard.insert_text('补充')
        edited = edited[:pos] + '补充' + edited[pos:]
        require(current(p) == edited, f'edit landed in the wrong paragraph at {row}')
    saved(p, doc, edited)
    require(p95 < 100 and max(elapsed) < 500, 'input latency exceeded budget')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('app', type=Path, nargs='?', default=Path('/Applications/mditor.app'))
    parser.add_argument('--native-pinyin', choices=['try', 'required'], nargs='?', const='try',
                        help='Probe system Pinyin in an isolated process; required treats SKIP as failure')
    args = parser.parse_args()
    if sys.platform != 'darwin':
        parser.error('requires macOS')
    from playwright.sync_api import sync_playwright
    app = args.app.resolve()
    print(f'Hidden package: {app} ({verify_package(app)})', flush=True)
    errors, failures = [], []

    def case(label, test):
        try:
            reason = test()
            if reason:
                print(f'SKIP {label}: {reason}', flush=True)
                if args.native_pinyin == 'required':
                    failures.append(label)
                return
            print('PASS', label, flush=True)
        except Exception as err:
            failures.append(label)
            print('FAIL', label, str(err), flush=True)

    with sync_playwright() as pw:
        fixtures = [('gestures', SHORT), ('mixed', '首段。\r\n正文。\n其中接收模块用于采样。\r\n'),
                    ('long', long_source())]
        if args.native_pinyin:
            fixtures.insert(0, ('native', '输入法测试。\n'))
        else:
            print('SKIP native Pinyin (opt in with --native-pinyin; CDP is not system input)')
        for name, source in fixtures:
            with tempfile.TemporaryDirectory(prefix='mditor-qa-') as root:
                tmp = Path(root).resolve()
                doc = tmp / f'{name}.md'
                doc.write_bytes(source.encode('utf-8'))
                with desktop(pw, app, tmp, doc, errors) as (p, cdp, pid, owns):
                    if name == 'native':
                        case('native Pinyin first key, Escape and Space', lambda: native_pinyin(p, doc, pid, owns))
                    elif name == 'gestures':
                        gestures(p, case)
                        case('two-sided caret, protected marks and extra Backspace', lambda: deletion(p))
                        for kind in ('plain', 'bold', 'deletion'):
                            case(f'CDP first-key Pinyin and autosave: {kind}', lambda: compose(p, cdp, doc, kind))
                    elif name == 'mixed':
                        case('mixed line endings, selection replacement and undo', lambda: mixed_endings(p, doc, source))
                    else:
                        case('100k typing and deletion with 250 edits', lambda: performance(p, doc, source))
    print('Renderer errors:', errors)
    return int(bool(failures or errors))


if __name__ == '__main__':
    sys.exit(main())
