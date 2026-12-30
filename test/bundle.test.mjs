import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extractKit, inspectBundle, packBundle, inspectScreenshots, packScreenshots } from '../src/bundle.mjs'

async function fixture(t) {
  const tmp = await mkdtemp(join(tmpdir(), 'publisher-'))
  t.after(() => rm(tmp, { force: true, recursive: true }))
  const path = name => join(tmp, name)
  const build = path('dist'), zip = path('first.zip')
  await mkdir(build)
  await writeFile(path('dist/index.html'), '<h1>星海</h1>')
  return { path, build, zip }
}

test('H5 ZIP 可重复构建，保留子页面和 UTF-8 文件，禁止覆盖', async t => {
  const { path, build, zip } = await fixture(t)
  await mkdir(path('dist/目录'))
  await writeFile(path('dist/目录/index.html'), '测试')
  const result = await packBundle(build, zip, 'demo')
  const bytes = await readFile(zip)
  assert.deepEqual(result, { count: 2, entry: 'demo/index.html', bytes: bytes.length })
  assert.deepEqual(await inspectBundle(zip, 'demo'), result)
  await packBundle(build, path('second.zip'), 'demo')
  assert.deepEqual(await readFile(path('second.zip')), bytes)
  await assert.rejects(packBundle(build, zip, 'demo'), { code: 'EEXIST' })
  await assert.rejects(packBundle(build, path('dist/wrong.zip'), 'demo'), /之外/)
  await assert.rejects(inspectBundle(zip, 'other'), /内包/)
  await extractKit(zip, path('fresh'))
  assert.equal(await readFile(path('fresh/demo/目录/index.html'), 'utf8'), '测试')
  await assert.rejects(extractKit(zip, path('fresh')), { code: 'EEXIST' })
})

test('拒绝非静态发布目录、敏感文件和无效入口', async t => {
  const { path, build, zip } = await fixture(t)
  for (const slug of ['../demo', '/root', 'CON', 'lpt2']) {
    await assert.rejects(packBundle(build, zip, slug), /标识|不安全/)
  }
  for (const file of ['.env.local', 'token.pem', 'credentials.json', 'cookies.json', 'install.cmd']) {
    const target = path('dist/' + file)
    await writeFile(target, 'x')
    await assert.rejects(packBundle(build, zip, 'demo'), /不安全|凭证/)
    await rm(target)
  }
  await writeFile(path('dist/index.html'), '  ')
  await assert.rejects(packBundle(build, zip, 'demo'), /入口/)
  await rm(path('dist/index.html'))
  await writeFile(path('dist/other.html'), 'test')
  await assert.rejects(packBundle(build, zip, 'demo'), /入口/)
})

test('拒绝目录链接', async t => {
  const { path, build, zip } = await fixture(t)
  await mkdir(path('private'))
  await symlink(path('private'), path('dist/dir-link'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(packBundle(build, zip, 'demo'), /链接/)
})

test('拒绝不安全路径、损坏的 ZIP 数据和大小写冲突，不留下临时文件', async t => {
  const { path, build, zip } = await fixture(t)
  await writeFile(path('dist/aaaaa.html'), 'abc')
  await packBundle(build, zip, 'demo')
  const bytes = await readFile(zip), bad = path('bad.zip')
  const central = bytes.readUInt32LE(bytes.length - 6)
  for (const change of [
    b => b.writeUInt16LE(1, central + 8),
    b => b.writeUInt16LE(12, central + 10),
    b => b.writeUInt32LE(0xa0000000, central + 38),
    b => b.writeUInt32LE(0x400, central + 38),
    b => b.writeUInt32LE(0x70000000, central + 24),
    b => b.write('DEMO', 30),
    b => { b[14] ^= 1; b[central + 16] ^= 1 },
    b => b.fill(0, bytes.length - 22),
    ...['../x/aaaaa.html', 'demo/INDEX.html', 'demo/index.html', 'demo/COM1x:html', 'demo/LPT1..html'].map(newName =>
      b => { b.write(newName, 30); b.write(newName, central + 46) })
  ]) {
    const modified = Buffer.from(bytes)
    change(modified)
    await writeFile(bad, modified)
    await assert.rejects(inspectBundle(bad, 'demo'), /ZIP|目录|链接|不安全|校验|冲突|重复|限制/)
    await assert.rejects(extractKit(bad, path('fresh')))
    await assert.rejects(readFile(path('fresh/demo/aaaaa.html')), { code: 'ENOENT' })
  }
})

test('截图包至少三张、单层，内容与后缀相符，不能充当游戏包', async t => {
  const { path, zip } = await fixture(t)
  const images = path('shots')
  await mkdir(images)
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64')
  for (const n of [1, 2]) await writeFile(join(images, n + '.png'), png)
  await assert.rejects(packScreenshots(images, zip), /至少/)
  await writeFile(path('shots/3.jpg'), png)
  await assert.rejects(packScreenshots(images, zip), /不匹配/)
  await rm(path('shots/3.jpg'))
  await writeFile(path('shots/3.png'), png)
  assert.equal(await packScreenshots(images, zip), 3)
  assert.equal(await inspectScreenshots(zip), 3)
  await assert.rejects(inspectBundle(zip, 'demo'), /内包/)
  await writeFile(path('shots/hidden.txt'), 'x')
  await assert.rejects(packScreenshots(images, path('not-images.zip')), /截图/)
})
