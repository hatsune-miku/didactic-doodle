import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  PARSER_VERSION,
  extractEmbeddedChattersFromMessage,
  extractReadableText,
  normalizeMsgType,
} from './parser.mjs'

function hashToken(raw) {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex')
}

export class FmsDatabase {
  constructor(dbPath) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true })
    }
    this.dbPath = dbPath
    this.db = new DatabaseSync(dbPath)
    this.initSchema()
    this.migrateParserIfNeeded()
  }

  initSchema() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS fms_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chats (
        chat_id TEXT PRIMARY KEY,
        name TEXT NOT NULL DEFAULT '',
        chat_type TEXT NOT NULL DEFAULT 'group',
        is_p2p INTEGER NOT NULL DEFAULT 0,
        chatter_count INTEGER NOT NULL DEFAULT 0,
        last_message_time INTEGER,
        raw_json TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chatters (
        chatter_id TEXT PRIMARY KEY,
        name TEXT NOT NULL DEFAULT '',
        en_name TEXT NOT NULL DEFAULT '',
        alias TEXT NOT NULL DEFAULT '',
        chatter_type TEXT NOT NULL DEFAULT 'user',
        avatar_key TEXT NOT NULL DEFAULT '',
        raw_json TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        message_id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        sender_id TEXT NOT NULL DEFAULT '',
        sender_name TEXT NOT NULL DEFAULT '',
        chat_name TEXT NOT NULL DEFAULT '',
        msg_type TEXT NOT NULL DEFAULT 'UNKNOWN',
        text_content TEXT NOT NULL DEFAULT '',
        root_id TEXT NOT NULL DEFAULT '',
        parent_id TEXT NOT NULL DEFAULT '',
        thread_id TEXT NOT NULL DEFAULT '',
        is_recalled INTEGER NOT NULL DEFAULT 0,
        create_time INTEGER NOT NULL,
        update_time INTEGER NOT NULL,
        raw_json TEXT,
        ingested_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_chat_time ON messages(chat_id, create_time DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_sender_time ON messages(sender_id, create_time DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_create_time ON messages(create_time DESC);

      CREATE TABLE IF NOT EXISTS access_tokens (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        token_prefix TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER,
        revoked_at INTEGER
      );
    `)
  }

  close() {
    this.db.close()
  }

  migrateParserIfNeeded() {
    const row = this.db.prepare(`SELECT value FROM fms_meta WHERE key = 'parser_version'`).get()
    const current = Number(row?.value || 0)
    if (current < PARSER_VERSION) {
      const msgCount = Number(this.db.prepare(`SELECT COUNT(*) AS c FROM messages`).get()?.c || 0)
      if (msgCount > 0) {
        const result = this.reparseAll()
        console.log(
          `[FMS] upgraded parser v${current}->v${PARSER_VERSION}: reparsed=${result.messages} chatters=${result.chatters}`
        )
      }
      this.db
        .prepare(
          `INSERT INTO fms_meta (key, value) VALUES ('parser_version', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`
        )
        .run(String(PARSER_VERSION))
    }
  }

  reparseAll() {
    const now = Date.now()
    const rows = this.db.prepare(`SELECT message_id, sender_id, msg_type, raw_json FROM messages WHERE raw_json IS NOT NULL`).all()

    const upsertChatter = this.db.prepare(`
      INSERT INTO chatters (chatter_id, name, en_name, alias, chatter_type, avatar_key, raw_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(chatter_id) DO UPDATE SET
        name = CASE WHEN excluded.name != '' THEN excluded.name ELSE chatters.name END,
        en_name = CASE WHEN excluded.en_name != '' THEN excluded.en_name ELSE chatters.en_name END,
        alias = CASE WHEN excluded.alias != '' THEN excluded.alias ELSE chatters.alias END,
        chatter_type = excluded.chatter_type,
        avatar_key = CASE WHEN excluded.avatar_key != '' THEN excluded.avatar_key ELSE chatters.avatar_key END,
        raw_json = COALESCE(excluded.raw_json, chatters.raw_json),
        updated_at = excluded.updated_at
    `)

    const updateMsg = this.db.prepare(`
      UPDATE messages
      SET msg_type = ?, text_content = ?
      WHERE message_id = ?
    `)

    let reparsedMessages = 0
    let harvestedChatters = 0

    this.db.exec('BEGIN')
    try {
      for (const row of rows) {
        let raw
        try {
          raw = JSON.parse(row.raw_json)
        } catch {
          continue
        }
        const embedded = extractEmbeddedChattersFromMessage(raw)
        for (const ch of embedded) {
          upsertChatter.run(
            ch.chatterId,
            ch.name,
            ch.enName,
            ch.alias,
            ch.chatterType,
            ch.avatarKey,
            ch.rawJson,
            now
          )
          harvestedChatters++
        }
        const msgType = normalizeMsgType(raw.type ?? row.msg_type)
        const textContent = extractReadableText(raw, msgType)
        updateMsg.run(msgType, textContent, row.message_id)
        reparsedMessages++
      }

      // 同步回填 messages.sender_name（已入库的历史消息若 chatters 新补齐则一并更新）
      this.db.exec(`
        UPDATE messages
        SET sender_name = COALESCE(
          (SELECT CASE WHEN ch.alias != '' THEN ch.alias WHEN ch.name != '' THEN ch.name ELSE ch.en_name END
           FROM chatters ch WHERE ch.chatter_id = messages.sender_id),
          sender_name
        )
        WHERE sender_name = '' AND sender_id != ''
      `)

      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }

    return { messages: reparsedMessages, chatters: harvestedChatters }
  }

  upsertIngest({ chats = [], chatters = [], messages = [] }) {
    const now = Date.now()

    const upsertChat = this.db.prepare(`
      INSERT INTO chats (chat_id, name, chat_type, is_p2p, chatter_count, last_message_time, raw_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(chat_id) DO UPDATE SET
        name = CASE WHEN excluded.name != '' THEN excluded.name ELSE chats.name END,
        chat_type = excluded.chat_type,
        is_p2p = excluded.is_p2p,
        chatter_count = CASE WHEN excluded.chatter_count > 0 THEN excluded.chatter_count ELSE chats.chatter_count END,
        last_message_time = MAX(COALESCE(chats.last_message_time, 0), COALESCE(excluded.last_message_time, 0)),
        raw_json = excluded.raw_json,
        updated_at = excluded.updated_at
    `)

    const upsertChatter = this.db.prepare(`
      INSERT INTO chatters (chatter_id, name, en_name, alias, chatter_type, avatar_key, raw_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(chatter_id) DO UPDATE SET
        name = CASE WHEN excluded.name != '' THEN excluded.name ELSE chatters.name END,
        en_name = CASE WHEN excluded.en_name != '' THEN excluded.en_name ELSE chatters.en_name END,
        alias = CASE WHEN excluded.alias != '' THEN excluded.alias ELSE chatters.alias END,
        chatter_type = excluded.chatter_type,
        avatar_key = CASE WHEN excluded.avatar_key != '' THEN excluded.avatar_key ELSE chatters.avatar_key END,
        raw_json = COALESCE(excluded.raw_json, chatters.raw_json),
        updated_at = excluded.updated_at
    `)

    const lookupChatterName = this.db.prepare(
      `SELECT CASE WHEN alias != '' THEN alias WHEN name != '' THEN name ELSE en_name END AS display_name FROM chatters WHERE chatter_id = ?`
    )
    const lookupChatName = this.db.prepare(`SELECT name FROM chats WHERE chat_id = ?`)

    const upsertMessage = this.db.prepare(`
      INSERT INTO messages (
        message_id, chat_id, sender_id, sender_name, chat_name, msg_type,
        text_content, root_id, parent_id, thread_id, is_recalled,
        create_time, update_time, raw_json, ingested_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(message_id) DO UPDATE SET
        sender_name = CASE WHEN excluded.sender_name != '' THEN excluded.sender_name ELSE messages.sender_name END,
        chat_name = CASE WHEN excluded.chat_name != '' THEN excluded.chat_name ELSE messages.chat_name END,
        msg_type = excluded.msg_type,
        text_content = CASE WHEN excluded.text_content != '' THEN excluded.text_content ELSE messages.text_content END,
        is_recalled = excluded.is_recalled,
        update_time = MAX(messages.update_time, excluded.update_time),
        raw_json = excluded.raw_json,
        ingested_at = excluded.ingested_at
    `)

    const touchChatLastTime = this.db.prepare(`
      INSERT INTO chats (chat_id, name, chat_type, is_p2p, chatter_count, last_message_time, raw_json, updated_at)
      VALUES (?, ?, 'group', 0, 0, ?, NULL, ?)
      ON CONFLICT(chat_id) DO UPDATE SET
        last_message_time = MAX(COALESCE(chats.last_message_time, 0), excluded.last_message_time),
        updated_at = excluded.updated_at
    `)

    this.db.exec('BEGIN')
    try {
      for (const c of chats) {
        upsertChat.run(
          c.chatId,
          c.name,
          c.chatType,
          c.isP2p,
          c.chatterCount,
          c.lastMessageTime,
          c.rawJson,
          now
        )
      }
      for (const ch of chatters) {
        upsertChatter.run(
          ch.chatterId,
          ch.name,
          ch.enName,
          ch.alias,
          ch.chatterType,
          ch.avatarKey,
          ch.rawJson,
          now
        )
      }
      for (const m of messages) {
        let senderName = m.senderName
        if (!senderName && m.senderId) {
          const row = lookupChatterName.get(m.senderId)
          if (row?.display_name) {
            senderName = String(row.display_name)
          }
        }
        let chatName = m.chatName
        if (!chatName && m.chatId) {
          const row = lookupChatName.get(m.chatId)
          if (row?.name) {
            chatName = String(row.name)
          }
        }
        upsertMessage.run(
          m.messageId,
          m.chatId,
          m.senderId,
          senderName,
          chatName,
          m.msgType,
          m.textContent,
          m.rootId,
          m.parentId,
          m.threadId,
          m.isRecalled,
          m.createTime,
          m.updateTime,
          m.rawJson,
          now
        )
        touchChatLastTime.run(m.chatId, chatName, m.createTime, now)
      }
      // 新入库联系人或会话名后，自动回填此前缺失姓名的历史消息
      if (chatters.length > 0) {
        this.db.exec(`
          UPDATE messages
          SET sender_name = COALESCE(
            (SELECT CASE WHEN ch.alias != '' THEN ch.alias WHEN ch.name != '' THEN ch.name ELSE ch.en_name END
             FROM chatters ch WHERE ch.chatter_id = messages.sender_id),
            sender_name
          )
          WHERE sender_name = '' AND sender_id != ''
        `)
      }
      if (chats.length > 0) {
        this.db.exec(`
          UPDATE messages
          SET chat_name = COALESCE(
            (SELECT c.name FROM chats c WHERE c.chat_id = messages.chat_id AND c.name != ''),
            chat_name
          )
          WHERE chat_name = '' AND chat_id != ''
        `)
      }
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }

    return {
      chats: chats.length,
      chatters: chatters.length,
      messages: messages.length,
    }
  }

  // ============== Access Token 管理 ==============

  createAccessToken(name) {
    const id = crypto.randomUUID()
    const token = `fms_${crypto.randomBytes(24).toString('hex')}`
    const tokenHash = hashToken(token)
    const tokenPrefix = token.slice(0, 12)
    const createdAt = Date.now()
    this.db
      .prepare(
        `INSERT INTO access_tokens (id, name, token_hash, token_prefix, created_at) VALUES (?, ?, ?, ?, ?)`
      )
      .run(id, String(name || 'default'), tokenHash, tokenPrefix, createdAt)

    return { id, name: String(name || 'default'), token, tokenPrefix, createdAt }
  }

  listAccessTokens() {
    return this.db
      .prepare(
        `SELECT id, name, token_prefix AS tokenPrefix, created_at AS createdAt, last_used_at AS lastUsedAt
         FROM access_tokens
         WHERE revoked_at IS NULL
         ORDER BY created_at DESC`
      )
      .all()
  }

  revokeAccessToken(id) {
    const res = this.db
      .prepare(`UPDATE access_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`)
      .run(Date.now(), id)
    return Number(res.changes || 0) > 0
  }

  verifyAccessToken(rawToken) {
    if (typeof rawToken !== 'string' || !rawToken.trim()) {
      return null
    }
    const tokenHash = hashToken(rawToken.trim())
    const row = this.db
      .prepare(
        `SELECT id, name, token_prefix AS tokenPrefix FROM access_tokens WHERE token_hash = ? AND revoked_at IS NULL`
      )
      .get(tokenHash)
    if (!row) {
      return null
    }
    this.db.prepare(`UPDATE access_tokens SET last_used_at = ? WHERE id = ?`).run(Date.now(), row.id)
    return row
  }

  // ============== 查询接口 ==============

  getStats() {
    const msgRow = this.db
      .prepare(
        `SELECT COUNT(*) AS count, MIN(create_time) AS earliestTime, MAX(create_time) AS latestTime FROM messages`
      )
      .get()
    const chatRow = this.db.prepare(`SELECT COUNT(*) AS count FROM chats`).get()
    const chatterRow = this.db.prepare(`SELECT COUNT(*) AS count FROM chatters`).get()
    const tokenRow = this.db
      .prepare(`SELECT COUNT(*) AS count FROM access_tokens WHERE revoked_at IS NULL`)
      .get()
    const byType = this.db
      .prepare(
        `SELECT msg_type AS msgType, COUNT(*) AS count
         FROM messages
         GROUP BY msg_type
         ORDER BY count DESC`
      )
      .all()
      .map((row) => ({ msgType: String(row.msgType || 'UNKNOWN'), count: Number(row.count || 0) }))
    return {
      messages: Number(msgRow?.count || 0),
      chats: Number(chatRow?.count || 0),
      chatters: Number(chatterRow?.count || 0),
      activeTokens: Number(tokenRow?.count || 0),
      earliestMessageTime: msgRow?.earliestTime ?? null,
      latestMessageTime: msgRow?.latestTime ?? null,
      byType,
    }
  }

  listChats({ q = '', limit = 50, offset = 0 } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200)
    const safeOffset = Math.max(Number(offset) || 0, 0)
    const keyword = String(q || '').trim()

    const where = keyword ? `WHERE c.name LIKE ? OR c.chat_id = ?` : ''
    const params = keyword ? [`%${keyword}%`, keyword, safeLimit, safeOffset] : [safeLimit, safeOffset]

    return this.db
      .prepare(
        `SELECT
           c.chat_id AS chatId,
           c.name,
           c.chat_type AS chatType,
           c.is_p2p AS isP2p,
           c.chatter_count AS chatterCount,
           c.last_message_time AS lastMessageTime,
           (SELECT COUNT(*) FROM messages m WHERE m.chat_id = c.chat_id) AS messageCount,
           (SELECT m.text_content FROM messages m WHERE m.chat_id = c.chat_id ORDER BY m.create_time DESC LIMIT 1) AS lastMessagePreview
         FROM chats c
         ${where}
         ORDER BY COALESCE(c.last_message_time, 0) DESC
         LIMIT ? OFFSET ?`
      )
      .all(...params)
  }

  listChatters({ q = '', limit = 50, offset = 0 } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200)
    const safeOffset = Math.max(Number(offset) || 0, 0)
    const keyword = String(q || '').trim()
    if (keyword) {
      const like = `%${keyword}%`
      return this.db
        .prepare(
          `SELECT
             ch.chatter_id AS chatterId,
             ch.name,
             ch.en_name AS enName,
             ch.alias,
             ch.chatter_type AS chatterType,
             (SELECT COUNT(*) FROM messages m WHERE m.sender_id = ch.chatter_id) AS messageCount
           FROM chatters ch
           WHERE ch.name LIKE ? OR ch.en_name LIKE ? OR ch.alias LIKE ? OR ch.chatter_id = ?
           ORDER BY messageCount DESC, ch.updated_at DESC
           LIMIT ? OFFSET ?`
        )
        .all(like, like, like, keyword, safeLimit, safeOffset)
    }
    return this.db
      .prepare(
        `SELECT
           ch.chatter_id AS chatterId,
           ch.name,
           ch.en_name AS enName,
           ch.alias,
           ch.chatter_type AS chatterType,
           (SELECT COUNT(*) FROM messages m WHERE m.sender_id = ch.chatter_id) AS messageCount
         FROM chatters ch
         ORDER BY messageCount DESC, ch.updated_at DESC
         LIMIT ? OFFSET ?`
      )
      .all(safeLimit, safeOffset)
  }

  queryMessages({
    chatId = '',
    senderId = '',
    q = '',
    msgType = '',
    since = null,
    until = null,
    limit = 50,
    offset = 0,
    order = 'desc',
    includeRaw = false,
  } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200)
    const safeOffset = Math.max(Number(offset) || 0, 0)
    const sortDir = String(order).toLowerCase() === 'asc' ? 'ASC' : 'DESC'

    const conds = []
    const params = []

    if (chatId) {
      conds.push('m.chat_id = ?')
      params.push(String(chatId))
    }
    if (senderId) {
      conds.push('m.sender_id = ?')
      params.push(String(senderId))
    }
    if (msgType) {
      conds.push('m.msg_type = ?')
      params.push(String(msgType).toUpperCase())
    }
    if (since !== null && since !== undefined && since !== '') {
      const val = Number(since)
      if (Number.isFinite(val)) {
        conds.push('m.create_time >= ?')
        params.push(val < 1e12 ? val * 1000 : val)
      }
    }
    if (until !== null && until !== undefined && until !== '') {
      const val = Number(until)
      if (Number.isFinite(val)) {
        conds.push('m.create_time <= ?')
        params.push(val < 1e12 ? val * 1000 : val)
      }
    }
    const keyword = String(q || '').trim()
    if (keyword) {
      const like = `%${keyword}%`
      conds.push('(m.text_content LIKE ? OR m.sender_name LIKE ? OR m.chat_name LIKE ?)')
      params.push(like, like, like)
    }

    const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : ''
    const rawCol = includeRaw ? ', m.raw_json AS rawJson' : ''

    const rows = this.db
      .prepare(
        `SELECT
           m.message_id AS messageId,
           m.chat_id AS chatId,
           COALESCE(NULLIF(m.chat_name, ''), c.name, '') AS chatName,
           m.sender_id AS senderId,
           COALESCE(NULLIF(m.sender_name, ''), NULLIF(ch.alias, ''), ch.name, '') AS senderName,
           m.msg_type AS msgType,
           m.text_content AS textContent,
           m.root_id AS rootId,
           m.parent_id AS parentId,
           m.thread_id AS threadId,
           m.is_recalled AS isRecalled,
           m.create_time AS createTime,
           m.update_time AS updateTime,
           COALESCE(NULLIF(pm.sender_name, ''), NULLIF(pch.alias, ''), pch.name, pm.sender_id, '') AS parentSenderName,
           COALESCE(pm.msg_type, '') AS parentMsgType,
           COALESCE(pm.text_content, '') AS parentTextContent
           ${rawCol}
         FROM messages m
         LEFT JOIN chats c ON c.chat_id = m.chat_id
         LEFT JOIN chatters ch ON ch.chatter_id = m.sender_id
         LEFT JOIN messages pm ON pm.message_id = m.parent_id
         LEFT JOIN chatters pch ON pch.chatter_id = pm.sender_id
         ${where}
         ORDER BY m.create_time ${sortDir}
         LIMIT ? OFFSET ?`
      )
      .all(...params, safeLimit, safeOffset)

    return rows
  }

  getMessageById(messageId, includeRaw = true) {
    const rawCol = includeRaw ? ', m.raw_json AS rawJson' : ''
    return (
      this.db
        .prepare(
          `SELECT
             m.message_id AS messageId,
             m.chat_id AS chatId,
             COALESCE(NULLIF(m.chat_name, ''), c.name, '') AS chatName,
             m.sender_id AS senderId,
             COALESCE(NULLIF(m.sender_name, ''), NULLIF(ch.alias, ''), ch.name, '') AS senderName,
             m.msg_type AS msgType,
             m.text_content AS textContent,
             m.root_id AS rootId,
             m.parent_id AS parentId,
             m.thread_id AS threadId,
             m.is_recalled AS isRecalled,
             m.create_time AS createTime,
             m.update_time AS updateTime,
             COALESCE(NULLIF(pm.sender_name, ''), NULLIF(pch.alias, ''), pch.name, pm.sender_id, '') AS parentSenderName,
             COALESCE(pm.msg_type, '') AS parentMsgType,
             COALESCE(pm.text_content, '') AS parentTextContent
             ${rawCol}
           FROM messages m
           LEFT JOIN chats c ON c.chat_id = m.chat_id
           LEFT JOIN chatters ch ON ch.chatter_id = m.sender_id
           LEFT JOIN messages pm ON pm.message_id = m.parent_id
           LEFT JOIN chatters pch ON pch.chatter_id = pm.sender_id
           WHERE m.message_id = ?`
        )
        .get(String(messageId)) || null
    )
  }

  getMessageContext(messageId, before = 5, after = 5) {
    const anchor = this.getMessageById(messageId, false)
    if (!anchor) {
      return null
    }
    const safeBefore = Math.min(Math.max(Number(before) || 5, 0), 50)
    const safeAfter = Math.min(Math.max(Number(after) || 5, 0), 50)

    const prev = this.db
      .prepare(
        `SELECT m.message_id AS messageId, m.chat_id AS chatId, m.sender_id AS senderId,
                COALESCE(NULLIF(m.sender_name, ''), NULLIF(ch.alias, ''), ch.name, '') AS senderName,
                m.msg_type AS msgType, m.text_content AS textContent, m.create_time AS createTime
         FROM messages m
         LEFT JOIN chatters ch ON ch.chatter_id = m.sender_id
         WHERE m.chat_id = ? AND m.create_time < ?
         ORDER BY m.create_time DESC
         LIMIT ?`
      )
      .all(anchor.chatId, anchor.createTime, safeBefore)
      .reverse()

    const next = this.db
      .prepare(
        `SELECT m.message_id AS messageId, m.chat_id AS chatId, m.sender_id AS senderId,
                COALESCE(NULLIF(m.sender_name, ''), NULLIF(ch.alias, ''), ch.name, '') AS senderName,
                m.msg_type AS msgType, m.text_content AS textContent, m.create_time AS createTime
         FROM messages m
         LEFT JOIN chatters ch ON ch.chatter_id = m.sender_id
         WHERE m.chat_id = ? AND m.create_time > ?
         ORDER BY m.create_time ASC
         LIMIT ?`
      )
      .all(anchor.chatId, anchor.createTime, safeAfter)

    return { anchor, before: prev, after: next }
  }

  getChatMinPosition(chatId) {
    const row = this.db
      .prepare(
        `SELECT MIN(CAST(json_extract(raw_json, '$.position') AS INTEGER)) AS minPos
         FROM messages
         WHERE chat_id = ?
           AND raw_json IS NOT NULL
           AND CAST(json_extract(raw_json, '$.position') AS INTEGER) > 0`
      )
      .get(String(chatId))
    const val = Number(row?.minPos)
    return Number.isFinite(val) && val > 0 ? val : null
  }

  listUnnamedSenderIds(limit = 100) {
    const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 300)
    return this.db
      .prepare(
        `SELECT DISTINCT m.sender_id AS senderId
         FROM messages m
         LEFT JOIN chatters ch ON ch.chatter_id = m.sender_id
         WHERE m.sender_id != ''
           AND m.sender_name = ''
           AND (ch.chatter_id IS NULL OR (ch.name = '' AND ch.alias = '' AND ch.en_name = ''))
         LIMIT ?`
      )
      .all(safeLimit)
      .map((r) => String(r.senderId))
  }
}
