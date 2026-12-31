import { normalizeReactions } from './reactions.mjs'

const MSG_TYPE_MAP = {
  2: 'POST',
  3: 'FILE',
  4: 'TEXT',
  5: 'IMAGE',
  6: 'SYSTEM',
  7: 'AUDIO',
  8: 'EMAIL',
  9: 'SHARE_GROUP_CHAT',
  10: 'STICKER',
  11: 'MERGE_FORWARD',
  12: 'CALENDAR',
  13: 'CARD',
  14: 'CARD',
  15: 'MEDIA',
  16: 'SHARE_CALENDAR_EVENT',
  17: 'GENERAL_CALENDAR',
  18: 'VIDEO_CHAT',
  19: 'LOCATION',
  22: 'SHARE_USER_CARD',
  23: 'TODO',
  24: 'FOLDER',
  25: 'HONGBAO',
}

export const PARSER_VERSION = 6

const BLOCK_ELEMENT_TAGS = new Set([
  3,
  4,
  7,
  8,
  9,
  11,
  12,
  13,
  14,
  15,
  16,
  17,
  22,
  'P',
  'PARAGRAPH',
  'FIGURE',
  'DOCS',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'UL',
  'OL',
  'LI',
  'QUOTE',
  'BLOCKQUOTE',
  'CODE_BLOCK',
  'CODEBLOCK',
])

const BLOCK_PROP_KEYS = new Set([
  'paragraph',
  'figure',
  'docs',
  'quote',
  'blockquote',
  'codeBlock',
  'ul',
  'ol',
  'li',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
])

export function normalizeTimestampMs(raw) {
  if (raw === null || raw === undefined || raw === '') {
    return Date.now()
  }
  const num = Number(raw)
  if (!Number.isFinite(num) || num <= 0) {
    return Date.now()
  }
  // 10 位为秒级时间戳，转为毫秒
  return num < 1e12 ? Math.trunc(num * 1000) : Math.trunc(num)
}

export function normalizeMsgType(raw) {
  if (typeof raw === 'string' && raw.trim()) {
    const num = Number(raw)
    if (Number.isFinite(num) && MSG_TYPE_MAP[num]) {
      return MSG_TYPE_MAP[num]
    }
    return raw.toUpperCase()
  }
  if (typeof raw === 'number' && MSG_TYPE_MAP[raw]) {
    return MSG_TYPE_MAP[raw]
  }
  return raw !== undefined && raw !== null ? String(raw) : 'UNKNOWN'
}

function isBlockElement(el) {
  if (!el || typeof el !== 'object') {
    return false
  }
  const tag = typeof el.tag === 'string' ? el.tag.toUpperCase() : el.tag
  if (BLOCK_ELEMENT_TAGS.has(tag)) {
    return true
  }
  if (el.property && typeof el.property === 'object') {
    for (const key of Object.keys(el.property)) {
      if (BLOCK_PROP_KEYS.has(key)) {
        return true
      }
    }
  }
  return false
}

function joinRenderedItems(items) {
  let out = ''
  let prevWasBlock = false
  for (const item of items) {
    if (!item || !item.text) {
      continue
    }
    if (out.length > 0 && (item.isBlock || prevWasBlock)) {
      if (!out.endsWith('\n') && !item.text.startsWith('\n')) {
        out += '\n'
      }
    }
    out += item.text
    prevWasBlock = item.isBlock
  }
  return out
}

function formatAtText(rawName) {
  const name = String(rawName || '').trim()
  if (!name) {
    return ''
  }
  return name.startsWith('@') ? name : `@${name}`
}

function renderRichTextLeaf(el) {
  const prop = el.property && typeof el.property === 'object' ? el.property : {}
  const tagUpper = typeof el.tag === 'string' ? el.tag.toUpperCase() : ''

  // 1. 飞书 PC Protobuf-JSON 嵌套结构: property.<type>
  if (prop.text && typeof prop.text === 'object') {
    if (typeof prop.text.content === 'string') {
      return prop.text.content
    }
    if (typeof prop.text.text === 'string') {
      return prop.text.text
    }
  }
  if (prop.at && typeof prop.at === 'object') {
    return formatAtText(prop.at.content || prop.at.name || prop.at.userId)
  }
  if (prop.atUserGroup && typeof prop.atUserGroup === 'object') {
    return formatAtText(prop.atUserGroup.content || prop.atUserGroup.name)
  }
  if (prop.mention && typeof prop.mention === 'object') {
    const content = prop.mention.content || prop.mention.name || ''
    return content ? String(content) : ''
  }
  if (prop.a && typeof prop.a === 'object') {
    return String(prop.a.content || prop.a.text || prop.a.href || '')
  }
  if (prop.anchor && typeof prop.anchor === 'object') {
    return String(prop.anchor.content || prop.anchor.text || prop.anchor.href || '')
  }
  if (prop.image && typeof prop.image === 'object') {
    const alt = typeof prop.image.alt === 'string' ? prop.image.alt.trim() : ''
    return alt ? `[图片: ${alt}]` : '[图片]'
  }
  if (prop.img && typeof prop.img === 'object') {
    const alt = typeof prop.img.alt === 'string' ? prop.img.alt.trim() : ''
    return alt ? `[图片: ${alt}]` : '[图片]'
  }
  if (prop.media && typeof prop.media === 'object') {
    const name = typeof prop.media.name === 'string' ? prop.media.name.trim() : ''
    const isVideo = typeof prop.media.mime === 'string' && prop.media.mime.startsWith('video/')
    const label = isVideo ? '视频' : '媒体'
    return name ? `[${label}: ${name}]` : `[${label}]`
  }
  if (prop.emotion && typeof prop.emotion === 'object') {
    const key = typeof prop.emotion.key === 'string' ? prop.emotion.key.trim() : ''
    return key ? `[表情:${key}]` : '[表情]'
  }
  if (prop.codeBlock && typeof prop.codeBlock === 'object') {
    return String(prop.codeBlock.content || prop.codeBlock.text || '')
  }
  if (prop.code && typeof prop.code === 'object') {
    return String(prop.code.content || prop.code.text || '')
  }
  if (prop.markdown && typeof prop.markdown === 'object') {
    return String(prop.markdown.content || prop.markdown.text || '')
  }
  if (prop.hr !== undefined) {
    return '---'
  }
  if (tagUpper === 'BR' || prop.br !== undefined) {
    return '\n'
  }

  // 2. 兼容扁平 property 结构（单测 / 旧版结构）
  if (typeof prop.content === 'string') {
    if (tagUpper === 'AT' || el.tag === 5) {
      return formatAtText(prop.content)
    }
    return prop.content
  }
  if (typeof prop.text === 'string') {
    return prop.text
  }
  if (typeof prop.anchor === 'string') {
    return prop.anchor
  }
  if (typeof prop.key === 'string' && el.tag) {
    return `[${String(el.tag).toLowerCase()}]`
  }
  if (typeof el.text === 'string') {
    return el.text
  }

  // 3. 通用兜底：任意嵌套对象中的 content/text 字段
  for (const val of Object.values(prop)) {
    if (val && typeof val === 'object') {
      if (typeof val.content === 'string' && val.content) {
        return val.content
      }
      if (typeof val.text === 'string' && val.text) {
        return val.text
      }
    }
  }
  return ''
}

function renderRichTextNode(id, elements, visited) {
  const key = String(id)
  if (!key || visited.has(key)) {
    return { text: '', isBlock: false }
  }
  const el = elements[key]
  if (!el || typeof el !== 'object') {
    return { text: '', isBlock: false }
  }
  visited.add(key)

  const block = isBlockElement(el)
  if (Array.isArray(el.childIds) && el.childIds.length > 0) {
    const renderedChildren = el.childIds.map((childId) => renderRichTextNode(childId, elements, visited))
    const text = joinRenderedItems(renderedChildren)
    return { text, isBlock: block }
  }

  return { text: renderRichTextLeaf(el), isBlock: block }
}

