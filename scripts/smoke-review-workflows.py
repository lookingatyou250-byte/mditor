#!/usr/bin/env python3
"""Test the packaged renderer, real isolated IPC and Markdown on disk, not a user's files.
The hidden profile sends DSH drafts to a fixture directory; nothing is submitted to a model.
"""
import argparse
import importlib.util
import json
import tempfile
from pathlib import Path
from playwright.sync_api import sync_playwright, expect


def load_helpers():
    path = Path(__file__).with_name('smoke-review-gestures.py')
    spec = importlib.util.spec_from_file_location('gestures', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def workflow(app, screenshots):
    helpers = load_helpers()
    helpers.verify_package(app)
    source = '# 权利要求书\r\n\r\n1. **接收模块**用于接收信号。\r\n\r\n2. 输出模块用于生成数据。\r\n'
    second = source.replace('生成', '输出')
    revised = second.replace('接收信号', '采集信号')
    errors = []
    with tempfile.TemporaryDirectory(prefix='mditor-qa-') as tmp, sync_playwright() as pw:
        root = Path(tmp).resolve()
        doc = root/'权利要求 模拟稿.md'
        doc.write_bytes(source.encode())
        with helpers.desktop(pw, app, root, doc, errors) as (p, cdp, _, __):
            def click(sel):
                p.locator(sel).click(timeout=3500)

            def settled():
                p.wait_for_function('() => !app.review.dirty && !app.review.write && !app.review.load && !app.review.editor?.isComposing()')
                assert not p.evaluate('app.review.conflict')

            def select(needle):
                p.evaluate('''s=>{const ed=app.review.editor;const v=ed.view;const i=v.state.sliceDoc().indexOf(s);
                    if(i<0)throw Error('text not found: '+s);v.dispatch({selection:{anchor:i,head:i+s.length}});ed.focus();}''',needle)

            def audit():
                if not p.locator('#review-panel').is_visible(): click('#review-audit')

            def shot(name):
                if screenshots:
                    screenshots.mkdir(exist_ok=True, parents=True)
                    p.screenshot(path=str(screenshots/(name+'.png')), animations='disabled')

            def edited():
                return p.evaluate('app.review.currentDoc')

            def latest_bytes():
                return doc.read_bytes()

            # Do not touch the real OS clipboard. Capture copies at the app boundary.
            p.evaluate('''()=>{window.captured=[];app._copyPlainText=async text=>{captured.push(text);return true}}''')
            assert latest_bytes() == source.encode()
            select('生成'); p.keyboard.insert_text('输出');settled()
            assert edited()==second
            marked=latest_bytes(); assert b'<del' in marked and b'<ins' in marked
            select('输出数据');p.keyboard.press('Meta+c');p.keyboard.press('Meta+Shift+c')
            copied=p.evaluate('captured');assert copied[-2]=='输出数据' and '<ins>输出</ins>' in copied[-1],copied
            audit();click('#review-copy-latest');click('#review-copy-marked')
            copied=p.evaluate('captured');assert '**' not in copied[-2] and '生成' not in copied[-2] and '输出数据' in copied[-2] and '1.' in copied[-2]
            assert '<del>生成</del>' in copied[-1] and '<ins>输出</ins>' in copied[-1] and '**接收模块**' in copied[-1]
            print('PASS clean selection, marked selection and full-document copy without accepting')
            click('#review-original');expect(p.locator('#review-canvas')).not_to_be_visible();expect(p.locator('#content')).to_contain_text('生成数据')
            assert not p.locator('#content [data-rv-id]').count()
            click('#review-preview');expect(p.locator('#review-canvas')).to_be_visible();expect(p.locator('.cm-rv-del')).to_have_count(0)
            click('#review-markup');expect(p.locator('.cm-rv-del').first).to_be_visible();shot('modes')
            assert latest_bytes()==marked and edited()==second
            click('#review-edit-mode');expect(p.locator('#review-canvas')).not_to_be_visible()
            p.keyboard.press('Meta+z');settled();assert latest_bytes()==source.encode()
            p.keyboard.press('Meta+Shift+z');settled();assert edited()==second
            audit();click('#review-edit-mode');expect(p.locator('#review-canvas')).to_be_visible();assert edited()==second
            print('PASS original, latest and markup views plus undo across mode switches')
            before_drop=latest_bytes();audit();click('#review-compare')
            # Exercise a real File drop, not a forged filename passed to the renderer.
            other=root/'第二份 稿件.md';other.write_bytes(revised.encode());box=p.locator('#rv-other').bounding_box()
            for typ in ['dragEnter','dragOver','drop']:
                cdp.send('Input.dispatchDragEvent',{'type':typ,'x':box['x']+18,'y':box['y']+16,
                          'data':{'items':[], 'files':[str(other)], 'dragOperationsMask':1}})
            expect(p.locator('#rv-apply-comparison')).to_be_visible()
            expect(p.locator('.rv-dialog-body')).to_contain_text(other.name)
            assert edited()==second, (edited(),second)
            assert latest_bytes()==before_drop and other.read_bytes()==revised.encode()
            click('#rv-reselect');p.locator('#rv-other').fill(revised);click('#rv-compare-paste')
            expect(p.locator('.rv-diff-line').first).to_be_visible();shot('compare'); assert edited()==second
            click('#rv-apply-comparison');expect(p.locator('.rv-dialog')).not_to_be_visible();settled()
            assert edited()==revised and p.evaluate('app.review.items.length')>=2
            assert p.evaluate('app.review.source')==source
            p.keyboard.press('Meta+z');settled();assert edited()==second
            p.keyboard.press('Meta+Shift+z');settled();assert edited()==revised
            assert other.read_bytes()==revised.encode()
            print('PASS drop and paste comparison, untouched second file, original preservation, reversible import')
            audit();p.once('dialog',lambda d:d.accept());click('#review-accept-all');settled();assert latest_bytes()==revised.encode()
            audit();click('#review-versions');expect(p.locator('.rv-version-row').first).to_be_visible();shot('history')
            click('.rv-version-row:first-child');click('#rv-restore');expect(p.locator('.rv-dialog')).not_to_be_visible();settled()
            assert edited()==revised and p.evaluate('app.review.source')==source and b'<del' in latest_bytes()
            p.keyboard.press('Meta+z');settled();assert latest_bytes()==revised.encode()
            p.keyboard.press('Meta+Shift+z');settled();assert b'<ins' in latest_bytes()
            print('PASS recover pre-accept snapshot with marks, undo and redo restore')
            select('采集信号');click('#rv-polish');p.locator('#rv-suggestion').fill('采集外部信号');shot('polish');click('#rv-apply-suggestion');settled()
            assert '采集外部信号' in edited()
            p.keyboard.press('Meta+z');settled();assert edited()==revised
            print('PASS exact-selection manual suggestion and undo')
            # Validate the actual local transport with an isolated inbox and a deterministic reply.
            def request():
                select('采集信号');click('#rv-polish');click('#rv-ask');p.wait_for_function('!!app.review.tools.request?.id')
                rid=p.evaluate('app.review.tools.request.id');file=root/'profile'/'dsh-inbox'/(rid+'.json')
                assert file.is_file()
                draft=json.loads(file.read_text()); assert '采集信号' in draft['prompt'] and '输出模块' not in draft['prompt'] and str(doc) not in draft['prompt']
                cwd=Path(draft['cwd']);assert cwd.name.startswith('mditor-rv-') and cwd.is_dir() and not cwd.is_symlink() and cwd.resolve().parent==root.parent
                return cwd/'result.md'
            result=request();result.write_text('采集模拟信号');expect(p.locator('#rv-suggestion')).to_have_value('采集模拟信号');assert edited()==revised
            click('#rv-apply-suggestion');settled();assert '采集模拟信号' in edited()
            p.keyboard.press('Meta+z');settled();assert edited()==revised
            result=request();click('#rv-dismiss');select('采集信号');p.keyboard.insert_text('用户的新版本');settled();result.write_text('过期回稿')
            expect(p.locator('#rv-polish')).to_have_text('查看回稿');click('#rv-polish');expect(p.locator('#rv-apply-suggestion')).to_be_disabled();assert '用户的新版本' in edited()
            click('#rv-cancel-request');assert '过期回稿' not in edited()
            print('PASS isolated DSH draft transport, explicit preview and stale reply rejection')
            # A canceled composition must not strand a preceding unsaved keystroke.
            select('用户的新版本');p.keyboard.insert_text('已提交')
            cdp.send('Input.imeSetComposition',{'text':'ni','selectionStart':2,'selectionEnd':2})
            p.wait_for_timeout(500)
            cdp.send('Input.imeSetComposition',{'text':'','selectionStart':0,'selectionEnd':0})
            settled();assert '已提交' in edited() and 'ni' not in edited()
            assert '已提交' in latest_bytes().decode()
            print('PASS pending committed text autosaves even after canceled composition')
            audit();click('#review-versions');p.once('dialog',lambda d:d.accept());click('#rv-clear-history');expect(p.locator('.rv-dialog')).not_to_be_visible();settled()
            assert p.evaluate('async()=> (await electronAPI.reviewVersions(app.review.path)).versions.length')==0
            assert not (doc.parent/(doc.name+'.revisions.json')).exists()
            print('PASS private history clear, no document-side files')
            # History survives an actual restart with the same profile.
            select('已提交');p.keyboard.insert_text('重启验证');settled()
            saved=latest_bytes();assert '重启验证' in saved.decode()
        with helpers.desktop(pw, app, root, doc, errors) as (p, cdp, _, __):
            audit();click('#review-versions');click('.rv-version-row:first-child');click('#rv-restore');settled()
            assert '已提交' in edited() and '重启验证' not in edited()
            p.keyboard.press('Meta+z');settled();assert latest_bytes()==saved
            print('PASS reopened local history restores marks; undo restores exact last disk bytes')
        if errors:raise AssertionError(errors)


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('app',type=Path)
    parser.add_argument('--screenshots',type=Path)
    args=parser.parse_args()
    workflow(args.app.resolve(), args.screenshots)
