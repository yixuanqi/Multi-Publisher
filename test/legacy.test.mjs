import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, mkdtemp, rename, rm, symlink, writeFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {verifyManifest} from '../src/legacy.mjs';

async function example(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mp-release-'));
  t.after(() => rm(root, {recursive:true,force:true}));
  await mkdir(path.join(root, 'media'));
  const files = [];
  for (const name of ['demo_bundle.zip','store_copy.json','media/icon_512.png',
    'media/promo_1920x1080.jpg','media/gameplay_demo.mp4', ...[1,2,3].map(i=>'media/screenshot_'+i+'.jpg')]) {
    const data = Buffer.from(name);
    await writeFile(path.join(root,name), data);
    files.push({path:name,bytes:data.length,sha256:createHash('sha256').update(data).digest('hex')});
  }
  const manifest = {schema:1, project:'demo', version:'1.0.0', title:'演示', platforms:[],
    smokePassed:true, blockers:[], warnings:['private note'], zipSha256:files[0].sha256,
    videoFormat:'mp4',videoPreview:'media/gameplay_demo.mp4', previews:['smoke.jpg'], files};
  const file = path.join(root,'release-manifest.json');
  async function check(overrides = {}) {
    await writeFile(file, JSON.stringify({...manifest, ...overrides}));
    return verifyManifest(file);
  }
  return {root,files,check};
}

test('v1 清单只返回项目、版本、总量、校验结果和警告数量', async t=>{
  const {files,check} = await example(t);
  assert.deepEqual(await check(), {project:'demo',version:'1.0.0',files:8,bytes:files.reduce((n,f)=>n+f.bytes,0),
    warnings:1,smokePassed:true,zipSha256:files[0].sha256});
});

test('预检未通过或核心材料缺失时停止', async t=>{
  const {files,check} = await example(t);
  for (const invalid of [{schema:2},{localFixtureOnly:true},{smokePassed:'false'},{blockers:['private note']},
    {zipSha256:'0'.repeat(64)},{platforms:['pc']},{videoPreview:'other.mp4'},{files:files.slice(0,-1)}]) {
    await assert.rejects(check(invalid), error => !error.message.includes('private note'));
  }
});

test('拒绝逃逸路径、符号链接和重复项', async t=>{
  const {root,files,check} = await example(t);
  for (const name of ['../other','/absolute','C:/temp','media\\bad','media/file:stream','./folder','con.png']) {
    await assert.rejects(check({files:[...files,{...files[0],path:name}]}), /路径不安全/);
  }
  await assert.rejects(check({files:[...files,{...files[0],path:'DEMO_bundle.zip'}]}), /路径重复/);
  const media = path.join(root,'media');
  await rename(media,media+'-old');
  await symlink(media+'-old',media,process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(check(), /符号链接/);
});

test('逐一检测同长度篡改、截断、缺失和无效清单', async t=>{
  const {root,files,check} = await example(t);
  const entry = files.at(-1);
  const file = path.join(root,entry.path);
  await writeFile(file, Buffer.alloc(entry.bytes));
  await assert.rejects(check(), /SHA-256 不符/);
  await writeFile(file,'');
  await assert.rejects(check(), /大小不符/);
  await rm(file);
  await assert.rejects(check(), /缺失/);
  await writeFile(file,'{');
  await assert.rejects(verifyManifest(file), /JSON/);
});