export function extractRichText(richText) {
  if (!richText || typeof richText !== 'object') {
    return ''
  }
  const elements = richText.elements
  if (!elements || typeof elements !== 'object') {
    return typeof richText.innerText === 'string' ? richText.innerText.trim() : ''
  }

  const orderedIds =
    Array.isArray(richText.elementIds) && richText.elementIds.length > 0 ? richText.elementIds : Object.keys(elements)

  const visited = new Set()
  const rendered = orderedIds.map((id) => renderRichTextNode(id, elements, visited))
  const result = joinRenderedItems(rendered).trim()
  if (result) {
    return result
  }
  return typeof richText.innerText === 'string' ? richText.innerText.trim() : ''
}

function renderCardV2Inline(nodes, atUsers = null) {
  if (!Array.isArray(nodes)) {
    return ''
  }
  const parts = []
  for (const node of nodes) {
    if (!node || typeof node !== 'object') {
      continue
    }
    const tag = String(node.tag || '').toLowerCase()
    const prop = node.property && typeof node.property === 'object' ? node.property : {}

    if (tag === 'plain_text' || tag === 'text' || tag === 'lark_md') {
      const text = prop.content ?? node.content ?? prop.text ?? ''
      if (typeof text === 'string') {
        parts.push(text)
      }
    } else if (tag === 'code_span') {
      const code = prop.content ?? node.content ?? ''
      if (typeof code === 'string' && code) {
        parts.push(`\`${code}\``)
      }
    } else if (tag === 'link') {
      const label = prop.content || prop.text || prop.url?.url || ''
      if (typeof label === 'string' && label) {
        parts.push(label)
      }
    } else if (tag === 'at') {
      const uid = prop.userID || prop.userId || prop.id || ''
      const atInfo = uid && atUsers && typeof atUsers === 'object' ? atUsers[uid] : null
      const resolvedName = prop.content || prop.name || atInfo?.content || atInfo?.name || uid
      parts.push(formatAtText(resolvedName))
    } else if (tag === 'br') {
      parts.push('\n')
    } else if (tag === 'img' || tag === 'image') {
      const alt = prop.alt?.property?.content || prop.alt?.content || (typeof prop.alt === 'string' ? prop.alt : '')
      parts.push(alt && String(alt).trim() ? `[图片: ${String(alt).trim()}]` : '[图片]')
    } else if (tag === 'markdown') {
      if (Array.isArray(prop.elements)) {
        parts.push(renderCardV2Inline(prop.elements, atUsers))
      } else if (typeof prop.content === 'string') {
        parts.push(prop.content)
      }
    } else if (tag === 'list') {
      const listText = renderCardV2Block(node, atUsers)
      if (listText) {
        parts.push(`\n${listText}\n`)
      }
    } else if (Array.isArray(prop.elements)) {
      parts.push(renderCardV2Inline(prop.elements, atUsers))
    } else if (typeof prop.content === 'string') {
      parts.push(prop.content)
    } else if (typeof node.content === 'string') {
      parts.push(node.content)
    }
  }
  return parts.join('')
}

function renderCardV2Block(node, atUsers = null) {
  if (!node) {
    return ''
  }
  if (typeof node === 'string') {
    return node.trim()
  }
  if (Array.isArray(node)) {
    return node
      .map((item) => renderCardV2Block(item, atUsers))
      .filter(Boolean)
      .join('\n')
  }
  if (typeof node !== 'object') {
    return ''
  }

  const tag = String(node.tag || '').toLowerCase()
  const prop = node.property && typeof node.property === 'object' ? node.property : {}

  if (tag === 'plain_text' || tag === 'text' || tag === 'lark_md') {
    return String(prop.content ?? node.content ?? '').trim()
  }
  if (tag === 'markdown') {
    if (Array.isArray(prop.elements)) {
      return renderCardV2Inline(prop.elements, atUsers).trim()
    }
    return String(prop.content ?? node.content ?? '').trim()
  }
  if (tag === 'div') {
    const lines = []
    if (prop.text) {
      const t = renderCardV2Block(prop.text, atUsers)
      if (t) lines.push(t)
    }
    if (Array.isArray(prop.fields)) {
      for (const f of prop.fields) {
        const ft = renderCardV2Block(f?.text || f, atUsers)
        if (ft) lines.push(ft)
      }
    }
    if (Array.isArray(prop.elements)) {
      const et = renderCardV2Block(prop.elements, atUsers)
      if (et) lines.push(et)
    }
    return lines.join('\n').trim()
  }
  if (tag === 'list') {
    const items = Array.isArray(prop.items) ? prop.items : []
    const lines = []
    for (const item of items) {
      const itemText = Array.isArray(item?.elements)
        ? renderCardV2Inline(item.elements, atUsers).trim()
        : renderCardV2Block(item, atUsers)
      if (itemText) {
        lines.push(`- ${itemText}`)
      }
    }
    return lines.join('\n')
  }
  if (tag === 'column_set') {
    const cols = Array.isArray(prop.columns) ? prop.columns : []
    return cols
      .map((col) => renderCardV2Block(col, atUsers))
      .filter(Boolean)
      .join('\n')
  }
  if (tag === 'column' || tag === 'body' || tag === 'form') {
    const elems = Array.isArray(prop.elements) ? prop.elements : Array.isArray(node.elements) ? node.elements : []
    return renderCardV2Block(elems, atUsers)
  }
  if (tag === 'collapsible_panel') {
    const lines = []
    const title = renderCardV2Block(prop.header?.title || prop.header, atUsers)
    if (title) lines.push(title)
    if (Array.isArray(prop.elements)) {
      const inner = renderCardV2Block(prop.elements, atUsers)
      if (inner) lines.push(inner)
    }
    return lines.join('\n')
  }
  if (tag === 'note') {
    return Array.isArray(prop.elements) ? renderCardV2Inline(prop.elements, atUsers).trim() : ''
  }
  if (tag === 'code_block') {
    return String(prop.content || prop.text || '').trim()
  }
  if (tag === 'img' || tag === 'image') {
    const alt = prop.alt?.property?.content || prop.alt?.content || (typeof prop.alt === 'string' ? prop.alt : '')
    return alt && String(alt).trim() ? `[图片: ${String(alt).trim()}]` : '[图片]'
  }
  if (tag === 'button') {
    const label = renderCardV2Block(prop.text || prop.content, atUsers)
    return label ? `[按钮: ${label}]` : ''
  }
  if (tag === 'hr') {
    return '---'
  }
  if (Array.isArray(prop.elements)) {
    return renderCardV2Block(prop.elements, atUsers)
  }
  if (Array.isArray(node.elements)) {
    return renderCardV2Block(node.elements, atUsers)
  }
  return ''
}

function extractCardV2Json(parsed, atUsers = null) {
  if (!parsed || typeof parsed !== 'object') {
    return ''
  }
  const lines = []
  const header = parsed.newHeader || parsed.header
  if (header) {
    const title = renderCardV2Block(header.title || header.property?.title, atUsers)
    const subtitle = renderCardV2Block(header.subtitle || header.property?.subtitle, atUsers)
    if (title) lines.push(title)
    if (subtitle) lines.push(subtitle)
  }
  // 飞书卡片 Schema 2.0 中，parsed.body 往往只是“请升级至最新版本客户端”降级占位符，真实正文位于 parsed.newBody
  const primaryBody = parsed.newBody || parsed.body
  if (primaryBody) {
    const bodyText = renderCardV2Block(primaryBody, atUsers)
    if (bodyText) lines.push(bodyText)
  } else if (Array.isArray(parsed.elements)) {
    const elemText = renderCardV2Block(parsed.elements, atUsers)
    if (elemText) lines.push(elemText)
  }
  return lines.join('\n').trim()
}

