#!/usr/bin/env python3
"""Regression checks for a packaged macOS mditor.app. Requires Python Playwright (CDP only).

No browser download, server, external site, or real document is used. The optional
--native-pinyin probe requires PyObjC Quartz, already-selected Apple Pinyin and
existing event-post permission. It never selects a source, activates a window,
requests privileges, or posts to the system event stream. A native SKIP is not a pass.
"""
import argparse
import html
import os
import plistlib
import re
import signal
import socket
import subprocess
import sys
import tempfile
import time
import uuid
from contextlib import contextmanager
from pathlib import Path


HOST = '#content .rv-editable[contenteditable="plaintext-only"]'
BASE = '甲乙丙丁戊己庚辛'
COUNT = 11


def require(ok, message):
    if not ok:
        raise AssertionError(message)


def owned_pid(executable, flag):
    # A PID is usable only when the exact executable AND unique disposable profile match.
    rows = subprocess.check_output(['/bin/ps', '-axo', 'pid=,command='], text=True)
    found = []
    for row in rows.splitlines():
        pid, cmd = row.strip().split(None, 1)
        if cmd.startswith(str(executable) + ' ') and (' '+flag+' ') in (' '+cmd+' '):
            found.append(int(pid))
    return found[0] if len(found) == 1 else None


@contextmanager
def disposable_files():
    # Chromium cache helpers can briefly outlive their owning app on macOS.
    # Retry only this exact, freshly allocated temporary directory's cleanup.
    directory = tempfile.TemporaryDirectory(prefix='mditor-input-')
    try:
        yield Path(directory.name)
    finally:
        until = time.monotonic() + 4
        while True:
            try:
                directory.cleanup()
                break
            except OSError:
                if time.monotonic() >= until:
                    raise
                time.sleep(.1)


@contextmanager
def desktop(app, tmp, doc, pw):
    info = plistlib.loads((app/'Contents/Info.plist').read_bytes())
    require((info['CFBundleIdentifier'], info['CFBundleExecutable']) == ('com.mditor.app', 'mditor'), 'Refusing non-mditor package')
    exe = app/'Contents/MacOS/mditor'
    profile = tmp/'profile'
    flag = '--user-data-dir=' + str(profile)
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0)); port = s.getsockname()[1]
    args = ['/usr/bin/open', '-n', '-g', '-j', '-a', str(app), '--args', flag,
            '--remote-debugging-address=127.0.0.1', f'--remote-debugging-port={port}',
            '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
            '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND', str(doc)]
    print(f'Package: {app} ({info["CFBundleShortVersionString"]}); hidden, new process/profile', flush=True)
    env = os.environ.copy()
    env.pop('ELECTRON_RUN_AS_NODE', None)
    subprocess.run(args, check=True, env=env)
    try:
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            pid = owned_pid(exe, flag)
            if pid and subprocess.run(['/usr/sbin/lsof','-nP','-a','-p',str(pid),f'-iTCP:{port}','-sTCP:LISTEN'], stdout=subprocess.DEVNULL).returncode == 0:
                break
            time.sleep(.1)
        else:
            raise RuntimeError('No loopback debugger owned by disposable mditor PID')
        browser = pw.chromium.connect_over_cdp(f'http://127.0.0.1:{port}', timeout=5000)
        context = browser.contexts[0]
        context.route(re.compile(r'^https?://'), lambda route: route.abort())
        page = context.pages[0] if context.pages else context.wait_for_event('page')
        page.set_default_timeout(4000)
        page.wait_for_load_state('networkidle')
        page.wait_for_function('name=>document.querySelector("#file-name")?.textContent===name', arg=doc.name)
        ime = context.new_cdp_session(page)
        ime.send('Emulation.setFocusEmulationEnabled', {'enabled':True})
        yield page, ime, lambda: owned_pid(exe, flag) == pid, pid
    finally:
        # No bundle-wide quit, killall, AppleScript, or shared profile.
        if (child := owned_pid(exe, flag)):
            os.kill(child, signal.SIGTERM)
            until = time.monotonic()+3
            while time.monotonic()<until and owned_pid(exe, flag) == child:
                time.sleep(.05)
            if owned_pid(exe, flag) == child:
                os.kill(child, signal.SIGKILL)


