import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectMedia } from '../src/media.mjs';
import { movie, png } from '../support/media.mjs';

async function checker(t) {
  const tmp = await mkdtemp(join(tmpdir(), 'media-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const file = join(tmp, 'blob');
  return async (bytes, role) => {
    await writeFile(file, bytes);
    return inspectMedia(file, role);
  };
}

test('按实际图片内容检查尺寸、方向、PNG 校验码与截断', async t => {
  const check = await checker(t);
  assert.deepEqual(await check(png(2, 2), 'icon'), { width: 2, height: 2, mime: 'image/png', ext: '.png' });
  assert.equal((await check(png(3, 1), 'landscape')).width, 3);
  assert.equal((await check(png(1, 3), 'portrait')).height, 3);
  await assert.rejects(check(png(1, 3), 'landscape'), /比例/);
  await assert.rejects(check(png(3, 1), 'portrait'), /比例/);
  await assert.rejects(check(png(3, 1), 'icon'), /比例/);
  const bad = png(1, 1);
  bad[25] ^= 1;
  await assert.rejects(check(bad, 'icon'), /校验/);
  await assert.rejects(check(png(1, 1).subarray(0, -2), 'icon'), /截断/);
  const jpeg = Buffer.from('ffd8ffc0000b080004000601011100ffda0008010100003f0010ffd9', 'hex');
  assert.deepEqual(await check(jpeg, 'landscape'), { width: 6, height: 4, mime: 'image/jpeg', ext: '.jpg' });
  await assert.rejects(check(jpeg.subarray(0, -2), 'landscape'), /截断/);
});

test('MP4 允许无声录屏，拒绝截断、错误编码、超长实机素材', async t => {
  const check = await checker(t);
  assert.deepEqual(await check(movie(48), 'video'), {
    width: 640, height: 360, mime: 'video/mp4', ext: '.mp4', duration: 48, hasAudio: true
  });
  assert.equal((await check(movie(180, false), 'gameplay')).hasAudio, false);
  assert.equal((await check(movie(183), 'video')).duration, 183);
  await assert.rejects(check(movie(180.1), 'gameplay'), /180/);
  await assert.rejects(check(movie(0), 'video'), /时长/);
  await assert.rejects(check(movie(1, true, 'hvc1'), 'video'), /H.264/);
  await assert.rejects(check(movie(1).subarray(0, -1), 'video'), /截断/);
  await assert.rejects(check(png(4, 4), 'video'), /截断|MP4/);
});
