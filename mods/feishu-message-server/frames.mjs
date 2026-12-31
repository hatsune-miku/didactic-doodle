import { execFile, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)
let tools

export function mediaTools() {
  tools ??= Object.freeze(
    Object.fromEntries(
      ['ffprobe', 'ffmpeg'].map((cmd) => [
        cmd,
        spawnSync(cmd, ['-version'], { windowsHide: true, stdio: 'ignore', timeout: 3000 }).status === 0,
      ])
    )
  )
  return tools
}

export function supportsFrames() {
  const { ffprobe, ffmpeg } = mediaTools()
  return ffprobe && ffmpeg
}

// 只接受缓存中的常用视频容器，不允许播放列表、网络输入或调用 shell。
const inputOptions = [
  '-v',
  'error',
  '-protocol_whitelist',
  'file',
  '-format_whitelist',
  'mov,matroska,webm,avi,flv,mpeg,mpegts,asf,ogg',
]

// range 为 { fromMs, toMs } 时只看这一段，含两端。超出结尾的部分按结尾算，起点已超出则抛出 RangeError。
export async function videoFrames(file, count, maxEdge, deadline, { fromMs, toMs } = {}) {
  async function execute(command, args) {
    const timeout = deadline - Date.now()
    if (timeout <= 0) throw new Error('timeout')
    const { stdout } = await run(command, args, {
      windowsHide: true,
      encoding: 'buffer',
      timeout,
      maxBuffer: 8 * 1024 * 1024,
    })
    return stdout
  }
  const probe = JSON.parse(
    await execute('ffprobe', [
      ...inputOptions,
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=width,height,duration:format=duration',
      '-of',
      'json',
      file,
    ])
  )
  const { width, height, duration } = probe.streams[0]
  const durationMs = Math.round(1000 * (Number(duration) || Number(probe.format?.duration)))
  if (!(width > 0 && height > 0 && Number.isSafeInteger(durationMs) && durationMs > 0)) throw new Error('Invalid video')
  const margin = Math.min(500, Math.floor(durationMs / (count + 1)))
  const first = fromMs ?? margin
  const last = toMs === undefined ? Math.max(first, durationMs - margin) : Math.min(toMs, durationMs)
  if (first >= durationMs) throw new RangeError('fromMs is past the end')
  const edge = Math.min(maxEdge, Math.max(width, height))
  const frames = []
  for (let i = 0; i < count; i++) {
    const atMs = first + Math.round((i * (last - first)) / Math.max(count - 1, 1))
    const jpeg = await execute('ffmpeg', [
      '-nostdin',
      ...inputOptions,
      '-threads',
      '2',
      '-ss',
      String(atMs / 1000),
      '-i',
      file,
      '-map',
      '0:v:0',
      '-frames:v',
      '1',
      '-vf',
      `scale=${edge}:${edge}:force_original_aspect_ratio=decrease`,
      '-q:v',
      '4',
      '-f',
      'image2pipe',
      '-vcodec',
      'mjpeg',
      'pipe:1',
    ]).catch((err) => {
      if (err.killed || Date.now() >= deadline) throw err
      return []
    })
    // 录屏在画面不动时不出新帧，结尾附近的时刻可能取不到。有的 FFmpeg 版本这时以失败退出，有的只是没有输出，都少给一张即可。
    if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) continue
    frames.push({ atMs, mime: 'image/jpeg', dataBase64: jpeg.toString('base64') })
  }
  if (!frames.length) throw new Error('No frames')
  return { durationMs, width, height, frames }
}
