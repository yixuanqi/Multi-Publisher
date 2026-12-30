import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,readdir,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Readable} from 'node:stream';
import {Workspace} from '../src/workspace.mjs';
import {blobPath} from '../src/assets.mjs';
import {cleanReceipt} from '../src/platforms.mjs';
import {movie,png} from '../support/media.mjs';

const game={name:'回声',slug:'echo',version:'1.0',appId:'100',developerId:'200'};
const copy={account:'本地测试',title:'第一次探索',body:'听见星光的回声。',tags:['游戏','游戏'],ai:true};
const link='https://zhuanlan.zhihu.com/p/12345';
async function fixture(t,settings=game) {
  const root=await mkdtemp(join(tmpdir(),'mp-ledger-'));
  const ws=new Workspace(root);
  t.after(async()=>{ws.close();await rm(root,{recursive:true,force:true});});
  const {id}=ws.newPlan({game:settings,label:'首发'});
  const get=()=>ws.get(id);
  const stamp=(channel='zhihu')=>({id,revision:get().revision,channel});
  const upload=(role,data,ext)=>ws.importAsset({...stamp(),role,name:'示例.'+ext},Readable.from([data]));
  async function ready() {
    await upload('video',movie(30),'mp4');
    await upload('landscape',png(6,4),'png');
    ws.save({...stamp(),...copy});
  }
  return {ws,id,get,stamp,upload,ready,root};
}

test('历史计划只带公开记录，补录回执去掉分享参数，发布后禁止改写与重发',async t=>{
  const {ws,stamp,get}=await fixture(t);
  const history=ws.state().campaigns.at(-1);
  assert.equal(history.id,'astra-0302');
  assert.equal(Object.values(history.channels).every(p=>p.status==='published'&&!p.account&&!p.receipt.includes('?')),true);
  assert.deepEqual(history.assets,{});
  await assert.rejects(ws.claimAssist(history.id,'xiaohongshu'),/已发布/);
  await assert.rejects(ws.transition({...stamp(),status:'published',receipt:'https://www.taptap.cn/moment/123'}),/对应平台/);
  await ws.transition({...stamp(),status:'submitted',receipt:'review-1'});
  assert.throws(()=>ws.save({...stamp(),...copy}),/锁定/);
  await ws.transition({...stamp(),status:'draft'});
  await ws.transition({...stamp(),status:'published',receipt:link+'?ref=promo#extra'});
  assert.equal(get().channels.zhihu.receipt,link);
  await assert.rejects(ws.transition({...stamp(),status:'draft'}),/锁定/);
  await assert.rejects(ws.export(stamp()),/已发布/);
  assert.equal(get().channels.taptap.status,'draft');
  assert.equal(get().history.find(h=>h.event==='登记待审').detail,'review-1');
});

test('同源回执必须指向正确内容，拒绝跨平台、登录信息、错误游戏与重复链接',async t=>{
  const {ws,stamp}=await fixture(t);
  const redId='123456789012345678901234';
  assert.equal(cleanReceipt('https://xiaohongshu.com/discovery/item/'+redId+'?share=abc','xiaohongshu','published',game),
    'https://www.xiaohongshu.com/explore/'+redId);
  for (const receipt of ['https://taptap.cn/app/101','https://a@www.taptap.cn/app/100','http://taptap.cn/app/100',
    'https://www.taptap.cn.evil.test/app/100','https://www.taptap.cn/moment/100','123']) {
    assert.throws(()=>cleanReceipt(receipt,'store','published',game));
  }
  await ws.transition({...stamp(),status:'published',receipt:link});
  const other=ws.newPlan({game:{name:'另一个游戏',slug:'other',version:'1'},label:'首发'});
  await assert.rejects(ws.transition({...other,channel:'zhihu',status:'published',receipt:link+'?abc=123'}),/已登记/);
});

test('SQLite 并发修订与重开，旧操作被拒，禁止同名计划和越权素材路径',async t=>{
  const {ws,root,stamp,get,id}=await fixture(t);
  const old=stamp();
  const other=new Workspace(root);
  try {
    other.save({...old,...copy});
    assert.throws(()=>ws.save({...old,...copy,body:'覆盖'}),{status:409});
    assert.equal(get().channels.zhihu.body,copy.body);
    assert.deepEqual(get().channels.zhihu.tags,['游戏']);
    assert.throws(()=>other.newPlan({game,label:'首 发'}),/同名/);
  } finally {other.close();}
  assert.throws(()=>ws.file(id,'video','../test'),/素材/);
  assert.throws(()=>ws.save({...stamp('__proto__'),...copy}),/渠道/);
  assert.equal(ws.state().campaigns.length,2);
  assert.equal(get().channels.zhihu.editorUrl,undefined);
});

