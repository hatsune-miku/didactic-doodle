import fs from 'node:fs'
import { pipeline } from 'node:stream/promises'

import { supportsFrames, videoFrames } from './frames.mjs'
import { createMediaCache, imageMime } from './media-cache.mjs'
import { extractMessageAttachments, isVideoAttachment } from './parser.mjs'

const TEXT_LIMIT = 2 * 1024 ** 2
const IMAGE_LIMIT = 8 * 1024 ** 2
const errors = {
  invalid_parameter: [400, '参数超出范围或格式不正确'],
  message_not_found: [404, '找不到消息'],
  attachment_not_found: [404, '找不到指定序号的附件'],
  expired: [410, '消息已撤回，或附件已过期、被删除'],
  too_large: [413, '附件超过 maxBytes 限制'],
  no_variant: [415, '该附件没有请求的版本'],
  cannot_decode: [422, '视频解码或抽帧失败，请检查视频和本机 FFmpeg'],
  client_failed: [502, '飞书客户端读取附件失败'],
  client_unavailable: [503, '飞书客户端未连接或桥接版本过旧'],
  timeout: [504, '读取附件或抽帧超时'],
}

class MediaError extends Error {
  constructor(code, message) {
    super(message || errors[code][1])
    this.code = code
    this.status = errors[code][0]
  }
}

function integer(value, fallback, min, max = Number.MAX_SAFE_INTEGER) {
  if (value == null) return fallback
  const n = Number(value)
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(n) || n < min || n > max)
    throw new MediaError('invalid_parameter')
  return n
}