function extractCardSummary(cc) {
  if (!cc || typeof cc !== 'object') {
    return ''
  }
  const att = cc.jsonAttachment
  if (!att || typeof att !== 'object') {
    return ''
  }
  const items = att.summary?.items
  if (Array.isArray(items) && items.length > 0) {
    const joined = items
      .map((item) => (typeof item?.text === 'string' ? item.text.trim() : ''))
      .filter(Boolean)
      .join('\n')
      .trim()
    if (joined) {
      return joined
    }
  }
  if (typeof att.cardSimpleSummary === 'string' && att.cardSimpleSummary.trim()) {
    return att.cardSimpleSummary.trim()
  }
  return ''
}

function isOnlyFooterOrPlaceholder(text, parsedBody) {
  if (!text) return true
  if (text.includes('请升级至最新版本客户端')) return true
  const elems = parsedBody?.newBody?.property?.elements || parsedBody?.body?.elements
  if (Array.isArray(elems) && elems.length > 0 && elems.every((el) => el?.tag === 'note' && el?.property?.isFooter)) {
    return true
  }
  return false
}

function extractCardText(content) {
  if (!content || typeof content !== 'object') {
    return ''
  }
  const lines = []
  const cc = content.cardContent

  // 1. 飞书 PC 卡片 v2 (cardContent.jsonBody) 与 v1 (cardContent.richtext / cardHeader)
  if (cc && typeof cc === 'object') {
    const ccHeader =
      cc.cardHeader?.title?.content || cc.cardHeader?.title || cc.header?.title?.content || cc.header?.title
    if (typeof ccHeader === 'string' && ccHeader.trim()) {
      lines.push(ccHeader.trim())
    }
    let parsedBody = null
    if (typeof cc.jsonBody === 'string' && cc.jsonBody.trim().startsWith('{')) {
      try {
        parsedBody = JSON.parse(cc.jsonBody)
      } catch {}
    } else if (cc.jsonBody && typeof cc.jsonBody === 'object') {
      parsedBody = cc.jsonBody
    }
    if (parsedBody) {
      const v2Text = extractCardV2Json(parsedBody, cc.jsonAttachment?.atUsers)
      const summaryText = extractCardSummary(cc)
      if (v2Text && !isOnlyFooterOrPlaceholder(v2Text, parsedBody)) {
        lines.push(v2Text)
      } else if (summaryText && summaryText.length > v2Text.length) {
        lines.push(summaryText)
      } else if (v2Text) {
        lines.push(v2Text)
      }
    } else {
      const summaryText = extractCardSummary(cc)
      if (summaryText) {
        lines.push(summaryText)
      }
    }
    if (cc.richtext) {
      const rt = extractRichText(cc.richtext)
      if (rt) {
        lines.push(rt)
      }
    }
  }

  // 2. 通用卡片字段（header / previewText / richText / json / dsl）
  const headerTitle =
    content.header?.title?.content || content.header?.title || content.cardHeader?.title || content.title
  if (typeof headerTitle === 'string' && headerTitle.trim()) {
    lines.push(headerTitle.trim())
  }
  if (typeof content.previewText === 'string' && content.previewText.trim()) {
    lines.push(content.previewText.trim())
  }
  if (content.richText) {
    const rt = extractRichText(content.richText)
    if (rt) {
      lines.push(rt)
    }
  }

  if (lines.length === 0) {
    const rawJson = (typeof cc === 'string' ? cc : null) || content.json || content.dsl
    if (typeof rawJson === 'string' && rawJson.startsWith('{')) {
      try {
        const parsed = JSON.parse(rawJson)
        const v2 = extractCardV2Json(parsed)
        if (v2) {
          lines.push(v2)
        } else {
          collectTextFromCardJson(parsed, lines)
        }
      } catch {}
    } else if (rawJson && typeof rawJson === 'object') {
      collectTextFromCardJson(rawJson, lines)
    }
  }
  return [...new Set(lines.filter(Boolean))].join('\n').trim()
}

function collectTextFromCardJson(node, out, depth = 0) {
  if (!node || depth > 8 || out.length > 40) {
    return
  }
  if (typeof node === 'string') {
    return
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      collectTextFromCardJson(item, out, depth + 1)
    }
    return
  }
  if (typeof node === 'object') {
    for (const key of ['content', 'text', 'title']) {
      if (typeof node[key] === 'string' && node[key].trim()) {
        out.push(node[key].trim())
      }
    }
    for (const val of Object.values(node)) {
      if (val && typeof val === 'object') {
        collectTextFromCardJson(val, out, depth + 1)
      }
    }
  }
}

function extractMergeForwardText(content) {
  const mfc = content.mergeForwardContent
  const fallbackTitle = content.title || content.chatTitle || ''
  if (!mfc || typeof mfc !== 'object') {
    return fallbackTitle ? `[合并转发] ${fallbackTitle}` : '[合并转发]'
  }
  const title =
    mfc.quasiTitle ||
    mfc.groupChatName ||
    (mfc.p2pCreatorName && mfc.p2pPartnerName ? `${mfc.p2pCreatorName} 与 ${mfc.p2pPartnerName} 的聊天记录` : '') ||
    fallbackTitle

  const subMessages = Array.isArray(mfc.messages) ? mfc.messages : []
  const chatters = mfc.chatters && typeof mfc.chatters === 'object' ? mfc.chatters : {}
  const header = title
    ? `[合并转发] ${title}${subMessages.length > 0 ? ` (${subMessages.length} 条)` : ''}`
    : `[合并转发]${subMessages.length > 0 ? ` (${subMessages.length} 条)` : ''}`

  const lines = [header]
  for (const sub of subMessages.slice(0, 6)) {
    const subType = normalizeMsgType(sub.type)
    const subText = extractReadableText(sub, subType)
    if (!subText) {
      continue
    }
    const senderObj = sub.fromId ? chatters[sub.fromId] : null
    const senderName = senderObj?.alias || senderObj?.name || senderObj?.enName || ''
    const oneLine = subText.replace(/\s+/g, ' ').slice(0, 140)
    lines.push(senderName ? `${senderName}: ${oneLine}` : oneLine)
  }
  return lines.join('\n').trim()
}

export function extractReadableText(msg, msgType) {
  if (msg.isRecalled) {
    return '[已撤回消息]'
  }
  const content = msg.content
  if (!content) {
    return ''
  }
  if (typeof content === 'string') {
    return content.trim()
  }

  if (msgType === 'TEXT' || msgType === 'POST') {
    const title = typeof content.title === 'string' && content.title.trim() ? `${content.title.trim()}\n` : ''
    const rt = extractRichText(content.richText)
    const fallback = typeof content.text === 'string' ? content.text.trim() : ''
    return `${title}${rt || fallback}`.trim()
  }
  if (msgType === 'CARD') {
    return extractCardText(content) || '[卡片消息]'
  }
  if (msgType === 'IMAGE') {
    return '[图片]'
  }
  if (msgType === 'FILE') {
    const name = content.name || content.fileName || ''
    return name ? `[文件] ${name}` : '[文件]'
  }
  if (msgType === 'AUDIO') {
    const text = content.recognizedText || content.audioText || content.voice2text || ''
    return text ? `[语音] ${text}` : '[语音]'
  }
  if (msgType === 'MEDIA') {
    const name = content.name || ''
    return name ? `[视频] ${name}` : '[视频/媒体]'
  }
  if (msgType === 'STICKER') {
    return '[表情]'
  }
  if (msgType === 'MERGE_FORWARD') {
    return extractMergeForwardText(content)
  }
  if (msgType === 'SHARE_GROUP_CHAT') {
    return '[分享群名片]'
  }
  if (msgType === 'SHARE_USER_CARD') {
    return '[分享个人名片]'
  }
  if (msgType === 'SYSTEM') {
    return extractRichText(content.richText) || content.template || content.text || '[系统消息]'
  }

  const generic = extractRichText(content.richText) || content.text || content.title || ''
  return typeof generic === 'string' && generic.trim() ? generic.trim() : `[${msgType}]`
}

