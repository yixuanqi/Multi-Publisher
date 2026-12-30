import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Workspace} from '../src/workspace.mjs';
import {startServer} from '../src/server.mjs';
import {movie,png} from '../support/media.mjs';

test('本机工作台复用计划、导入素材、填稿、导出及登记回执，全程只访问回环地址',async t=>{
  const pw=await import('playwright').catch(err=>{if (err.code!=='ERR_MODULE_NOT_FOUND') throw err;});
  if (!pw) return t.skip('可选 Playwright 未安装');
  const executablePath=process.env.PLAYWRIGHT_EXECUTABLE_PATH||pw.chromium.executablePath();
  if (!existsSync(executablePath)) return t.skip('可选 Chromium 未安装');
  const root=await mkdtemp(join(tmpdir(),'desk-browser-'));
  const ws=new Workspace(root);
  const {url,close}=await startServer(ws,0);
  let browser;
  t.after(async()=>{
    await browser?.close();
    await close();
    ws.close();
    await rm(root,{recursive:true,force:true});
  });
  browser=await pw.chromium.launch({executablePath});
  const page=await browser.newPage({viewport:{width:1366,height:860},serviceWorkers:'block'});
  const errors=[];
  page.on('pageerror',err=>errors.push(err.message));
  page.setDefaultTimeout(5000);
  await page.route('**/*',route=>{
    if (new URL(route.request().url()).origin===url) return route.continue();
    errors.push('外部页面请求');
    return route.abort();
  });
  const click=selector=>page.locator(selector).click();
  const act=name=>click('[data-act='+name+']');
  await page.goto(url);
  await act('reuse');
  await page.fill('#modal input[name=label]','本机演示');
  await click('#modal button.primary');
  await click('[data-channel=zhihu]');
  await page.fill('#copy input[name=title]','怎样从太空观察这颗星？');
  await page.fill('#copy textarea','从一个问题说起。');
  await page.fill('#copy input[name=account]','测试作者');
  await page.check('#copy input[name=ai]');
  await click('#copy button.primary');
  await page.getByText('文案已保存',{exact:true}).waitFor();
  await click('[data-tab=media]');
  for (const [role,name,mimeType,buffer] of [
    ['landscape','demo.png','image/png',png(8,6)],['video','demo.mp4','video/mp4',movie(12)]
  ]) {
    await page.setInputFiles('input[data-role='+role+']',{name,mimeType,buffer});
    await page.getByText(name,{exact:true}).waitFor();
  }
  await page.getByText(/12.0 秒 · 含音轨/).waitFor();
  await click('[data-tab=send]');
  await act('begin');
  await click('#modal button.primary');
  await page.locator('[data-act=record]').waitFor();
  await act('export');
  assert.match(await page.innerText('#command'),/^node src\/cli\.mjs assist [a-f0-9-]+ zhihu$/);
  assert.ok(existsSync(join(await page.innerText('#path'),'video.mp4')));
  await act('close');
  await act('record');
  await page.fill('#modal input[name=receipt]','https://zhuanlan.zhihu.com/p/98765?ref=local');
  await click('#modal button.primary');
  await page.locator('a[href="https://zhuanlan.zhihu.com/p/98765"]').waitFor();
  await page.setViewportSize({width:375,height:812});
  for (const tab of ['log','media','send']) {
    await click('[data-tab='+tab+']');
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,tab);
  }
  assert.equal(ws.state().campaigns[0].channels.zhihu.status,'published');
  assert.equal(ws.state().campaigns[1].id,'astra-0302');
  assert.deepEqual(errors,[]);
});
