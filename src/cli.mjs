import path from 'node:path';
import {createReadStream, existsSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline/promises';
import {Workspace,defaultRoot} from './workspace.mjs';
import {ensure,cleanGame,platforms} from './platforms.mjs';
import {packBundle,inspectBundle,packScreenshots} from './bundle.mjs';
import {digest,json} from './assets.mjs';
import {startServer} from './server.mjs';
import {verifyManifest} from './legacy.mjs';

const usage = [
  '本机发行与宣发工作台 · node src/cli.mjs <命令>',
  'serve [--open]                         启动工作台',
  'doctor                                 检查环境和本机记录',
  'list                                   查看计划及渠道进度',
  'pack <slug> <dist> <output.zip>        打包已构建的 H5',
  'inspect <slug> <bundle.zip>            校验 H5 ZIP',
  'screenshots <dir> <output.zip>         打包实机截图',
  'verify-manifest <release-manifest.json>  核验旧工程的 v1 发行清单',
  'import <id> <role> <file>              导入本机素材',
  'export <id> <channel>                  导出指定渠道的资料',
  'assist <id> <channel>                  启动本机浏览器辅助填稿',
  '渠道  store / taptap / xiaohongshu / zhihu，商店仅支持人工提交'
].join('\n');

function openLocal(url) {
  const [cmd,args] = process.platform==='win32' ? ['rundll32.exe',['url.dll,FileProtocolHandler',url]]
    : [process.platform==='darwin'?'open':'xdg-open',[url]];
  const opener=spawn(cmd,args,{detached:true,stdio:'ignore',shell:false});
  opener.on('error',()=>console.error('浏览器未打开，请手动访问 '+url));
  opener.unref();
}
async function serve(ws,open) {
  const port=Number(process.env.PORT??4177);
  ensure(Number.isInteger(port)&&port>=0&&port<=65535,'请检查 PORT 环境变量');
  const server=await startServer(ws,port);
  console.log('Multi-Publisher   '+server.url+'\n本机目录   '+ws.root+'\n按 Ctrl+C 停止服务');
  if (open) openLocal(server.url);
  await new Promise(resolve=>{
    process.once('SIGINT',resolve);
    process.once('SIGTERM',resolve);
  });
  await server.close();
}

async function assist(ws,id,key) {
  ensure(process.stdin.isTTY && process.stdout.isTTY,'辅助填稿必须在交互式终端中运行');
  const {assist:fill}=await import('../browser/index.mjs');
  const pw=await import('playwright').catch(()=>null);
  ensure(pw && existsSync(pw.chromium.executablePath()),'请先按 browser/README.md 安装 Playwright 与 Chromium');
  // Lock before opening a browser. A crash must not produce an automatic retry.
  const plan=await ws.claimAssist(id,key);
  const mark=ws.get(id).channels[key].assistStartedAt;
  console.log('已锁定本机稿件，关闭浏览器后请刷新工作台。');
  await fill(plan,{
    profileDir:path.join(ws.root,'profiles'),
    async confirm(message) {
      const rl=createInterface({input:process.stdin,output:process.stdout});
      try {
        const reply=await rl.question(message+'\n输入 YES 继续，其他输入取消   ');
        const current=ws.get(id).channels[key];
        ensure(current.status==='in_progress' && current.assistStartedAt===mark,'稿件状态已改变，请核对工作台');
        return reply.trim()==='YES';
      } finally { rl.close(); }
    }
  });
}

async function main([cmd,...args]) {
  if (!cmd || ['help','-h','--help'].includes(cmd)) return console.log(usage);
  const [a,b,c]=args;
  const need=n=>ensure(args.length===n && args.every(Boolean),usage);
  if (cmd==='pack'||cmd==='inspect'||cmd==='screenshots') {
    need(cmd==='pack'?3:2);
    if (cmd!=='screenshots') cleanGame({slug:a,name:a,version:'1'});
    const result=cmd==='pack'?await packBundle(b,c,a):cmd==='inspect'?await inspectBundle(b,a)
      :{count:await packScreenshots(a,b)};
    return {...result,sha256:await digest(c||b)};
  }
  if (cmd==='verify-manifest') {
    need(1);
    return verifyManifest(a);
  }
  ensure(['doctor','serve','list','assist','import','export'].includes(cmd),usage);
  const ws=new Workspace();
  try {
    if (cmd==='serve') {
      ensure(!args.length || (args.length===1 && a==='--open'),usage);
      return await serve(ws,a==='--open');
    }
    if (cmd==='doctor') {
      need(0);
      const dbCheck=ws.db.prepare('PRAGMA quick_check').get().quick_check;
      ensure(dbCheck==='ok','本地数据库检查失败');
      const pw=await import('playwright').catch(()=>null);
      return {node:process.version,home:defaultRoot,sqlite:dbCheck,campaigns:ws.all().length,
        playwright:!!pw,chromium:!!pw && existsSync(pw.chromium.executablePath())};
    }
    if (cmd==='list') {
      need(0);
      return ws.all().map(item=>({id:item.id,label:item.label,game:item.game.name,version:item.game.version,
        channels:Object.fromEntries(Object.keys(platforms).map(k=>[k,item.channels[k].status]))}));
    }
    need(cmd==='import'?3:2);
    if (cmd==='assist') return await assist(ws,a,b);
    const {id,revision}=ws.get(a);
    if (cmd==='export') return await ws.export({id,revision,channel:b});
    // Delay opening until ingest starts so a rejected plan cannot leave an unhandled stream error.
    async function* read() { yield* createReadStream(c); }
    return await ws.importAsset({id,revision,role:b,name:path.basename(c)},read());
  } finally { ws.close(); }
}

main(process.argv.slice(2)).then(result=>{
  if (result!==undefined) process.stdout.write(json(result));
}).catch(error=>{
  console.error(error.code==='EADDRINUSE'?'端口已占用，请检查工作台是否已启动，或设置其他 PORT':error.message);
  process.exitCode=1;
});