function matchesEtag(header, etag) {
  return String(header || '')
    .split(',')
    .some((tag) => ['*', etag, etag.slice(1, -1)].includes(tag.trim().replace(/^W\//, '')))
}

function isText({ mime, name }) {
  return (
    mime?.startsWith('text/') ||
    /^application\/(json|xml|yaml|javascript|x-yaml)$/.test(mime) ||
    /\.(txt|md|log|csv|tsv|jsonl?|xml|ya?ml|ini|toml|srt|[jt]s|py|css|html|sql)$/i.test(name)
  )
}

function createPool(limit) {
  const waiting = new Set()
  let running = 0
  return async function run(deadline, action) {
    if (running >= limit) {
      await new Promise((resolve, reject) => {
        const resume = () => {
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(
          () => {
            waiting.delete(resume)
            reject(new MediaError('timeout'))
          },
          Math.max(0, deadline - Date.now())
        )
        waiting.add(resume)
      })
    } else running++
    try {
      if (Date.now() >= deadline) throw new MediaError('timeout')
      return await action()
    } finally {
      const next = waiting.values().next().value
      if (next) {
        waiting.delete(next)
        next()
      } else running--
    }
  }
}

export function createMedia({ db, executeBridgeAction, sendJson, cacheBytes }) {
  const cache = createMediaCache(db.dbPath, cacheBytes)
  const avatars = new Map()
  const fetchResource = createPool(6)
  const decode = createPool(2)

  // 限制并发，避免首次加载整个会话列表挤占采集桥接。
  async function bridge(type, params, deadline) {
    try {
      return await fetchResource(deadline, () => executeBridgeAction(type, params, Math.max(1, deadline - Date.now())))
    } catch (err) {
      if (err instanceof MediaError) throw err
      if ([426, 503].includes(err.status)) throw new MediaError('client_unavailable')
      if (err.status === 504 || err.taskResult?.code === 'timeout') throw new MediaError('timeout')
      if (err.taskResult?.code === 'expired') throw new MediaError('expired')
      const sdkCode = /^\[(-?\d{1,9})\]/.exec(err.message)?.[1]
      // 100015 是 Gone：消息或文件在飞书那边已经不在了，FMS 可能没有收到撤回。
      if (sdkCode === '100015') throw new MediaError('expired')
      throw new MediaError('client_failed', sdkCode ? `飞书客户端下载失败（SDK ${sdkCode}）` : undefined)
    }
  }

  async function avatar(req, res, entity, id, size, headers) {
    const row = db.getAvatar(entity, id)
    if (!row) return sendJson(res, 404, { error: entity === 'chats' ? '未知会话' : '未知联系人' }, headers)
    if (!row.key || !/^[\x21\x23-\x7e]+$/.test(row.key)) return sendJson(res, 404, { error: '未记录头像' }, headers)
    const etag = `"${row.key}"`
    const responseHeaders = { ...headers, ETag: etag, 'Cache-Control': 'private, no-cache' }
    if (matchesEtag(req.headers['if-none-match'], etag)) {
      res.writeHead(304, responseHeaders)
      return res.end()
    }
    const key = JSON.stringify([row.entityId, row.key, size])
    if (!avatars.has(key)) {
      avatars.set(
        key,
        bridge('avatars', { ...row, size }, Date.now() + 30000).finally(() => avatars.delete(key))
      )
    }
    try {
      const result = await avatars.get(key)
      const bytes = Buffer.from(result.base64 || '', 'base64')
      const mime = imageMime(bytes)
      if (bytes.length > 512 * 1024 || !['image/png', 'image/jpeg', 'image/webp'].includes(mime))
        throw new Error('Invalid avatar')
      res.writeHead(200, { ...responseHeaders, 'Content-Type': mime, 'Content-Length': bytes.length })
      res.end(bytes)
    } catch {
      sendJson(res, 404, { error: '飞书客户端无法读取该头像' }, headers)
    }
  }

  function lookup(messageId, index, variant, filesOnly = false) {
    const message = db.getMessageById(messageId, true)
    if (!message) throw new MediaError('message_not_found')
    if (message.isRecalled) throw new MediaError('expired')
    const raw = JSON.parse(message.rawJson || 'null')
    if (raw?.isRecalled || raw?.isDeleted || raw?.isDestroyed) throw new MediaError('expired')
    const attachment = extractMessageAttachments(raw)[index]
    if (!attachment || (filesOnly && attachment.metadata.kind !== 'file')) throw new MediaError('attachment_not_found')
    if (attachment.expired) throw new MediaError('expired')
    if (variant === 'frames' && !isVideoAttachment(attachment.metadata)) throw new MediaError('no_variant')
    const part = variant === 'frames' ? 'original' : variant
    if (!['cover', 'preview', 'original'].includes(part)) throw new MediaError('no_variant')
    const resource = attachment.variants[part]
    if (!resource?.key) throw new MediaError(part === 'original' ? 'expired' : 'no_variant')
    const { metadata } = attachment
    const image = part !== 'original' || ['image', 'sticker'].includes(metadata.kind)
    const params = {
      messageId: message.messageId,
      chatId: message.chatId,
      kind: metadata.kind,
      resource,
      variant: part,
    }
    return { params, metadata, image, size: part === 'original' ? metadata.size : null }
  }

  async function read(item, maxBytes, head, consume) {
    const { params, metadata, image, size } = item
    if (size !== null && size > maxBytes) throw new MediaError('too_large')
    const deadline = Date.now() + (image ? 30000 : 120000)
    const key = [params.messageId, metadata.index, params.variant, params.resource.key]
    async function download(outputPath) {
      const sdkFile = !image && ['file', 'video'].includes(metadata.kind)
      await bridge('fetch_attachment', { ...params, outputPath, expectedSize: sdkFile ? size : null }, deadline)
      if (sdkFile && size !== null && fs.statSync(outputPath).size !== size) throw new MediaError('client_failed')
    }
    const metadataOnly = head && size != null
    return cache.read(
      key,
      metadataOnly ? null : download,
      async (entry, hit) => {
        if (entry && entry.size > maxBytes) throw new MediaError('too_large')
        if (entry && image && !entry.mime) throw new MediaError('client_failed')
        if (entry && !hit) {
          // 下载期间可能收到撤回或编辑，不能把旧字节交给调用方。
          const latest = lookup(params.messageId, metadata.index, params.variant)
          if (latest.params.resource.key !== params.resource.key) throw new MediaError('expired')
        }
        return consume(entry, hit, deadline)
      },
      image
    )
  }

  async function frames(item, options) {
    const count = integer(options.count, 6, 1, 12)
    const edge = integer(options.maxEdge, 1280, 320, 1920)
    const range = { fromMs: integer(options.fromMs, undefined, 0), toMs: integer(options.toMs, undefined, 0) }
    if (range.toMs < (range.fromMs ?? 0)) throw new MediaError('invalid_parameter')
    if (!supportsFrames()) throw new MediaError('cannot_decode')
    return read(item, Infinity, false, async (entry, hit, deadline) => {
      try {
        return await decode(deadline, () => videoFrames(entry.file, count, edge, deadline, range))
      } catch (err) {
        if (err instanceof RangeError) throw new MediaError('invalid_parameter', 'fromMs 超出了视频的时长')
        throw new MediaError(err.killed || Date.now() >= deadline ? 'timeout' : 'cannot_decode')
      }
    })
  }

  async function serve(req, res, item, maxBytes, headers) {
    const { metadata, image } = item
    const head = req.method === 'HEAD'
    await read(item, maxBytes, head, async (entry, hit) => {
      const name = item.params.variant === 'original' && metadata.name
      const contentType = (image && entry?.mime) || metadata.mime || 'application/octet-stream'
      const disposition = name
        ? "attachment; filename*=UTF-8''" +
          encodeURIComponent(name.toWellFormed()).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16))
        : 'attachment'
      res.writeHead(200, {
        ...headers,
        'Content-Type': contentType,
        'Content-Length': entry?.size ?? item.size,
        'Content-Disposition': disposition,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-FMS-Attachment-Kind': metadata.kind,
        'X-FMS-Cache': hit ? 'hit' : 'miss',
      })
      if (head) return res.end()
      await pipeline(fs.createReadStream(entry.file), res)
    })
  }

  async function handle(req, res, url, headers) {
    if (!['GET', 'HEAD'].includes(req.method)) return false
    const icon = /^\/api\/(chats|chatters)\/([^/]+)\/avatar$/.exec(url.pathname)
    const attachment = /^\/api\/messages\/([^/]+)\/(attachments|files)\/([^/]+)(\/frames)?$/.exec(url.pathname)
    const sticker = /^\/api\/stickers\/([A-Za-z0-9_-]{8,100})$/.exec(url.pathname)
    if (!icon && !attachment && !sticker) return false
    const options = Object.fromEntries(url.searchParams)
    try {
      if (icon) {
        await avatar(req, res, icon[1], decodeURIComponent(icon[2]), integer(options.size, 96, 1, 4096), headers)
      } else {
        const legacy = attachment?.[2] === 'files'
        const messageId = sticker ? db.findStickerMessage(sticker[1]) : decodeURIComponent(attachment[1])
        if (!messageId) throw new MediaError('attachment_not_found', '找不到表情包')
        if (attachment && !/^\d+$/.test(attachment[3])) throw new MediaError('attachment_not_found')
        const index = sticker ? 0 : Number(attachment[3])
        const wantFrames = Boolean(attachment?.[4])
        const variant = wantFrames ? 'frames' : (options.variant ?? 'original')
        if (variant === 'frames' && !wantFrames) throw new MediaError('no_variant')
        const item = lookup(messageId, index, variant, legacy)
        if (wantFrames) {
          const result = await frames(item, options)
          sendJson(res, 200, result, headers)
        } else {
          const limit = integer(options.maxBytes, Infinity, 0)
          await serve(req, res, item, legacy ? Math.min(limit, TEXT_LIMIT) : limit, headers)
        }
      }
    } catch (err) {
      if (res.headersSent) res.destroy()
      else {
        const error =
          err instanceof MediaError
            ? err
            : new MediaError(err instanceof URIError ? 'invalid_parameter' : 'client_failed')
        sendJson(res, error.status, { code: error.code, error: error.message }, headers)
      }
    }
    return true
  }

  async function mcp(args) {
    const index = integer(args.index, 0, 0)
    const item = lookup(args.messageId, index, args.variant || 'original')
    const { metadata } = item
    const content = [{ type: 'text', text: JSON.stringify(metadata) }]
    if (isVideoAttachment(metadata) && !item.image) {
      const result = await frames(item, args)
      for (const frame of result.frames) {
        content.push(
          { type: 'text', text: `${frame.atMs} ms` },
          { type: 'image', mimeType: frame.mime, data: frame.dataBase64 }
        )
      }
    } else if (item.image) {
      await read(item, IMAGE_LIMIT, false, async (entry) => {
        content.push({
          type: 'image',
          mimeType: entry.mime,
          data: (await fs.promises.readFile(entry.file)).toString('base64'),
        })
      })
    } else if (metadata.kind === 'file' && isText(metadata)) {
      await read(item, TEXT_LIMIT, false, async (entry) => {
        const bytes = await fs.promises.readFile(entry.file)
        if (bytes.includes(0)) return
        const text = bytes.toString('utf8')
        const offset = integer(args.offset, 0, 0)
        const chunk = text.slice(offset, offset + 16000)
        content.push({
          type: 'text',
          text: JSON.stringify({
            offset,
            text: chunk,
            nextOffset: offset + chunk.length < text.length ? offset + chunk.length : null,
          }),
        })
      })
    }
    return content
  }

  return {
    handle,
    mcp,
    close: cache.close,
    features: supportsFrames() ? ['attachments', 'attachment_frames', 'attachment_frames_range'] : ['attachments'],
  }
}
