import crypto from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import zlib from 'node:zlib'

import {
  PARSER_VERSION,
  editOf,
  extractEmbeddedChattersFromMessage,
  extractMentions,
  extractMessageAttachments,
  extractReadableText,
  normalizeMsgType,
} from './parser.mjs'
import { normalizeReactions } from './reactions.mjs'
import { buildFtsSubstringQuery, compileSearchRegex } from './regex-index.mjs'

// Check the actual build before FmsDatabase can create files or migrate data.
function loadDatabaseSync() {
  const [major, minor] = process.versions.node.split('.').map(Number)
  const hint = '请使用带 SQLite FTS5 的 Node.js 24 或 22.16 以上的 22.x 版本'
  if (major < 22 || (major === 22 && minor < 16)) {
    throw new Error(`当前 Node.js ${process.version} 版本过低，${hint}`)
  }
  try {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
    const probe = new DatabaseSync(':memory:')
    try {
      probe.exec("CREATE VIRTUAL TABLE probe USING fts5(body, tokenize='trigram')")
    } finally {
      probe.close()
    }
    return DatabaseSync
  } catch (err) {
    throw new Error(`Node.js ${process.version} 无法使用 SQLite 全文检索，${hint}。原因是 ${err.message}`)
  }
}

const DatabaseSync = loadDatabaseSync()

const DEFAULT_EXCLUDED_CHAT_NAMES = ['工单-TASK通知', '机器人测试', '邮箱助手']
const REPLAY_LIMIT = 1000

// 消息列表、单条查询与事件流共用字段，避免接口返回的数据随版本产生差异。
const MESSAGE_COLUMNS = `
  m.message_id AS messageId,
  m.seq AS seq,
  m.open_message_id AS openMessageId,
  m.chat_id AS chatId,
  COALESCE(c.open_chat_id, '') AS openChatId,
  COALESCE(NULLIF(m.chat_name, ''), c.name, '') AS chatName,
  m.sender_id AS senderId,
  COALESCE(NULLIF(m.sender_name, ''), NULLIF(ch.alias, ''), ch.name, '') AS senderName,
  COALESCE(ch.chatter_type, '') AS senderType,
  m.msg_type AS msgType,
  m.attachments_json AS attachmentsJson,
  m.reactions_json AS reactionsJson, m.reactions_at AS reactionsAt,
  m.text_content AS textContent,
  m.mentions_json AS mentionsJson,
  m.is_at_all AS isAtAll,
  m.root_id AS rootId,
  m.parent_id AS parentId,
  m.thread_id AS threadId,
  m.is_recalled AS isRecalled,
  m.create_time AS createTime,
  m.update_time AS updateTime,
  m.edit_version AS editVersion,
  m.edited_at AS editedAt,
  COALESCE(NULLIF(pm.sender_name, ''), NULLIF(pch.alias, ''), pch.name, pm.sender_id, '') AS parentSenderName,
  COALESCE(pm.msg_type, '') AS parentMsgType,
  COALESCE(pm.text_content, '') AS parentTextContent
`

const MESSAGE_JOINS = `
  FROM messages m
  LEFT JOIN chats c ON c.chat_id = m.chat_id
  LEFT JOIN chatters ch ON ch.chatter_id = m.sender_id
  LEFT JOIN messages pm ON pm.message_id = m.parent_id
  LEFT JOIN chatters pch ON pch.chatter_id = pm.sender_id
`

const HAS_ZSTD = typeof zlib.zstdCompressSync === 'function' && typeof zlib.zstdDecompressSync === 'function'

function hashToken(raw) {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex')
}

function compressRawJson(rawJson) {
  const buf = Buffer.from(String(rawJson), 'utf8')
  if (HAS_ZSTD) {
    return { encoding: 'zstd', blob: zlib.zstdCompressSync(buf) }
  }
  return { encoding: 'deflate', blob: zlib.deflateRawSync(buf, { level: 6 }) }
}

function decompressRawJson(blob, encoding = 'zstd') {
  if (!blob) return null
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob)
  if (encoding === 'zstd' && HAS_ZSTD) {
    return zlib.zstdDecompressSync(buf).toString('utf8')
  }
  if (encoding === 'deflate') {
    return zlib.inflateRawSync(buf).toString('utf8')
  }
  return buf.toString('utf8')
}

function deriveColdDbPath(hotDbPath) {
  if (hotDbPath === ':memory:') {
    return ':memory:'
  }
  const dir = path.dirname(hotDbPath)
  const ext = path.extname(hotDbPath)
  const base = path.basename(hotDbPath, ext)
  return path.join(dir, `${base}_raw${ext || '.db'}`)
}