function normalizeChat(chatId, raw) {
  if (!raw || typeof raw !== 'object') {
    return null
  }
  const id = String(raw.id || raw.chatId || chatId || '')
  if (!id) {
    return null
  }
  const chatTypeRaw = raw.type ?? raw.chatType ?? ''
  const isP2p = chatTypeRaw === 1 || String(chatTypeRaw).toUpperCase() === 'P2P' || Boolean(raw.isP2p)
  const chatMode = Number(raw.chatMode || 0) || (chatTypeRaw === 3 ? 3 : 1)
  return {
    chatId: id,
    name: String(raw.name || raw.i18nNames?.zhCn || raw.i18nNames?.enUs || ''),
    chatType: isP2p ? 'p2p' : String(chatTypeRaw || 'group').toLowerCase(),
    chatMode,
    isP2p: isP2p ? 1 : 0,
    peerId: isP2p ? String(raw.chatterId || '') : '',
    avatarKey: String(raw.avatarKey || raw.avatar?.key || ''),
    chatterCount: Number(raw.chatterCount || raw.userCount || 0) || 0,
    lastMessageTime: raw.lastMessageTime ? normalizeTimestampMs(raw.lastMessageTime) : null,
    rawJson: JSON.stringify(raw),
  }
}

export function normalizeChatter(chatterId, raw) {
  if (!raw || typeof raw !== 'object') {
    return null
  }
  const id = String(raw.id || raw.chatterId || chatterId || '')
  if (!id) {
    return null
  }
  const typeRaw = raw.type ?? ''
  const chatterType = typeRaw === 2 || String(typeRaw).toUpperCase() === 'BOT' ? 'bot' : 'user'
  return {
    chatterId: id,
    name: String(raw.name || raw.localizedName || ''),
    enName: String(raw.enName || ''),
    alias: String(raw.alias || ''),
    chatterType,
    avatarKey: String(raw.avatarKey || ''),
    rawJson: JSON.stringify(raw),
  }
}

/**
 * 从单条消息体中提取被 @ 提及的用户列表与是否 @所有人。
 * @returns {{ mentions: Array<{ userId: string, name: string }>, isAtAll: boolean }}
 */
export function extractMentions(raw) {
  const mentions = []
  const seen = new Set()
  let isAtAll = Boolean(raw?.isAtAll)

  if (!raw || typeof raw !== 'object') {
    return { mentions, isAtAll }
  }

  function addMention(userId, rawName) {
    const uid = String(userId || '').trim()
    const name = String(rawName || '')
      .replace(/^@/, '')
      .trim()
    if (uid.toLowerCase() === 'all' || name === '所有人' || name.toLowerCase() === 'all') {
      isAtAll = true
      return
    }
    if (!uid && !name) return
    const key = uid ? `id:${uid}` : `name:${name}`
    if (seen.has(key)) return
    seen.add(key)
    mentions.push({ userId: uid, name })
  }

  function scanRichTextElements(elements) {
    if (!elements || typeof elements !== 'object') return
    for (const el of Object.values(elements)) {
      if (!el || typeof el !== 'object') continue
      const prop = el.property && typeof el.property === 'object' ? el.property : {}
      const tagUpper = typeof el.tag === 'string' ? el.tag.toUpperCase() : ''
      if (prop.at && typeof prop.at === 'object') {
        addMention(prop.at.userId || prop.at.id, prop.at.content || prop.at.name)
      } else if (el.tag === 5 || tagUpper === 'AT') {
        addMention(prop.userId || prop.id, prop.content || prop.name)
      }
    }
  }

  const content = raw.content
  if (content && typeof content === 'object') {
    scanRichTextElements(content.richText?.elements)
    scanRichTextElements(content.cardContent?.richtext?.elements)
    const atUsers = content.cardContent?.jsonAttachment?.atUsers
    if (atUsers && typeof atUsers === 'object') {
      for (const [k, v] of Object.entries(atUsers)) {
        if (v && typeof v === 'object') {
          addMention(v.userId || v.id || k, v.name || v.content || '')
        } else if (typeof v === 'string') {
          addMention(k, v)
        }
      }
    }
  }

  return { mentions, isAtAll }
}

function buildImageDescriptor(imgObj, messageId = '') {
  if (!imgObj || typeof imgObj !== 'object') {
    return null
  }
  const defaultFsUnit = String(
    imgObj.origin?.fsUnit ||
      imgObj.fsUnit ||
      imgObj.middle?.fsUnit ||
      imgObj.middleWebp?.fsUnit ||
      imgObj.thumbnail?.fsUnit ||
      imgObj.thumbnailWebp?.fsUnit ||
      ''
  )
  const defaultCrypto = String(
    imgObj.origin?.crypto ||
      imgObj.crypto ||
      imgObj.middle?.crypto ||
      imgObj.middleWebp?.crypto ||
      imgObj.thumbnail?.crypto ||
      imgObj.thumbnailWebp?.crypto ||
      ''
  )

  const rawCandidates = [
    {
      key: imgObj.origin?.key || imgObj.originKey || imgObj.key || imgObj.token || '',
      fsUnit: imgObj.origin?.fsUnit || defaultFsUnit,
      crypto: imgObj.origin?.crypto || defaultCrypto,
    },
    {
      key: imgObj.middle?.key || imgObj.middleKey || '',
      fsUnit: imgObj.middle?.fsUnit || defaultFsUnit,
      crypto: imgObj.middle?.crypto || defaultCrypto,
    },
    {
      key: imgObj.middleWebp?.key || '',
      fsUnit: imgObj.middleWebp?.fsUnit || defaultFsUnit,
      crypto: imgObj.middleWebp?.crypto || defaultCrypto,
    },
    {
      key: imgObj.thumbnail?.key || imgObj.thumbKey || '',
      fsUnit: imgObj.thumbnail?.fsUnit || defaultFsUnit,
      crypto: imgObj.thumbnail?.crypto || defaultCrypto,
    },
    {
      key: imgObj.thumbnailWebp?.key || '',
      fsUnit: imgObj.thumbnailWebp?.fsUnit || defaultFsUnit,
      crypto: imgObj.thumbnailWebp?.crypto || defaultCrypto,
    },
  ]

  const candidates = []
  const seen = new Set()
  for (const c of rawCandidates) {
    const key = String(c.key || '').trim()
    if (!key || seen.has(key)) continue
    seen.add(key)
    candidates.push({
      key,
      fsUnit: String(c.fsUnit || ''),
      crypto: String(c.crypto || ''),
    })
  }
  if (candidates.length === 0) {
    return null
  }
  const width = Number(imgObj.origin?.width || imgObj.originWidth || imgObj.width || imgObj.middle?.width || 0) || 0
  const height =
    Number(imgObj.origin?.height || imgObj.originHeight || imgObj.height || imgObj.middle?.height || 0) || 0
  const alt = typeof imgObj.alt === 'string' ? imgObj.alt.trim() : ''
  return {
    key: candidates[0].key,
    candidates,
    variants: {
      original: rawCandidates[0].key ? rawCandidates[0] : null,
      preview: rawCandidates.slice(1, 3).find((c) => c.key),
      cover: rawCandidates.slice(3).find((c) => c.key),
    },
    size: imgObj.origin?.size ?? imgObj.originSize,
    mime: imgObj.origin?.mime || imgObj.mime,
    width,
    height,
    alt,
    messageId: String(messageId || ''),
  }
}

