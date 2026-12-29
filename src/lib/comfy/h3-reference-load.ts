import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'
import sharp from 'sharp'
import { stagedPath } from '@/lib/staging'
import { resolveFfprobe } from '@/lib/video-probe'
import type { MiniMaxH3Params } from './minimax-h3-template'
import type { H3References } from './h3-generation-plan'

const exec = promisify(execFile)

export async function generationInputPath(dir: string, name: string) {
  const base = path.basename(name)
  return await stagedPath(base) ?? path.join(dir, base)
}

// Один вызов на файл, только заголовки. Без чтения видеокадров и переноса staging.
async function streams(file: string) {
  const { stdout } = await exec(await resolveFfprobe(), [
    '-v', 'error', '-show_entries', 'stream=codec_type,width,height,duration:format=duration', '-of', 'json', file,
  ], { timeout: 5000, windowsHide: true })
  const info = JSON.parse(stdout) as {
    streams?: { codec_type: string; width?: number; height?: number; duration?: string }[]
    format?: { duration?: string }
  }
  const v = info.streams?.find(s => s.codec_type === 'video')
  const a = info.streams?.find(s => s.codec_type === 'audio')
  const duration = Number(info.format?.duration) || 0
  return { width: v?.width, height: v?.height, seconds: Number(v?.duration) || duration,
    audio: a ? Number(a.duration) || duration : 0, hasAudio: !!a }
}

export async function probeH3References(p: MiniMaxH3Params & { refImagesBase64?: string[] }, dir: string): Promise<H3References> {
  const result: H3References = { images: [], videos: [], audio: [], unknown: 0 }
  const guidesOnly = p.mode === 'flf' || p.mode === 't2v'
  const images = (p.refImages ?? []).slice(0, 9)
  const count = guidesOnly ? 0 : Math.min(9, images.length + (p.refImagesBase64?.length ?? 0))
  for (let i = 0; i < count; i++) {
    try {
      const file = i < images.length ? await generationInputPath(dir, images[i])
        : Buffer.from(p.refImagesBase64![i - images.length].replace(/^data:image\/\w+;base64,/, ''), 'base64')
      const meta = await sharp(file).metadata()
      if (!meta.width || !meta.height) throw new Error('size')
      result.images.push({ width: meta.width, height: meta.height })
    } catch {
      result.images.push(null)
      result.unknown++
    }
  }
  if (p.mode === 'extend') return result
  for (const ref of guidesOnly ? [] : (p.refVideos ?? []).slice(0, 3)) {
    const info = await streams(await generationInputPath(dir, ref.path)).catch(() => null)
    const sound = !p.photoMode && ref.includeAudio !== false && info?.hasAudio !== false
    if (!info?.width || !info.height || !info.seconds || (sound && !info.audio)) result.unknown++
    result.videos.push({ width: info?.width || 1344, height: info?.height || 768,
      seconds: info?.seconds || null, audio: sound ? info?.audio || null : 0, compress: ref.compress === true })
  }
  if (!p.photoMode) for (const [i, name] of (p.refAudios ?? []).slice(0, 3).entries()) {
    const info = await streams(await generationInputPath(dir, name)).catch(() => null)
    const trim = p.refAudioTrims?.[i]
    const start = Math.max(0, Number(trim?.start) || 0)
    const end = Number(trim?.end) || 0
    if (!info?.audio) result.unknown++
    const limit = info?.audio || end || 0
    result.audio.push(limit ? Math.max(0, (end > start ? Math.min(end, limit) : limit) - start) : null)
  }
  return result
}
