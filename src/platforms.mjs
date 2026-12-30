// Only first-party destinations. Neither addresses nor executable commands come from imported archives.
export const roles = {
  bundle: 'H5 包', listing: '商店资料', gameplay: '实机录屏', video: '宣传片',
  landscape: '横版封面', portrait: '竖版封面', icon: '游戏图标', screenshots: '商店截图 ZIP'
};
export const platforms = {
  store: 'TapTap 上架', taptap: 'TapTap 论坛', xiaohongshu: '小红书', zhihu: '知乎'
};
export const required = {
  store: ['bundle', 'listing', 'icon', 'gameplay', 'landscape', 'portrait', 'screenshots'],
  taptap: ['video','landscape'], xiaohongshu: ['video','portrait'], zhihu: ['video','landscape']
};
export const destinations = (game) => ({
  store: game.appId && game.developerId
    ? 'https://developer.taptap.cn/v3/' + game.developerId + '/app/' + game.appId + '/store/update'
    : 'https://developer.taptap.cn/',
  taptap: game.appId ? 'https://www.taptap.cn/app/' + game.appId + '/topic' : '',
  xiaohongshu: 'https://creator.xiaohongshu.com/publish/publish?target=video',
  zhihu: 'https://zhuanlan.zhihu.com/write'
});
export function ensure(condition, message) {
  if (!condition) throw new Error(message);
}
export function field(s, max, label, optional = false) {
  ensure(typeof s === 'string' && s.length <= max && (optional || s.trim()) &&
    !/[\u0000-\u001f\u007f]/u.test(s), label + '需为单行文字，最多 ' + max + ' 字');
  return s.trim();
}
export function cleanGame(g) {
  const slug = field(g?.slug, 48, '项目标识');
  ensure(/^[a-z0-9][a-z0-9_-]*$/.test(slug) && !/^(con|prn|aux|nul|com\d|lpt\d)$/.test(slug), '项目标识请使用小写英文、数字、短横线或下划线');
  const name = field(g.name, 100, '游戏名');
  const version = field(g.version, 48, '版本');
  ensure(/^[a-zA-Z0-9][A-Za-z0-9._+-]*$/.test(version), '无效版本号');
  const appId = field(g.appId ?? '', 20, '游戏 ID', true);
  const developerId = field(g.developerId ?? '', 20, '厂商 ID', true);
  ensure([appId,developerId].every(v => !v || /^[1-9]\d*$/.test(v)), 'ID 请填正整数，未知请留空');
  return {slug,name,version,appId,developerId};
}
export function templates(game) {
  const title = '《' + game.name + '》';
  return {
    store: [game.name, '【填写玩法与本次更新】', []],
    taptap: [title + '｜开发者分享', '大家好，我是' + title + '的开发者。\n\n【介绍这次展示的玩法与变化】\n\n【向玩家提出一个具体问题】', []],
    xiaohongshu: [game.name + '｜开发日记', '【写下视频里最想分享的一个瞬间】\n\n【简述游戏和体验】', ['独立游戏','游戏开发']],
    zhihu: ['开发' + title + '时，我是怎么设计核心玩法的？', '【从一个具体问题说起】\n\n【设计取舍与实机表现】\n\n【体验反馈与思考】', ['游戏开发','独立游戏']]
  };
}
export function parseCopy(input) {
  ensure(Array.isArray(input.tags) && input.tags.length <= 24, '话题列表格式错误');
  const tags = Array.from(new Set(input.tags.map(s => field(s,50,'话题').replace(/^#+/,'')).filter(Boolean)));
  ensure(typeof input.ai === 'boolean', '请明确是否使用 AI 辅助创作');
  ensure(typeof input.body === 'string' && input.body.length <= 100000 &&
    !input.body.includes('\0'), '正文格式或长度错误');
  return {account:field(input.account ?? '',72,'账号',true),title:field(input.title,200,'标题',true),
    body:input.body.replace(/\r\n?/g,'\n').trim(),tags,ai:input.ai};
}
export function cleanReceipt(raw, key, status, game) {
  const value = field(raw,1500,'回执');
  if (status === 'submitted' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,99}$/.test(value)) return value;
  let url;
  try { url = new URL(value); } catch { throw new Error('请提供本平台的 HTTPS 成果链接，审核中也可填写提交编号'); }
  const {protocol, hostname, port, username, password, pathname} = url;
  const path = pathname.replace(/\/$/,'');
  const valid = {
    store: ['taptap.cn','www.taptap.cn'].includes(hostname) &&
      /^\/app\/\d+$/.test(path) && (!game.appId || path === '/app/' + game.appId),
    taptap: ['taptap.cn','www.taptap.cn'].includes(hostname) && /^\/moment\/\d+$/.test(path),
    zhihu: hostname === 'zhuanlan.zhihu.com' && /^\/p\/\d+$/.test(path),
    xiaohongshu: ['xiaohongshu.com','www.xiaohongshu.com'].includes(hostname) &&
      /^\/(?:explore|discovery\/item)\/[0-9a-f]{16,32}$/i.test(path)
  };
  ensure(protocol === 'https:' && !port && !username && !password && valid[key],
    '回执必须是对应平台的公开内容链接，请核对域名、应用 ID 和原文路径');
  // The local ledger stores identifiers, not ephemeral sharing or access parameters.
  return key === 'xiaohongshu' ? 'https://www.xiaohongshu.com/explore/' + path.split('/').at(-1)
    : 'https://' + (key === 'zhihu' ? hostname : 'www.taptap.cn') + path;
}
export function preflight(c, key) {
  const p = c.channels[key], g = c.game;
  const issues = [];
  const check = (ok, msg) => { if (!ok) issues.push(msg); };
  check(p.account, '填写待核对的发布账号或厂商名');
  check(p.title && p.body, '填写标题和正文');
  check(!/【(?:填写|介绍|向玩家|写下|简述|从一个|设计取舍|体验反馈)/.test(p.body), '替换正文中的模板提示');
  if (key === 'store' || key === 'taptap') check(g.appId, '需要目标游戏的 TapTap 应用 ID');
  if (key === 'store') {
    check(g.developerId, '需要目标厂商 ID');
    check(p.title === g.name, '商店标题需与游戏名一致');
    if (c.assets.listing) check(c.assets.listing.title === g.name, '商店 JSON 与游戏名不同');
    if (c.assets.bundle) check(c.assets.bundle.entry === g.slug + '/index.html', '游戏包入口不匹配');
  } else if (key === 'xiaohongshu') {
    check(p.title.length <= 20,'小红书标题建议控制在 20 字以内');
    check(p.tags.length <= 10 && p.tags.every(t => !/[\s#]/u.test(t)), '最多 10 个话题，话题内不含空白和井号');
    check(p.body.length + p.tags.join(' #').length + 3 <= 1000,'小红书正文与话题合计超出本地 1000 字预算');
  } else if (key === 'zhihu') {
    check(p.title.length <= 100,'知乎标题最多 100 字');
    check(p.tags.length <= 3,'知乎话题最多 3 个');
  }
  for (const r of required[key]) if (!c.assets[r]) issues.push('缺少' + roles[r]);
  return issues;
}
export function decorate(c) {
  for (const [key,p] of Object.entries(c.channels)) {
    p.editorUrl = destinations(c.game)[key];
    p.roles = required[key];
    p.issues = p.status === 'draft' ? preflight(c,key) : [];
  }
  return c;
}
