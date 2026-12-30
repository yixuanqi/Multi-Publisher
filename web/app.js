const $ = selector => document.querySelector(selector);
const desk = $('#desk'), picker = $('#campaign'), modal = $('#modal');
const esc = v => String(v ?? '').replace(/[&<>"']/g, t => ({
  '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'
})[t]);
const icons = {
  send: 'M21 3 9 15M21 3l-7 18-5-6-6-5Z',
  media: 'M3 4h18v16H3z M3 17l5-5 4 4 3-3 6 6 M14 9h1',
  log: 'M3 5v5h5 M3.5 10a9 9 0 1 1 1 7 M12 7v5l3 2',
  copy: 'M9 9h11v12H9z M15 6V3H4v12h2',
  arrow: 'M6 18 18 6H7M18 6v11',
  upload: 'M4 15v5h16v-5 M12 15V3 M6 9l6-6 6 6',
  pen: 'M4 20l1-5L17 3l4 4L9 19z M14 6l4 4'
};
const icon = id => `<svg width="17" height="17" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round"><path d="${icons[id]}"/></svg>`;
const statuses = {draft:'草稿', in_progress:'发布中', submitted:'已提交', published:'已发布'};
const tabs = {send:'渠道发布', media:'素材库', log:'操作记录'};
const fmt = bytes => bytes >= 1048576 ? (bytes / 1048576).toFixed(1)+' MB' : Math.ceil(bytes / 1024)+' KB';
const date = at => /^\d{4}-\d{2}-\d{2}$/.test(at) ? at : at ? new Date(at).toLocaleString('zh-CN',{hour12:false}) : '';
const button = (act,label,cls='',disabled=false) => `<button type="button" class="${cls}" data-act="${act}" ${disabled?'disabled':''}>${label}</button>`;
const badge = s => `<span class="pill ${s}">${statuses[s] || esc(s)}</span>`;
const field = (name,label,value='',required=false,locked=false) =>
  `<label>${label}<input name="${name}" value="${esc(value)}" ${required?'required':''} ${locked?'readonly':''}></label>`;