// 按正文顺序访问富文本里每个叶子元素的 property。
function walkRichText(richText, visit) {
  if (!richText || typeof richText !== 'object') return
  const elements = richText.elements
  if (!elements || typeof elements !== 'object') return
  const orderedIds =
    Array.isArray(richText.elementIds) && richText.elementIds.length > 0 ? richText.elementIds : Object.keys(elements)
  const visited = new Set()

  function walk(id) {
    const key = String(id)
    if (!key || visited.has(key)) return
    const el = elements[key]
    if (!el || typeof el !== 'object') return
    visited.add(key)
    if (Array.isArray(el.childIds) && el.childIds.length > 0) {
      for (const childId of el.childIds) {
        walk(childId)
      }
      return
    }
    if (el.property && typeof el.property === 'object') visit(el.property)
  }

  for (const id of orderedIds) {
    walk(id)
  }
}

function richTextImage(prop, messageId) {
  const image = [prop.image, prop.img].find((value) => value && typeof value === 'object')
  return image ? buildImageDescriptor(image, messageId) : null
}

function collectImagesFromRichText(richText, messageId, out) {
  walkRichText(richText, (prop) => {
    const desc = richTextImage(prop, messageId)
    if (desc) out.push(desc)
  })
}

function resolveCardImageNode(prop, imagesMap, messageId) {
  const imageId = String(prop.imageID || prop.imageId || '').trim()
  if (imageId && imagesMap && typeof imagesMap === 'object' && imagesMap[imageId]) {
    const desc = buildImageDescriptor(imagesMap[imageId], messageId)
    if (desc) return desc
  }
  const directKey = String(prop.imgKey || prop.imageKey || prop.key || prop.token || '').trim()
  if (directKey) {
    return buildImageDescriptor({ key: directKey, fsUnit: prop.fsUnit || '', crypto: prop.crypto || '' }, messageId)
  }
  return null
}

function collectImagesFromCardInline(nodes, imagesMap, messageId, out) {
  if (!Array.isArray(nodes)) return
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue
    const tag = String(node.tag || '').toLowerCase()
    const prop = node.property && typeof node.property === 'object' ? node.property : {}
    if (tag === 'img' || tag === 'image') {
      const desc = resolveCardImageNode(prop, imagesMap, messageId)
      if (desc) out.push(desc)
    } else if (tag === 'markdown' && Array.isArray(prop.elements)) {
      collectImagesFromCardInline(prop.elements, imagesMap, messageId, out)
    } else if (tag === 'list') {
      collectImagesFromCardBlock(node, imagesMap, messageId, out)
    } else if (Array.isArray(prop.elements)) {
      collectImagesFromCardInline(prop.elements, imagesMap, messageId, out)
    }
  }
}

function collectImagesFromCardBlock(node, imagesMap, messageId, out) {
  if (!node) return
  if (Array.isArray(node)) {
    for (const item of node) collectImagesFromCardBlock(item, imagesMap, messageId, out)
    return
  }
  if (typeof node !== 'object') return
  const tag = String(node.tag || '').toLowerCase()
  const prop = node.property && typeof node.property === 'object' ? node.property : {}

  if (tag === 'img' || tag === 'image') {
    const desc = resolveCardImageNode(prop, imagesMap, messageId)
    if (desc) out.push(desc)
    return
  }
  if (tag === 'markdown') {
    if (Array.isArray(prop.elements)) collectImagesFromCardInline(prop.elements, imagesMap, messageId, out)
    return
  }
  if (tag === 'div') {
    if (prop.text) collectImagesFromCardBlock(prop.text, imagesMap, messageId, out)
    if (Array.isArray(prop.fields)) {
      for (const f of prop.fields) collectImagesFromCardBlock(f?.text || f, imagesMap, messageId, out)
    }
    if (Array.isArray(prop.elements)) collectImagesFromCardBlock(prop.elements, imagesMap, messageId, out)
    return
  }
  if (tag === 'list') {
    const items = Array.isArray(prop.items) ? prop.items : []
    for (const item of items) {
      if (Array.isArray(item?.elements)) {
        collectImagesFromCardInline(item.elements, imagesMap, messageId, out)
      } else {
        collectImagesFromCardBlock(item, imagesMap, messageId, out)
      }
    }
    return
  }
  if (tag === 'column_set') {
    const cols = Array.isArray(prop.columns) ? prop.columns : []
    for (const col of cols) collectImagesFromCardBlock(col, imagesMap, messageId, out)
    return
  }
  if (tag === 'column' || tag === 'body' || tag === 'form') {
    const elems = Array.isArray(prop.elements) ? prop.elements : Array.isArray(node.elements) ? node.elements : []
    collectImagesFromCardBlock(elems, imagesMap, messageId, out)
    return
  }
  if (tag === 'collapsible_panel') {
    if (prop.header) collectImagesFromCardBlock(prop.header?.title || prop.header, imagesMap, messageId, out)
    if (Array.isArray(prop.elements)) collectImagesFromCardBlock(prop.elements, imagesMap, messageId, out)
    return
  }
  if (tag === 'note') {
    if (Array.isArray(prop.elements)) collectImagesFromCardInline(prop.elements, imagesMap, messageId, out)
    return
  }
  if (Array.isArray(prop.elements)) {
    collectImagesFromCardBlock(prop.elements, imagesMap, messageId, out)
  } else if (Array.isArray(node.elements)) {
    collectImagesFromCardBlock(node.elements, imagesMap, messageId, out)
  }
}

const attachmentKinds = new Map([
  ['FILE', 'file'],
  ['MEDIA', 'video'],
  ['AUDIO', 'audio'],
  ['STICKER', 'sticker'],
])

function mediaNumber(value) {
  const n = Number(value)
  return Number.isSafeInteger(n) && n >= 0 && value !== null && value !== '' ? n : null
}

function attachmentMetadata(index, kind, item, image = item) {
  const mime = String(item.mime || item.mimeType || '')
  return {
    index,
    kind,
    name: String(item.name || item.fileName || ''),
    size: kind === 'file' ? mediaNumber(item.size) : mediaNumber(item.size ?? item.originSize) || null,
    mime: /^[\w.+-]+\/[\w.+-]+$/.test(mime) ? mime : null,
    width: mediaNumber(image?.width || item.width) || null,
    height: mediaNumber(image?.height || item.height) || null,
    durationMs: ['video', 'audio'].includes(kind) ? mediaNumber(item.durationMs ?? item.duration) : null,
    hasCover: kind === 'video' && Boolean(image?.key),
  }
}

function imageAttachment(index, image, content) {
  return {
    metadata: attachmentMetadata(index, 'image', image),
    expired: Boolean(content.image?.isDestroyed),
    variants: image.variants,
  }
}

