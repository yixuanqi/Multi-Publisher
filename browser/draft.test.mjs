import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {editorURL} from './index.mjs';
import {prepareEditor, fillDraft} from './platforms.mjs';
import {destinations} from '../src/platforms.mjs';

const game = {appId: '123', name: '测试计划'};
function draft(channel) {
  return {game, channel, account:'测试作者', editorUrl: destinations(game)[channel],
    title:'本地测试', body:'第一段\n\n第二段', tags:['开发'], ai:true};
}
test('browser adapter rejects unintended channels, hosts and targets before launch', () => {
  const p = draft('taptap');
  assert.equal(editorURL(p), p.editorUrl);
  for (const bad of ['http://www.taptap.cn/app/123/topic', 'https://www.taptap.cn/app/999/topic',
    'https://example.org/', p.editorUrl + '?next=bad']) {
    assert.throws(() => editorURL({...p,editorUrl:bad}));
  }
  assert.throws(() => editorURL(draft('store')));
});

// No site requests. Chromium receives only this in-memory HTML and local test files.
const chooser = (id, label, action) => `<button onclick="document.getElementById('${id}').click()">${label}</button>
  <input type=file hidden id="${id}" onchange="window.picks.push(this.id);${action}">`;
const editor = (title, tag = 'tiptap') => `<textarea placeholder="${title}"></textarea><div contenteditable=true class="${tag}"></div>`;
const shared = `<!doctype html><meta charset=utf-8><script>window.posts=0;window.picks=[];</script>
  <button onclick="window.posts++">发布</button>`;
const pages = {
  '/app/123/topic': '<h1>测试计划</h1><button>测试作者</button><a href="/moment-editor?group_id=555" role="button">全屏模式</a>',
  '/moment-editor': `<nav><span>测试计划</span></nav><button>测试作者</button><button>移除论坛</button><p>测试计划</p><p>添加论坛 (1/2)</p>
    ${editor('添加标题（可选）')}
    <button role=switch aria-checked=false onclick="this.setAttribute('aria-checked','true')">此帖包含 AI 合成内容</button>
    ${chooser('film','添加视频','coverButton.hidden=false')}
    <div hidden id=coverButton>${chooser('art','上传封面','done.hidden=false')}</div><button id=done hidden>删除封面</button>`,
  '/publish/publish': `<header><span>测试作者</span></header>
    ${chooser('film','上传视频','redEditor.hidden=false')}
    <section hidden id=redEditor><span>重新上传</span>${editor('填写标题会有更多赞哦')}
    <button onclick="document.querySelector('div.tiptap').focus();document.execCommand('insertText',false,'#')">话题</button>
    <div role=tooltip><button onclick='this.hidden=true'>#开发</button></div>
    <button onclick='notice.hidden=false'>添加内容类型声明</button><button id=notice hidden onclick='this.dataset.on=1'>笔记含AI合成内容</button>
    <button>编辑封面</button><h6>上传封面</h6>${chooser('art','上传图片','result.hidden=false')}
    <img alt="The image to crop" id=result hidden><button onclick='this.hidden=true'>确定</button></section>`,
  '/write': `<button>点击打开测试作者的主页</button>${editor('请输入标题（最多 100 个字）','public-DraftEditor-content')}
    <div role=combobox id=menu><span>无声明</span></div>
    <span role=option onclick="menu.firstChild.textContent=this.textContent;this.hidden=true">包含 AI 辅助创作 作者对内容负责</span>
    <button>视频</button>${chooser('film','导入视频','fig.hidden=false')}
    <figure id=fig hidden><img alt=视频封面><button>上传视频封面</button><span onclick='caption.hidden=false'>好的标题可以获得更多推荐</span>
    <input id=caption hidden placeholder="标题长度不超过 50 个字"></figure>
    <label>添加文章封面<input type=file hidden onchange="window.picks.push('banner');thumb.hidden=false"></label><img id=thumb alt=封面图 hidden>
    ${chooser('art','选择要上传的图片','save.hidden=false')}<button id=save hidden onclick="this.hidden=true">保存</button>`
};
test('offline editor fixtures', async t => {
  const pw = await import('playwright').catch(e => {
    if (e.code !== 'ERR_MODULE_NOT_FOUND') throw e;
  });
  if (!pw) return t.skip('可选 Playwright 未安装');
  if (!process.env.PLAYWRIGHT_EXECUTABLE_PATH && !existsSync(pw.chromium.executablePath())) {
    return t.skip('可选 Chromium 未安装');
  }
  const dir = await mkdtemp(join(tmpdir(), 'multi-publisher-test-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const files = {video:join(dir,'mock.mp4'), cover:join(dir,'mock.jpg')};
  for (const f of Object.values(files)) await writeFile(f, 'offline test only');
  const browser = await pw.chromium.launch({executablePath:process.env.PLAYWRIGHT_EXECUTABLE_PATH});
  t.after(() => browser.close());
  const context = await browser.newContext({serviceWorkers:'block'});
  await context.route('**/*', r => {
    const fixture = pages[new URL(r.request().url()).pathname];
    return fixture ? r.fulfill({contentType:'text/html; charset=utf-8',body:shared+fixture}) : r.abort();
  });
  for (const ch of ['taptap','xiaohongshu','zhihu']) await t.test(ch, {timeout:18000}, async t => {
    const plan = {...draft(ch), files};
    const page = await context.newPage();
    t.after(() => page.close());
    page.setDefaultTimeout(3000);
    await page.goto(editorURL(plan));
    await prepareEditor(page, plan, () => {});
    await assert.rejects(fillDraft(page,{...plan, account:'其他账号'}),/昵称|账号/);
    if (ch==='taptap') {
      await assert.rejects(fillDraft(page,{...plan, game:{...game,name:'错误论坛'}}),/论坛/);
      const field = page.locator('textarea');
      await field.fill('已有内容');
      await assert.rejects(fillDraft(page,plan),/已有草稿/);
      assert.equal(await field.inputValue(),'已有内容');
      await field.fill('');
    }
    assert.deepEqual(await page.evaluate(() => window.picks),[]);
    await fillDraft(page, plan, () => {});
    assert.equal(await page.locator('textarea').inputValue(),plan.title);
    assert.match(await page.locator('div[contenteditable]').innerText(),/第一段\s+第二段/);
    assert.deepEqual(await page.evaluate(() => window.picks), ch==='zhihu'?['film','banner','art']:['film','art']);
    assert.equal(await page.evaluate(() => window.posts), 0);
  });
});
