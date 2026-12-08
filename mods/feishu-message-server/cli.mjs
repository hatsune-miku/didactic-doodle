import path from 'node:path'
import os from 'node:os'
import { FmsDatabase } from './db.mjs'

function defaultDataDir() {
  if (process.env.FMS_DATA_DIR) {
    return process.env.FMS_DATA_DIR
  }
  if (process.platform === 'win32' && process.env.APPDATA) {
    return path.join(process.env.APPDATA, 'com.miku.wal', 'service-data', 'feishu-message-server')
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'com.miku.wal', 'service-data', 'feishu-message-server')
  }
  return path.join(process.cwd(), 'data')
}

const [cmd, sub, arg] = process.argv.slice(2)
const dbPath = path.join(defaultDataDir(), 'fms.db')
const db = new FmsDatabase(dbPath)

try {
  if (cmd === 'token' && sub === 'create') {
    const created = db.createAccessToken(arg || `cli-${Date.now()}`)
    console.log(JSON.stringify(created, null, 2))
  } else if (cmd === 'token' && sub === 'list') {
    console.log(JSON.stringify(db.listAccessTokens(), null, 2))
  } else if (cmd === 'token' && sub === 'revoke' && arg) {
    const ok = db.revokeAccessToken(arg)
    console.log(JSON.stringify({ ok }))
  } else if (cmd === 'stats') {
    console.log(JSON.stringify(db.getStats(), null, 2))
  } else if (cmd === 'reparse') {
    console.log(JSON.stringify(db.reparseAll(), null, 2))
  } else if (cmd === 'exclude' && sub === 'list') {
    console.log(JSON.stringify(db.listExclusions(), null, 2))
  } else if (cmd === 'exclude' && sub === 'add-name' && arg) {
    console.log(JSON.stringify(db.addExclusion({ matchType: 'name', matchValue: arg, chatName: arg, purge: true }), null, 2))
  } else if (cmd === 'exclude' && sub === 'add-id' && arg) {
    console.log(JSON.stringify(db.addExclusion({ matchType: 'id', matchValue: arg, purge: true }), null, 2))
  } else if (cmd === 'exclude' && sub === 'remove' && arg) {
    console.log(JSON.stringify({ ok: db.removeExclusion(arg) }))
  } else if (cmd === 'purge-chat' && sub) {
    console.log(JSON.stringify(db.purgeChat(sub), null, 2))
  } else {
    console.log(`Usage:
  node cli.mjs stats
  node cli.mjs reparse
  node cli.mjs exclude list
  node cli.mjs exclude add-name <chatName>
  node cli.mjs exclude add-id <chatId>
  node cli.mjs exclude remove <ruleKey>
  node cli.mjs purge-chat <chatId>
  node cli.mjs token create [name]
  node cli.mjs token list
  node cli.mjs token revoke <id>

Env:
  FMS_DATA_DIR  Override database directory (current: ${defaultDataDir()})`)
  }
} finally {
  db.close()
}
