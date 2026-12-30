import path from 'node:path';
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat, open, realpath} from 'node:fs/promises';
import {cleanGame, ensure} from './platforms.mjs';

// The producer emits forward slashes on every OS. Avoid Windows path aliases even on Linux.
function parts(name, label) {
  ensure(typeof name === 'string' && name.length <= 1024, label + ' 路径无效');
  const result = name.split('/');
  ensure(result.every(part => part && !/[. ]$|[\x00-\x1f<>:"\\|?*]/u.test(part) &&
    !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part)), label + ' 路径不安全');
  return result;
}

async function readLocal(root, segments, label, expected) {
  let handle;
  try {
    let file = root;
    for (const segment of segments) {
      file = path.join(file, segment);
      const info = await lstat(file);
      ensure(!info.isSymbolicLink(), label + ' 不允许符号链接');
    }
    const entry = await lstat(file);
    ensure(entry.isFile() && entry.nlink === 1, label + ' 需要独立的普通文件');
    handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = await handle.stat();
    ensure(stat.dev === entry.dev && stat.ino === entry.ino, label + ' 文件已被替换');
    if (!expected) {
      ensure(stat.size <= 4 * 1024 * 1024, '清单超过 4 MiB');
      return JSON.parse((await handle.readFile('utf8')).replace(/^\uFEFF/, ''));
    }
    ensure(stat.size === expected.bytes, label + ' 大小不符');
    const hash = createHash('sha256');
    for await (const chunk of handle.createReadStream({autoClose:false})) hash.update(chunk);
    ensure(hash.digest('hex') === expected.sha256, label + ' SHA-256 不符');
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('请检查清单 JSON 格式');
    if (error.code) throw new Error(label + ' 缺失或无法读取，请核对文件和权限');
    throw error;
  } finally {
    await handle?.close();
  }
}

export async function verifyManifest(manifestPath) {
  ensure(typeof manifestPath === 'string' && manifestPath.trim(), '请提供 release-manifest.json 的路径');
  const absolute = path.resolve(manifestPath);
  const root = await realpath(path.dirname(absolute)).catch(() => { throw new Error('无法打开清单所在目录'); });
  const m = await readLocal(root, [path.basename(absolute)], '清单');
  ensure(m?.schema === 1 && !m.localFixtureOnly, '需要正式的 v1 发行清单');
  const {slug:project,version} = cleanGame({slug:m.project, name:m.title, version:m.version});
  ensure(m.smokePassed === true, '请先在原工程通过运行自检');
  ensure(Array.isArray(m.blockers) && !m.blockers.length, '请在原工程排除 blockers 中的阻塞项并重新生成清单');
  ensure(Array.isArray(m.warnings) && Array.isArray(m.platforms), '清单缺少 warnings 或 platforms');
  ensure(Array.isArray(m.files) && m.files.length && m.files.length <= 512, '清单应包含 1 至 512 个文件');
  ensure(Array.isArray(m.previews), '清单缺少 previews');
  // Previews may include rejected screenshots. Never open them as release assets.
  for (const preview of m.previews) parts(preview, '预览图');
  parts(m.videoPreview, '实机录屏');
  ensure(m.videoFormat === 'mp4' && m.videoPreview.endsWith('.mp4'), '请重新生成 MP4 实机录屏');

  let bytes = 0;
  const seen = new Set();
  const files = new Map();
  for (const [index, item] of m.files.entries()) {
    const label = 'files[' + index + ']';
    const segments = parts(item?.path, label);
    const key = item.path.normalize('NFC').toLowerCase();
    ensure(!seen.has(key), label + ' 路径重复');
    seen.add(key);
    ensure(Number.isSafeInteger(item.bytes) && item.bytes > 0 &&
      typeof item.sha256 === 'string' && /^[a-f0-9]{64}$/.test(item.sha256), label + ' 大小或 SHA-256 格式无效');
    bytes += item.bytes;
    ensure(Number.isSafeInteger(bytes), '清单总字节数超出范围');
    files.set(item.path, {segments, label, item});
  }
  const zip = files.get(project + '_bundle.zip');
  ensure(zip && zip.item.sha256 === m.zipSha256, '项目包名或 zipSha256 与文件记录不一致');
  const required = ['store_copy.json','media/icon_512.png','media/promo_1920x1080.jpg',m.videoPreview];
  if (m.platforms.includes('pc')) required.push('media/cover_vertical_600x900.jpg');
  ensure(required.every(name => files.has(name)), '请检查商店文案、图标、宣传图、PC 封面及录屏是否已列入清单');
  ensure([...files.keys()].filter(name => /^media\/screenshot_\d+\.jpg$/.test(name)).length >= 3,
    '发行清单至少需要三张实机截图');
  for (const {segments, label, item} of files.values()) await readLocal(root, segments, label, item);
  return {project, version, files:files.size, bytes, smokePassed:true, zipSha256:m.zipSha256, warnings:m.warnings.length};
}
