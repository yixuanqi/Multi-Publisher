import test from 'node:test';
import assert from 'node:assert/strict';
import {createReadStream} from 'node:fs';
import {mkdtemp, readFile, readdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {digest} from '../src/assets.mjs';

const {ASTRA_KIT, ASTRA_VIDEO} = process.env;
test('星海 0.30.2 真实资料包与宣传片分流导出', {
  skip: !(ASTRA_KIT && ASTRA_VIDEO) && '需在本机指定 ASTRA_KIT 和 ASTRA_VIDEO'
}, async t => {
  const {Workspace} = await import('../src/workspace.mjs');
  const root = await mkdtemp(path.join(tmpdir(),'astra-test-'));
  let ws;
  t.after(async () => {
    ws?.close();
    await rm(root,{recursive:true,force:true});
  });
  ws = new Workspace(root,{seed:false});
  const game = {slug:'astra',name:'ASTRA · 星海漫游',version:'0.30.2',appId:'1238363',developerId:'123'};
  const {id} = await ws.newPlan({game,label:'自测'});
  const current = () => ws.state().campaigns[0];
  const stamp = () => ({id,revision:current().revision});
  for (const [role,file] of [['kit',ASTRA_KIT],['video',ASTRA_VIDEO]]) {
    await ws.importAsset({...stamp(),role,name:path.basename(file)},createReadStream(file));
  }

  const {assets} = current();
  assert.equal(assets.bundle.entry,'astra/index.html');
  assert.notEqual(assets.bundle.sha256,await digest(ASTRA_KIT));
  assert.equal(assets.screenshots.count,8);
  assert.equal(assets.video.sha256,await digest(ASTRA_VIDEO));
  assert.equal(assets.video.hasAudio,true);
  assert.equal(assets.gameplay.hasAudio,false);

  const expected = {
    store:['bundle','listing','gameplay','icon','landscape','portrait','screenshots'],
    xiaohongshu:['video','portrait'], zhihu:['video','landscape'], taptap:['video','landscape']
  };
  for (const [channel,roles] of Object.entries(expected)) {
    const body = '本地导出自测 ' + channel;
    await ws.save({...stamp(),channel,title:game.name,body,account:'本地核对',tags:[],ai:true});
    await ws.transition({...stamp(),channel,status:'in_progress'});
    const {path:dir} = await ws.export({...stamp(),channel});
    const names = await readdir(dir);
    for (const [role,a] of Object.entries(assets)) {
      const name = (role === 'bundle' ? 'astra_bundle' : role) + a.ext;
      assert.equal(names.includes(name),roles.includes(role),channel + '/' + name);
      if (roles.includes(role)) assert.equal(await digest(path.join(dir,name)),a.sha256);
    }
    if (channel === 'store') {
      const reviewed = JSON.parse(await readFile(path.join(dir,'listing-reviewed.json'),'utf8'));
      assert.equal(reviewed.title,game.name);
      assert.equal(reviewed.intro,body);
      assert.equal((await readdir(path.join(dir,'screenshots'))).length,8);
    }
  }
});