test('准备前检查，素材锁定和篡改检测，导出不改变发布结果，辅助启动单次占用',async t=>{
  const {ws,id,stamp,get,root,upload,ready}=await fixture(t);
  await assert.rejects(ws.transition({...stamp(),status:'in_progress'}),/缺少宣传片/);
  await ready();
  const preview=await ws.export(stamp());
  assert.equal(preview.command,'');
  assert.equal(get().channels.zhihu.status,'draft');
  await ws.transition({...stamp(),status:'in_progress'});
  await assert.rejects(upload('landscape',png(8,2),'png'),/锁定/);
  await upload('portrait',png(2,4),'png');
  const out=await ws.export(stamp());
  assert.equal(out.command,'node src/cli.mjs assist '+id+' zhihu');
  const manifest=JSON.parse(await readFile(join(out.path,'manifest.json')));
  assert.deepEqual(manifest.files,{video:'video.mp4',landscape:'landscape.png'});
  assert.equal(manifest.ai,true);
  const plans=await Promise.allSettled([ws.claimAssist(id,'zhihu'),ws.claimAssist(id,'zhihu')]);
  assert.equal(plans.filter(p=>p.status==='fulfilled').length,1);
  const {value:plan}=plans.find(p=>p.status==='fulfilled');
  assert.match(plan.files.cover,/landscape\.png$/);
  assert.match(plan.files.video,/video\.mp4$/);
  assert.equal((await readdir(join(root,'exports'))).length,3);
  await assert.rejects(ws.claimAssist(id,'zhihu'),/避免重复上传/);
  assert.ok(get().channels.zhihu.assistStartedAt);
  await ws.transition({...stamp(),status:'draft'});
  assert.ok(!get().channels.zhihu.assistStartedAt);
  await writeFile(blobPath(root,get().assets.video.sha256),'changed');
  await assert.rejects(ws.transition({...stamp(),status:'in_progress'}),/校验/);
  await assert.rejects(ws.export(stamp()),/变化/);
  assert.equal((await readdir(join(root,'exports'))).length,3);
});

test('按版本复用素材，不复制文案或账号，拦截同一渠道的重复投递',async t=>{
  const {ws,stamp,get,ready}=await fixture(t);
  await ready();
  await ws.transition({...stamp(),status:'in_progress'});
  const source=stamp();
  const another=ws.newPlan({game,source,label:'第二期'});
  const c=ws.get(another.id);
  assert.equal(c.assets.video.sha256,get().assets.video.sha256);
  assert.equal(c.channels.zhihu.account,'');
  assert.notEqual(c.channels.zhihu.title,copy.title);
  const saved=ws.save({...another,channel:'zhihu',...copy,title:'第 一次探索 '});
  await assert.rejects(ws.transition({...saved,channel:'zhihu',status:'in_progress'}),/重复/);
  await assert.rejects(ws.export({...saved,channel:'zhihu'}),/重复/);
  const next=ws.save({...saved,channel:'zhihu',...copy,title:'下一次探索'});
  await ws.transition({...next,channel:'zhihu',status:'in_progress'});
  assert.throws(()=>ws.newPlan({game:{...game,version:'2'},source,label:'新版本'}),/仅允许/);
});

test('先做内容后再填写 TapTap ID，已有渠道锁定，补录上架链接自动绑定游戏',async t=>{
  const blank={...game,appId:'',developerId:''};
  const {ws,get,stamp}=await fixture(t,blank);
  await ws.transition({...stamp(),status:'published',receipt:link});
  ws.game({...stamp(),game,label:'首发'});
  assert.equal(get().game.appId,'100');
  assert.throws(()=>ws.game({...stamp(),game:blank,label:'首发'}),/补充/);
  const fresh=ws.newPlan({game:{...blank,version:'2'},label:'新版'});
  await ws.transition({...fresh,channel:'store',status:'published',receipt:'https://www.taptap.cn/app/100'});
  assert.equal(ws.get(fresh.id).game.appId,'100');
  const second=ws.newPlan({game:{...blank,slug:'other',version:'2'},label:'再发'});
  await assert.rejects(ws.transition({...second,channel:'store',status:'published',receipt:'https://www.taptap.cn/app/100'}),/重复/);
});

test('资料不匹配时不写入计划，正确资料只自动填充一次，覆盖素材保留人工文案',async t=>{
  const {upload,ws,stamp,get}=await fixture(t);
  const listing=fields=>upload('listing',Buffer.from(JSON.stringify({title:game.name,intro:'商店介绍',...fields})),'json');
  await assert.rejects(listing({version:'2'}),/版本/);
  assert.equal(get().revision,1);
  await listing({});
  assert.equal(get().channels.store.body,'商店介绍');
  ws.save({...stamp('store'),...copy,title:game.name});
  await listing({intro:'重新导入'});
  assert.equal(get().channels.store.body,copy.body);
  assert.throws(()=>ws.game({...stamp(),label:'新计划',game:{...game,version:'2'}}),/变更/);
});
