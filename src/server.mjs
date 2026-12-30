import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { once } from 'node:events';
import { limits } from './assets.mjs';

const pages = new Map([
  ['/', ['index.html', 'text/html']],
  ['/index.html', ['index.html', 'text/html']],
  ['/styles.css', ['styles.css', 'text/css']],
  ['/app.js', ['app.js', 'text/javascript']]
]);
const actions = new Map([
  ['/api/new','newPlan'], ['/api/save','save'], ['/api/game','game'],
  ['/api/export','export'], ['/api/transition','transition']
]);
const headers = {
  'Content-Security-Policy': "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'none'",
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store'
};
function reject(status, message) {
  throw Object.assign(new Error(message), {status});
}
function reply(res, status, body) {
  const json = JSON.stringify(body);
  res.writeHead(status, {'Content-Type':'application/json; charset=utf-8'});
  res.end(json);
}
function checkBody(req, mime, maxBytes) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== mime) {
    reject(415, '请求数据类型不符');
  }
  if (Number(req.headers['content-length']) > maxBytes) reject(413, '数据超出本地大小限制');
}
async function payload(req) {
  const max = 512 * 1024;
  checkBody(req, 'application/json', max);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    bytes += chunk.length;
    if (bytes > max) reject(413, '请求数据过大');
    chunks.push(chunk);
  }
  let data;
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { reject(400, '无效的 JSON'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) reject(400, '需要 JSON 对象');
  return data;
}

async function streamFile(req, res, file) {
  const {bytes, mime, path, name} = file;
  let start = 0, end = bytes - 1;
  res.setHeader('Accept-Ranges', 'bytes');
  const range = req.headers.range;
  if (range !== undefined) {
    // Media elements request a single closed, open-ended or suffix range when seeking.
    const match = /^bytes=(\d*)-(\d*)$/i.exec(range);
    if (match?.[1]) {
      start = Number(match[1]);
      if (match[2]) end = Math.min(Number(match[2]), end);
    } else if (match?.[2]) {
      start = Math.max(0, bytes - Number(match[2]));
    } else {
      start = bytes;
    }
    if (start > end) {
      res.setHeader('Content-Range', 'bytes */' + bytes);
      reject(416, '文件范围无效');
    }
    res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + bytes);
  }
  const disposition = /^(image\/(png|jpeg)|video\/mp4)$/.test(mime) ? 'inline' : 'attachment';
  const encoded = encodeURIComponent(name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16));
  res.writeHead(range ? 206 : 200, {
    'Content-Type': mime,
    'Content-Disposition': disposition + "; filename*=UTF-8''" + encoded,
    'Content-Length': end - start + 1
  });
  if (req.method === 'HEAD') return res.end();
  await pipeline(createReadStream(path, {start,end}), res);
}

async function serve(req, res, workspace, origin) {
  const h = req.headers;
  // Exact Host prevents DNS rebinding. Browser writes additionally require our own origin and custom header.
  if ('http://' + h.host !== origin || (h.origin !== undefined && h.origin !== origin) ||
      (h['sec-fetch-site'] && !['same-origin','none'].includes(h['sec-fetch-site'])) ||
      (h.referer && !h.referer.startsWith(origin + '/'))) reject(403, '仅允许本机工作台访问');
  if (!req.url.startsWith('/') || req.url.startsWith('//')) reject(400, '无效地址');
  const url = new URL(req.url, origin);
  const route = url.pathname;
  if (url.origin !== origin || req.url.split('?')[0] !== route) reject(400, '无效地址');
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (pages.has(route)) {
      const [name,mime] = pages.get(route);
      const data = await readFile(new URL('../web/' + name, import.meta.url));
      res.writeHead(200, {'Content-Type':mime + '; charset=utf-8', 'Content-Length':data.length});
      return res.end(data);
    }
    if (route === '/api/state') return reply(res, 200, await workspace.state());
    const match = /^\/api\/file\/([A-Za-z0-9_-]+)\/([a-z]+)\/([a-f0-9]{64})$/.exec(route);
    if (match && Object.hasOwn(limits, match[2]) && match[2] !== 'kit') {
      const file = await workspace.file(match[1], match[2], match[3]);
      if (file) return streamFile(req, res, file);
    }
    reject(404, '未找到本地资源');
  }
  if (req.method !== 'POST') reject(405, '请求方法不支持');
  if (h.origin !== origin || h['x-local-desk'] !== '1') reject(403, '请从本机工作台提交');
  if (route === '/api/asset') {
    const query = Object.fromEntries(url.searchParams);
    if (!Object.hasOwn(limits,query.role)) reject(400, '未知素材类型');
    if (!/^\d+$/.test(query.revision) || !Number.isSafeInteger(Number(query.revision))) reject(400, '缺少有效的计划修订号');
    query.revision = Number(query.revision);
    checkBody(req, 'application/octet-stream', limits[query.role] * 1024 ** 2);
    return reply(res, 200, await workspace.importAsset(query,req));
  }
  if (!actions.has(route)) reject(404, '接口不存在');
  reply(res, 200, await workspace[actions.get(route)](await payload(req)));
}

export async function startServer(workspace, port = 4177) {
  const host = '127.0.0.1';
  let url;
  const server = createServer((req,res) => {
    for (const [k,v] of Object.entries(headers)) res.setHeader(k,v);
    serve(req,res,workspace,url).catch(error => {
      if (res.headersSent || res.destroyed) return res.destroy();
      req.resume();
      reply(res, error.status || 400, {error:error.message});
    });
  });
  server.listen({host,port});
  await once(server, 'listening');
  url = 'http://' + host + ':' + server.address().port;
  return {url, close:async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }};
}
