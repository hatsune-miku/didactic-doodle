import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function imageMime(bytes) {
  if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png'
  if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg'
  if (/^GIF8[79]a/.test(bytes.toString('ascii', 0, 6))) return 'image/gif'
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  if (bytes.toString('ascii', 4, 12) === 'ftypavif') return 'image/avif'
  if (bytes.toString('ascii', 0, 2) === 'BM') return 'image/bmp'
  if (['ftypheic', 'ftypheix'].includes(bytes.toString('ascii', 4, 12))) return 'image/heic'
  return null
}

function inspect(file) {
  const stat = fs.lstatSync(file)
  if (!stat.isFile()) throw new Error('Unexpected cache entry')
  const header = Buffer.alloc(16)
  const fd = fs.openSync(file, 'r')
  try {
    fs.readSync(fd, header)
  } finally {
    fs.closeSync(fd)
  }
  return { file, size: stat.size, mime: imageMime(header), lastUse: stat.mtimeMs, readers: 0 }
}

// 每个资源只下载一次。响应流和抽帧期间固定缓存项，最后一位读者离开后再执行淘汰。
export function createMediaCache(dbPath, limit = 2 * 1024 ** 3) {
  const temporary = dbPath === ':memory:'
  let directory
  const entries = new Map()
  const downloads = new Map()
  let total = 0

  function evict(target) {
    if (total <= target) return
    for (const [id, entry] of [...entries].sort((a, b) => a[1].lastUse - b[1].lastUse)) {
      if (total <= target) break
      if (entry.readers || downloads.has(id)) continue
      fs.rmSync(entry.file, { force: true })
      entries.delete(id)
      total -= entry.size
    }
  }

  function init() {
    if (directory) return
    directory = temporary
      ? fs.mkdtempSync(path.join(os.tmpdir(), 'fms-'))
      : path.join(path.dirname(dbPath), 'media-cache')
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    for (const name of fs.readdirSync(directory)) {
      const file = path.join(directory, name)
      if (/^[a-f0-9-]{36}\.part$/.test(name)) {
        if (Date.now() - fs.lstatSync(file).mtimeMs > 300000) fs.rmSync(file, { force: true })
      } else if (/^[a-f0-9]{64}$/.test(name)) {
        const entry = inspect(file)
        total += entry.size
        entries.set(name, entry)
      }
    }
    evict(limit)
  }

  async function store(id, download, image) {
    const outputPath = path.join(directory, randomUUID() + '.part')
    try {
      await download(outputPath)
      const entry = inspect(outputPath)
      if (image && !entry.mime) throw new Error('Invalid image data')
      entry.file = path.join(directory, id)
      fs.renameSync(outputPath, entry.file)
      entries.set(id, entry)
      total += entry.size
      return entry
    } finally {
      fs.rmSync(outputPath, { force: true })
      downloads.delete(id)
    }
  }

  async function read(key, download, consume, image = false) {
    init()
    const id = createHash('sha256').update(JSON.stringify(key)).digest('hex')
    let entry = entries.get(id)
    if (entry && !fs.existsSync(entry.file)) {
      entries.delete(id)
      total -= entry.size
      entry = null
    }
    const hit = Boolean(entry)
    if (!entry) {
      if (!download) return consume(null, false)
      if (!downloads.has(id)) downloads.set(id, store(id, download, image))
      entry = await downloads.get(id)
    }
    entry.readers++
    try {
      entry.lastUse = Date.now()
      const now = new Date(entry.lastUse)
      fs.utimesSync(entry.file, now, now)
      return await consume(entry, hit)
    } finally {
      entry.readers--
      evict(limit)
    }
  }

  function close() {
    if (temporary && directory) {
      for (const { file } of entries.values()) fs.rmSync(file, { force: true })
      fs.rmdirSync(directory)
    }
  }
  return { read, close }
}
