const exact = {exact: true};
const text = (p, name) => p.getByText(name, exact);
const button = (p, name) => p.getByRole('button', {name, ...exact});
const body = (p, ch) => p.locator(ch === 'zhihu'
  ? 'div.public-DraftEditor-content[contenteditable=true]:visible'
  : 'div.tiptap[contenteditable=true]:visible');
const titles = {
  taptap: '添加标题（可选）',
  xiaohongshu: '填写标题会有更多赞哦',
  zhihu: '请输入标题（最多 100 个字）'
};
const title = (p, ch) => p.getByPlaceholder(titles[ch], exact);
const visible = async loc => (await loc.filter({visible: true}).count()) > 0;
const one = async (loc, label) => {
  if (await loc.count() !== 1 || !await loc.isVisible()) throw Error('找不到唯一的' + label);
};
const compact = str => str.replace(/[\s\u200B\uFEFF]+/g, '');
const mediaTimeout = 600_000;

function checkSite(page, channel) {
  const url = new URL(page.url());
  const allowed = {
    taptap: ['https://www.taptap.cn', /^\/moment-editor\/?$/],
    xiaohongshu: ['https://creator.xiaohongshu.com', /^\/publish\/publish\/?$/],
    zhihu: ['https://zhuanlan.zhihu.com', /^\/(?:write|p\/\d+\/edit)\/?$/]
  };
  const [origin, route] = allowed[channel];
  if (url.origin !== origin || !route.test(url.pathname)) throw Error('编辑器网址已变化');
}

async function checkAccount(page, {channel, account, game}) {
  checkSite(page, channel);
  const name = account.trim();
  if (channel === 'zhihu') {
    const label = '点击打开' + name + '的主页';
    const user = button(page, label).or(page.getByAltText(label, exact));
    if (!await visible(user)) throw Error('知乎登录昵称不符或不可见');
  } else if (channel === 'taptap') {
    await one(button(page, name), 'TapTap 登录昵称');
    await one(button(page, '移除论坛'), '目标论坛');
    // The same game can appear in the sidebar. Only trust the active board chip.
    const board = text(page, game.name).and(page.locator(':not(nav *, aside *, [role=navigation] *, [role=complementary] *)'));
    await one(board, '论坛游戏名');
    await one(text(page, '添加论坛 (1/2)'), '单一版块标记');
  } else {
    const header = page.locator('header, #header-area, .header-area, [role=banner], [class*=header-area]');
    await one(text(header, name), '小红书页眉账号');
  }
}

async function blank(page, ch) {
  await one(title(page, ch), '标题栏');
  const box = body(page, ch);
  await one(box, '正文编辑器');
  if ((await title(page, ch).inputValue()).trim() || compact(await box.innerText()) ||
      await box.locator('img, video, figure, iframe, [contenteditable=false]').count()) {
    throw Error('检测到已有草稿，请先人工核对');
  }
}

async function guard(page, plan) {
  await checkAccount(page, plan);
  if (await visible(page.getByText(/上次未发布的内容|是否恢复草稿|继续编辑上次/)) ||
      await visible(button(page, '更换视频')) || await visible(page.getByAltText('封面图', exact))) {
    throw Error('发现未完成的草稿或已有媒体');
  }
  if (plan.channel === 'xiaohongshu') {
    await one(button(page, '上传视频'), '空白视频上传入口');
    if (await visible(body(page, plan.channel))) throw Error('视频笔记已有内容');
  } else await blank(page, plan.channel);
}

export async function prepareEditor(page, plan, log) {
  const {channel, game, account} = plan;
  if (channel === 'taptap') {
    log('请登录后回到目标游戏论坛，等待「全屏模式」出现。');
    const expand = button(page, '全屏模式');
    await expand.waitFor({state: 'visible', timeout: mediaTimeout});
    await button(page, account).waitFor({state: 'visible', timeout: mediaTimeout});
    const url = new URL(page.url());
    if (url.origin + url.pathname !== plan.editorUrl ||
        !await visible(page.getByRole('heading', {name: game.name, ...exact}))) {
      throw Error('论坛游戏名或应用 ID 不符');
    }
    await expand.click();
  }
  const ready = channel === 'xiaohongshu' ? button(page, '上传视频') : title(page, channel);
  await ready.waitFor({state: 'visible', timeout: mediaTimeout});
  await guard(page, plan);
  return page.url();
}

async function attach(page, plan, control, file) {
  await checkAccount(page, plan);
  await one(control, '上传控件');
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser', {timeout: 12000}), control.click()
  ]);
  checkSite(page, plan.channel);
  await chooser.setFiles(file, {timeout: mediaTimeout});
}

async function writeCopy(page, plan) {
  const {channel: ch, tags = []} = plan;
  await checkAccount(page, plan);
  await blank(page, ch);
  const content = ch === 'taptap' && tags.length
    ? plan.body + '\n\n' + tags.map(t => '#' + t).join(' ') : plan.body;
  const field = title(page, ch);
  await field.fill(plan.title);
  if (await field.inputValue() !== plan.title) throw Error('标题未正确填入');
  const box = body(page, ch);
  await box.focus();
  if (compact(await box.innerText())) throw Error('正文不再为空');
  // Keep the system clipboard private. Only type into a confirmed rich text editor.
  let first = true;
  for (const line of content.split(/\r?\n/)) {
    checkSite(page, ch);
    if (!first) await box.press('Shift+Enter');
    if (line) {
      if (!await box.evaluate(el => el === document.activeElement)) throw Error('正文编辑器焦点丢失');
      await page.keyboard.insertText(line);
    }
    first = false;
  }
  if (compact(await box.innerText()) !== compact(content)) throw Error('正文存在差异，请人工核对');
}