# Capture trusted events and JS-driven DOM/selection writes only. Chromium's own
# text/selection mutations during marked text are required, NOT test failures.
PROBE = r'''() => {
 const q=window.__inputProbe={events:[],writes:[],active:null};
 q.pointer=[];for(const type of ['mousedown','mouseup','click'])document.addEventListener(type,e=>{const li=e.target.closest('li');q.pointer.push([type,e.target.className,li?[...li.parentElement.children].indexOf(li):null])},true);
 const inHost=n=>n?.closest?.('.rv-editable')||n?.parentElement?.closest('.rv-editable');
 for(const type of ['keydown','beforeinput','input','compositionstart','compositionupdate','compositionend'])
   document.addEventListener(type,e=>{
    const host=inHost(e.target);if(!host)return;
    q.events.push([e.type,e.data??e.key??'',e.inputType||'',e.isTrusted]);
    if(type==='compositionstart')q.active=host;
    if(type==='compositionend')q.active=null;
   },true);
 for(const [proto,names,affects] of [[Selection.prototype,['setBaseAndExtent','removeAllRanges','collapse','addRange','extend','setPosition','selectAllChildren'],()=>true],
   [Element.prototype,['replaceChildren','replaceWith','remove','append','prepend'],n=>n===q.active||q.active.contains(n)||n.contains(q.active)],
   [Node.prototype,['replaceChild','removeChild','appendChild','insertBefore'],n=>n===q.active||q.active.contains(n)]])
  for(const name of names){const orig=proto[name];if(!orig)continue;proto[name]=function(...args){if(q.active&&affects(this))q.writes.push(name);return orig.apply(this,args)}}
}'''

STATE = '''e=>{ const s=getSelection(); const offset=(n,k)=>{if(!n||!e.contains(n))return null;
 const r=document.createRange();r.selectNodeContents(e);r.setEnd(n,k);return r.toString().length};
 return [e.textContent,offset(s.anchorNode,s.anchorOffset),offset(s.focusNode,s.focusOffset),document.activeElement===e]}'''


def state(host, text, caret, end=None):
    got = host.evaluate(STATE)
    wanted = [text, caret, caret if end is None else end, True]
    require(got == wanted, f'expected {wanted!r}; actual {got!r}')


def raw_line(doc, i):
    # Neighbouring independent test cases can still be completing their saves.
    return doc.read_text().partition('\n<!--mditor-review:')[0].splitlines()[i]


def projected(doc, i):
    line = raw_line(doc, i)
    line = re.sub(r'<del data-mditor-rv="[^"<>]+">[^<>]*</del>', '', line)
    line = re.sub(r'<ins data-mditor-rv="[^"<>]+">([^<>]*)</ins>', r'\1', line)
    return html.unescape(line.partition('. ')[2])


def persisted(doc, i, text):
    until=time.monotonic()+4
    while time.monotonic()<until:
        if projected(doc,i)==text:return
        time.sleep(.04)
    raise AssertionError(f'persisted block expected {text!r}, actual {projected(doc,i)!r}')


