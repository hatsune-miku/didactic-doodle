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

export const PARSER_VERSION = 5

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

function renderCardV2Inline(nodes) {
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
      parts.push(formatAtText(prop.content || prop.name || prop.userId))
    } else if (tag === 'br') {
      parts.push('\n')
    } else if (tag === 'img' || tag === 'image') {
      const alt = prop.alt?.property?.content || prop.alt?.content || (typeof prop.alt === 'string' ? prop.alt : '')
      parts.push(alt && String(alt).trim() ? `[图片: ${String(alt).trim()}]` : '[图片]')
    } else if (tag === 'markdown') {
      if (Array.isArray(prop.elements)) {
        parts.push(renderCardV2Inline(prop.elements))
      } else if (typeof prop.content === 'string') {
        parts.push(prop.content)
      }
    } else if (tag === 'list') {
      const listText = renderCardV2Block(node)
      if (listText) {
        parts.push(`\n${listText}\n`)
      }
    } else if (Array.isArray(prop.elements)) {
      parts.push(renderCardV2Inline(prop.elements))
    } else if (typeof prop.content === 'string') {
      parts.push(prop.content)
    } else if (typeof node.content === 'string') {
      parts.push(node.content)
    }
  }
  return parts.join('')
}

function renderCardV2Block(node) {
  if (!node) {
    return ''
  }
  if (typeof node === 'string') {
    return node.trim()
  }
  if (Array.isArray(node)) {
    return node.map(renderCardV2Block).filter(Boolean).join('\n')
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
      return renderCardV2Inline(prop.elements).trim()
    }
    return String(prop.content ?? node.content ?? '').trim()
  }
  if (tag === 'div') {
    const lines = []
    if (prop.text) {
      const t = renderCardV2Block(prop.text)
      if (t) lines.push(t)
    }
    if (Array.isArray(prop.fields)) {
      for (const f of prop.fields) {
        const ft = renderCardV2Block(f?.text || f)
        if (ft) lines.push(ft)
      }
    }
    if (Array.isArray(prop.elements)) {
      const et = renderCardV2Block(prop.elements)
      if (et) lines.push(et)
    }
    return lines.join('\n').trim()
  }
  if (tag === 'list') {
    const items = Array.isArray(prop.items) ? prop.items : []
    const lines = []
    for (const item of items) {
      const itemText = Array.isArray(item?.elements)
        ? renderCardV2Inline(item.elements).trim()
        : renderCardV2Block(item)
      if (itemText) {
        lines.push(`- ${itemText}`)
      }
    }
    return lines.join('\n')
  }
  if (tag === 'column_set') {
    const cols = Array.isArray(prop.columns) ? prop.columns : []
    return cols.map(renderCardV2Block).filter(Boolean).join('\n')
  }
  if (tag === 'column' || tag === 'body' || tag === 'form') {
    const elems = Array.isArray(prop.elements) ? prop.elements : Array.isArray(node.elements) ? node.elements : []
    return renderCardV2Block(elems)
  }
  if (tag === 'collapsible_panel') {
    const lines = []
    const title = renderCardV2Block(prop.header?.title || prop.header)
    if (title) lines.push(title)
    if (Array.isArray(prop.elements)) {
      const inner = renderCardV2Block(prop.elements)
      if (inner) lines.push(inner)
    }
    return lines.join('\n')
  }
  if (tag === 'note') {
    return Array.isArray(prop.elements) ? renderCardV2Inline(prop.elements).trim() : ''
  }
  if (tag === 'code_block') {
    return String(prop.content || prop.text || '').trim()
  }
  if (tag === 'img' || tag === 'image') {
    const alt = prop.alt?.property?.content || prop.alt?.content || (typeof prop.alt === 'string' ? prop.alt : '')
    return alt && String(alt).trim() ? `[图片: ${String(alt).trim()}]` : '[图片]'
  }
  if (tag === 'button') {
    const label = renderCardV2Block(prop.text || prop.content)
    return label ? `[按钮: ${label}]` : ''
  }
  if (tag === 'hr') {
    return '---'
  }
  if (Array.isArray(prop.elements)) {
    return renderCardV2Block(prop.elements)
  }
  if (Array.isArray(node.elements)) {
    return renderCardV2Block(node.elements)
  }
  return ''
}

function extractCardV2Json(parsed) {
  if (!parsed || typeof parsed !== 'object') {
    return ''
  }
  const lines = []
  const header = parsed.newHeader || parsed.header
  if (header) {
    const title = renderCardV2Block(header.title || header.property?.title)
    const subtitle = renderCardV2Block(header.subtitle || header.property?.subtitle)
    if (title) lines.push(title)
    if (subtitle) lines.push(subtitle)
  }
  // 飞书卡片 Schema 2.0 中，parsed.body 往往只是“请升级至最新版本客户端”降级占位符，真实正文位于 parsed.newBody
  const primaryBody = parsed.newBody || parsed.body
  if (primaryBody) {
    const bodyText = renderCardV2Block(primaryBody)
    if (bodyText) lines.push(bodyText)
  } else if (Array.isArray(parsed.elements)) {
    const elemText = renderCardV2Block(parsed.elements)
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
      const v2Text = extractCardV2Json(parsedBody)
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
  return {
    chatId: id,
    name: String(raw.name || raw.i18nNames?.zhCn || raw.i18nNames?.enUs || ''),
    chatType: isP2p ? 'p2p' : String(chatTypeRaw || 'group').toLowerCase(),
    isP2p: isP2p ? 1 : 0,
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
    mentions,
    isAtAll: isAtAll ? 1 : 0,
    rootId: String(raw.rootId || ''),
    parentId: String(raw.parentId || ''),
    threadId: String(raw.threadId || ''),
    position: Number(raw.position) || 0,
    isRecalled: raw.isRecalled ? 1 : 0,
    createTime,
    updateTime,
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

  for (const evt of events) {
    if (!evt || typeof evt !== 'object') {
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
  }
}
