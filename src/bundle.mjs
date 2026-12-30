// Portable ZIP32 reader/writer for local H5 builds. No shell, external tools,
// code execution, symlink following inside builds or recursive extraction.
import { lstat, mkdir, open, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { inspectImage } from './media.mjs'
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib'

const MiB = 1024 ** 2
const game = { archive: 64 * MiB, expanded: 256 * MiB }
const kit = { archive: 512 * MiB, expanded: 768 * MiB }
const maxEntries = 5000
const LOCAL = 0x04034b50, CENTRAL = 0x02014b50, DESCRIPTOR = 0x08074b50, END = 0x06054b50

function check(ok, message = 'ZIP 结构不完整或文件头不一致') {
  if (!ok) throw new Error(message)
}

function validSlug(slug) {
  check(typeof slug === 'string' && /^[a-z0-9][a-z0-9_-]{0,79}$/i.test(slug), '游戏标识仅支持英文字母、数字、短横线与下划线')
}

const device = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i
const sensitive = /^(?:node_modules|__macosx|credentials\.json|secrets?\.json|cookies?\.json|storage[-_]?state\.json|id_rsa|id_ecdsa|id_dsa|id_ed25519|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|tsconfig\.json)$|\.(?:pem|pfx|p12|key|jks|keystore|env|sqlite|lnk|exe|cmd|ps1|bat|msi|vbs|scr|com|dll)$/i

// Record implicit directories too. For example, A/b and a/C share a directory
// on Windows but resolve differently on a case-sensitive server.
function inventory(limits) {
  const known = new Map(), listed = new Set()
  let expanded = 0
  return (name, directory, size) => {
    check(listed.size < maxEntries, 'ZIP 最多支持 5000 项')
    expanded += size
    check(expanded <= limits.expanded, `展开大小超出本地限制 ${limits.expanded / MiB} MiB`)
    const parts = name.split('/')
    check(name.length <= 650 && parts.length <= 30, '文件路径过长或层级过深')
    let prefix = ''
    for (const part of parts) {
      check(part && part.length <= 140 && !/^[. ]|[. ]$|[\x00-\x1f\x7f<>:"\\|?*]/.test(part)
        && !device.test(part), `不安全或不兼容 Windows 的路径（含隐藏项）: ${name}`)
      check(!sensitive.test(part), `包含凭证、工程文件或可执行文件，请只提供发布素材: ${name}`)
      prefix += (prefix ? '/' : '') + part
      const key = prefix.normalize('NFC').toUpperCase()
      const kind = (prefix !== name || directory) ? 'dir' : 'file'
      const prev = known.get(key)
      check(!prev || (prev.prefix === prefix && prev.kind === kind), `文件名大小写或路径冲突: ${name}`)
      known.set(key, { prefix, kind })
    }
    check(!listed.has(name), `ZIP 文件名重复: ${name}`)
    listed.add(name)
  }
}

function validateExtra(extra) {
  for (let i = 0; i < extra.length;) {
    check(i + 4 <= extra.length)
    const id = extra.readUInt16LE(i), size = extra.readUInt16LE(i + 2)
    check(id !== 1 && id !== 0x7075 && id !== 0x9901, '不支持 ZIP64、替代路径或加密扩展')
    i += 4 + size
    check(i <= extra.length)
  }
}

function parseZip(buf, limits) {
  const u16 = i => buf.readUInt16LE(i), u32 = i => buf.readUInt32LE(i)
  let end = buf.length - 22
  const min = Math.max(0, end - 65535)
  while (end >= min && !(u32(end) === END && end + 22 + u16(end + 20) === buf.length)) end--
  check(end >= min, '未找到有效的 ZIP 目录')
  const count = u16(end + 10), start = u32(end + 16)
  check(u32(end + 4) === 0 && u16(end + 8) === count && count && count <= maxEntries
    && start + u32(end + 12) === end, 'ZIP 为空、分卷、超限或目录损坏')

  const entries = [], add = inventory(limits)
  let p = start
  for (let i = 0; i < count; i++) {
    check(p + 46 <= end && u32(p) === CENTRAL && u16(p + 34) === 0)
    const flags = u16(p + 8), method = u16(p + 10), crc = u32(p + 16)
    const packed = u32(p + 20), size = u32(p + 24)
    const n = u16(p + 28), extra = u16(p + 30), comment = u16(p + 32)
    const attrs = u32(p + 38), offset = u32(p + 42)
    check((method === 0 || method === 8) && !(flags & ~(method ? 0x80e : 0x808)), '只接受未加密的普通或 Deflate ZIP')
    check(n && n <= 2600 && p + 46 + n + extra + comment <= end)
    const raw = buf.subarray(p + 46, p + 46 + n)
    const text = raw.toString('utf8')
    check(raw.equals(Buffer.from(text)) && ((flags & 0x800) || raw.every(b => b < 128)), '请用 UTF-8 文件名重新打包')
    const directory = text.endsWith('/'), name = directory ? text.slice(0, -1) : text
    const type = attrs >>> 28
    check(!(attrs & 0x400) && (!type || type === (directory ? 4 : 8))
      && (directory ? size === 0 : !(attrs & 16)), '压缩包中含链接或异常文件类型')
    add(name, directory, size)
    validateExtra(buf.subarray(p + 46 + n, p + 46 + n + extra))

    check(offset + 30 <= start && u32(offset) === LOCAL && u16(offset + 6) === flags
      && u16(offset + 8) === method && u16(offset + 26) === n)
    const nameEnd = offset + 30 + n, data = nameEnd + u16(offset + 28)
    let next = data + packed
    check(next <= start && buf.subarray(offset + 30, nameEnd).equals(raw))
    validateExtra(buf.subarray(nameEnd, data))
    const sizesMatch = at => u32(at) === crc && u32(at + 4) === packed && u32(at + 8) === size
    if (flags & 8) {
      check(sizesMatch(offset + 14) || buf.subarray(offset + 14, offset + 26).every(b => b === 0))
      if (next + 16 <= start && u32(next) === DESCRIPTOR && sizesMatch(next + 4)) next += 4
      check(next + 12 <= start && sizesMatch(next))
      next += 12
    } else check(sizesMatch(offset + 14))
    entries.push({ name, directory, method, crc, size, offset, next, input: buf.subarray(data, data + packed) })
    p += 46 + n + extra + comment
  }
  check(p === end)
  let expected = 0
  for (const record of entries.sort((a, b) => a.offset - b.offset)) {
    check(record.offset === expected, 'ZIP 中含重叠、隐藏或缺失的记录')
    expected = record.next
  }
  check(expected === start)
  return entries
}

function unpack({ input, method, size, crc, name }) {
  let out = input
  if (method === 8) {
    let decoded
    try {
      decoded = inflateRawSync(input, { maxOutputLength: Math.max(1, size), info: true })
    } catch { throw new Error(`ZIP 解压失败或长度超限: ${name}`) }
    check(decoded.engine.bytesWritten === input.length, '压缩流包含多余字节')
    out = decoded.buffer
  }
  check(out.length === size && crc32(out) === crc, `ZIP 长度或 CRC 校验失败: ${name}`)
  return out
}

async function readZip(file, limits) {
  const stat = await lstat(file)
  check(stat.isFile() && stat.size <= limits.archive, `请选择不超过 ${limits.archive / MiB} MiB 的普通 ZIP 文件`)
  const data = await readFile(file)
  check(data.length === stat.size, '读取期间文件发生变化')
  return { entries: parseZip(data, limits), bytes: data.length }
}

function inspect(entries, bytes, slug) {
  const entry = slug + '/index.html'
  let count = 0, found = false
  for (const record of entries) {
    const { name, directory } = record
    check((directory && name === slug) || name.startsWith(slug + '/'),
      `请选择游戏内包，所有内容必须放在 ${slug}/ 中，不能上传外层素材包`)
    const content = unpack(record)
    if (!directory) count++
    if (name === entry && !directory && content.toString('utf8').trim()) found = true
  }
  check(found, `缺少非空的游戏入口 ${entry}`)
  return { entry, count, bytes }
}

export async function inspectBundle(filePath, slug) {
  validSlug(slug)
  const { entries, bytes } = await readZip(filePath, game)
  return inspect(entries, bytes, slug)
}

export async function extractKit(filePath, destDir) {
  const { entries, bytes } = await readZip(filePath, kit)
  check(entries.some(e => !e.directory), '素材包中没有文件')
  // Never operate on an existing destination, even if it appears empty.
  await mkdir(destDir, { mode: 0o700 })
  let count = 0
  try {
    for (const record of entries) {
      const data = unpack(record)
      if (record.directory) continue
      const target = path.join(destDir, ...record.name.split('/'))
      await mkdir(path.dirname(target), { recursive: true })
      await writeFile(target, data, { flag: 'wx', mode: 0o600 })
      count++
    }
    return { count, bytes }
  } catch (err) {
    await rm(destDir, { recursive: true, force: true })
    throw err
  }
}

// Fixed DOS timestamp, UTF-8 names and stable order make repeat builds identical.
function encodeFile(name, data, offset) {
  const raw = Buffer.from(name), packed = deflateRawSync(data, { level: 9 })
  const header = Buffer.alloc(30), central = Buffer.alloc(46)
  header.writeUInt32LE(LOCAL)
  header.writeUInt16LE(20, 4)
  header.writeUInt16LE(0x800, 6)
  header.writeUInt16LE(8, 8)
  header.writeUInt16LE(0x2821, 12) // 2000-01-01
  header.writeUInt32LE(crc32(data), 14)
  header.writeUInt32LE(packed.length, 18)
  header.writeUInt32LE(data.length, 22)
  header.writeUInt16LE(raw.length, 26)
  central.writeUInt32LE(CENTRAL)
  central.writeUInt16LE(0x0314, 4)
  header.copy(central, 6, 4)
  central.writeUInt32LE(0o100644 * 65536, 38)
  central.writeUInt32LE(offset, 42)
  return { header, central, packed, raw }
}

export async function packBundle(sourceDir, outputFile, slug) {
  validSlug(slug)
  return packDirectory(sourceDir, outputFile, slug, inspect)
}

function checkScreenshots(entries) {
  check(entries.length >= 3, '截图 ZIP 至少需要 3 张图片')
  for (const record of entries) {
    const name = record.name
    check(!record.directory && !name.includes('/') && /\.(?:jpe?g|png)$/i.test(name),
      '截图 ZIP 只能包含根目录下的 JPG 或 PNG 图片')
    const data = unpack(record)
    check(inspectImage(data).ext === (/\.png$/i.test(name) ? '.png' : '.jpg'),
      `截图内容与文件名不匹配: ${name}`)
  }
  return entries.length
}

export async function packScreenshots(sourceDir, outputFile) {
  return packDirectory(sourceDir, outputFile, '', checkScreenshots)
}

export async function inspectScreenshots(filePath) {
  return checkScreenshots((await readZip(filePath, game)).entries)
}

async function packDirectory(sourceDir, outputFile, slug, validate) {
  check((await lstat(sourceDir)).isDirectory(), '请选择普通目录，不能使用链接')
  const rel = path.relative(path.resolve(sourceDir), path.resolve(outputFile))
  check(rel.startsWith('..' + path.sep) || path.isAbsolute(rel), '输出 ZIP 必须放在输入目录之外')
  const add = inventory(game), blocks = [], directory = []
  let offset = 0, count = 0
  async function walk(folder, prefix) {
    for (const part of (await readdir(folder)).sort()) {
      const file = path.join(folder, part), name = prefix ? prefix + '/' + part : part
      const st = await lstat(file)
      check(st.isFile() || st.isDirectory(), `不支持链接或特殊文件: ${name}`)
      add(name, st.isDirectory(), st.isFile() ? st.size : 0)
      if (st.isDirectory()) {
        await walk(file, name)
        continue
      }
      const content = await readFile(file)
      check(st.size === content.length, `读取期间文件发生变化: ${name}`)
      const { header, central, packed, raw } = encodeFile(name, content, offset)
      blocks.push(header, raw, packed)
      directory.push(central, raw)
      offset += header.length + raw.length + packed.length
      count++
      check(offset <= game.archive, 'ZIP 超过本地 64 MiB 限制')
    }
  }
  await walk(sourceDir, slug)
  check(count, '输入目录为空')
  const end = Buffer.alloc(22)
  end.writeUInt32LE(END)
  end.writeUInt16LE(count, 8)
  end.writeUInt16LE(count, 10)
  end.writeUInt32LE(directory.reduce((n, buf) => n + buf.length, 0), 12)
  end.writeUInt32LE(offset, 16)
  const result = Buffer.concat([...blocks, ...directory, end])
  check(result.length <= game.archive, 'ZIP 超过本地 64 MiB 限制')
  const report = validate(parseZip(result, game), result.length, slug)
  await mkdir(path.dirname(outputFile), { recursive: true })
  const handle = await open(outputFile, 'wx', 0o600)
  try {
    await handle.writeFile(result)
  } catch (err) {
    await handle.close()
    await rm(outputFile, { force: true })
    throw err
  }
  await handle.close()
  return report
}