def run(page, ime, doc, owns, pid, native):
    page.locator('#settings-toggle').click(); page.locator('#review-toggle').click(); page.locator('#settings-close').click()
    page.wait_for_function('(n)=>document.querySelectorAll(\''+HOST+'\').length===n',arg=COUNT)
    page.evaluate(PROBE)
    keys = page.keyboard
    failures = []
    def case(i, name, fn):
        host = page.locator(HOST).nth(i)
        try:
            # Actual pointer caret at left edge of first glyph; no select-all, fill,
            # DOM selection setter, or synthetic DOM event initializes typing.
            projection = host.locator('xpath=following-sibling::*[contains(concat(" ", @class, " "), " review-live-projection ")][1]')
            target = projection if projection.count() and projection.is_visible() else host
            require(target.is_visible(), 'block not visible')
            target.scroll_into_view_if_needed()
            rect=target.evaluate('''e=>{const n=document.createTreeWalker(e,NodeFilter.SHOW_TEXT).nextNode(),r=document.createRange();r.setStart(n,0);r.setEnd(n,1);let b=r.getBoundingClientRect();return [b.left+1,b.top+b.height/2]}''')
            page.mouse.click(*rect)
            try:
                state(host, BASE, 0)
            except AssertionError as err:
                trace = page.evaluate('()=>__inputProbe.pointer.slice(-3)')
                raise AssertionError(f'{err}; pointer path (type,class,block index): {trace}') from err
            page.evaluate('()=>{__inputProbe.events=[];__inputProbe.writes=[]}')
            result=fn(host,i)
            print(('SKIP ' if result else 'PASS ')+name+((': '+result) if result else ''),flush=True)
            if result and native=='required': failures.append(name+': '+result)
        except Exception as e:
            failures.append(name+': '+str(e));print('FAIL '+failures[-1],flush=True)
        finally:
            if page.evaluate('()=>!!__inputProbe.active'): ime.send('Input.imeSetComposition',{'text':'','selectionStart':0,'selectionEnd':0})
    def waitpaint():
        # Exercise spaced physical key events, allowing normal paint between them.
        page.wait_for_timeout(90)
    def arrows(k,count):
        for _ in range(count):keys.press(k)
    def first(h,i):
        for j,c in enumerate('abc',1):
            keys.press(c);waitpaint();state(h,'abc'[:j]+BASE,j)
        persisted(doc,i,'abc'+BASE)
    def delete(h,i,back):
        arrows('ArrowRight',6 if back else 2);at=6 if back else 2;text=BASE
        for _ in range(4):
            keys.press('Backspace' if back else 'Delete');waitpaint()
            if back: at-=1
            text=text[:at]+text[at+1:];state(h,text,at)
        persisted(doc,i,text)
    def span(h,i):
        arrows('ArrowRight',3);keys.press('Delete');waitpaint();keys.press('x');waitpaint()
        expected=BASE[:3]+'x'+BASE[4:];state(h,expected,4);persisted(doc,i,expected)
        # While focused, live green ink is painted via CSS.highlights (zero DOM split);
        # also support inline <ins> if block is settled/blurred.
        has_live = page.evaluate("()=>typeof CSS!=='undefined' && CSS.highlights && CSS.highlights.has('rv-live-ins')")
        require(has_live or page.locator('#content ins').filter(has_text='x').count()>0, 'insertion highlight missing')
        keys.press('ArrowRight');arrows('Shift+ArrowLeft',3);state(h,expected,5,2)
        keys.press('Backspace');waitpaint();state(h,BASE[:2]+BASE[5:],2);persisted(doc,i,BASE[:2]+BASE[5:])
    def plainrange(h,i):
        arrows('ArrowRight',2);arrows('Shift+ArrowRight',4);state(h,BASE,2,6)
        keys.press('Delete');waitpaint();state(h,BASE[:2]+BASE[6:],2);persisted(doc,i,BASE[:2]+BASE[6:])
    def whole(h,i):
        arrows('Shift+ArrowRight',len(BASE));state(h,BASE,0,len(BASE));keys.press('Backspace');waitpaint();state(h,'',0);persisted(doc,i,'')
        keys.press('r');waitpaint();state(h,'r',1);persisted(doc,i,'r')
    def compose(h,i,cancel):
        # Start at the first clicked caret without a pre-existing selected range.
        before=raw_line(doc, i)
        for j,s in enumerate(('n','ni','nih','nihao')):
            ime.send('Input.imeSetComposition',{'text':s,'selectionStart':len(s),'selectionEnd':len(s)})
            state(h,s+BASE,len(s))
            if not j: h.evaluate('e=>{let p=__inputProbe;p.node=getSelection().anchorNode;p.host=e}')
            require(h.evaluate('e=>e===__inputProbe.host&&__inputProbe.node.isConnected&&getSelection().anchorNode===__inputProbe.node'), 'marked text node or caret container replaced')
            page.wait_for_timeout(390 if j==1 else 55)  # cross save AND paint boundaries
            state(h,s+BASE,len(s));require(raw_line(doc, i)==before,'intermediate preedit reached disk')
            require(h.evaluate('e=>__inputProbe.node===getSelection().anchorNode&&__inputProbe.node.isConnected&&__inputProbe.active===e&&!__inputProbe.writes.length'), 'app disturbed live IME host, caret, or text node')
        if cancel: ime.send('Input.imeSetComposition',{'text':'','selectionStart':0,'selectionEnd':0}); wanted=''
        else: ime.send('Input.insertText',{'text':'你好'}); wanted='你好'
        waitpaint();state(h,wanted+BASE,len(wanted));persisted(doc,i,wanted+BASE)
        # Chromium/macOS exposes compositionend.isTrusted=false for BOTH CDP
        # and genuine IMK commits. Verify native beforeinput/update signals instead.
        events=page.evaluate('()=>__inputProbe.events')
        require(sum(e[0]=='compositionstart' and e[3] for e in events)==1 and
                sum(e[0]=='compositionend' and e[1]==wanted for e in events)==1 and
                all(any(e[:2]==['compositionupdate',s] and e[3] for e in events) for s in ('n','ni','nih','nihao')) and
                any(e[2]=='insertCompositionText' and e[3] for e in events), f'unexpected composition sequence {events}')
        keys.press('z');waitpaint();state(h,wanted+'z'+BASE,len(wanted)+1);persisted(doc,i,wanted+'z'+BASE)
    def sysime(h,i):
        try: import Quartz as q
        except ImportError:return 'PyObjC Quartz unavailable'
        if not q.CGPreflightPostEventAccess():return 'no existing macOS event-post permission; no prompt requested'
        p=subprocess.run(['/usr/bin/defaults','export','com.apple.HIToolbox','-'],capture_output=True,check=True)
        sources=plistlib.loads(p.stdout).get('AppleSelectedInputSources',[])
        if not any('ITABC' in str(s) or 'Pinyin' in str(s) for s in sources):return 'Apple Pinyin is not already selected'
        def post(code):
            for down in (True,False):
                require(owns(),'disposable process identity lost');require(h.evaluate('e=>document.activeElement===e'),'disposable host is not focused')
                ev=q.CGEventCreateKeyboardEvent(None,code,down);q.CGEventPostToPid(pid,ev)
            page.wait_for_timeout(120)
        before = raw_line(doc, i)
        for attempt in ('cancel', 'commit'):
            page.evaluate('()=>{__inputProbe.events=[];__inputProbe.writes=[]}')
            post(45)  # ANSI n (no selection/initial Latin text injected)
            events=page.evaluate('()=>__inputProbe.events')
            if not any(e[0]=='compositionstart' and e[3] for e in events):
                return 'no trusted system composition reached hidden instance; native candidates unverified'
            state(h,'n'+BASE,1);h.evaluate('e=>__inputProbe.node=getSelection().anchorNode')
            post(34)  # i; only the OS turns n+i into preedit, not our code
            page.wait_for_timeout(400);state(h,'ni'+BASE,2)
            require(h.evaluate('e=>__inputProbe.active===e&&__inputProbe.node===getSelection().anchorNode&&__inputProbe.node.isConnected&&!__inputProbe.writes.length'), 'native marked range changed')
            require(raw_line(doc, i)==before, 'native preedit reached disk')
            post(53 if attempt=='cancel' else 49)  # ANSI Escape or Space
            waitpaint();events=page.evaluate('()=>__inputProbe.events')
            updates=[e[1] for e in events if e[0]=='compositionupdate' and e[3]]
            ends=[e[1] for e in events if e[0]=='compositionend']
            print(f'Native per-PID {attempt}: trusted updates {updates!r}, compositionend {ends!r}',flush=True)
            require(updates[:2]==['n','ni'] and len(ends)==1, f'incomplete native composition: {events}')
            if attempt=='cancel':
                state(h,BASE,0);require(raw_line(doc, i)==before,'native cancellation persisted a change')
            else:
                word=ends[0];require(re.search(r'[\u3400-\u9fff]',word) and word in updates,f'no genuine native Chinese candidate: {events}')
                state(h,word+BASE,len(word));persisted(doc,i,word+BASE)
    def markedime(h,i):
        keys.press('x');waitpaint();state(h,'x'+BASE,1);persisted(doc,i,'x'+BASE)
        # Let the application paint its insertion mark before starting a new
        # first-keystroke preedit at its boundary; do not replace/select the text.
        compose_at=''; original=raw_line(doc, i)
        for s in ('s','sh','shi'):
            ime.send('Input.imeSetComposition',{'text':s,'selectionStart':len(s),'selectionEnd':len(s)})
            state(h,'x'+s+BASE,1+len(s))
            if not compose_at: h.evaluate('e=>__inputProbe.node=getSelection().anchorNode')
            page.wait_for_timeout(120);state(h,'x'+s+BASE,1+len(s))
            require(h.evaluate('e=>__inputProbe.node===getSelection().anchorNode&&!__inputProbe.writes.length'), 'marked preedit text replaced')
            require(raw_line(doc, i)==original,'marked preedit leaked to disk');compose_at=s
        ime.send('Input.insertText',{'text':'试'});waitpaint();state(h,'x试'+BASE,2);persisted(doc,i,'x试'+BASE)
    def stable(h,i):
        h.evaluate('e=>__inputProbe.original=getSelection().anchorNode')
        keys.press('q');waitpaint();state(h,'q'+BASE,1)
        require(h.evaluate('e=>__inputProbe.original.isConnected && getSelection().anchorNode===__inputProbe.original'), 'application detached first-caret text node after one ordinary key')
        persisted(doc,i,'q'+BASE)
    case(0,'first caret: actual a,b,c keys',first)
    case(1,'four individual Backspace keys',lambda h,i:delete(h,i,True))
    case(2,'four individual forward Delete keys',lambda h,i:delete(h,i,False))
    case(3,'range deletion across existing insertion/deletion',span)
    case(4,'plain range forward deletion',plainrange)
    case(5,'whole block deletion/save/resume',whole)
    case(6,'CDP Pinyin: multi-stage cancellation and resume',lambda h,i:compose(h,i,True))
    case(7,'CDP Pinyin: multi-stage Chinese commit and resume',lambda h,i:compose(h,i,False))
    case(9,'CDP Pinyin at an existing revision boundary',markedime)
    case(10,'first key retains native text node across repaint',stable)
    if native:case(8,'genuine macOS Pinyin cancellation and candidate commit',sysime)
    else:print('SKIP native Pinyin (use --native-pinyin); CDP does not exercise macOS candidates')
    return bool(failures)


def main():
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument('app',type=Path,nargs='?',default=Path('/Applications/mditor.app'))
    ap.add_argument('--native-pinyin',nargs='?',const='try',choices=['try','required'],help='Probe already-selected system Pinyin; required makes a skip fail')
    args=ap.parse_args()
    if sys.platform!='darwin':ap.error('requires macOS')
    from playwright.sync_api import sync_playwright
    with disposable_files() as tmp, sync_playwright() as pw:
        doc = tmp / (uuid.uuid4().hex + '.md')
        doc.write_text(''.join(f'{i+1}. {BASE}\n' for i in range(COUNT)), encoding='utf-8')
        with desktop(args.app.resolve(),tmp,doc,pw) as (page,ime,owns,pid):
            return run(page,ime,doc,owns,pid,args.native_pinyin)


if __name__=='__main__':sys.exit(main())
