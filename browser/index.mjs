// Optional, local-only operator assist. No credentials, no API calls, no final submit.
import {mkdir, stat} from 'node:fs/promises';
import path from 'node:path';
import {fillDraft, prepareEditor} from './platforms.mjs';

export function editorURL(plan) {
  const {channel, game, editorUrl} = plan;
  if (channel === 'taptap' && /^\d+$/.test(game.appId) &&
      editorUrl === 'https://www.taptap.cn/app/' + game.appId + '/topic') return editorUrl;
  if (channel === 'xiaohongshu' && editorUrl === 'https://creator.xiaohongshu.com/publish/publish?target=video') return editorUrl;
  if (channel === 'zhihu' && editorUrl === 'https://zhuanlan.zhihu.com/write') return editorUrl;
  throw Error('未识别的投稿渠道、应用 ID 或编辑器地址');
}

export async function assist(plan, {profileDir, confirm, log = console.log}) {
  const url = editorURL(plan);
  if (!plan.title?.trim() || !plan.body?.trim() || !plan.account?.trim() ||
      !plan.game.name?.trim() || typeof plan.ai !== 'boolean') throw Error('缺少稿件、账号昵称、游戏名或 AI 声明');
  for (const [key, suffix] of [['video', /\.mp4$/i], ['cover', /\.(jpe?g|png)$/i]]) {
    const file = plan.files[key];
    if (!file || !path.isAbsolute(file) || !suffix.test(file) || !(await stat(file)).isFile()) {
      throw Error('本地文件无效：' + key);
    }
  }
  const {chromium} = await import('playwright').catch(() => {
    throw Error('未安装 Playwright，请按 browser/README.md 配置可选浏览器组件');
  });
  const dir = path.resolve(profileDir, plan.channel);
  await mkdir(dir, {recursive: true, mode: 0o700});
  const context = await chromium.launchPersistentContext(dir, {
    headless: false, chromiumSandbox: true, acceptDownloads: false,
    locale: 'zh-CN', viewport: {width: 1440, height: 960}
  });
  const closed = context.waitForEvent('close', {timeout: 0}).catch(() => {});
  const page = context.pages()[0] ?? await context.newPage();
  page.setDefaultTimeout(8000);
  try {
    log('请在弹出的本机浏览器自行登录和验证，不要在终端输入凭证。如登录后跳回首页，请在原标签页打开 ' + url);
    await page.goto(url, {waitUntil: 'domcontentloaded', timeout: 45000});
    const editor = await prepareEditor(page, plan, log);
    const clean = s => String(s).replace(/[\p{Cc}\p{Cf}]/gu, ' ');
    const question = [
      '投稿渠道 ' + plan.channel + '，登录昵称 ' + clean(plan.account),
      '目标 ' + clean(plan.game.name) + (plan.channel === 'taptap' ? '，应用 ' + plan.game.appId + '。请同时核对官方或个人身份和版块。' : ''),
      '稿件 ' + clean(plan.title) + '，AI 声明 ' + (plan.ai ? '是' : '否'),
      '请核对当前账号和空白编辑器。平台可能自动保存草稿，上传即适用平台上传协议。确认上传上述稿件的素材并填写草稿？'
    ].join('\n');
    if (await confirm(question) !== true) {
      log('已取消，没有填写或上传。');
      return;
    }
    if (page.url() !== editor) throw Error('确认期间页面发生跳转，停止填写');
    await fillDraft(page, plan, log);
    log('草稿已填写。请复核文字、话题、封面、AI 声明、可见范围和转码结果。最终发布由你操作。');
  } catch (e) {
    log('自动填写已停止，未点击发布。检查页面已有内容，避免重复操作。');
    log(e.message.split('\n',1)[0]);
    throw e;
  } finally {
    if (context.pages().length) log('完成手动检查后请关闭此专用浏览器的全部窗口，再回到工作台登记实际回执。');
    await closed;
  }
}