function link(url, caption) {
  if (!/^https:\/\//i.test(url || '')) return esc(url);
  return `<a class="external" href="${esc(url)}" rel="noreferrer" target="_blank">${caption} ${icon('arrow')}</a>`;
}

const toast = $('#notice');
let db, work, channel, tab = 'send', dirty = false, busy = false, timer;
const current = () => work.channels[channel];
const stamp = () => ({id:work.id,revision:work.revision});
const discard = () => !dirty || confirm('文案还有修改未保存，确定放弃本次修改？');
window.onbeforeunload = e => {if(dirty || busy){e.preventDefault();e.returnValue='';}};
function notice(text, error=false) {
  clearTimeout(timer);
  const n = toast;
  (modal.open ? modal : document.body).append(n);
  n.hidden = !text; n.textContent = text; n.className = error?'error':'';
  if (text) timer = setTimeout(()=>n.hidden=true, error?8500:3800);
}
async function run(job) {
  if (busy) return;
  busy = true;
  document.body.classList.add('busy');
  const lock = modal.open ? modal.querySelector('form') : $('main');
  lock.inert = true;
  picker.disabled = true;
  try {await job();}
  catch (error) {notice(error.message, true);}
  finally {
    lock.inert = false;
    picker.disabled = busy = false;
    document.body.classList.remove('busy');
  }
}
async function api(path, data, raw=false) {
  const res = await fetch('/api/'+path, data ? {
    method:'POST', headers:{'X-Local-Desk':'1', 'Content-Type':raw?'application/octet-stream':'application/json'},
    body:raw?data:JSON.stringify(data)
  } : {cache:'no-store'});
  const json = await res.json();
  if (!res.ok || json.error) throw Error(json.error || '操作未完成，请刷新后核对');
  return json;
}
function select(id) {
  work = db.campaigns.find(c=>c.id===id) || db.campaigns[0];
  picker.hidden = !work;
  if (work) {
    picker.value = work.id;
    if (!Object.hasOwn(work.channels,channel)) channel = Object.keys(work.channels)[0];
  }
  render();
}
async function reload(id=work?.id) {
  db = await api('state');
  picker.innerHTML = db.campaigns.map(c=>`<option value="${esc(c.id)}">${esc(c.game.name)} · ${esc(c.game.version)} / ${esc(c.label)}</option>`).join('');
  $('#new').disabled = false;
  select(id);
}
function missingIds() {
  const storeDraft = !work.expected && work.channels.store.status==='draft';
  return {
    developerId:storeDraft && !work.game.developerId,
    appId:storeDraft && work.channels.taptap.status==='draft' && !work.game.appId
  };
}
function render() {
  dirty = false;
  if (!work) {
    $('#summary').textContent = '新建计划，导入本地游戏与宣传素材。';
    $('#tabs').innerHTML = '';
    desk.innerHTML = `<section class="panel empty"><h2>创建第一份发行计划</h2><p>同一款游戏的不同版本与宣发批次可以分开管理。</p>${button('new','＋ 新建计划','primary')}</section>`;
    return;
  }
  const all = Object.values(work.channels);
  const done = all.filter(c=>c.status==='published').length;
  $('#name').textContent = work.game.name;
  $('#meta').textContent = work.game.slug+'   /   '+work.game.version;
  $('#summary').innerHTML = `<span>${esc(work.label)}</span><b>·</b><span>${done} / ${all.length} 已发布</span>`+
    (all.every(c=>c.status==='draft') ? button('edit',icon('pen')+' 编辑计划','ghost'):
      Object.values(missingIds()).some(Boolean) ? button('ids',icon('pen')+' 补充 TapTap ID','ghost'):'')+
    button('reuse',icon('copy')+' 复用到新计划','ghost');
  $('#tabs').innerHTML = Object.entries(tabs).map(([k,n])=>`<button data-tab="${k}" aria-pressed="${tab===k}">${icon(k)} ${n}</button>`).join('');
  desk.innerHTML = tab==='send'?channels():tab==='media'?media():historyTable();
}
function channels() {
  const c = current(), locked = c.status!=='draft', published = c.status==='published';
  return `<div class="layout">
    <aside class="side"><h2>发布渠道</h2>${Object.entries(work.channels).map(([k,x])=>
      `<button data-channel="${esc(k)}" aria-pressed="${k===channel}"><strong>${esc(db.platforms[k])}</strong>${badge(x.status)}</button>`).join('')}
      <small>各渠道独立记录进度。导出素材不会触发发布。</small>
    </aside>
    <section class="panel editor">
      <div class="line"><h2>${esc(db.platforms[channel])}</h2>${locked?badge(c.status):button('preview','预览文案')}</div>
      ${locked?`<div class="article"><h3>${esc(c.title || work.game.name)}</h3><p>${esc(c.body || '仅留存历史发布记录。')}</p><div class="tags">${c.tags.map(t=>'#'+esc(t)).join(' ')}</div></div>
        <div class="line">${button('copyText',icon('copy')+' 复制文案','',!c.body)}${button('copyTitle','复制标题','',!c.title)}</div>
        <small>${esc(c.account || '未登记账号')} · ${c.ai?'含 AI 辅助内容':'未标记 AI 辅助'}</small>`:
      `<form id="copy">
        <label>标题<input name="title" value="${esc(c.title)}"></label>
        <label>正文<textarea rows="10" name="body">${esc(c.body)}</textarea></label>
        <label>话题 · 用逗号或空格分隔<input name="tags" value="${esc(c.tags.join(' '))}"></label>
        <label>发布账号或署名<input name="account" value="${esc(c.account)}" placeholder="仅用于核对，请勿填写密码"></label>
        <label class="tick"><input type="checkbox" name="ai" ${c.ai?'checked':''}>包含 AI 辅助创作</label>
        <div class="line"><small id="dirty">已载入本机文案</small><button class="primary">保存文案</button></div>
      </form>`}
    </section>
    <aside class="stack">
      ${locked?`<section class="panel"><div class="line"><h2>发布记录</h2>${badge(c.status)}</div>
        <p>${c.receipt ? link(c.receipt,'查看回执') : '请先核对平台后台，避免重复发布。'}</p><small>${esc(date(c.updatedAt))}</small>
        ${c.status==='in_progress' ? `<p>${c.assistStartedAt
          ? '已于 '+esc(date(c.assistStartedAt))+' 尝试辅助填表。请检查浏览器中的实际进度，避免重复操作。'
          : '如已运行辅助填表命令，请刷新本页核对进度。'}</p>` : ''}
        ${published?'':`<div class="buttons">${c.status==='in_progress'?link(c.editorUrl,'打开平台编辑页'):''}${button('record','登记结果','primary')}${button('reset','核对后退回草稿','plain')}</div>`}
      </section>`:''}
      ${!locked?`<section class="panel"><h2>发布前检查</h2>
        ${c.issues.length?`<ul class="issues">${c.issues.map(x=>`<li>${esc(x)}</li>`).join('')}</ul>`:'<p class="ok">✓ 本地检查通过</p>'}
        <div class="buttons">${button('begin','准备发布','primary',!!c.issues.length)}
        ${button('record','补录已有回执','plain')}</div>
        <small>仅更新本机进度。最终提交在平台编辑页完成。</small>
      </section>`:''}
      <section class="panel"><div class="line"><h2>渠道素材</h2>${button('media','管理','plain')}</div>
        ${c.roles.map(r=>`<div class="row"><span>${esc(db.roles[r])}</span><small>${work.assets[r]?fmt(work.assets[r].bytes):'未导入'}</small></div>`).join('')}
        ${!published?button('export','导出本地资料','full',!!c.issues.length || c.roles.some(r=>!work.assets[r])):''}
        ${published?'<small>素材保存在本地。历史回执不依赖原始素材。</small>':''}
      </section>
    </aside>
  </div>`;
}
const accepts = {kit:'.zip',bundle:'.zip',listing:'.json',gameplay:'.mp4',video:'.mp4',landscape:'.jpg,.jpeg,.png',portrait:'.jpg,.jpeg,.png',icon:'.png,.jpg,.jpeg',screenshots:'.zip'};
function upload(role,caption) {
  return `<label class="upload">${icon('upload')}${caption}<input type="file" data-role="${esc(role)}" accept="${accepts[role] || ''}"></label>`;
}
function mediaInfo(a) {
  const parts = [fmt(a.bytes)];
  if (a.width && a.height) parts.push(a.width+' × '+a.height);
  if (Number.isFinite(a.duration)) parts.push(a.duration.toFixed(1)+' 秒');
  if (typeof a.hasAudio==='boolean') parts.push(a.hasAudio?'含音轨':'无音轨');
  if (a.count) parts.push(a.count+(a.entry?' 个文件':' 张截图'));
  return esc(parts.join(' · '));
}
function media() {
  const note = work.expected ? '历史计划仅接受原版上架资料包 ZIP 和原宣传片 MP4。其他版本请新建计划。'
    : '可整体导入包含 H5 包和商店素材的 ZIP，宣传片单独添加。';
  return `<div class="line lead"><div><h2>本地素材库</h2><small>${note}</small></div>${upload('kit','导入上架资料包')}</div>
    <div class="grid">${Object.entries(db.roles).map(([r,label])=>{
      const a = work.assets[r], u = a && esc(a.url);
      const preview = ['landscape','portrait','icon'].includes(r)?`<img src="${u}" alt="${esc(label)}">`:
        ['gameplay','video'].includes(r)?`<video controls preload="metadata" src="${u}"></video>`:'';
      return `<section class="panel asset"><div class="line"><h2>${esc(label)}</h2>${work.expected && r!=='video'?'':upload(r,a?'替换':'导入')}</div>
        ${a?`${preview}<a href="${u}" download="${esc(a.name)}">${esc(a.name)}</a><small>${mediaInfo(a)}</small><code>SHA-256 · ${esc(a.sha256)}</code>`:
        `<div class="placeholder">${icon('media')}${esc(accepts[r]?.replaceAll(',',' · ') || label)}</div>`}
        </section>`;
    }).join('')}</div>`;
}
function historyTable() {
  return `<section class="panel"><h2>渠道回执</h2>
  ${Object.entries(work.channels).map(([k,c])=>`<div class="row record">${button('goto-'+k,esc(db.platforms[k]),'plain')}${badge(c.status)}
    <span>${link(c.receipt,'查看回执')||'—'}</span><small>${esc(date(c.updatedAt))}</small></div>`).join('')}
  <h2 class="spaced">操作记录</h2>${[...work.history].sort((a,b)=>new Date(b.at)-new Date(a.at)).map(h=>`<div class="row record"><small>${esc(date(h.at))}</small><span>${esc(db.platforms[h.channel]||'计划')}</span><strong>${esc(h.event)}</strong><span>${esc(h.detail)}</span></div>`).join('') || '<p>暂无操作记录</p>'}</section>`;
}
function popup(title,contents,submit,action) {
  notice('');
  if(modal.open)modal.close();
  modal.innerHTML = `<form><div class="line"><h2 id="modal-title">${title}</h2>${button('close','关闭','plain')}</div>
    ${contents}${submit?`<button class="primary full">${submit}</button>`:''}</form>`;
  modal.querySelector('form').onsubmit = e => {
    e.preventDefault();
    if (action) run(()=>action(Object.fromEntries(new FormData(e.target))));
  };
  modal.showModal();
}
modal.addEventListener('cancel',e=>{if(busy)e.preventDefault();});
modal.addEventListener('close',()=>{if(!modal.open)document.body.append(toast);});
function editPlan(mode) {
  if(!discard())return;
  const ids = mode==='ids', edit = mode==='edit'||ids, reuse = mode==='reuse';
  const g = edit||reuse ? work.game : {};
  const idLocked = key => ids ? !missingIds()[key] : reuse && g[key];
  const intro = reuse ? `<p>为同一游戏、同一版本新建宣发批次。仅复用本机素材（当前 ${Object.keys(work.assets).length} 项），不带入账号、文案或回执。</p>
    <strong>已提交上架的游戏包请勿重复提交。</strong>` : '';
  const title = {new:'新建发行计划',edit:'编辑计划',reuse:'复用到新计划',ids:'补充 TapTap ID'};
  popup(title[mode],intro+
    field('label',reuse?'新批次名称':'计划名称',reuse?'':edit?work.label:'首发',true,ids)+
    field('name','游戏名称',g.name,true,reuse||ids)+
    (reuse||ids?'<div class="input-pair">':'')+
    field('slug',reuse||ids?'项目标识':'项目标识 · 小写英文、数字、短横线',g.slug,true,reuse||ids)+
    field('version','游戏版本',g.version,true,reuse||ids)+(reuse||ids?'</div>':'')+
    '<div class="input-pair">'+field('developerId','TapTap 厂商 ID',g.developerId,false,idLocked('developerId'))+
    field('appId','TapTap 游戏 ID',g.appId,false,idLocked('appId'))+'</div>',
    edit?'保存修改':'创建计划',async values=>{
      const {label,...game}=values;
      const source = reuse ? {source:stamp()} : edit ? stamp() : {};
      const result=await api(edit?'game':'new',{...source,game,label});
      modal.close();tab='send';
      if (reuse && channel==='store') channel='taptap';
      await reload(edit?work.id:result.id);notice('计划已保存');
    });
  if (reuse || ids) modal.querySelector('input:not([readonly])').focus();
}
const getCopy = form => {
  const data=Object.fromEntries(new FormData(form));
  return {...stamp(),channel,...data,ai:!!data.ai,tags:data.tags.split(/[，,、\s]+/).map(t=>t.replace(/^#+/,'')).filter(Boolean)};
};
const textOf = c => [c.body,c.tags.map(t=>'#'+t).join(' ')].filter(Boolean).join('\n\n');
async function transition(status,receipt='') {
  await api('transition',{...stamp(),channel,status,receipt});
  modal.close();await reload();notice('本机状态已更新');
}
function receipt() {
  popup('登记'+esc(db.platforms[channel])+'回执',
    `<label>平台状态<select name="status">
      <option value="published">已发布</option>
      ${current().status!=='submitted'?'<option value="submitted">已提交，待审核</option>':''}
    </select></label>`+field('receipt','公开链接 · 待审核时也可填审核单号','',true)+
    '<small>请先核对账号、游戏和实际发布状态。登记已发布后将锁定本渠道的文案。</small>',
    '保存回执',({status,receipt})=>transition(status,receipt.trim()));
}
const clip = async value => {
  try {await navigator.clipboard.writeText(value);notice('已复制');}
  catch {popup('复制内容',`<textarea readonly rows="6">${esc(value)}</textarea>`);modal.querySelector('textarea').select();}
};
function packed({path,command}) {
  popup('本地资料已导出',`<label>文件夹<code id="path">${esc(path)}</code></label>${button('copyPath','复制路径')}
    ${command?`<label>本地浏览器命令<code id="command">${esc(command)}</code></label>${button('copyCommand','复制命令')}`:''}
    <small>核对账号、文案、素材及创作声明后在平台提交，回到此处登记结果。</small>`);
}
function act(action) {
  if (busy)return;
  if (action==='close')return modal.close();
  if (['new','edit','ids','reuse'].includes(action))return editPlan(action);
  if (action==='media'||action.startsWith('goto-')) {
    if(!discard())return;
    tab=action==='media'?'media':'send';
    if(tab==='send')channel=action.slice(5);
    render();return;
  }
  if (action==='preview') {
    const c = getCopy($('#copy'));
    return popup('文案预览',`<div class="article"><h3>${esc(c.title)}</h3><p>${esc(textOf(c))}</p></div>${button('copyText','复制正文')}`);
  }
  if (action==='copyText')return clip(textOf($('#copy')?getCopy($('#copy')):current()));
  if (action==='copyTitle')return clip(current().title);
  if (action==='copyPath')return clip($('#path').textContent);
  if (action==='copyCommand')return clip($('#command').textContent);
  if (dirty)return notice('请先保存文案，再继续操作',true);
  if (action==='record')return receipt();
  if (action==='begin') {
    popup('准备发布至'+esc(db.platforms[channel]),`<p>${esc(current().title)}</p>
      <p>核对发布账号及稿件，确认没有重复投稿。准备后本机将锁定稿件，可导出资料和打开平台。</p>
      <small>此操作不会自动上传或发布。</small>`,'进入发布流程',()=>transition('in_progress'));
  }
  if (action==='reset') {
    const submitted = current().status==='submitted';
    popup('退回草稿',submitted
      ? '<p>请先核对平台回执，确认稿件已被驳回或已撤回，没有待审或已发布的同一篇稿件。</p>'
      : '<p>请在目标平台确认没有已提交、审核中或已发布的同一篇稿件，避免重复投稿。</p>',
      submitted?'确认已驳回或已撤回，退回草稿':'确认未提交，退回草稿',()=>transition('draft'));
  }
  if (action==='export') run(async()=>{
    const result=await api('export',{...stamp(),channel});
    await reload();packed(result);
  });
}
document.addEventListener('click',e=>{
  const b=e.target.closest('button');
  if (!b || busy)return;
  if (b.dataset.act)return act(b.dataset.act);
  if ((b.dataset.channel||b.dataset.tab)&&discard()) {
    tab=b.dataset.tab||'send';channel=b.dataset.channel||channel;render();
  }
});
picker.onchange=()=>{
  if(!discard()) {picker.value=work.id;return;}
  select(picker.value);
};
$('#new').onclick=()=>act('new');
desk.oninput=e=>{
  if(e.target.form?.id==='copy'){dirty=true;$('#dirty').textContent='文案有修改，请先保存';}
};
desk.onsubmit=e=>{
  e.preventDefault();
  const data=getCopy(e.target);
  run(async()=>{await api('save',data);await reload();notice('文案已保存');});
};
desk.onchange=e=>{
  const input=e.target, role=input.dataset.role, file=input.files?.[0];
  if(!role || !file)return;
  input.value='';
  if((work.assets[role] || role==='kit' && Object.keys(work.assets).length) &&
    !confirm('该操作可能替换本计划中的同类素材，确认导入？'))return;
  run(async()=>{
    notice('正在导入 '+file.name);
    await api('asset?'+new URLSearchParams({...stamp(),role,name:file.name}),file,true);
    await reload();notice('素材已导入');
  });
};
run(async()=>{
  try {await reload();}
  catch(error) {$('#summary').textContent='未能连接本机工作台，请检查服务并刷新页面。';throw error;}
});