function mediaAttachment(index, kind, item, content = item) {
  const cover = kind === 'video' ? buildImageDescriptor(item.image || item.imageSet || content.image) : null
  const key = String(item.key || item.fileKey || item.audioKey || '')
  return {
    metadata: attachmentMetadata(index, kind, item, cover),
    expired: Boolean(
      item.isDestroyed || content.isFileDeleted || item.isFileDeleted || Number(item.fileDeletedStatus) > 0
    ),
    variants: {
      original: key
        ? { key, fsUnit: String(item.fsUnit || content.fsUnit || ''), crypto: String(item.crypto || '') }
        : null,
      cover: cover?.candidates[0],
    },
  }
}

// 视频文件可以抽帧，不论是作为视频、作为文件，还是夹在富文本里发送。
export function isVideoAttachment({ kind, mime, name }) {
  if (kind !== 'file') return kind === 'video'
  return /^video\//.test(mime || '') || /\.(mp4|m4v|mov|webm|mkv|avi|flv|wmv|mpe?g)$/i.test(name || '')
}

// 只有 metadata 能进入消息列表。资源 key、解密参数等留在本地桥接内。
export function extractMessageAttachments(raw) {
  const content = raw?.content
  if (!content || raw.isRecalled || raw.isDeleted) return []
  const type = normalizeMsgType(raw.type)
  if (type === 'TEXT' || type === 'POST') {
    const found = []
    walkRichText(content.richText, (prop) => {
      const image = richTextImage(prop)
      if (image) found.push(imageAttachment(found.length, image, content))
      const media = prop.media
      if (media && typeof media === 'object') {
        found.push(mediaAttachment(found.length, /^video\//.test(media.mime || '') ? 'video' : 'file', media))
      }
    })
    return found
  }
  if (type === 'IMAGE' || type === 'CARD') {
    return extractMessageImages(raw).map((image, index) =>
      imageAttachment(
        index,
        type === 'IMAGE'
          ? { ...image, size: content.originSize ?? image.size, mime: content.mime || image.mime }
          : image,
        content
      )
    )
  }
  const kind = attachmentKinds.get(type)
  if (!kind) return []
  const item = content.mediaContent || content.audioContent || content.fileContent || content
  const attachment = mediaAttachment(0, kind, item, content)
  return [{ ...attachment, expired: attachment.expired || Boolean(raw.isDestroyed) }]
}

/**
 * 按与 extractReadableText 完全一致的顺序提取单条消息正文里的全部图片元数据。
 * 索引 i 对应 textContent 中第 i 个 [图片] 占位符（从 0 开始）。
 */
export function extractMessageImages(raw) {
  const out = []
  if (!raw || typeof raw !== 'object' || raw.isRecalled) {
    return out
  }
  const content = raw.content
  if (!content || typeof content !== 'object') {
    return out
  }
  const messageId = String(raw.id || raw.messageId || '')
  const msgType = normalizeMsgType(raw.type)

  if (msgType === 'IMAGE') {
    const desc = buildImageDescriptor(content.image || content.imageSet || content, messageId)
    if (desc) out.push(desc)
    return out
  }

  if (msgType === 'TEXT' || msgType === 'POST') {
    collectImagesFromRichText(content.richText, messageId, out)
    return out
  }

  if (msgType === 'CARD') {
    const cc = content.cardContent
    if (cc && typeof cc === 'object') {
      const imagesMap = cc.jsonAttachment?.images || null
      let parsedBody = null
      if (typeof cc.jsonBody === 'string' && cc.jsonBody.trim().startsWith('{')) {
        try {
          parsedBody = JSON.parse(cc.jsonBody)
        } catch {}
      } else if (cc.jsonBody && typeof cc.jsonBody === 'object') {
        parsedBody = cc.jsonBody
      }
      if (parsedBody) {
        const v2Text = extractCardV2Json(parsedBody, cc.jsonAttachment?.atUsers)
        const summaryText = extractCardSummary(cc)
        const usedSummaryFallback =
          isOnlyFooterOrPlaceholder(v2Text, parsedBody) && summaryText && summaryText.length > v2Text.length
        if (!usedSummaryFallback) {
          const primaryBody = parsedBody.newBody || parsedBody.body
          if (primaryBody) {
            collectImagesFromCardBlock(primaryBody, imagesMap, messageId, out)
          } else if (Array.isArray(parsedBody.elements)) {
            collectImagesFromCardBlock(parsedBody.elements, imagesMap, messageId, out)
          }
        }
      }
      if (cc.richtext) {
        collectImagesFromRichText(cc.richtext, messageId, out)
      }
    }
    if (content.richText) {
      collectImagesFromRichText(content.richText, messageId, out)
    }
    return out
  }

  if (msgType === 'MERGE_FORWARD') {
    const subMessages = Array.isArray(content.mergeForwardContent?.messages) ? content.mergeForwardContent.messages : []
    for (const sub of subMessages.slice(0, 6)) {
      const subImgs = extractMessageImages(sub)
      for (const img of subImgs) {
        out.push(img)
      }
    }
    return out
  }

  if (content.richText) {
    collectImagesFromRichText(content.richText, messageId, out)
  }
  return out
}

/**
 * 从单条消息体中提取内嵌联系人信息（如 @ 提及的 userId/content、合并转发内的 chatters 等）。
 */
export function extractEmbeddedChattersFromMessage(raw) {
  const found = []
  if (!raw || typeof raw !== 'object') {
    return found
  }
  const content = raw.content
  if (!content || typeof content !== 'object') {
    return found
  }

  const elements = content.richText?.elements
  if (elements && typeof elements === 'object') {
    for (const el of Object.values(elements)) {
      const at = el?.property?.at
      if (at && typeof at === 'object' && at.userId && at.userId !== 'all') {
        const cleanName = String(at.content || at.name || '')
          .replace(/^@/, '')
          .trim()
        if (cleanName) {
          found.push({
            chatterId: String(at.userId),
            name: cleanName,
            enName: '',
            alias: '',
            chatterType: 'user',
            avatarKey: '',
            rawJson: null,
          })
        }
      }
    }
  }

  const mfc = content.mergeForwardContent
  if (mfc && typeof mfc === 'object') {
    if (mfc.chatters && typeof mfc.chatters === 'object') {
      for (const [k, v] of Object.entries(mfc.chatters)) {
        const ch = normalizeChatter(k, v)
        if (ch) {
          found.push(ch)
        }
      }
    }
    if (mfc.p2pCreatorId && mfc.p2pCreatorName) {
      found.push({
        chatterId: String(mfc.p2pCreatorId),
        name: String(mfc.p2pCreatorName),
        enName: '',
        alias: '',
        chatterType: 'user',
        avatarKey: '',
        rawJson: null,
      })
    }
    if (mfc.p2pPartnerId && mfc.p2pPartnerName) {
      found.push({
        chatterId: String(mfc.p2pPartnerId),
        name: String(mfc.p2pPartnerName),
        enName: '',
        alias: '',
        chatterType: 'user',
        avatarKey: '',
        rawJson: null,
      })
    }
  }

  return found
}

/**
 * 编辑次数与最近一次编辑的时刻。飞书每次编辑把 editVersion 加一，没编辑过时为 0。
 * 卡片自身刷新只动 updateTime 和 contentVersion。isEdited 始终为 false，不可用。
 */
export function editOf(raw) {
  const editVersion = Math.trunc(Number(raw?.editVersion))
  if (!(editVersion > 0)) return { editVersion: 0, editedAt: null }
  return { editVersion, editedAt: Number(raw.editTimeMs) > 0 ? normalizeTimestampMs(raw.editTimeMs) : null }
}

function normalizeMessage(msgId, raw, chatsMap, chattersMap) {
  if (!raw || typeof raw !== 'object') {
    return null
  }
  const id = String(raw.id || raw.messageId || msgId || '')
  const chatId = String(raw.chatId || raw.channel?.id || '')
  if (!id || !chatId) {
    return null
  }
  const senderId = String(raw.fromId || raw.senderId || raw.chatterId || '')
  const msgType = normalizeMsgType(raw.type)
  const textContent = extractReadableText(raw, msgType)
  const { mentions, isAtAll } = extractMentions(raw)
  const attachments = extractMessageAttachments(raw)
  const createTime = normalizeTimestampMs(raw.createTime)
  const updateTime = raw.updateTime ? normalizeTimestampMs(raw.updateTime) : createTime

  const chatter = senderId ? chattersMap.get(senderId) : null
  const chat = chatsMap.get(chatId)

  return {
    messageId: id,
    chatId,
    senderId,
    senderName: chatter ? chatter.alias || chatter.name || chatter.enName : '',
    chatName: chat ? chat.name : '',
    msgType,
    textContent,
    attachments: attachments.map((a) => a.metadata),
    reactions: normalizeReactions(raw.reactions),
    stickerKey: msgType === 'STICKER' ? attachments[0]?.variants.original?.key : undefined,
    mentions,
    isAtAll: isAtAll ? 1 : 0,
    rootId: String(raw.rootId || ''),
    parentId: String(raw.parentId || ''),
    threadId: String(raw.threadId || ''),
    position: Number(raw.position) || 0,
    isRecalled: raw.isRecalled ? 1 : 0,
    createTime,
    updateTime,
    ...editOf(raw),
    rawJson: JSON.stringify(raw),
  }
}

/**
 * 解析来自飞书 PUSH_MESSAGES_V2 或批处理上报的载荷，返回规范化后的实体数组。
 */
export function parseIngestPayload(payload) {
  const events = Array.isArray(payload?.events) ? payload.events : [payload]
  const chatsMap = new Map()
  const chattersMap = new Map()
  const messagesMap = new Map()
  const reactionUpdates = []

  for (const evt of events) {
    if (!evt || typeof evt !== 'object') {
      continue
    }
    if (Number(evt.cmdValue) === 5090) {
      // 5090 是每条消息的完整回应列表，附带的精简消息不能覆盖正文或创建新的消息序号。
      const data = evt.data?.content || evt.data || evt
      const chatId = String(data.chatId || '')
      const observedAt = Number(evt.observedAt) || Date.now()
      for (const [messageId, snapshot] of Object.entries(data.msgId2reactions || {})) {
        const reactions = normalizeReactions(snapshot?.reactions)
        if (chatId && reactions) reactionUpdates.push({ chatId, messageId, reactions, observedAt })
      }
      continue
    }
    const entity = evt.entity || evt.data?.entity || evt
    if (!entity || typeof entity !== 'object') {
      continue
    }

    if (entity.chats && typeof entity.chats === 'object') {
      for (const [k, v] of Object.entries(entity.chats)) {
        const c = normalizeChat(k, v)
        if (c) {
          chatsMap.set(c.chatId, c)
        }
      }
    }

    if (entity.chatters && typeof entity.chatters === 'object') {
      for (const [k, v] of Object.entries(entity.chatters)) {
        const ch = normalizeChatter(k, v)
        if (ch) {
          chattersMap.set(ch.chatterId, ch)
        }
      }
    }

    // GetChatMessagesResponse 常将群成员放在 entity.chatChatters[chatId].chatters 中
    if (entity.chatChatters && typeof entity.chatChatters === 'object') {
      for (const chatEntry of Object.values(entity.chatChatters)) {
        const nested = chatEntry?.chatters && typeof chatEntry.chatters === 'object' ? chatEntry.chatters : chatEntry
        if (nested && typeof nested === 'object') {
          for (const [k, v] of Object.entries(nested)) {
            const ch = normalizeChatter(k, v)
            if (ch && !chattersMap.has(ch.chatterId)) {
              chattersMap.set(ch.chatterId, ch)
            }
          }
        }
      }
    }

    // 兼容 PUSH_THREADS (5028) 中 threads 字典内附带的消息对象
    if (entity.threads && typeof entity.threads === 'object') {
      for (const th of Object.values(entity.threads)) {
        if (!th || typeof th !== 'object') continue
        for (const candidate of [th.message, th.latestReplyMessage, th.lastMessage]) {
          if (candidate && typeof candidate === 'object' && (candidate.id || candidate.messageId)) {
            for (const ch of extractEmbeddedChattersFromMessage(candidate)) {
              if (!chattersMap.has(ch.chatterId)) {
                chattersMap.set(ch.chatterId, ch)
              }
            }
            const m = normalizeMessage(candidate.id || candidate.messageId, candidate, chatsMap, chattersMap)
            if (m && !messagesMap.has(m.messageId)) {
              messagesMap.set(m.messageId, m)
            }
          }
        }
      }
    }

    // 预先从消息体内采集内嵌联系人（@提及、合并转发中的 chatters），便于同批消息补全 senderName
    if (entity.messages && typeof entity.messages === 'object') {
      for (const v of Object.values(entity.messages)) {
        for (const ch of extractEmbeddedChattersFromMessage(v)) {
          if (!chattersMap.has(ch.chatterId)) {
            chattersMap.set(ch.chatterId, ch)
          }
        }
      }
      for (const [k, v] of Object.entries(entity.messages)) {
        const m = normalizeMessage(k, v, chatsMap, chattersMap)
        if (m) {
          messagesMap.set(m.messageId, m)
        }
      }
    }
  }

  return {
    chats: [...chatsMap.values()],
    chatters: [...chattersMap.values()],
    messages: [...messagesMap.values()],
    reactionUpdates,
  }
}

function collectMarkdownLinesFromCardElements(elements, out) {
  if (!Array.isArray(elements)) return
  for (const el of elements) {
    if (!el || typeof el !== 'object') continue
    const tag = String(el.tag || '').toLowerCase()
    if (tag === 'markdown') {
      const content = typeof el.content === 'string' ? el.content : ''
      if (content.trim()) out.push(content)
    } else if (tag === 'div') {
      const textObj = el.text
      if (typeof textObj === 'string' && textObj.trim()) {
        out.push(textObj)
      } else if (
        textObj &&
        typeof textObj === 'object' &&
        typeof textObj.content === 'string' &&
        textObj.content.trim()
      ) {
        out.push(textObj.content)
      }
      if (Array.isArray(el.fields)) {
        for (const f of el.fields) {
          const fc =
            typeof f?.text?.content === 'string' ? f.text.content : typeof f?.content === 'string' ? f.content : ''
          if (fc.trim()) out.push(fc)
        }
      }
    } else if (tag === 'plain_text' || tag === 'lark_md' || tag === 'text') {
      if (typeof el.content === 'string' && el.content.trim()) {
        out.push(el.content)
      }
    } else if (tag === 'note' && Array.isArray(el.elements)) {
      const noteParts = []
      collectMarkdownLinesFromCardElements(el.elements, noteParts)
      if (noteParts.length > 0) out.push(noteParts.join(' '))
    } else if (tag === 'column_set' && Array.isArray(el.columns)) {
      for (const col of el.columns) {
        collectMarkdownLinesFromCardElements(col?.elements, out)
      }
    } else if (Array.isArray(el.elements)) {
      collectMarkdownLinesFromCardElements(el.elements, out)
    }
  }
}

function parseInlineMarkdownTokens(line) {
  const tokens = []
  // 匹配 <at id=...>name</at>、<at user_id="...">name</at>、[label](url)、**bold**
  const pattern =
    /<at\s+(?:id|user_id)=["']?([^"'\s>]+)["']?\s*>([\s\S]*?)<\/at>|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([^*]+)\*\*/gi
  let lastIndex = 0
  let match
  while ((match = pattern.exec(line)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ kind: 'text', text: line.slice(lastIndex, match.index) })
    }
    if (match[1] !== undefined) {
      tokens.push({ kind: 'at', userId: match[1].trim(), label: String(match[2] || '').trim() })
    } else if (match[3] !== undefined && match[4] !== undefined) {
      tokens.push({ kind: 'link', label: match[3], href: match[4] })
    } else if (match[5] !== undefined) {
      tokens.push({ kind: 'bold', text: match[5] })
    }
    lastIndex = pattern.lastIndex
  }
  if (lastIndex < line.length) {
    tokens.push({ kind: 'text', text: line.slice(lastIndex) })
  }
  return tokens
}

