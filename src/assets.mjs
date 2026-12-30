import fs from 'node:fs';
import {mkdir, mkdtemp, rm, copyFile, readFile, writeFile, readdir, stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {pipeline} from 'node:stream/promises';
import path from 'node:path';
import {ensure, roles, field} from './platforms.mjs';
import {inspectBundle, extractKit, inspectScreenshots, packScreenshots} from './bundle.mjs';
import {inspectMedia} from './media.mjs';

const MiB = 1024 ** 2;
export const limits = {kit:512, bundle:20, screenshots:64, listing:1, gameplay:500, video:500,
  landscape:8, portrait:8, icon:8};
export const json = value => JSON.stringify(value, null, 2) + '\n';
export async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
export async function scratch(root, job) {
  const temp = await mkdtemp(path.join(root,'tmp-'));
  try { return await job(temp); }
  finally { await rm(temp, {recursive:true,force:true}); }
}
export async function receive(src, file, role) {
  ensure(Object.hasOwn(limits,role), '不支持的素材类型');
  let size = 0;
  await pipeline(src, async function* (chunks) {
    for await (const data of chunks) {
      size += data.length;
      ensure(size <= limits[role]*MiB, '文件超出本地限制 ' + limits[role] + ' MiB');
      yield data;
    }
  }, fs.createWriteStream(file,{flags:'wx',mode:0o600}));
  ensure(size, '素材为空');
}
export function blobPath(root,sha) {
  ensure(/^[0-9a-f]{64}$/.test(sha),'无效的素材摘要');
  return path.join(root,'assets',sha);
}
async function keep(root, file, sha) {
  const dest = blobPath(root,sha);
  try { await copyFile(file,dest,fs.constants.COPYFILE_EXCL); }
  catch (err) { if (err.code !== 'EEXIST') throw err; }
  ensure(await digest(dest) === sha, '本地素材副本损坏，请还原原文件');
}
async function examine(file,role,game) {
  const bytes = (await stat(file)).size;
  ensure(bytes && bytes <= limits[role]*MiB, roles[role] + '大小超出限制，最多 ' + limits[role] + ' MiB');
  let meta;
  if (role === 'bundle') {
    meta = {...await inspectBundle(file,game.slug),ext:'.zip',mime:'application/zip'};
  } else if (role === 'screenshots') {
    meta = {count:await inspectScreenshots(file),ext:'.zip',mime:'application/zip'};
  } else if (role === 'listing') {
    const listing = JSON.parse((await readFile(file,'utf8')).replace(/^\uFEFF/,''));
    ensure(listing?.title === game.name, '商店资料 title 必须与计划游戏名一致');
    ensure(typeof listing.intro === 'string' && listing.intro.trim(), '商店资料缺少 intro');
    ensure(!listing.version || listing.version === game.version,'商店资料版本与当前计划不同');
    meta = {title:listing.title,ext:'.json',mime:'application/json'};
  } else {
    meta = await inspectMedia(file,role);
  }
  return {...meta,bytes,sha256:await digest(file)};
}
async function verifyKit(dir,game) {
  const files = (await readdir(dir,{recursive:true,withFileTypes:true}))
    .filter(f=>f.isFile()).map(f=>path.relative(dir,path.join(f.parentPath,f.name)).split(path.sep).join('/'));
  if (files.includes('verification.json')) {
    const info = JSON.parse(await readFile(path.join(dir,'verification.json'),'utf8'));
    ensure(info.game === game.name && info.version === game.version,'资料包 verification.json 的游戏或版本不符');
  }
  if (files.includes('SHA256SUMS.txt')) {
    const pending = new Set(files.filter(f=>f !== 'SHA256SUMS.txt'));
    const sums = await readFile(path.join(dir,'SHA256SUMS.txt'),'utf8');
    for (const line of sums.split(/\r?\n/).filter(Boolean)) {
      const item = /^([0-9a-f]{64})  (.+)$/.exec(line);
      ensure(item && pending.delete(item[2]),'上架资料包的文件清单不匹配');
      ensure(item[1] === await digest(path.join(dir,item[2])),'文件校验失败 ' + item[2]);
    }
    ensure(!pending.size,'资料包中有未登记的文件');
  }
  const bundles = files.filter(f=>f.endsWith('.zip'));
  ensure(bundles.length === 1 && bundles[0] === game.slug + '_bundle.zip',
    '上架资料包根目录需有唯一的 ' + game.slug + '_bundle.zip');
}
// Resolve all roles before changing the campaign. A failed import cannot replace a subset.
export async function ingest(root, c, role, name, stream) {
  ensure(Object.hasOwn(limits,role), '未知素材类型');
  name = field(name,200,'文件名');
  ensure(!/[\\/:]/.test(name), '请勿使用路径作为文件名');
  return scratch(root, async tmp=>{
    const incoming = path.join(tmp,'incoming');
    await receive(stream,incoming,role);
    let sources,kitSha;
    if (role === 'kit') {
      kitSha=await digest(incoming);
      if (c.expected?.kit) ensure(kitSha===c.expected.kit,'历史归档摘要不匹配');
      const dir = path.join(tmp,'kit');
      await extractKit(incoming,dir);
      await verifyKit(dir,c.game);
      const shots = path.join(tmp,'screenshots.zip');
      await packScreenshots(path.join(dir,'screenshots'),shots);
      const gameplays = (await readdir(path.join(dir,'store'))).filter(s=>s.endsWith('.mp4'));
      ensure(gameplays.length === 1, 'store 目录中应仅有一个实机 MP4');
      sources = {
        bundle:path.join(dir,c.game.slug+'_bundle.zip'), listing:path.join(dir,'store','listing.json'),
        landscape:path.join(dir,'store','banner.jpg'),portrait:path.join(dir,'store','cover-vertical.jpg'),
        icon:path.join(dir,'store','icon.png'),gameplay:path.join(dir,'store',gameplays[0]),screenshots:shots
      };
    } else sources = {[role]:incoming};
    const assets = {};
    for (const [r,file] of Object.entries(sources)) {
      const meta = await examine(file,r,c.game);
      const filename = role==='kit' ? path.basename(file) : name;
      ensure(path.extname(filename).toLowerCase().replace('.jpeg','.jpg')===meta.ext,roles[r]+'扩展名与文件内容不同');
      if (c.expected?.[r]) ensure(meta.sha256 === c.expected[r], '此素材不是该历史版本，建议另建计划');
      assets[r] = {...meta,name:filename};
    }
    for (const [r,a] of Object.entries(assets)) await keep(root,sources[r],a.sha256);
    // Preserve extra approved PC assets for export without putting the outer kit in the game slot.
    if (role==='kit') {
      await keep(root,incoming,kitSha);
      c.kit = kitSha;
    } else if (role!=='video' && c.assets[role]?.sha256 !== assets[role].sha256) delete c.kit;
    return assets;
  });
}
export async function writeMaterials(root,c,key,dir,records) {
  const files = {};
  for (const [role, a] of Object.entries(records)) {
    const filename = (role==='bundle' ? c.game.slug + '_bundle' : role) + a.ext;
    files[role] = filename;
    const file = path.join(dir,filename);
    await copyFile(blobPath(root,a.sha256),file,fs.constants.COPYFILE_EXCL);
    ensure(await digest(file)===a.sha256, '导出时发现文件变化 ' + role);
  }
  if (key==='store') {
    await extractKit(path.join(dir,files.screenshots),path.join(dir,'screenshots'));
    const listing = JSON.parse((await readFile(path.join(dir,files.listing),'utf8')).replace(/^\uFEFF/,''));
    const p = c.channels.store;
    await writeFile(path.join(dir,'listing-reviewed.json'),json({...listing,title:p.title,intro:p.body,tags:p.tags}));
    if (c.kit) await scratch(root, async tmp=>{
      const original=blobPath(root,c.kit);
      ensure(await digest(original)===c.kit,'原始资料包已变更');
      const extras=path.join(tmp,'kit');
      await extractKit(original,extras);
      for (const name of ['cover-wide.jpg','no-logo-wide.jpg','no-logo-tall.jpg','logo.png','wallpaper.jpg']) {
        const source=path.join(extras,'store',name);
        if (fs.existsSync(source)) await copyFile(source,path.join(dir,name));
      }
    });
  }
  return files;
}
