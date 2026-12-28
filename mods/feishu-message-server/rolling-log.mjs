import fs from 'node:fs'
import path from 'node:path'

const MAX_BYTES = 64 * 1024 * 1024

// 当前文件和上一卷各占一半。每行写完即关闭文件，WAL 强制退出时也不依赖退出钩子。
export function createRollingLog(file, maxBytes = MAX_BYTES) {
  const limit = Math.floor(maxBytes / 2)
  let failed = false
  let size
  return function write(line) {
    try {
      if (size === undefined) {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
        size = fs.statSync(file, { throwIfNoEntry: false })?.size || 0
      }
      const record = new Date().toISOString() + ' ' + line.replace(/[\r\n]+/g, ' ') + '\n'
      const bytes = Buffer.byteLength(record)
      if (bytes > limit) throw new Error('log record exceeds segment size')
      if (size + bytes > limit) {
        fs.renameSync(file, file + '.1')
        size = 0
      }
      fs.appendFileSync(file, record, { mode: 0o600 })
      size += bytes
      failed = false
    } catch (err) {
      // 磁盘满、暂时锁文件等故障不能中止采集或重启循环。下一条重新检查文件。
      size = undefined
      if (!failed) console.error(`[FMS] cannot write ${path.basename(file)}: ${err.code || err.message}`)
      failed = true
    }
  }
}