async function tap(page, plan) {
  await writeCopy(page, plan);
  const ai = page.getByRole('switch', {name: '此帖包含 AI 合成内容', ...exact});
  await one(ai, 'AI 声明开关');
  if (await ai.isChecked() !== plan.ai) await ai.click();
  if (await ai.isChecked() !== plan.ai) throw Error('AI 声明未生效');
  await attach(page, plan, button(page, '添加视频'), plan.files.video);
  await button(page, '上传封面').waitFor({state: 'visible', timeout: 30000});
  await page.getByText(/正在上传|视频上传中/).first().waitFor({state: 'hidden', timeout: mediaTimeout});
  if (await visible(page.getByText(/上传失败/))) throw Error('视频上传失败');
  await attach(page, plan, button(page, '上传封面'), plan.files.cover);
  await button(page, '删除封面').waitFor({state: 'visible', timeout: 120000});
}

async function red(page, plan, log) {
  await attach(page, plan, button(page, '上传视频'), plan.files.video);
  await title(page, plan.channel).waitFor({state: 'visible', timeout: 30000});
  const intro = button(page, '我知道了');
  if (await visible(page.getByRole('dialog', {name: 'PK封面新功能引导'}))) await intro.click();
  await writeCopy(page, plan);
  const box = body(page, plan.channel);
  for (const tag of plan.tags ?? []) {
    await box.press('ControlOrMeta+End');
    if (tag === plan.tags[0]) await box.press('Shift+Enter');
    await button(page, '话题').click();
    await box.pressSequentially(tag);
    const match = text(page.getByRole('tooltip'), '#' + tag);
    if (await match.waitFor({state: 'visible', timeout: 4000}).then(() => true, () => false)) {
      await match.click();
    } else {
      log('该话题没有精确匹配，保留文字，请手动检查：' + tag);
      await box.press('Escape');
      await box.press('Space');
    }
  }
  if (plan.ai) {
    await text(page, '添加内容类型声明').click();
    await text(page, '笔记含AI合成内容').click();
  }
  if (await visible(text(page, '笔记含AI合成内容')) !== plan.ai) throw Error('AI 声明与计划不符');
  await text(page, '重新上传').waitFor({state: 'visible', timeout: mediaTimeout});
  if (await visible(page.getByText(/上传失败/))) throw Error('请检查视频上传错误');
  const edit = text(page, '编辑封面');
  log('若未自动打开封面设置，请将鼠标停在视频封面缩略图上，等「编辑封面」出现。');
  if (!await visible(edit)) {
    const preview = page.locator('.cover-preview:visible, .cover-container:visible, .cover-image:visible');
    if (await preview.count() === 1) await preview.hover();
    else await text(page, '设置封面').scrollIntoViewIfNeeded();
  }
  await edit.click({timeout: 60000});
  await page.getByRole('heading', {name: '上传封面', ...exact}).click();
  await attach(page, plan, button(page, '上传图片'), plan.files.cover);
  await page.getByAltText('The image to crop', exact).waitFor({state: 'visible'});
  await button(page, '确定').click();
  await text(page, '封面上传中').waitFor({state: 'hidden', timeout: 90000});
  if (await visible(page.getByText(/封面上传失败|封面上传异常/))) throw Error('封面上传失败');
}

async function zhihu(page, plan, log) {
  await writeCopy(page, plan);
  const declaration = '包含 AI 辅助创作 作者对内容负责';
  if (plan.ai) {
    await text(page, '无声明').click();
    await page.getByRole('option', {name: declaration, ...exact}).click();
  }
  await one(text(page.getByRole('combobox'), plan.ai ? declaration : '无声明'), '创作声明');
  await body(page, plan.channel).press('ControlOrMeta+End');
  await button(page, '视频').click();
  await attach(page, plan, button(page, '导入视频'), plan.files.video);
  const figure = page.locator('figure');
  await figure.getByAltText('视频封面', exact).waitFor({state: 'visible', timeout: mediaTimeout});
  await one(figure, '视频');
  await attach(page, plan, page.locator('label').filter({hasText: '添加文章封面'}), plan.files.cover);
  await page.getByAltText('封面图', exact).waitFor({state: 'visible', timeout: 90000});
  if ([...plan.title].length <= 50 && await visible(figure.getByText(/好的标题可以/))) {
    await figure.getByText(/好的标题可以/).click();
    await figure.getByPlaceholder('标题长度不超过 50 个字').fill(plan.title);
  } else log('请手动确认 50 字以内的视频标题。');
  await figure.getByText('上传视频封面').click();
  await attach(page, plan, text(page, '选择要上传的图片'), plan.files.cover);
  await button(page, '保存').click();
  await button(page, '保存').waitFor({state: 'hidden', timeout: 90000});
  log('请核对知乎自动推荐话题，手动调整视频段落位置。');
}

export async function fillDraft(page, plan, log = console.log) {
  await guard(page, plan); // re-check after the operator has confirmed
  const write = {taptap: tap, xiaohongshu: red, zhihu}[plan.channel];
  await write(page, plan, log);
  await checkAccount(page, plan);
}