/**
 * 将素净卡片 JSON 或纯文本/Markdown 编译为飞书 PC 原生 POST (type=2) richText 结构。
 * 不生成彩色标题栏、不附加分割线与智能体脚标，也绝不自动输出卡片标题。
 */
export function buildPostRichText({ card, text, markdown, mentions = [], resolveUserName = null } = {}) {
  const blocks = []

  if (card !== undefined && card !== null && card !== '') {
    let parsed = card
    if (typeof card === 'string') {
      const trimmed = card.trim()
      if (!trimmed) {
        const err = new Error('card JSON string cannot be empty')
        err.status = 400
        throw err
      }
      try {
        parsed = JSON.parse(trimmed)
      } catch (parseErr) {
        const err = new Error(`Invalid card JSON: ${String(parseErr?.message || parseErr)}`)
        err.status = 400
        throw err
      }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const err = new Error('card must be a JSON object or JSON string')
      err.status = 400
      throw err
    }
    // 兼容 { msg_type: 'interactive', card: {...} } 信封、Card 2.0 { body: { elements } } 与 Card 1.0 { elements }
    const inner = parsed.card && typeof parsed.card === 'object' ? parsed.card : parsed
    const elems = Array.isArray(inner.body?.elements)
      ? inner.body.elements
      : Array.isArray(inner.elements)
        ? inner.elements
        : []
    collectMarkdownLinesFromCardElements(elems, blocks)
  }

  const rawText = typeof text === 'string' ? text : typeof markdown === 'string' ? markdown : ''
  if (rawText.trim()) {
    blocks.push(rawText)
  }

  const normalizedLines = blocks
    .join('\n')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))

  while (normalizedLines.length > 0 && normalizedLines[0] === '') normalizedLines.shift()
  while (normalizedLines.length > 0 && normalizedLines[normalizedLines.length - 1] === '') normalizedLines.pop()

  const extraMentions = Array.isArray(mentions)
    ? mentions
        .map((m) =>
          typeof m === 'string'
            ? { userId: m.trim(), name: '' }
            : m && typeof m === 'object'
              ? { userId: String(m.userId || m.id || '').trim(), name: String(m.name || '').trim() }
              : null
        )
        .filter((m) => m && m.userId)
    : []

  if (normalizedLines.length === 0 && extraMentions.length === 0) {
    const err = new Error('消息正文不能为空：请传入 text 或包含正文元素的 card')
    err.status = 400
    throw err
  }

  let seqId = 1
  const nextId = () => String(seqId++)
  const elements = {}
  const atIds = []
  const anchorIds = []
  const docsId = nextId()
  const paragraphIds = []
  const previewLines = []
  const mentionedIds = new Set()

  const makeAtElement = (rawUserId, rawLabel) => {
    const uid = String(rawUserId || '').trim()
    if (!uid) return null
    if (uid.toLowerCase() !== 'all' && !/^\d+$/.test(uid)) {
      const err = new Error(
        `原生 SEND_MESSAGE 的 @ 提及仅支持 64 位数字 userId 或 all（收到 "${uid}"）。请直接传入 FMS 返回的 senderId / chatterId / mentions[].userId，无需转换为 open_id`
      )
      err.status = 400
      throw err
    }
    const isAll = uid.toLowerCase() === 'all'
    const lookedUp =
      !isAll && !rawLabel && typeof resolveUserName === 'function' ? String(resolveUserName(uid) || '') : ''
    const displayName = isAll ? rawLabel || '所有人' : rawLabel || lookedUp || uid
    const elId = nextId()
    elements[elId] = {
      tag: 5,
      style: {},
      property: {
        at: {
          userId: isAll ? 'all' : uid,
          content: displayName,
          isOuter: false,
          isAnonymous: false,
          isHighlight: false,
          hideReadStatus: false,
        },
      },
      childIds: [],
    }
    atIds.push(elId)
    mentionedIds.add(isAll ? 'all' : uid)
    return { elId, preview: `@${displayName}` }
  }

  const linesToBuild = normalizedLines.length > 0 ? normalizedLines : ['']
  for (let lineIdx = 0; lineIdx < linesToBuild.length; lineIdx++) {
    const line = linesToBuild[lineIdx]
    const pId = nextId()
    const childIds = []
    const previewParts = []

    const tokens = parseInlineMarkdownTokens(line)
    for (const tok of tokens) {
      if (tok.kind === 'text' || tok.kind === 'bold') {
        if (!tok.text) continue
        const elId = nextId()
        elements[elId] = {
          tag: 1,
          style: tok.kind === 'bold' ? { fontWeight: 'bold' } : {},
          property: { text: { content: tok.text } },
          childIds: [],
        }
        childIds.push(elId)
        previewParts.push(tok.text)
      } else if (tok.kind === 'link') {
        const elId = nextId()
        elements[elId] = {
          tag: 6,
          style: {},
          property: { anchor: { href: tok.href, content: tok.label } },
          childIds: [],
        }
        anchorIds.push(elId)
        childIds.push(elId)
        previewParts.push(tok.label)
      } else if (tok.kind === 'at') {
        const atRes = makeAtElement(tok.userId, tok.label)
        if (atRes) {
          childIds.push(atRes.elId)
          previewParts.push(atRes.preview)
        }
      }
    }

    // 首段开头补齐尚未在行内出现的显式 mentions
    if (lineIdx === 0 && extraMentions.length > 0) {
      const prefixIds = []
      const prefixPreview = []
      for (const m of extraMentions) {
        const key = m.userId.toLowerCase() === 'all' ? 'all' : m.userId
        if (mentionedIds.has(key)) continue
        const atRes = makeAtElement(m.userId, m.name)
        if (atRes) {
          prefixIds.push(atRes.elId)
          prefixPreview.push(atRes.preview)
          const spaceId = nextId()
          elements[spaceId] = {
            tag: 1,
            style: {},
            property: { text: { content: ' ' } },
            childIds: [],
          }
          prefixIds.push(spaceId)
          prefixPreview.push(' ')
        }
      }
      if (prefixIds.length > 0) {
        childIds.unshift(...prefixIds)
        previewParts.unshift(...prefixPreview)
      }
    }

    if (childIds.length === 0) {
      const emptyId = nextId()
      elements[emptyId] = {
        tag: 1,
        style: {},
        property: { text: { content: '' } },
        childIds: [],
      }
      childIds.push(emptyId)
    }

    elements[pId] = {
      tag: 3,
      style: {},
      property: { paragraph: {} },
      childIds,
    }
    paragraphIds.push(pId)
    previewLines.push(previewParts.join(''))
  }

  elements[docsId] = {
    tag: 22,
    style: {},
    property: { docs: {} },
    childIds: paragraphIds,
  }

  const previewText = previewLines.join('\n').trim()
  return {
    richText: {
      elementIds: [docsId],
      innerText: previewText,
      elements,
      imageIds: [],
      atIds,
      anchorIds,
      richTextVersion: 1,
    },
    previewText,
    mentionsCount: atIds.length,
  }
}