export class FmsDatabase {
  constructor(dbPath, { seedDefaultExclusions = true } = {}) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true })
    }
    this.dbPath = dbPath
    this.coldDbPath = deriveColdDbPath(dbPath)
    this.db = new DatabaseSync(dbPath)
    this.coldDb = new DatabaseSync(this.coldDbPath)
    this.pendingOpenMessageIds = new Map()

    this.initColdSchema()
    this.initSchema()
    this.migrateHotColdIfNeeded()
    this.migrateAdditionalColumnsIfNeeded()
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS message_updates (
        revision INTEGER PRIMARY KEY AUTOINCREMENT,
        anchor_seq INTEGER NOT NULL,
        message_id TEXT NOT NULL REFERENCES messages(message_id) ON DELETE CASCADE,
        text_content TEXT NOT NULL,
        is_recalled INTEGER NOT NULL,
        update_time INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_message_updates_message ON message_updates(message_id);
      CREATE INDEX IF NOT EXISTS idx_chats_peer ON chats(peer_id) WHERE is_p2p = 1;
    `)
    const updateCols = this.db.prepare('PRAGMA table_info(message_updates)').all()
    if (!updateCols.some((column) => column.name === 'change')) {
      this.db.exec(`ALTER TABLE message_updates ADD COLUMN change TEXT NOT NULL DEFAULT '';
        ALTER TABLE message_updates ADD COLUMN edit_version INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE message_updates ADD COLUMN edited_at INTEGER;
        UPDATE message_updates SET change = CASE WHEN is_recalled THEN 'recalled' ELSE 'content' END`)
    }
    this.ensureFtsIndex()
    if (seedDefaultExclusions) {
      this.seedDefaultExclusionsIfNeeded()
    }
    this.migrateParserIfNeeded()
  }

  initColdSchema() {
    this.coldDb.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS message_raw (
        message_id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL DEFAULT '',
        encoding TEXT NOT NULL DEFAULT 'zstd',
        raw_blob BLOB NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_message_raw_chat ON message_raw(chat_id);
    `)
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
        open_chat_id TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL DEFAULT '',
        chat_type TEXT NOT NULL DEFAULT 'group',
        chat_mode INTEGER NOT NULL DEFAULT 1,
        is_p2p INTEGER NOT NULL DEFAULT 0,
        peer_id TEXT NOT NULL DEFAULT '',
        avatar_key TEXT NOT NULL DEFAULT '',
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
        seq INTEGER NOT NULL DEFAULT 0,
        open_message_id TEXT NOT NULL DEFAULT '',
        chat_id TEXT NOT NULL,
        sender_id TEXT NOT NULL DEFAULT '',
        sender_name TEXT NOT NULL DEFAULT '',
        chat_name TEXT NOT NULL DEFAULT '',
        msg_type TEXT NOT NULL DEFAULT 'UNKNOWN',
        text_content TEXT NOT NULL DEFAULT '',
        mentions_json TEXT NOT NULL DEFAULT '[]',
        is_at_all INTEGER NOT NULL DEFAULT 0,
        root_id TEXT NOT NULL DEFAULT '',
        parent_id TEXT NOT NULL DEFAULT '',
        thread_id TEXT NOT NULL DEFAULT '',
        position INTEGER NOT NULL DEFAULT 0,
        is_recalled INTEGER NOT NULL DEFAULT 0,
        create_time INTEGER NOT NULL,
        update_time INTEGER NOT NULL,
        ingested_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_chat_time ON messages(chat_id, create_time DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_sender_time ON messages(sender_id, create_time DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_create_time ON messages(create_time DESC);

      CREATE TABLE IF NOT EXISTS excluded_chats (
        rule_key TEXT PRIMARY KEY,
        match_type TEXT NOT NULL,
        match_value TEXT NOT NULL,
        chat_name TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS access_tokens (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'read',
        token_hash TEXT NOT NULL UNIQUE,
        token_prefix TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER,
        revoked_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS write_audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token_id TEXT NOT NULL DEFAULT '',
        token_name TEXT NOT NULL DEFAULT '',
        token_prefix TEXT NOT NULL DEFAULT '',
        action TEXT NOT NULL,
        target_chat_id TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'ok',
        error TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_write_audit_created ON write_audit_logs(created_at DESC);

      CREATE TABLE IF NOT EXISTS idempotency_keys (
        key TEXT PRIMARY KEY,
        action TEXT NOT NULL DEFAULT '',
        request_hash TEXT NOT NULL,
        response_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_idempotency_created ON idempotency_keys(created_at);
    `)
  }

  migrateAdditionalColumnsIfNeeded() {
    const chatCols = this.db
      .prepare(`PRAGMA table_info(chats)`)
      .all()
      .map((c) => c.name)
    if (!chatCols.includes('open_chat_id')) {
      this.db.exec(`ALTER TABLE chats ADD COLUMN open_chat_id TEXT NOT NULL DEFAULT ''`)
    }
    if (!chatCols.includes('avatar_key')) {
      this.db.exec(`ALTER TABLE chats ADD COLUMN avatar_key TEXT NOT NULL DEFAULT '';
        UPDATE chats SET avatar_key = COALESCE(json_extract(raw_json, '$.avatarKey'), json_extract(raw_json, '$.avatar.key'), '')
        WHERE json_valid(raw_json)`)
    }
    if (!chatCols.includes('peer_id')) {
      this.db.exec(`ALTER TABLE chats ADD COLUMN peer_id TEXT NOT NULL DEFAULT '';
        UPDATE chats SET peer_id = COALESCE(json_extract(raw_json, '$.chatterId'), '')
        WHERE is_p2p = 1 AND json_valid(raw_json)`)
    }
    if (!chatCols.includes('chat_mode')) {
      this.db.exec(`ALTER TABLE chats ADD COLUMN chat_mode INTEGER NOT NULL DEFAULT 1`)
      // 从既有 chats.raw_json 回填 chat_mode（话题群为 3）
      const chatRows = this.db.prepare(`SELECT chat_id, raw_json FROM chats WHERE raw_json IS NOT NULL`).all()
      const updateMode = this.db.prepare(`UPDATE chats SET chat_mode = ? WHERE chat_id = ?`)
      for (const row of chatRows) {
        try {
          const parsed = JSON.parse(String(row.raw_json || ''))
          const mode = Number(parsed?.chatMode || 0)
          if (mode > 1) {
            updateMode.run(mode, row.chat_id)
          }
        } catch {}
      }
    }
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_chats_open_chat_id ON chats(open_chat_id)`)

    const msgCols = this.db
      .prepare(`PRAGMA table_info(messages)`)
      .all()
      .map((c) => c.name)
    if (!msgCols.includes('attachments_json')) {
      // 只回填附件索引，不重写正文、联系人、时间戳或序号。普通历史查询无需逐条解压原始消息。
      this.db.exec('BEGIN')
      try {
        this.db.exec(`ALTER TABLE messages ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]';
          ALTER TABLE messages ADD COLUMN sticker_hash TEXT;
          CREATE INDEX idx_messages_sticker ON messages(sticker_hash) WHERE sticker_hash IS NOT NULL`)
        const update = this.db.prepare(
          'UPDATE messages SET attachments_json = ?, sticker_hash = ? WHERE message_id = ?'
        )
        const old = this.db.prepare(`SELECT message_id FROM messages WHERE is_recalled = 0
          AND msg_type IN ('IMAGE','TEXT','POST','CARD','FILE','MEDIA','AUDIO','STICKER')`)
        for (const row of old.iterate()) {
          const raw = this.getRawJson(row.message_id)
          if (!raw) continue
          let message
          try {
            message = JSON.parse(raw)
          } catch {
            continue
          }
          const attachments = extractMessageAttachments(message)
          if (!attachments.length) continue
          const key = attachments[0].metadata.kind === 'sticker' && attachments[0].variants.original?.key
          update.run(JSON.stringify(attachments.map((a) => a.metadata)), key ? hashToken(key) : null, row.message_id)
        }
        this.db.exec('COMMIT')
      } catch (error) {
        this.db.exec('ROLLBACK')
        throw error
      }
    }
    // 0.17.0 起富文本里的视频也算附件。这类消息很少，只补它们的附件索引。
    if (!this.getMeta('rich_text_videos')) {
      const update = this.db.prepare('UPDATE messages SET attachments_json = ? WHERE message_id = ?')
      const old = this.db.prepare(`SELECT message_id FROM messages WHERE is_recalled = 0
        AND msg_type IN ('TEXT','POST') AND (text_content LIKE '%[视频%' OR text_content LIKE '%[媒体%')`)
      for (const row of old.all()) {
        const attachments = extractMessageAttachments(JSON.parse(this.getRawJson(row.message_id) || 'null'))
        if (attachments.length) update.run(JSON.stringify(attachments.map((a) => a.metadata)), row.message_id)
      }
      this.setMeta('rich_text_videos', '1')
    }
    if (!msgCols.includes('reactions_json')) {
      this.db.exec('BEGIN')
      try {
        this.db.exec(`ALTER TABLE messages ADD COLUMN reactions_json TEXT;
          ALTER TABLE messages ADD COLUMN reactions_at INTEGER`)
        const update = this.db.prepare('UPDATE messages SET reactions_json = ? WHERE message_id = ?')
        for (const row of this.db.prepare('SELECT message_id FROM messages WHERE is_recalled = 0').iterate()) {
          const raw = this.getRawJson(row.message_id)
          if (!raw) continue
          let message
          try {
            message = JSON.parse(raw)
          } catch {
            continue
          }
          const reactions = normalizeReactions(message?.reactions)
          if (reactions?.length) update.run(JSON.stringify(reactions), row.message_id)
        }
        this.db.exec('COMMIT')
      } catch (error) {
        this.db.exec('ROLLBACK')
        throw error
      }
    }
    if (!msgCols.includes('edit_version')) {
      this.db.exec('BEGIN')
      try {
        this.db.exec(`ALTER TABLE messages ADD COLUMN edit_version INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE messages ADD COLUMN edited_at INTEGER`)
        const update = this.db.prepare('UPDATE messages SET edit_version = ?, edited_at = ? WHERE message_id = ?')
        for (const row of this.db.prepare('SELECT message_id FROM messages').iterate()) {
          const raw = this.getRawJson(row.message_id)
          if (!raw) continue
          let message
          try {
            message = JSON.parse(raw)
          } catch {
            continue
          }
          const { editVersion, editedAt } = editOf(message)
          if (editVersion) update.run(editVersion, editedAt, row.message_id)
        }
        this.db.exec('COMMIT')
      } catch (error) {
        this.db.exec('ROLLBACK')
        throw error
      }
    }
    if (!msgCols.includes('open_message_id')) {
      this.db.exec(`ALTER TABLE messages ADD COLUMN open_message_id TEXT NOT NULL DEFAULT ''`)
    }
    if (!msgCols.includes('seq')) {
      this.db.exec(`ALTER TABLE messages ADD COLUMN seq INTEGER NOT NULL DEFAULT 0`)
    }
    if (!msgCols.includes('mentions_json')) {
      this.db.exec(`ALTER TABLE messages ADD COLUMN mentions_json TEXT NOT NULL DEFAULT '[]'`)
    }
    if (!msgCols.includes('is_at_all')) {
      this.db.exec(`ALTER TABLE messages ADD COLUMN is_at_all INTEGER NOT NULL DEFAULT 0`)
    }
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_open_message_id ON messages(open_message_id)`)
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_seq ON messages(seq)`)

    const tokCols = this.db
      .prepare(`PRAGMA table_info(access_tokens)`)
      .all()
      .map((c) => c.name)
    if (!tokCols.includes('scope')) {
      this.db.exec(`ALTER TABLE access_tokens ADD COLUMN scope TEXT NOT NULL DEFAULT 'read'`)
    }

    // 为历史 seq = 0 的消息按 create_time ASC, rowid ASC 补齐单调递增序号
    const maxSeqRow = this.db.prepare(`SELECT MAX(seq) AS maxSeq FROM messages`).get()
    let currentSeq = Math.max(Number(this.getMeta('message_seq') || 0), Number(maxSeqRow?.maxSeq || 0))
    const zeroRows = this.db
      .prepare(`SELECT message_id FROM messages WHERE seq = 0 ORDER BY create_time ASC, rowid ASC`)
      .all()
    if (zeroRows.length > 0) {
      const assignSeq = this.db.prepare(`UPDATE messages SET seq = ? WHERE message_id = ?`)
      this.db.exec('BEGIN')
      try {
        for (const r of zeroRows) {
          currentSeq += 1
          assignSeq.run(currentSeq, r.message_id)
        }
        this.setMeta('message_seq', String(currentSeq))
        this.db.exec('COMMIT')
      } catch (err) {
        this.db.exec('ROLLBACK')
        throw err
      }
    } else if (currentSeq > Number(this.getMeta('message_seq') || 0)) {
      this.setMeta('message_seq', String(currentSeq))
    }
  }

  getLatestSeq() {
    const metaSeq = Number(this.getMeta('message_seq') || 0)
    const row = this.db.prepare(`SELECT MAX(seq) AS maxSeq FROM messages`).get()
    return Math.max(metaSeq, Number(row?.maxSeq || 0))
  }

  // change 说明发生了什么：edited 为发送人编辑，recalled 为撤回，content 为正文因其他原因变化，例如机器人刷新卡片。
  recordMessageUpdate(row, anchor, change) {
    if (row.isRecalled) {
      this.db.prepare('DELETE FROM message_updates WHERE message_id = ?').run(row.messageId)
    }
    this.insertUpdate ??= this.db.prepare(`
      INSERT INTO message_updates
        (anchor_seq, message_id, text_content, is_recalled, update_time, change, edit_version, edited_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const { lastInsertRowid } = this.insertUpdate.run(
      anchor,
      row.messageId,
      row.textContent,
      row.isRecalled,
      row.updateTime,
      change,
      row.editVersion,
      row.editedAt
    )
    return { ...row, type: 'update', change, anchor, revision: lastInsertRowid }
  }

  // 保留截断位置。此后即使用户清理了其他会话，仍能发现早期丢失的更新。
  pruneMessageUpdates() {
    const last = this.db
      .prepare('SELECT anchor_seq AS anchor, revision FROM message_updates ORDER BY revision DESC LIMIT 1 OFFSET ?')
      .get(REPLAY_LIMIT)
    if (!last) return
    this.setMeta('pruned_update_cursor', JSON.stringify(last))
    this.db.prepare('DELETE FROM message_updates WHERE revision <= ?').run(last.revision)
  }

  // 新消息复用持久化的 seq。编辑和撤回按提交时最新的 seq 及修订序号排序。
  replayEvents({ seq, revision }) {
    const pruned = JSON.parse(this.getMeta('pruned_update_cursor') || 'null')
    const lostUpdates = pruned && (pruned.anchor > seq || (pruned.anchor === seq && pruned.revision > revision))
    const visible = `m.chat_id NOT IN (SELECT match_value FROM excluded_chats WHERE match_type = 'id')
      AND TRIM(m.chat_name) NOT IN (SELECT match_value FROM excluded_chats WHERE match_type = 'name')`
    const recentMessages = this.db.prepare(`
      SELECT m.seq AS anchor, 0 AS revision, m.message_id AS messageId, m.chat_id AS chatId
      FROM messages m WHERE m.seq > ? AND ${visible}
      ORDER BY m.seq DESC LIMIT ?
    `)
    const recentUpdates = this.db.prepare(`
      SELECT u.anchor_seq AS anchor, u.revision, m.message_id AS messageId, m.chat_id AS chatId,
             m.seq, u.text_content AS textContent, u.is_recalled AS isRecalled, u.update_time AS updateTime,
             u.change, u.edit_version AS editVersion, u.edited_at AS editedAt
      FROM message_updates u JOIN messages m ON m.message_id = u.message_id
      WHERE (u.anchor_seq, u.revision) > (?, ?) AND ${visible}
      ORDER BY u.revision DESC LIMIT ?
    `)
    const messages = recentMessages.all(lostUpdates ? pruned.anchor : seq, REPLAY_LIMIT + 1)
    const updates = recentUpdates.all(seq, revision, REPLAY_LIMIT + 1)
    const rows = messages.concat(updates).sort((a, b) => b.anchor - a.anchor || b.revision - a.revision)
    const missing = rows[REPLAY_LIMIT] || (lostUpdates && pruned)
    const replay = rows
      .slice(0, REPLAY_LIMIT)
      .reverse()
      .map((row) => ({
        ...row,
        type: row.revision ? 'update' : 'message',
      }))
    if (missing) {
      const sameSeq = (lostUpdates && pruned.anchor === seq) || updates.some((row) => row.anchor === seq)
      replay.unshift({ type: 'gap', fromSeq: sameSeq ? seq : seq + 1, toSeq: missing.anchor })
    }
    return replay
  }

  getCurrentUser() {
    const raw = this.getMeta('current_user')
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || !parsed.userId) return null
      const userId = String(parsed.userId)
      let name = String(parsed.name || '')
      let enName = String(parsed.enName || '')
      let alias = String(parsed.alias || '')
      if (!name || !enName) {
        const ch = this.db
          .prepare(`SELECT name, en_name AS enName, alias FROM chatters WHERE chatter_id = ?`)
          .get(userId)
        if (ch) {
          if (!name && ch.name) name = String(ch.name)
          if (!enName && ch.enName) enName = String(ch.enName)
          if (!alias && ch.alias) alias = String(ch.alias)
        }
      }
      return {
        userId,
        name,
        enName,
        alias,
        tenantId: String(parsed.tenantId || ''),
        updatedAt: Number(parsed.updatedAt || 0) || null,
      }
    } catch {
      return null
    }
  }

  setCurrentUser(user = {}) {
    const userId = String(user?.userId || user?.id || '').trim()
    if (!userId) return null
    const now = Date.now()
    const existing = this.getCurrentUser()
    const sameUser = existing && existing.userId === userId
    const saved = {
      userId,
      name: String(user?.name || (sameUser ? existing.name : '') || '').trim(),
      enName: String(user?.enName || (sameUser ? existing.enName : '') || '').trim(),
      alias: String(user?.alias || (sameUser ? existing.alias : '') || '').trim(),
      tenantId: String(user?.tenantId || (sameUser ? existing.tenantId : '') || '').trim(),
      updatedAt: now,
    }
    this.setMeta('current_user', JSON.stringify(saved))
    if (saved.name || saved.enName) {
      this.db
        .prepare(
          `INSERT INTO chatters (chatter_id, name, en_name, alias, chatter_type, avatar_key, raw_json, updated_at)
           VALUES (?, ?, ?, ?, 'user', '', NULL, ?)
           ON CONFLICT(chatter_id) DO UPDATE SET
             name = CASE WHEN excluded.name != '' THEN excluded.name ELSE chatters.name END,
             en_name = CASE WHEN excluded.en_name != '' THEN excluded.en_name ELSE chatters.en_name END,
             alias = CASE WHEN excluded.alias != '' THEN excluded.alias ELSE chatters.alias END,
             updated_at = excluded.updated_at`
        )
        .run(saved.userId, saved.name, saved.enName, saved.alias, now)
    }
    return this.getCurrentUser()
  }

  getIdempotencyRecord(key) {
    const cleanKey = String(key || '').trim()
    if (!cleanKey) return null
    const row = this.db
      .prepare(
        `SELECT key, action, request_hash AS requestHash, response_json AS responseJson, created_at AS createdAt
         FROM idempotency_keys
         WHERE key = ?`
      )
      .get(cleanKey)
    if (!row) return null
    try {
      return {
        key: String(row.key),
        action: String(row.action || ''),
        requestHash: String(row.requestHash || ''),
        response: JSON.parse(String(row.responseJson || '{}')),
        createdAt: Number(row.createdAt || 0),
      }
    } catch {
      return null
    }
  }

  saveIdempotencyRecord({ key, action = '', requestHash = '', response = {} }) {
    const cleanKey = String(key || '').trim()
    if (!cleanKey) return false
    const now = Date.now()
    const cutoff = now - 7 * 24 * 60 * 60 * 1000
    this.db.prepare(`DELETE FROM idempotency_keys WHERE created_at < ?`).run(cutoff)
    this.db
      .prepare(
        `INSERT INTO idempotency_keys (key, action, request_hash, response_json, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           action = excluded.action,
           request_hash = excluded.request_hash,
           response_json = excluded.response_json,
           created_at = excluded.created_at`
      )
      .run(cleanKey, String(action || ''), String(requestHash || ''), JSON.stringify(response || {}), now)
    return true
  }

  hydrateMessageRow(row, includeRaw = false) {
    if (!row) return row
    const { mentionsJson, attachmentsJson, reactionsJson, isAtAll, seq, senderType, ...rest } = row
    let mentions = []
    if (typeof mentionsJson === 'string' && mentionsJson && mentionsJson !== '[]') {
      try {
        const parsed = JSON.parse(mentionsJson)
        if (Array.isArray(parsed)) {
          mentions = parsed
        }
      } catch {}
    }
    return {
      ...rest,
      attachments: row.isRecalled ? [] : JSON.parse(attachmentsJson || '[]'),
      reactions: row.isRecalled ? [] : JSON.parse(reactionsJson || '[]'),
      ...(includeRaw ? { rawJson: this.getRawJson(row.messageId) } : {}),
      seq: Number(seq || 0),
      senderType: String(senderType || ''),
      mentions,
      isAtAll: Boolean(isAtAll),
    }
  }

  getMeta(key) {
    const row = this.db.prepare(`SELECT value FROM fms_meta WHERE key = ?`).get(String(key))
    return row ? String(row.value) : null
  }

  setMeta(key, value) {
    this.db
      .prepare(
        `INSERT INTO fms_meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(String(key), String(value ?? ''))
  }

  setChatOpenId(chatId, openChatId) {
    const id = String(chatId || '').trim()
    const oid = String(openChatId || '').trim()
    if (!id || !oid) return false
    const now = Date.now()
    this.db
      .prepare(
        `INSERT INTO chats (chat_id, open_chat_id, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(chat_id) DO UPDATE SET
           open_chat_id = excluded.open_chat_id,
           updated_at = excluded.updated_at`
      )
      .run(id, oid, now)
    return true
  }

  setMessageOpenId(messageId, openMessageId) {
    const id = String(messageId || '').trim()
    const oid = String(openMessageId || '').trim()
    if (!id || !oid) return false
    const res = this.db.prepare(`UPDATE messages SET open_message_id = ? WHERE message_id = ?`).run(oid, id)
    if (Number(res.changes || 0) === 0) {
      this.pendingOpenMessageIds.set(id, oid)
      if (this.pendingOpenMessageIds.size > 500) {
        const firstKey = this.pendingOpenMessageIds.keys().next().value
        if (firstKey) this.pendingOpenMessageIds.delete(firstKey)
      }
    }
    return true
  }

  recordWriteAudit({
    tokenId = '',
    tokenName = '',
    tokenPrefix = '',
    action = '',
    targetChatId = '',
    summary = '',
    status = 'ok',
    error = '',
  } = {}) {
    this.db
      .prepare(
        `INSERT INTO write_audit_logs (
           token_id, token_name, token_prefix, action, target_chat_id, summary, status, error, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        String(tokenId || ''),
        String(tokenName || ''),
        String(tokenPrefix || ''),
        String(action || ''),
        String(targetChatId || ''),
        String(summary || '').slice(0, 1000),
        String(status || 'ok'),
        String(error || '').slice(0, 1000),
        Date.now()
      )
  }

  listWriteAuditLogs({ limit = 50, offset = 0 } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200)
    const safeOffset = Math.max(Number(offset) || 0, 0)
    return this.db
      .prepare(
        `SELECT
           id,
           token_id AS tokenId,
           token_name AS tokenName,
           token_prefix AS tokenPrefix,
           action,
           target_chat_id AS targetChatId,
           summary,
           status,
           error,
           created_at AS createdAt
         FROM write_audit_logs
         ORDER BY created_at DESC, id DESC
         LIMIT ? OFFSET ?`
      )
      .all(safeLimit, safeOffset)
  }

  /**
   * 自动迁移旧版单表库（messages 含 raw_json 且无 position 列）：
   * 1. 将所有 raw_json 用 zstd 压缩迁入冷库 fms_raw.db，同时提取 position 标量列；
   * 2. 重建紧凑热表 messages（不含 raw_json）；
   * 3. 执行 VACUUM 立即回收 85%+ 历史膨胀空间。
   */
  migrateHotColdIfNeeded() {
    const cols = this.db
      .prepare(`PRAGMA table_info(messages)`)
      .all()
      .map((c) => c.name)
    const hasRawJson = cols.includes('raw_json')
    const hasPosition = cols.includes('position')

    if (!hasRawJson && hasPosition) {
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_chat_pos ON messages(chat_id, position)`)
      return
    }

    if (hasRawJson) {
      const now = Date.now()
      const rows = this.db
        .prepare(`SELECT message_id, chat_id, raw_json FROM messages WHERE raw_json IS NOT NULL`)
        .all()

      const upsertCold = this.coldDb.prepare(`
        INSERT INTO message_raw (message_id, chat_id, encoding, raw_blob, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(message_id) DO UPDATE SET
          chat_id = excluded.chat_id,
          encoding = excluded.encoding,
          raw_blob = excluded.raw_blob,
          updated_at = excluded.updated_at
      `)

      this.coldDb.exec('BEGIN')
      try {
        for (const r of rows) {
          const { encoding, blob } = compressRawJson(r.raw_json)
          upsertCold.run(r.message_id, r.chat_id, encoding, blob, now)
        }
        this.coldDb.exec('COMMIT')
      } catch (err) {
        this.coldDb.exec('ROLLBACK')
        throw err
      }

      // 删掉旧触发器（如果存在），重建不含 raw_json 的紧凑热表
      this.db.exec(`
        DROP TRIGGER IF EXISTS trg_messages_ai;
        DROP TRIGGER IF EXISTS trg_messages_ad;
        DROP TRIGGER IF EXISTS trg_messages_au;
        DROP TABLE IF EXISTS messages_fts;
      `)

      this.db.exec('BEGIN')
      try {
        this.db.exec(`
          CREATE TABLE messages_new (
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
            position INTEGER NOT NULL DEFAULT 0,
            is_recalled INTEGER NOT NULL DEFAULT 0,
            create_time INTEGER NOT NULL,
            update_time INTEGER NOT NULL,
            ingested_at INTEGER NOT NULL
          );

          INSERT INTO messages_new (
            message_id, chat_id, sender_id, sender_name, chat_name, msg_type,
            text_content, root_id, parent_id, thread_id, position,
            is_recalled, create_time, update_time, ingested_at
          )
          SELECT
            message_id, chat_id, sender_id, sender_name, chat_name, msg_type,
            text_content, root_id, parent_id, thread_id,
            COALESCE(CAST(json_extract(raw_json, '$.position') AS INTEGER), 0),
            is_recalled, create_time, update_time, ingested_at
          FROM messages;

          DROP TABLE messages;
          ALTER TABLE messages_new RENAME TO messages;

          CREATE INDEX idx_messages_chat_time ON messages(chat_id, create_time DESC);
          CREATE INDEX idx_messages_sender_time ON messages(sender_id, create_time DESC);
          CREATE INDEX idx_messages_create_time ON messages(create_time DESC);
          CREATE INDEX idx_messages_chat_pos ON messages(chat_id, position);
        `)
        this.db.exec('COMMIT')
      } catch (err) {
        this.db.exec('ROLLBACK')
        throw err
      }

      if (this.dbPath !== ':memory:') {
        this.db.exec('VACUUM')
      }
      console.log(`[FMS] migrated ${rows.length} raw_json blobs to cold store (${path.basename(this.coldDbPath)})`)
    } else if (!hasPosition) {
      this.db.exec(`
        ALTER TABLE messages ADD COLUMN position INTEGER NOT NULL DEFAULT 0;
        CREATE INDEX IF NOT EXISTS idx_messages_chat_pos ON messages(chat_id, position);
      `)
    }
  }

  ensureFtsIndex() {
    const ftsExists = Boolean(
      this.db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts'`).get()
    )

    this.db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        text_content,
        sender_name,
        chat_name,
        content='messages',
        content_rowid='rowid',
        tokenize='trigram'
      );

      CREATE TRIGGER IF NOT EXISTS trg_messages_ai AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(rowid, text_content, sender_name, chat_name)
        VALUES (new.rowid, new.text_content, new.sender_name, new.chat_name);
      END;

      CREATE TRIGGER IF NOT EXISTS trg_messages_ad AFTER DELETE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, text_content, sender_name, chat_name)
        VALUES('delete', old.rowid, old.text_content, old.sender_name, old.chat_name);
      END;

      CREATE TRIGGER IF NOT EXISTS trg_messages_au AFTER UPDATE OF text_content, sender_name, chat_name ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, text_content, sender_name, chat_name)
        VALUES('delete', old.rowid, old.text_content, old.sender_name, old.chat_name);
        INSERT INTO messages_fts(rowid, text_content, sender_name, chat_name)
        VALUES (new.rowid, new.text_content, new.sender_name, new.chat_name);
      END;
    `)

    if (!ftsExists) {
      const msgCount = Number(this.db.prepare(`SELECT COUNT(*) AS c FROM messages`).get()?.c || 0)
      if (msgCount > 0) {
        this.db.exec(`INSERT INTO messages_fts(messages_fts) VALUES('rebuild')`)
      }
    }
  }

  seedDefaultExclusionsIfNeeded() {
    const seeded = this.db.prepare(`SELECT value FROM fms_meta WHERE key = 'default_exclusions_seeded'`).get()
    if (seeded) return

    let purgedTotal = 0
    for (const name of DEFAULT_EXCLUDED_CHAT_NAMES) {
      const res = this.addExclusion({ matchType: 'name', matchValue: name, chatName: name, purge: true })
      purgedTotal += res.purgedMessages
    }
    this.db
      .prepare(
        `INSERT INTO fms_meta (key, value) VALUES ('default_exclusions_seeded', '1')
         ON CONFLICT(key) DO UPDATE SET value = '1'`
      )
      .run()
    if (purgedTotal > 0 && this.dbPath !== ':memory:') {
      this.db.exec('VACUUM')
      this.coldDb.exec('VACUUM')
      console.log(`[FMS] seeded default excluded chats and purged ${purgedTotal} noisy messages`)
    }
  }

  close() {
    this.db.close()
    this.coldDb.close()
  }

  // ============== 噪音群排除管理 ==============

  listExclusions() {
    return this.db
      .prepare(
        `SELECT rule_key AS ruleKey, match_type AS matchType, match_value AS matchValue,
                chat_name AS chatName, created_at AS createdAt
         FROM excluded_chats
         ORDER BY created_at DESC, rule_key ASC`
      )
      .all()
  }

  getExcludedChatIds() {
    return this.db
      .prepare(`SELECT match_value AS chatId FROM excluded_chats WHERE match_type = 'id'`)
      .all()
      .map((r) => String(r.chatId))
  }

  loadExclusionMatcher() {
    const rows = this.db.prepare(`SELECT match_type, match_value FROM excluded_chats`).all()
    const idSet = new Set()
    const nameSet = new Set()
    for (const r of rows) {
      if (r.match_type === 'id') idSet.add(String(r.match_value))
      else if (r.match_type === 'name') nameSet.add(String(r.match_value).trim())
    }
    return { idSet, nameSet }
  }

  addExclusion({ matchType = 'id', matchValue = '', chatName = '', purge = false } = {}) {
    const type = matchType === 'name' ? 'name' : 'id'
    const val = String(matchValue || '').trim()
    if (!val) {
      throw new Error('matchValue is required')
    }
    const now = Date.now()
    const ruleKey = `${type}:${val}`
    let resolvedChatName = String(chatName || '').trim()

    if (type === 'id' && !resolvedChatName) {
      const row = this.db.prepare(`SELECT name FROM chats WHERE chat_id = ?`).get(val)
      if (row?.name) resolvedChatName = String(row.name)
    }

    this.db
      .prepare(
        `INSERT INTO excluded_chats (rule_key, match_type, match_value, chat_name, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(rule_key) DO UPDATE SET
           chat_name = CASE WHEN excluded.chat_name != '' THEN excluded.chat_name ELSE excluded_chats.chat_name END`
      )
      .run(ruleKey, type, val, resolvedChatName || (type === 'name' ? val : ''), now)

    // 若按群名添加，同步锁定库内已匹配到的所有 chat_id
    const matchedChatIds = new Set()
    if (type === 'id') {
      matchedChatIds.add(val)
    } else {
      const matchingChats = this.db.prepare(`SELECT chat_id, name FROM chats WHERE name = ?`).all(val)
      for (const c of matchingChats) {
        matchedChatIds.add(String(c.chat_id))
        this.db
          .prepare(
            `INSERT INTO excluded_chats (rule_key, match_type, match_value, chat_name, created_at)
             VALUES (?, 'id', ?, ?, ?)
             ON CONFLICT(rule_key) DO NOTHING`
          )
          .run(`id:${c.chat_id}`, String(c.chat_id), String(c.name || val), now)
      }
    }

    let purgedMessages = 0
    if (purge) {
      for (const cid of matchedChatIds) {
        purgedMessages += this.purgeChat(cid).deletedMessages
      }
    }

    return {
      ruleKey,
      matchType: type,
      matchValue: val,
      matchedChatIds: [...matchedChatIds],
      purgedMessages,
    }
  }

  removeExclusion(ruleKey) {
    const res = this.db.prepare(`DELETE FROM excluded_chats WHERE rule_key = ?`).run(String(ruleKey))
    return Number(res.changes || 0) > 0
  }

  purgeChat(chatId) {
    const id = String(chatId || '').trim()
    if (!id) return { deletedMessages: 0, deletedRaw: 0 }
    let deletedMessages = 0
    this.db.exec('BEGIN')
    try {
      const delMsg = this.db.prepare(`DELETE FROM messages WHERE chat_id = ?`).run(id)
      deletedMessages = Number(delMsg.changes || 0)
      this.db.prepare(`DELETE FROM chats WHERE chat_id = ?`).run(id)
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
    const delRaw = this.coldDb.prepare(`DELETE FROM message_raw WHERE chat_id = ?`).run(id)
    return { deletedMessages, deletedRaw: Number(delRaw.changes || 0) }
  }

  // ============== 冷库 Raw JSON 读写 ==============

  getRawJson(messageId) {
    const row = this.coldDb
      .prepare(`SELECT encoding, raw_blob FROM message_raw WHERE message_id = ?`)
      .get(String(messageId))
    if (!row) return null
    try {
      return decompressRawJson(row.raw_blob, row.encoding)
    } catch {
      return null
    }
  }

  putRawJsonBatch(entries, now = Date.now()) {
    if (!entries || entries.length === 0) return
    const stmt = this.coldDb.prepare(`
      INSERT INTO message_raw (message_id, chat_id, encoding, raw_blob, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(message_id) DO UPDATE SET
        chat_id = excluded.chat_id,
        encoding = excluded.encoding,
        raw_blob = excluded.raw_blob,
        updated_at = excluded.updated_at
    `)
    this.coldDb.exec('BEGIN')
    try {
      for (const item of entries) {
        if (!item.rawJson) continue
        const { encoding, blob } = compressRawJson(item.rawJson)
        stmt.run(item.messageId, item.chatId, encoding, blob, now)
      }
      this.coldDb.exec('COMMIT')
    } catch (err) {
      this.coldDb.exec('ROLLBACK')
      throw err
    }
  }

  // ============== 解析器升级自动重解析 ==============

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
    const rows = this.db.prepare(`SELECT message_id, sender_id, msg_type FROM messages`).all()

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
      SET msg_type = ?, text_content = ?, mentions_json = ?, is_at_all = ?,
          position = CASE WHEN ? > 0 THEN ? ELSE position END
      WHERE message_id = ?
    `)

    let reparsedMessages = 0
    let harvestedChatters = 0

    this.db.exec('BEGIN')
    try {
      for (const row of rows) {
        const rawJson = this.getRawJson(row.message_id)
        if (!rawJson) continue
        let raw
        try {
          raw = JSON.parse(rawJson)
        } catch {
          continue
        }
        const embedded = extractEmbeddedChattersFromMessage(raw)
        for (const ch of embedded) {
          upsertChatter.run(ch.chatterId, ch.name, ch.enName, ch.alias, ch.chatterType, ch.avatarKey, ch.rawJson, now)
          harvestedChatters++
        }
        const msgType = normalizeMsgType(raw.type ?? row.msg_type)
        const textContent = extractReadableText(raw, msgType)
        const { mentions, isAtAll } = extractMentions(raw)
        const pos = Number(raw.position) || 0
        updateMsg.run(msgType, textContent, JSON.stringify(mentions), isAtAll ? 1 : 0, pos, pos, row.message_id)
        reparsedMessages++
      }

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

  // ============== 写入（入口自动过滤噪音群） ==============

  updateReactions({ messageId, chatId, reactions, observedAt }, pending = null) {
    if (!Number.isSafeInteger(observedAt) || observedAt <= 0 || !Array.isArray(reactions)) return
    const json = JSON.stringify(reactions)
    const before =
      this.onEvents && this.db.prepare('SELECT reactions_json FROM messages WHERE message_id = ?').get(messageId)
    const result = this.db
      .prepare(
        `UPDATE messages SET reactions_json = ?, reactions_at = ?
      WHERE message_id = ? AND chat_id = ? AND is_recalled = 0
        AND (reactions_at IS NULL OR reactions_at <= ?)`
      )
      .run(json, observedAt, messageId, chatId, observedAt)
    if (result.changes && before && (before.reactions_json || '[]') !== json) {
      const event = { type: 'reactions', messageId, chatId }
      if (pending) pending.push(event)
      else this.onEvents([event])
    }
  }

  // 私聊头像优先取对方的资料，只有 chatter 变化时也需要比较对应会话。
  trackChatChanges(chats, chatters) {
    if (!this.onEvents || (!chats.length && !chatters.length)) return null
    const current = this.db.prepare(`
      SELECT c.chat_id AS chatId, c.name, COALESCE(NULLIF(peer.avatar_key, ''), c.avatar_key) AS avatarKey
      FROM chats c LEFT JOIN chatters peer ON c.is_p2p = 1 AND peer.chatter_id = c.peer_id
      WHERE c.chat_id IN (SELECT value FROM json_each(?))
        OR (c.is_p2p = 1 AND c.peer_id IN (SELECT value FROM json_each(?)))
    `)
    const ids = JSON.stringify(chats.map((chat) => chat.chatId))
    const peers = JSON.stringify(chatters.map((chatter) => chatter.chatterId))
    const previous = new Map(current.all(ids, peers).map((chat) => [chat.chatId, chat]))
    return function changedChats() {
      return current.all(ids, peers).filter((chat) => {
        const before = previous.get(chat.chatId)
        return before && (before.name !== chat.name || before.avatarKey !== chat.avatarKey)
      })
    }
  }

  upsertIngest({ chats = [], chatters = [], messages = [], reactionUpdates = [] }) {
    const now = Date.now()
    const { idSet, nameSet } = this.loadExclusionMatcher()
    const newlyLockedIds = []

    // 1. 先检查本批 chats 是否命中群名排除规则，命中则自动升级绑定 chat_id
    const keptChats = []
    for (const c of chats) {
      const cleanName = String(c.name || '').trim()
      if (idSet.has(c.chatId)) {
        continue
      }
      if (cleanName && nameSet.has(cleanName)) {
        idSet.add(c.chatId)
        newlyLockedIds.push({ chatId: c.chatId, name: cleanName })
        continue
      }
      keptChats.push(c)
    }

    // 2. 过滤屏蔽群的消息（0 落盘、0 建索引、0 冷存）
    const keptMessages = []
    let skippedExcluded = 0
    for (const m of messages) {
      const cleanChatName = String(m.chatName || '').trim()
      if (idSet.has(m.chatId)) {
        skippedExcluded++
        continue
      }
      if (cleanChatName && nameSet.has(cleanChatName)) {
        idSet.add(m.chatId)
        newlyLockedIds.push({ chatId: m.chatId, name: cleanChatName })
        skippedExcluded++
        continue
      }
      keptMessages.push(m)
    }

    const lockExcludedId = this.db.prepare(`
      INSERT INTO excluded_chats (rule_key, match_type, match_value, chat_name, created_at)
      VALUES (?, 'id', ?, ?, ?)
      ON CONFLICT(rule_key) DO NOTHING
    `)

    const upsertChat = this.db.prepare(`
      INSERT INTO chats (chat_id, name, chat_type, chat_mode, is_p2p, peer_id, avatar_key, chatter_count, last_message_time, raw_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(chat_id) DO UPDATE SET
        name = CASE WHEN excluded.name != '' THEN excluded.name ELSE chats.name END,
        chat_type = excluded.chat_type,
        chat_mode = CASE WHEN excluded.chat_mode > 1 THEN excluded.chat_mode ELSE chats.chat_mode END,
        is_p2p = excluded.is_p2p,
        peer_id = COALESCE(NULLIF(excluded.peer_id, ''), chats.peer_id),
        avatar_key = COALESCE(NULLIF(excluded.avatar_key, ''), chats.avatar_key),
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
    const lookupMessage = this.db.prepare(`
      SELECT seq, text_content, is_recalled, edit_version, reactions_json FROM messages WHERE message_id = ?
    `)
    const events = []
    const changedChats = this.trackChatChanges(keptChats, chatters)

    const upsertMessage = this.db.prepare(`
      INSERT INTO messages (
        message_id, seq, chat_id, sender_id, sender_name, chat_name, msg_type,
        text_content, mentions_json, is_at_all, root_id, parent_id, thread_id, position, is_recalled,
        create_time, update_time, ingested_at, attachments_json, sticker_hash, reactions_json,
        edit_version, edited_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(message_id) DO UPDATE SET
        seq = CASE WHEN messages.seq > 0 THEN messages.seq ELSE excluded.seq END,
        sender_name = CASE WHEN excluded.sender_name != '' THEN excluded.sender_name ELSE messages.sender_name END,
        chat_name = CASE WHEN excluded.chat_name != '' THEN excluded.chat_name ELSE messages.chat_name END,
        msg_type = excluded.msg_type,
        text_content = CASE WHEN excluded.is_recalled THEN excluded.text_content
                            WHEN messages.is_recalled OR excluded.update_time < messages.update_time THEN messages.text_content
                            WHEN excluded.edit_version < messages.edit_version
                              AND excluded.update_time = messages.update_time THEN messages.text_content
                            WHEN excluded.text_content != '' THEN excluded.text_content ELSE messages.text_content END,
        mentions_json = CASE WHEN excluded.mentions_json != '[]' THEN excluded.mentions_json ELSE messages.mentions_json END,
        is_at_all = MAX(messages.is_at_all, excluded.is_at_all),
        root_id = CASE WHEN messages.root_id = '' THEN excluded.root_id ELSE messages.root_id END,
        parent_id = CASE WHEN messages.parent_id = '' THEN excluded.parent_id ELSE messages.parent_id END,
        thread_id = CASE WHEN messages.thread_id = '' THEN excluded.thread_id ELSE messages.thread_id END,
        position = CASE WHEN excluded.position > 0 THEN excluded.position ELSE messages.position END,
        is_recalled = MAX(messages.is_recalled, excluded.is_recalled),
        attachments_json = excluded.attachments_json,
        sticker_hash = excluded.sticker_hash,
        reactions_json = CASE WHEN messages.reactions_at IS NULL THEN COALESCE(excluded.reactions_json, messages.reactions_json)
                              ELSE messages.reactions_json END,
        update_time = MAX(messages.update_time, excluded.update_time),
        edited_at = CASE WHEN excluded.edit_version > messages.edit_version THEN excluded.edited_at ELSE messages.edited_at END,
        edit_version = MAX(messages.edit_version, excluded.edit_version)
      RETURNING message_id AS messageId, chat_id AS chatId, seq, text_content AS textContent,
                is_recalled AS isRecalled, update_time AS updateTime, edit_version AS editVersion,
                edited_at AS editedAt, reactions_json AS reactionsJson
    `)

    const touchChatLastTime = this.db.prepare(`
      INSERT INTO chats (chat_id, name, chat_type, is_p2p, chatter_count, last_message_time, raw_json, updated_at)
      VALUES (?, ?, 'group', 0, 0, ?, NULL, ?)
      ON CONFLICT(chat_id) DO UPDATE SET
        last_message_time = MAX(COALESCE(chats.last_message_time, 0), excluded.last_message_time),
        updated_at = excluded.updated_at
    `)

    let currentSeq = this.getLatestSeq()
    let seqAdvanced = false

    this.db.exec('BEGIN')
    try {
      for (const item of newlyLockedIds) {
        lockExcludedId.run(`id:${item.chatId}`, item.chatId, item.name, now)
      }
      for (const c of keptChats) {
        upsertChat.run(
          c.chatId,
          c.name,
          c.chatType,
          Number(c.chatMode) || 1,
          c.isP2p,
          c.peerId || '',
          c.avatarKey || '',
          c.chatterCount,
          c.lastMessageTime,
          c.rawJson,
          now
        )
      }
      for (const ch of chatters) {
        upsertChatter.run(ch.chatterId, ch.name, ch.enName, ch.alias, ch.chatterType, ch.avatarKey, ch.rawJson, now)
      }
      for (const m of keptMessages) {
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
        const previous = lookupMessage.get(m.messageId)
        let assignedSeq = Number(previous?.seq || 0)
        if (assignedSeq <= 0) {
          currentSeq += 1
          assignedSeq = currentSeq
          seqAdvanced = true
        }
        const mentionsJson = JSON.stringify(Array.isArray(m.mentions) ? m.mentions : [])
        const isAtAllInt = m.isAtAll ? 1 : 0
        const row = upsertMessage.get(
          m.messageId,
          assignedSeq,
          m.chatId,
          m.senderId,
          senderName,
          chatName,
          m.msgType,
          m.textContent,
          mentionsJson,
          isAtAllInt,
          m.rootId,
          m.parentId,
          m.threadId,
          Number(m.position) || 0,
          m.isRecalled,
          m.createTime,
          m.updateTime,
          now,
          JSON.stringify(m.attachments || []),
          m.stickerKey ? hashToken(m.stickerKey) : null,
          m.reactions ? JSON.stringify(m.reactions) : null,
          m.editVersion || 0,
          m.editedAt ?? null
        )
        if (!previous) {
          events.push({ type: 'message', anchor: assignedSeq, messageId: row.messageId, chatId: row.chatId })
        } else {
          const change =
            row.isRecalled !== previous.is_recalled
              ? 'recalled'
              : row.isRecalled
                ? null
                : row.editVersion > previous.edit_version
                  ? 'edited'
                  : row.textContent !== previous.text_content && 'content'
          if (change) events.push(this.recordMessageUpdate(row, currentSeq, change))
          if (!row.isRecalled && (previous.reactions_json || '[]') !== (row.reactionsJson || '[]')) {
            events.push({ type: 'reactions', messageId: row.messageId, chatId: row.chatId })
          }
        }
        const pendingOmid = this.pendingOpenMessageIds.get(m.messageId)
        if (pendingOmid) {
          this.db.prepare(`UPDATE messages SET open_message_id = ? WHERE message_id = ?`).run(pendingOmid, m.messageId)
          this.pendingOpenMessageIds.delete(m.messageId)
        }
        touchChatLastTime.run(m.chatId, chatName, m.createTime, now)
      }
      for (const update of reactionUpdates) {
        if (!idSet.has(update.chatId)) this.updateReactions(update, events)
      }
      if (changedChats) {
        for (const { chatId } of changedChats()) events.push({ type: 'chat', chatId })
      }
      if (events.some((event) => event.type === 'update')) this.pruneMessageUpdates()
      if (seqAdvanced) {
        this.setMeta('message_seq', String(currentSeq))
      }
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
      if (keptChats.length > 0) {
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

    if (events.length) this.onEvents?.(events)

    // 3. 压缩 raw_json 写入独立冷库（不影响热表 B-Tree）
    if (keptMessages.length > 0) {
      this.putRawJsonBatch(keptMessages, now)
    }

    return {
      chats: keptChats.length,
      chatters: chatters.length,
      messages: keptMessages.length,
      skippedExcluded,
    }
  }

  // ============== Access Token 管理 ==============

  createAccessToken(name, scope = 'read') {
    const normalizedScope = scope === 'write' ? 'write' : 'read'
    const id = crypto.randomUUID()
    const token = `fms_${crypto.randomBytes(24).toString('hex')}`
    const tokenHash = hashToken(token)
    const tokenPrefix = token.slice(0, 12)
    const createdAt = Date.now()
    this.db
      .prepare(
        `INSERT INTO access_tokens (id, name, scope, token_hash, token_prefix, created_at) VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(id, String(name || 'default'), normalizedScope, tokenHash, tokenPrefix, createdAt)

    return { id, name: String(name || 'default'), scope: normalizedScope, token, tokenPrefix, createdAt }
  }

  listAccessTokens() {
    return this.db
      .prepare(
        `SELECT id, name, scope, token_prefix AS tokenPrefix, created_at AS createdAt, last_used_at AS lastUsedAt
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
    if (res.changes) this.onTokenRevoked?.(id)
    return Number(res.changes || 0) > 0
  }

  isAccessTokenActive(id) {
    return Boolean(this.db.prepare('SELECT 1 FROM access_tokens WHERE id = ? AND revoked_at IS NULL').get(id))
  }

  verifyAccessToken(rawToken) {
    if (typeof rawToken !== 'string' || !rawToken.trim()) {
      return null
    }
    const tokenHash = hashToken(rawToken.trim())
    const row = this.db
      .prepare(
        `SELECT id, name, scope, token_prefix AS tokenPrefix FROM access_tokens WHERE token_hash = ? AND revoked_at IS NULL`
      )
      .get(tokenHash)
    if (!row) {
      return null
    }
    this.db.prepare(`UPDATE access_tokens SET last_used_at = ? WHERE id = ?`).run(Date.now(), row.id)
    return {
      ...row,
      scope: row.scope === 'write' ? 'write' : 'read',
    }
  }

  // ============== 查询接口 ==============

  // 守护进程会周期性访问 /health，避免每次都扫描消息表做类型分组和时间统计。
  getHealthStats() {
    return this.db
      .prepare(
        `
      SELECT (SELECT COUNT(*) FROM messages) AS messages,
             (SELECT COUNT(*) FROM chats) AS chats,
             (SELECT COUNT(*) FROM chatters) AS chatters
    `
      )
      .get()
  }

  getStats() {
    const msgRow = this.db
      .prepare(
        `SELECT COUNT(*) AS count, MIN(create_time) AS earliestTime, MAX(create_time) AS latestTime FROM messages`
      )
      .get()
    const chatRow = this.db.prepare(`SELECT COUNT(*) AS count FROM chats`).get()
    const chatterRow = this.db.prepare(`SELECT COUNT(*) AS count FROM chatters`).get()
    const tokenRow = this.db.prepare(`SELECT COUNT(*) AS count FROM access_tokens WHERE revoked_at IS NULL`).get()
    const excludedRow = this.db.prepare(`SELECT COUNT(*) AS count FROM excluded_chats`).get()
    const byType = this.db
      .prepare(
        `SELECT msg_type AS msgType, COUNT(*) AS count
         FROM messages
         GROUP BY msg_type
         ORDER BY count DESC`
      )
      .all()
      .map((row) => ({ msgType: String(row.msgType || 'UNKNOWN'), count: Number(row.count || 0) }))

    let hotDbBytes = null
    let coldDbBytes = null
    if (this.dbPath !== ':memory:') {
      try {
        hotDbBytes = fs.statSync(this.dbPath).size
      } catch {}
      try {
        coldDbBytes = fs.statSync(this.coldDbPath).size
      } catch {}
    }

    return {
      messages: Number(msgRow?.count || 0),
      chats: Number(chatRow?.count || 0),
      chatters: Number(chatterRow?.count || 0),
      activeTokens: Number(tokenRow?.count || 0),
      excludedRules: Number(excludedRow?.count || 0),
      latestSeq: this.getLatestSeq(),
      earliestMessageTime: msgRow?.earliestTime ?? null,
      latestMessageTime: msgRow?.latestTime ?? null,
      byType,
      hotDbBytes,
      coldDbBytes,
      ftsEnabled: true,
    }
  }

  listChats({ q = '', chatId = '', limit = 50, offset = 0 } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200)
    const safeOffset = Math.max(Number(offset) || 0, 0)
    const keyword = String(q || '').trim()

    const where = chatId
      ? 'WHERE c.chat_id = ?'
      : keyword
        ? `WHERE c.name LIKE ? OR c.chat_id = ? OR c.open_chat_id = ?`
        : ''
    const params = chatId ? [chatId] : keyword ? [`%${keyword}%`, keyword, keyword] : []

    return this.db
      .prepare(
        `SELECT
           c.chat_id AS chatId,
           c.open_chat_id AS openChatId,
           c.name,
           c.chat_type AS chatType,
           c.chat_mode AS chatMode,
           c.is_p2p AS isP2p,
           COALESCE(NULLIF(peer.avatar_key, ''), c.avatar_key) AS avatarKey,
           c.chatter_count AS chatterCount,
           c.last_message_time AS lastMessageTime,
           (SELECT COUNT(*) FROM messages m WHERE m.chat_id = c.chat_id) AS messageCount,
           (SELECT m.text_content FROM messages m WHERE m.chat_id = c.chat_id ORDER BY m.create_time DESC LIMIT 1) AS lastMessagePreview
         FROM chats c
         LEFT JOIN chatters peer ON c.is_p2p = 1 AND peer.chatter_id = c.peer_id
         ${where}
         ORDER BY COALESCE(c.last_message_time, 0) DESC
         LIMIT ? OFFSET ?`
      )
      .all(...params, safeLimit, safeOffset)
      .map((row) => ({
        ...row,
        chatMode: Number(row.chatMode || 1),
        isTopicGroup: Number(row.chatMode) === 3,
      }))
  }

  getAvatar(entity, id) {
    if (entity === 'chatters') {
      return this.db
        .prepare('SELECT chatter_id AS entityId, avatar_key AS key FROM chatters WHERE chatter_id = ?')
        .get(id)
    }
    return this.db
      .prepare(
        `SELECT CASE WHEN c.is_p2p = 1 THEN COALESCE(NULLIF(c.peer_id, ''), c.chat_id)
        ELSE c.chat_id END AS entityId, COALESCE(NULLIF(peer.avatar_key, ''), c.avatar_key) AS key
      FROM chats c LEFT JOIN chatters peer ON c.is_p2p = 1 AND peer.chatter_id = c.peer_id WHERE c.chat_id = ?`
      )
      .get(id)
  }

  findStickerMessage(key) {
    return this.db
      .prepare(
        `SELECT message_id FROM messages WHERE sticker_hash = ? AND is_recalled = 0
      ORDER BY create_time DESC LIMIT 1`
      )
      .get(hashToken(key))?.message_id
  }

  getChatterDisplayName(chatterId) {
    const id = String(chatterId || '').trim()
    if (!id) return ''
    const row = this.db
      .prepare(
        `SELECT CASE WHEN alias != '' THEN alias WHEN name != '' THEN name ELSE en_name END AS displayName
         FROM chatters WHERE chatter_id = ?`
      )
      .get(id)
    return row?.displayName ? String(row.displayName) : ''
  }

  getTopicChatIds() {
    return this.db
      .prepare(`SELECT chat_id AS chatId FROM chats WHERE chat_mode = 3`)
      .all()
      .map((r) => String(r.chatId))
  }

  // 会话资料可能比消息先到。按消息表判断，避免水位列表的条数上限误判历史会话。
  getMissingGroupIds(groups) {
    const { idSet, nameSet } = this.loadExclusionMatcher()
    const recorded = this.db.prepare('SELECT 1 FROM messages WHERE chat_id = ? LIMIT 1')
    const meta = this.db.prepare('SELECT name, is_p2p FROM chats WHERE chat_id = ?')
    const missing = new Set()
    for (const group of groups) {
      const id = String(group?.chatId || '').trim()
      if (!id || idSet.has(id) || nameSet.has(String(group.name || '').trim()) || recorded.get(id)) continue
      const chat = meta.get(id)
      if (!chat?.is_p2p && !nameSet.has(chat?.name?.trim())) missing.add(id)
    }
    return [...missing]
  }

  getChatWatermarks(limit = 1000) {
    const safeLimit = Math.min(Math.max(Number(limit) || 1000, 1), 2000)
    const rows = this.db
      .prepare(
        `SELECT
           chat_id AS chatId,
           MAX(position) AS maxPos,
           MAX(create_time) AS lastCreateTime
         FROM messages
         GROUP BY chat_id
         ORDER BY lastCreateTime DESC
         LIMIT ?`
      )
      .all(safeLimit)
    const out = {}
    for (const r of rows) {
      if (!r.chatId) continue
      out[String(r.chatId)] = {
        maxPos: Number(r.maxPos || 0),
        lastTime: Number(r.lastCreateTime || 0),
      }
    }
    return out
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
    regex = '',
    regexFlags = 'i',
    msgType = '',
    since = null,
    until = null,
    sinceSeq = null,
    untilSeq = null,
    limit = 50,
    offset = 0,
    order = '',
    includeRaw = false,
  } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200)
    const safeOffset = Math.max(Number(offset) || 0, 0)
    const hasSinceSeq = sinceSeq !== null && sinceSeq !== undefined && sinceSeq !== ''
    const hasUntilSeq = untilSeq !== null && untilSeq !== undefined && untilSeq !== ''
    const rawOrder = String(order || '')
      .trim()
      .toLowerCase()
    const effectiveOrder = rawOrder || (hasSinceSeq ? 'seq_asc' : 'desc')
    let orderByClause = 'm.create_time DESC, m.seq DESC'
    if (effectiveOrder === 'seq_asc') {
      orderByClause = 'm.seq ASC'
    } else if (effectiveOrder === 'seq_desc') {
      orderByClause = 'm.seq DESC'
    } else if (effectiveOrder === 'asc') {
      orderByClause = 'm.create_time ASC, m.seq ASC'
    }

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
    if (hasSinceSeq) {
      const val = Math.trunc(Number(sinceSeq))
      if (Number.isFinite(val)) {
        conds.push('m.seq > ?')
        params.push(val)
      }
    }
    if (hasUntilSeq) {
      const val = Math.trunc(Number(untilSeq))
      if (Number.isFinite(val)) {
        conds.push('m.seq <= ?')
        params.push(val)
      }
    }

    // 正则模式：优先用 FTS5 trigram 倒排索引粗筛，再用真实 JS RegExp 精筛（零漏召回）
    const regexPattern = String(regex || '').trim()
    if (regexPattern) {
      const { regexp, ftsQuery } = compileSearchRegex(regexPattern, regexFlags)
      const ftsJoin = ftsQuery ? `JOIN messages_fts fts ON fts.rowid = m.rowid` : ''
      const allConds = [...conds]
      const allParams = [...params]
      if (ftsQuery) {
        allConds.push('messages_fts MATCH ?')
        allParams.push(`text_content : (${ftsQuery})`)
      }
      const where = allConds.length > 0 ? `WHERE ${allConds.join(' AND ')}` : ''
      const stmt = this.db.prepare(`
        SELECT ${MESSAGE_COLUMNS}
        ${MESSAGE_JOINS}
        ${ftsJoin}
        ${where}
        ORDER BY ${orderByClause}
      `)

      const matched = []
      let seen = 0
      const need = safeOffset + safeLimit
      for (const row of stmt.iterate(...allParams)) {
        if (regexp.test(row.textContent || '')) {
          if (seen >= safeOffset) {
            matched.push(row)
          }
          seen++
          if (seen >= need) {
            break
          }
        }
      }
      return this.attachRawIfNeeded(matched, includeRaw)
    }

    // 关键词模式：>= 3 码点直接走 FTS5 trigram + 轻量 chats/chatters 字典表兜底（覆盖群改名/联系人改备注）；< 3 码点走紧凑热表扫描
    const keyword = String(q || '').trim()
    if (keyword) {
      const ftsPhrase = buildFtsSubstringQuery(keyword)
      const like = `%${keyword}%`
      if (ftsPhrase) {
        conds.push(
          `(m.rowid IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?) OR m.chat_id IN (SELECT chat_id FROM chats WHERE name LIKE ?) OR m.sender_id IN (SELECT chatter_id FROM chatters WHERE name LIKE ? OR alias LIKE ?))`
        )
        params.push(ftsPhrase, like, like, like)
      } else {
        conds.push('(m.text_content LIKE ? OR m.sender_name LIKE ? OR m.chat_name LIKE ?)')
        params.push(like, like, like)
      }
    }

    const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : ''
    const rows = this.db
      .prepare(
        `SELECT ${MESSAGE_COLUMNS}
         ${MESSAGE_JOINS}
         ${where}
         ORDER BY ${orderByClause}
         LIMIT ? OFFSET ?`
      )
      .all(...params, safeLimit, safeOffset)

    return this.attachRawIfNeeded(rows, includeRaw)
  }

  attachRawIfNeeded(rows, includeRaw) {
    if (!rows || rows.length === 0) {
      return []
    }
    return rows.map((r) => this.hydrateMessageRow(r, includeRaw))
  }

  getMessageById(messageId, includeRaw = true) {
    const id = String(messageId || '').trim()
    if (!id) return null
    this.byMessageId ??= this.db.prepare(`SELECT ${MESSAGE_COLUMNS} ${MESSAGE_JOINS} WHERE m.message_id = ?`)
    let row = this.byMessageId.get(id)
    if (!row && id.startsWith('om_')) {
      this.byOpenMessageId ??= this.db.prepare(`SELECT ${MESSAGE_COLUMNS} ${MESSAGE_JOINS} WHERE m.open_message_id = ?`)
      row = this.byOpenMessageId.get(id)
    }

    if (!row) return null
    return this.hydrateMessageRow(row, includeRaw)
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
        `SELECT m.message_id AS messageId, m.seq AS seq, m.chat_id AS chatId, m.sender_id AS senderId,
                COALESCE(NULLIF(m.sender_name, ''), NULLIF(ch.alias, ''), ch.name, '') AS senderName,
                COALESCE(ch.chatter_type, '') AS senderType,
                m.msg_type AS msgType, m.text_content AS textContent, m.attachments_json AS attachmentsJson,
                m.reactions_json AS reactionsJson, m.reactions_at AS reactionsAt,
                m.mentions_json AS mentionsJson, m.is_at_all AS isAtAll, m.is_recalled AS isRecalled, m.create_time AS createTime
         FROM messages m
         LEFT JOIN chatters ch ON ch.chatter_id = m.sender_id
         WHERE m.chat_id = ? AND m.create_time < ?
         ORDER BY m.create_time DESC
         LIMIT ?`
      )
      .all(anchor.chatId, anchor.createTime, safeBefore)
      .reverse()
      .map((r) => this.hydrateMessageRow(r))

    const next = this.db
      .prepare(
        `SELECT m.message_id AS messageId, m.seq AS seq, m.chat_id AS chatId, m.sender_id AS senderId,
                COALESCE(NULLIF(m.sender_name, ''), NULLIF(ch.alias, ''), ch.name, '') AS senderName,
                COALESCE(ch.chatter_type, '') AS senderType,
                m.msg_type AS msgType, m.text_content AS textContent, m.attachments_json AS attachmentsJson,
                m.reactions_json AS reactionsJson, m.reactions_at AS reactionsAt,
                m.mentions_json AS mentionsJson, m.is_at_all AS isAtAll, m.is_recalled AS isRecalled, m.create_time AS createTime
         FROM messages m
         LEFT JOIN chatters ch ON ch.chatter_id = m.sender_id
         WHERE m.chat_id = ? AND m.create_time > ?
         ORDER BY m.create_time ASC
         LIMIT ?`
      )
      .all(anchor.chatId, anchor.createTime, safeAfter)
      .map((r) => this.hydrateMessageRow(r))

    return { anchor, before: prev, after: next }
  }

  getChatMinPosition(chatId) {
    const row = this.db
      .prepare(
        `SELECT MIN(position) AS minPos
         FROM messages
         WHERE chat_id = ? AND position > 0`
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
