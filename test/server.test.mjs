import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Workspace } from '../src/workspace.mjs';
import { buffer } from 'node:stream/consumers';
import { startServer } from '../src/server.mjs';

async function listen(t, workspace) {
  const server = await startServer(workspace,0);
  t.after(server.close);
  const {url} = server;
  const post = (path, data, headers={}) => fetch(url + '/api/' + path, {
    method:'POST', body:JSON.stringify(data),
    headers:{'Content-Type':'application/json', 'X-Local-Desk':'1', Origin:url, ...headers}
  });
  return {url,post};
}

test('serves only studio resources and same-origin state on loopback', async t => {
  const {url} = await listen(t, {state:()=>({campaigns:[]})});
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  for (const path of ['/', '/index.html', '/styles.css', '/app.js']) {
    const page = await fetch(url + path);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.ok((await page.text()).length);
  }
  const state = await fetch(url + '/api/state');
  assert.deepEqual(await state.json(), {campaigns:[]});
  assert.equal(state.headers.get('access-control-allow-origin'), null);
  assert.equal(state.headers.get('cache-control'), 'no-store');
  assert.equal((await fetch(url+'/src/server.mjs')).status,404);
  for (const headers of [{origin:'https://other.invalid'}, {'Sec-Fetch-Site':'cross-site'}, {referer:url+'1/'}]) {
    assert.equal((await fetch(url+'/api/state',{headers})).status,403);
  }
  const wrongHost = await new Promise((resolve,reject)=>{
    const req = request(url+'/api/state',{headers:{Host:'other.invalid'}},res=>{
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error',reject);
    req.end();
  });
  assert.equal(wrongHost,403);
});

test('protects writes, routes JSON actions and forwards revision conflicts', async t => {
  const calls = [];
  const ws = Object.fromEntries(['newPlan','save','game','export','transition'].map(action=>[
    action, async data=>{
      calls.push([action,data]);
      if (data.revision === 0) throw Object.assign(new Error('计划已变化'),{status:409});
      return {ok:true};
    }
  ]));
  const {url,post} = await listen(t,ws);
  for (const headers of [{'X-Local-Desk':'0'}, {Origin:'null'}, {Origin:'http://localhost'}]) {
    assert.equal((await post('new',{},headers)).status,403);
  }
  assert.equal((await fetch(url+'/api/new',{method:'POST',headers:{'X-Local-Desk':'1'}})).status,403);
  assert.equal((await post('new',{}, {'Content-Type':'text/plain'})).status,415);
  assert.equal((await post('new',{label:'x'.repeat(524288)})).status,413);
  assert.equal((await post('new',[])).status,400);
  assert.deepEqual(calls,[]);
  for (const path of ['new','save','game','export','transition']) {
    const data = {label:'星海',revision:1};
    const r = await post(path,data);
    assert.deepEqual(await r.json(), {ok:true});
    assert.deepEqual(calls.at(-1),[path==='new'?'newPlan':path,data]);
  }
  const conflict = await post('save',{revision:0});
  assert.equal(conflict.status,409);
  assert.deepEqual(await conflict.json(),{error:'计划已变化'});
});

test('streams raw uploads with numeric revision, rejects unknown roles and oversized bodies', async t => {
  let calls = 0;
  const {url} = await listen(t,{async importAsset(query,req){
    calls++;
    assert.deepEqual(query,{id:'desk',role:'listing',name:'资料.json',revision:4});
    assert.equal((await buffer(req)).toString(),'{"title":"星海"}');
    return {ok:true};
  }});
  const send = (role,body,revision=4) => fetch(url+'/api/asset?'+new URLSearchParams({
    id:'desk',role,name:'资料.json',revision
  }), {method:'POST',body,headers:{Origin:url,'X-Local-Desk':'1','Content-Type':'application/octet-stream'}});
  assert.equal((await send('listing','{}','invalid')).status,400);
  assert.equal((await send('constructor','{}')).status,400);
  assert.equal((await send('listing','x'.repeat(1048577))).status,413);
  assert.equal((await send('listing','{"title":"星海"}')).status,200);
  assert.equal(calls,1);
});

test('serves only workspace-selected files, including media byte ranges', async t => {
  const path = new URL('../web/index.html',import.meta.url);
  const bytes = (await readFile(path)).subarray(0,12);
  const sha = 'd'.repeat(64);
  const {url} = await listen(t, {file(id,role,hash) {
    assert.deepEqual([id,role,hash],['desk','video',sha]);
    return {path,bytes:bytes.length,mime:'video/mp4',name:'宣传片.mp4'};
  }});
  const src = url+'/api/file/desk/video/'+sha;
  const head = await fetch(src,{method:'HEAD'});
  assert.equal(head.headers.get('content-length'),'12');
  assert.equal(head.headers.get('accept-ranges'),'bytes');
  assert.equal(head.headers.get('content-type'),'video/mp4');
  assert.deepEqual(Buffer.from(await (await fetch(src)).arrayBuffer()),bytes);
  for (const [range,start,end] of [['0-3',0,3],['3-',3,11],['-4',8,11],['8-50',8,11]]) {
    const r = await fetch(src,{headers:{Range:'bytes='+range}});
    assert.equal(r.status,206);
    assert.equal(r.headers.get('content-range'),'bytes '+start+'-'+end+'/12');
    assert.deepEqual(Buffer.from(await r.arrayBuffer()),bytes.subarray(start,end+1));
  }
  for (const range of ['-0','12-','8-2','0-1,4-5']) {
    const r = await fetch(src,{headers:{Range:'bytes='+range}});
    assert.equal(r.status,416);
    assert.equal(r.headers.get('content-range'),'bytes */12');
  }
  assert.equal((await fetch(src+'%2fnot-a-file')).status,404);
});

test('local API stores a plan and streams its imported listing from the workspace', async t => {
  const root = await mkdtemp(join(tmpdir(),'publisher-http-'));
  const ws = new Workspace(root,{seed:true});
  const {url,close} = await startServer(ws,0);
  t.after(async()=>{
    await close();
    ws.close();
    await rm(root,{recursive:true,force:true});
  });
  const state = async () => (await (await fetch(url+'/api/state')).json()).campaigns;
  const headers = {Origin:url,'X-Local-Desk':'1'};
  const game = {name:'测试',slug:'fixture',version:'1.0.0'};
  assert.equal((await state()).length,1);
  const plan = await fetch(url+'/api/new',{
    method:'POST', headers:{...headers,'Content-Type':'application/json'},
    body:JSON.stringify({label:'发行计划',game})
  });
  assert.equal(plan.status,200);
  const {id,revision} = await plan.json();
  const body = JSON.stringify({title:game.name,intro:'游戏简介'});
  const query = new URLSearchParams({id,revision,role:'listing',name:'商店.json'});
  const upload = () => fetch(url+'/api/asset?'+query,{
    method:'POST', headers:{...headers,'Content-Type':'application/octet-stream'}, body
  });
  assert.equal((await upload()).status,200);
  assert.equal((await upload()).status,409);
  const [saved] = await state();
  assert.equal(saved.id,id);
  assert.equal(saved.channels.store.body,'游戏简介');
  const download = await fetch(url+saved.assets.listing.url);
  assert.equal(download.status,200);
  assert.match(download.headers.get('content-disposition'),/^attachment/);
  assert.equal(await download.text(),body);
});
