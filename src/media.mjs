// Local container/header checks. These do not replace actually watching a video.
import { lstat, open } from 'node:fs/promises';
import { crc32 } from 'node:zlib';

function check(ok, message = '媒体容器损坏、截断或格式不支持') {
  if (!ok) throw new Error(message);
}

function png(buf) {
  check(buf.subarray(0, 8).toString('hex') === '89504e470d0a1a0a', '封面及图标需要 PNG 或 JPEG');
  let data = false;
  for (let p = 8; p + 12 <= buf.length;) {
    const size = buf.readUInt32BE(p), end = p + size + 12;
    const type = buf.toString('latin1', p + 4, p + 8);
    check(end <= buf.length && buf.readUInt32BE(end - 4) === crc32(buf.subarray(p + 4, end - 4)),
      'PNG 数据截断或校验失败');
    if (p === 8 || type === 'IHDR') check(p === 8 && type === 'IHDR' && size === 13);
    if (type === 'IDAT' && size) data = true;
    if (type === 'IEND') {
      check(data && !size && end === buf.length);
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), mime: 'image/png', ext: '.png' };
    }
    p = end;
  }
  throw new Error('PNG 数据截断');
}

function jpeg(buf) {
  let width, height, scan = false;
  for (let p = 2; p < buf.length;) {
    check(buf[p++] === 255);
    while (buf[p] === 255) p++;
    const marker = buf[p++];
    if (marker === 0xd9) {
      check(scan && width && height && p === buf.length);
      return { width, height, mime: 'image/jpeg', ext: '.jpg' };
    }
    check(p + 2 <= buf.length);
    const size = buf.readUInt16BE(p);
    check(size >= 2 && p + size <= buf.length);
    if ([0xc0, 0xc1, 0xc2].includes(marker)) {
      check(size >= 11);
      width = buf.readUInt16BE(p + 5);
      height = buf.readUInt16BE(p + 3);
    }
    p += size;
    if (marker === 0xda) {
      check(size >= 8 && width && height);
      const start = p;
      while (p < buf.length) {
        if (buf[p] !== 255) { p++; continue; }
        const next = buf[p + 1];
        if (next === 0 || (next >= 0xd0 && next <= 0xd7)) p += 2;
        else break;
      }
      check(p > start);
      scan = true;
    }
  }
  throw new Error('JPEG 数据截断');
}

function box(header, remaining) {
  check(header.length >= 8);
  const type = header.toString('latin1', 4, 8);
  let size = header.readUInt32BE(0) || remaining, skip = 8;
  if (size === 1) {
    check(header.length >= 16);
    size = Number(header.readBigUInt64BE(8));
    skip = 16;
  }
  check(size >= skip && size <= remaining);
  return { type, size, skip };
}

function* boxes(buf) {
  for (let i = 0, n = 0; i < buf.length;) {
    check(++n <= 4096);
    const { type, size, skip } = box(buf.subarray(i), buf.length - i);
    yield { type, data: buf.subarray(i + skip, i + size) };
    i += size;
  }
}

function child(buf, type) {
  for (const item of boxes(buf)) if (item.type === type) return item.data;
  throw new Error('MP4 缺少 ' + type);
}

async function readAt(file, at, n) {
  const b = Buffer.alloc(n);
  for (let p = 0; p < n;) {
    const { bytesRead } = await file.read(b, p, n - p, at + p);
    check(bytesRead > 0);
    p += bytesRead;
  }
  return b;
}

// Seek past the media payload even when the metadata is at the end of the MP4.
async function mp4(file, length) {
  let moov, ftyp = false, mdat = false;
  for (let p = 0, n = 0; p < length;) {
    check(++n <= 4096);
    const { type, size, skip } = box(await readAt(file, p, Math.min(16, length - p)), length - p);
    if (type === 'ftyp') ftyp = size >= skip + 8;
    if (type === 'mdat' && size > skip) mdat = true;
    if (type === 'moov') {
      check(!moov && size <= 16 * 1024 * 1024, 'MP4 元数据重复或超过 16 MiB');
      moov = await readAt(file, p + skip, size - skip);
    }
    p += size;
  }
  check(ftyp && mdat && moov, '需要含视频数据的完整 MP4 文件');
  const mvhd = child(moov, 'mvhd'), large = mvhd[0] === 1;
  check(mvhd.length >= (large ? 32 : 20) && mvhd[0] <= 1);
  const timescale = mvhd.readUInt32BE(large ? 20 : 12);
  const ticks = large ? Number(mvhd.readBigUInt64BE(24)) : mvhd.readUInt32BE(16);
  check(timescale && ticks && Number.isSafeInteger(ticks) && (large || ticks !== 0xffffffff), 'MP4 时长无效');
  let width, height, hasAudio = false;
  for (const { type, data } of boxes(moov)) {
    if (type !== 'trak') continue;
    const media = child(data, 'mdia');
    const handler = child(media, 'hdlr').toString('latin1', 8, 12);
    if (handler === 'soun') hasAudio = true;
    if (handler !== 'vide') continue;
    const table = child(child(media, 'minf'), 'stbl');
    const desc = child(table, 'stsd');
    check(desc.length >= 8 && desc.readUInt32BE(4) === 1, '请导出单一编码的 H.264 视频');
    const [codec] = boxes(desc.subarray(8));
    check(codec && ['avc1', 'avc3'].includes(codec.type), '需要 H.264 编码的 MP4 视频');
    check(codec.data.length >= 78 && child(codec.data.subarray(78), 'avcC').length >= 7);
    width = codec.data.readUInt16BE(24);
    height = codec.data.readUInt16BE(26);
  }
  check(width && height, '找不到有效视频轨道');
  return { width, height, mime: 'video/mp4', ext: '.mp4', duration: ticks / timescale, hasAudio };
}

export function inspectImage(buf) {
  check(buf.length >= 8 && buf.length <= 32 * 1024 * 1024, '图片截断或大于 32 MiB');
  const meta = buf.readUInt16BE(0) === 0xffd8 ? jpeg(buf) : png(buf);
  check(meta.width && meta.height, '无效图片尺寸');
  return meta;
}

export async function inspectMedia(filePath, role) {
  check((await lstat(filePath)).isFile(), '媒体必须是普通文件');
  const file = await open(filePath, 'r');
  try {
    const { size } = await file.stat();
    if (role === 'gameplay' || role === 'video') {
      const meta = await mp4(file, size);
      check(role !== 'gameplay' || meta.duration <= 180, '实机录屏请控制在 180 秒以内');
      return meta;
    }
    check(size >= 8 && size <= 32 * 1024 * 1024, '图片截断或大于 32 MiB');
    const meta = inspectImage(await readAt(file, 0, size));
    const { width, height } = meta;
    check((role === 'landscape' && width > height) || (role === 'portrait' && width < height)
      || (role === 'icon' && width === height), '素材类型或比例不符，横封需宽大于高，竖封需高大于宽，图标需正方形');
    return meta;
  } finally {
    await file.close();
  }
}
