import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import {mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import example from '../examples/astra.json' with {type:'json'};
import {ensure,cleanGame,cleanReceipt,decorate,destinations,field,parseCopy,platforms,
  preflight,required,roles,templates} from './platforms.mjs';
import {blobPath,digest,ingest,json,writeMaterials} from './assets.mjs';

export const defaultRoot = path.resolve(process.env.MULTI_PUBLISHER_HOME ||
  fileURLToPath(new URL('../.local/',import.meta.url)));
const now = () => new Date().toISOString();
const normalized = s => s.normalize('NFKC').replace(/\s+/gu,'').toLowerCase();
const stale = () => Object.assign(new Error('计划已变更，请刷新页面，核对最新记录后再操作'),{status:409});
function log(c,channel,event,detail='',at=now()) {
  c.history.push({at,channel,event,detail});
  if (channel) c.channels[channel].updatedAt = at;
}
function draft({game,label},id=randomUUID()) {
  game = cleanGame(game);
  const c = {id,revision:1,game,label:field(label,72,'计划名称'),channels:{},assets:{},history:[]};
  for (const [key,[title,body,tags]] of Object.entries(templates(game))) {
    c.channels[key] = {title,body,tags,account:'',ai:false,status:'draft',receipt:'',updatedAt:now()};
  }
  return c;
}
function archive() {
  const c = draft(example,example.id);
  c.expected = example.expected;
  for (const [key,row] of Object.entries(example.channels)) {
    const receipt = cleanReceipt(row.receipt,key,'published',c.game);
    Object.assign(c.channels[key],parseCopy({...row,body:'',ai:true}),{status:'published',receipt});
    log(c,key,'历史回执',receipt,example.date);
  }
  return c;
}
function channel(c,key) {
  ensure(typeof key==='string' && Object.hasOwn(platforms,key),'未知渠道');
  return c.channels[key];
}
function sameGame(c,other) {
  return other.game.slug===c.game.slug || (c.game.appId && other.game.appId===c.game.appId);
}
function repeat(c,key,other) {
  if (other.id===c.id || !sameGame(c,other) || other.channels[key].status==='draft') return false;
  return key==='store' ? other.game.version===c.game.version :
    normalized(c.channels[key].title)===normalized(other.channels[key].title);
}
const duplicateMessage = other => '发现重复的版本或标题，请先核对计划「'+other.label+'」';
function unique(c,others) {
  for (const other of others) {
    if (other.id===c.id) continue;
    const version = sameGame(c,other) && other.game.version===c.game.version;
    ensure(!version || normalized(c.label)!==normalized(other.label),'已有同名版本计划，请更换批次名');
    for (const [key,p] of Object.entries(c.channels)) {
      const o = other.channels[key];
      if (p.status==='draft' || o.status==='draft') continue;
      ensure(!repeat(c,key,other),duplicateMessage(other));
      // The store URL legitimately stays the same for subsequent versions of a game.
      if (key!=='store' && p.receipt) ensure(o.receipt!==p.receipt,'回执已登记在「'+other.label+'」');
    }
  }
}
function selected(c,key) {
  const issues = preflight(c,key);
  ensure(!issues.length,issues.join('，'));
  return Object.fromEntries(required[key].map(role=>[role,c.assets[role]]));
}
function assignListing(c,listing) {
  const p=c.channels.store;
  if (p.status!=='draft' || p.body!==templates(c.game).store[1]) return;
  const tags=p.tags.length ? p.tags : listing.tags ?? [];
  Object.assign(p,parseCopy({...p,title:listing.title,body:listing.intro,tags}),{updatedAt:now()});
}
export class Workspace {
  constructor(root=defaultRoot,{seed=true}={}) {
    this.root=path.resolve(root);
    for (const dir of ['assets','exports']) mkdirSync(path.join(this.root,dir),{recursive:true,mode:0o700});
    this.db=new DatabaseSync(path.join(this.root,'desk.sqlite'));
    this.db.exec('PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS campaigns(id TEXT PRIMARY KEY, doc TEXT NOT NULL)');
    if (seed) this.transaction(()=>{
      if (!this.db.prepare('SELECT 1 FROM campaigns LIMIT 1').get()) this.insert(archive());
    });
  }
  close() { this.db.close(); }
  transaction(task) {
    // All long-running I/O is done before taking this cross-process write lock.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result=task();
      this.db.exec('COMMIT');
      return result;
    } catch(err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
  all() {
    return this.db.prepare('SELECT doc FROM campaigns ORDER BY rowid DESC').all().map(r=>JSON.parse(r.doc));
  }
  get(id) {
    ensure(typeof id==='string','缺少计划 ID');
    const row=this.db.prepare('SELECT doc FROM campaigns WHERE id=?').get(id);
    ensure(row,'计划不存在');
    return JSON.parse(row.doc);
  }
  read({id,revision}) {
    const c=this.get(id);
    if (c.revision!==revision) throw stale();
    return c;
  }
  insert(c) {
    unique(c,this.all());
    this.db.prepare('INSERT INTO campaigns(id,doc) VALUES(?,?)').run(c.id,JSON.stringify(c));
    return {id:c.id,revision:c.revision};
  }
  commit(c) {
    return this.transaction(()=>{
      this.read(c);
      unique(c,this.all());
      c.revision++;
      this.db.prepare('UPDATE campaigns SET doc=? WHERE id=?').run(JSON.stringify(c),c.id);
      return {ok:true,id:c.id,revision:c.revision};
    });
  }
  state() {
    const campaigns=this.all();
    for (const c of campaigns) {
      for (const [r,a] of Object.entries(c.assets)) a.url='/api/file/'+c.id+'/'+r+'/'+a.sha256;
      decorate(c);
      for (const [key,p] of Object.entries(c.channels)) {
        if (p.status!=='draft') continue;
        const duplicate=campaigns.find(other=>repeat(c,key,other));
        if (duplicate) p.issues.unshift(duplicateMessage(duplicate));
      }
    }
    return {campaigns,platforms,roles};
  }
  file(id,role,sha) {
    const c=this.get(id);
    ensure(Object.hasOwn(c.assets,role) && c.assets[role].sha256===sha,'找不到对应素材');
    return {...c.assets[role],path:blobPath(this.root,sha)};
  }
  newPlan(payload) {
    const c=draft(payload);
    return this.transaction(()=>{
      if (payload.source) {
        const source=this.read(payload.source);
        for (const [k,value] of Object.entries(source.game)) {
          ensure(!value || value===c.game[k],'仅允许复用同一游戏、版本和平台目标的素材');
        }
        c.assets=source.assets;
        if (source.kit) c.kit=source.kit;
        log(c,'','复用本机素材',source.label);
      } else log(c,'','创建计划',c.label);
      return this.insert(c);
    });
  }
  game(payload) {
    const c=this.read(payload);
    const fresh=draft(payload);
    if (Object.values(c.channels).some(p=>p.status!=='draft')) {
      const {store,taptap}=c.channels;
      ensure(!c.expected && c.label===fresh.label && store.status==='draft','已锁定计划，不能修改');
      for (const [key,value] of Object.entries(c.game)) {
        const eligible=key==='developerId'||(key==='appId' && taptap.status==='draft');
        ensure(value===fresh.game[key] || (eligible && !value),'已开始发布，仅可补充未使用的 TapTap ID');
      }
      c.game=fresh.game;
      log(c,'','补充 TapTap ID');
      return this.commit(c);
    }
    if (c.assets.bundle || c.assets.listing) {
      for (const k of ['name','slug','version']) ensure(c.game[k]===fresh.game[k],'已有游戏包或商店资料，变更游戏或版本请另建计划');
    }
    const old=templates(c.game);
    for (const [key,p] of Object.entries(c.channels)) {
      if (old[key][0]===p.title) p.title=fresh.channels[key].title;
      if (old[key][1]===p.body) p.body=fresh.channels[key].body;
    }
    c.game=fresh.game;
    c.label=fresh.label;
    log(c,'','更新计划',c.label);
    return this.commit(c);
  }
  save(payload) {
    const c=this.read(payload), p=channel(c,payload.channel);
    ensure(p.status==='draft','该渠道已锁定');
    Object.assign(p,parseCopy(payload));
    log(c,payload.channel,'保存文案',p.title);
    return this.commit(c);
  }
  async importAsset(payload,stream) {
    const c=this.read(payload), {role,name}=payload;
    if (c.expected) ensure(role==='kit'||role==='video','历史计划仅接受原版上架资料包或原宣传片');
    const assets=await ingest(this.root,c,role,name,stream);
    for (const [r,a] of Object.entries(assets)) {
      if (c.assets[r] && a.sha256!==c.assets[r].sha256) {
        for (const [key,p] of Object.entries(c.channels)) {
          ensure(p.status==='draft'||!required[key].includes(r),roles[r]+'已由'+platforms[key]+'锁定，请另建计划');
        }
      }
    }
    if (assets.listing) {
      const text=await readFile(blobPath(this.root,assets.listing.sha256),'utf8');
      assignListing(c,JSON.parse(text.replace(/^\uFEFF/,'')));
    }
    Object.assign(c.assets,assets);
    log(c,'','导入'+(roles[role]||'上架资料包'),name);
    return this.commit(c);
  }
  async transition(payload) {
    const c=this.read(payload), {channel:key,status}=payload, p=channel(c,key);
    const next={draft:['in_progress','submitted','published'],in_progress:['draft','submitted','published'],
      submitted:['draft','published'],published:[]};
    ensure(next[p.status].includes(status),'渠道已锁定或状态变更无效');
    if (status==='in_progress') {
      for (const [r,a] of Object.entries(selected(c,key))) {
        ensure(await digest(blobPath(this.root,a.sha256))===a.sha256,roles[r]+'校验失败，请核对本地文件');
      }
      log(c,key,'准备发布',p.title);
    } else if (status==='draft') {
      log(c,key,'已核对后退回草稿',p.receipt||p.title);
      p.receipt='';
      delete p.assistStartedAt;
    } else {
      p.receipt=cleanReceipt(payload.receipt,key,status,c.game);
      if (key==='store' && !c.game.appId && p.receipt.startsWith('https://')) {
        c.game.appId=cleanGame({...c.game,appId:p.receipt.split('/').at(-1)}).appId;
      }
      log(c,key,status==='submitted'?'登记待审':'登记发布',p.receipt);
    }
    p.status=status;
    return this.commit(c);
  }
  async export(payload) {
    return this.materialize(this.read(payload),payload.channel,false);
  }
  async claimAssist(id,key) {
    return this.materialize(this.get(id),key,true);
  }
  async materialize(c,key,claim) {
    const p=channel(c,key);
    ensure(p.status!=='published','本渠道已发布，禁止重复导出');
    const ready=key!=='store' && p.status==='in_progress' && !p.assistStartedAt;
    if (claim) ensure(ready,'请先准备发布。若曾启动填稿，请先核对平台草稿或回执，避免重复上传');
    const duplicate=this.all().find(other=>repeat(c,key,other));
    if (duplicate) throw new Error(duplicateMessage(duplicate));
    const records=selected(c,key);
    const dir=path.join(this.root,'exports',c.id+'-'+key+'-'+randomUUID());
    await mkdir(dir,{mode:0o700});
    try {
      const files=await writeMaterials(this.root,c,key,dir,records);
      const editorUrl=destinations(c.game)[key];
      const {title,body,account,tags,ai}=p;
      const plan={channel:key,game:c.game,title,body,account,tags,ai,editorUrl};
      const checklist=['核对登录账号和目标游戏','核对标题、正文、标签与创作声明',
        key==='store'?'上传内层 H5 ZIP，使用 listing-reviewed.json 核对商店信息':'核对视频转码、封面裁切与可见范围',
        '核对无重复投稿后提交，回工作台登记平台回执'];
      const manifest={schema:1,id:c.id,revision:c.revision,status:p.status,createdAt:now(),...plan,files,
        sha256:Object.fromEntries(Object.entries(records).map(([r,a])=>[r,a.sha256])),checklist};
      await writeFile(path.join(dir,'title.txt'),title+'\n');
      await writeFile(path.join(dir,'body.txt'),body+'\n');
      await writeFile(path.join(dir,'manifest.json'),json(manifest));
      if (claim) p.assistStartedAt=now();
      log(c,key,claim?'启动填稿，待核对':'导出资料',path.basename(dir));
      this.commit(c);
      if (claim) return {...plan,files:{video:path.join(dir,files.video),cover:path.join(dir,files.portrait||files.landscape)}};
      return {path:dir,command:ready?'node src/cli.mjs assist '+c.id+' '+key:''};
    } catch (e) {
      await rm(dir,{recursive:true,force:true});
      throw e;
    }
  }
}
