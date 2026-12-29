/** (правка 1451) Превью для MCP: один JPEG или последовательность JPEG. */
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'
import { getAppConfig } from '../app-config'
import { sampleReferenceFrames } from '../llm-media'
import { resolveFfmpeg } from '../thumb'
import { tmpDir } from '../tmp-dir'
import { resolveFfprobe } from '../video-probe'
import { studioGet } from './internal-api'
import type { ToolImage } from './tool-utils'

interface PreviewFrame {
  image: string
  mime: string
  step: number
  total: number
  pass?: number
  timestamp: number
}

function sampleIndices(total: number, requested: number) {
  const count = Math.min(total, requested)
  if (count === 1) return [Math.floor(total / 2)]
  return Array.from({ length: count }, (_, i) => Math.round(i * (total - 1) / (count - 1)))
}

function jpegBlock(bytes: Buffer): ToolImage {
  return { data: bytes.toString('base64'), mimeType: 'image/jpeg' }
}

/** Готовый ролик из галереи: тот же выбор по всей длине, что у референсов. */
export async function galleryVideoFrames(source: string, requested: number): Promise<ToolImage[]> {
  const dir = await mkdtemp(join(tmpDir(), 'h3-mcp-frames-'))
  try {
    const files = await sampleReferenceFrames(source, dir, requested, AbortSignal.timeout(20_000))
    const images: ToolImage[] = []
    for (const file of files) images.push(jpegBlock(await readFile(file)))
    return images
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

function pipeVideo(bin: string, args: string[], bytes: Buffer, maxBuffer: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(bin, ['-v', 'error', '-protocol_whitelist', 'pipe', '-f', 'mov', ...args],
      { encoding: 'buffer', windowsHide: true, timeout: 8000, maxBuffer },
      (err, stdout) => err ? reject(err) : resolve(stdout))
    // Процесс может завершиться до конца записи; результат проверяется выше.
    child.stdin?.on('error', () => {}).end(bytes)
  })
}

// Фрагментированный MP4 от KJ не сообщает nb_frames в заголовке. У H.264
// один видеопакет на кадр. Считаем пакеты без декодирования, затем за один
// проход отдаём в Node только выбранные кадры фиксированного размера.
async function videoFrames(bytes: Buffer, requested: number) {
  const bin = await resolveFfmpeg()
  if (!bin) throw new Error('FFmpeg недоступен')
  const probe = await pipeVideo(await resolveFfprobe(), [
    '-select_streams', 'v:0', '-count_packets', '-show_entries',
    'stream=width,height,nb_read_packets', '-of', 'json', 'pipe:0',
  ], bytes, 65536)
  const stream = JSON.parse(probe.toString()).streams[0]
  const total = Number(stream.nb_read_packets)
  if (!Number.isSafeInteger(total) || total <= 0 || !(stream.width > 0 && stream.height > 0)) {
    throw new Error('Не удалось прочитать кадры MP4')
  }
  const indices = sampleIndices(total, requested)
  const limit = indices.length > 1 ? 640 : 1024
  const scale = Math.min(1, limit / Math.max(stream.width, stream.height))
  const width = Math.max(1, Math.round(stream.width * scale))
  const height = Math.max(1, Math.round(stream.height * scale))
  const frameSize = width * height * 3
  const select = indices.map((i) => `eq(n\\,${i})`).join('+')
  const rgb = await pipeVideo(bin, [
    '-threads', '1', '-noautorotate', '-i', 'pipe:0', '-map', '0:v:0', '-filter_threads', '1',
    '-vf', `select=${select},scale=${width}:${height}`, '-fps_mode', 'passthrough',
    '-frames:v', String(indices.length), '-threads', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
  ], bytes, frameSize * indices.length)
  if (rgb.length !== frameSize * indices.length) throw new Error('Неполная последовательность кадров')
  const images: ToolImage[] = []
  for (let offset = 0; offset < rgb.length; offset += frameSize) {
    const image = sharp(rgb.subarray(offset, offset + frameSize), { raw: { width, height, channels: 3 } })
    images.push(jpegBlock(await image.jpeg({ quality: 85 }).toBuffer()))
  }
  return { images, width, height, indices, total }
}

async function previewFrames(frame: PreviewFrame, requested: number) {
  const prefix = `data:${frame.mime};base64,`
  if (!frame.image.startsWith(prefix)) throw new Error('Некорректное превью')
  const bytes = Buffer.from(frame.image.slice(prefix.length), 'base64')
  const mime = frame.mime.toLowerCase()
  if (mime === 'video/mp4') return videoFrames(bytes, requested)
  if (!['image/jpeg', 'image/jpg', 'image/png', 'image/webp'].includes(mime)) {
    throw new Error('Неизвестный формат превью')
  }
  const { pages: total = 1, width, height, format } = await sharp(bytes).metadata()
  const indices = sampleIndices(total, requested)
  const limit = indices.length > 1 ? 640 : 1024
  if (format === 'jpeg' && Math.max(width, height) <= limit) {
    return { images: [jpegBlock(bytes)], width, height, indices, total }
  }
  const images: ToolImage[] = []
  let size = { width, height }
  for (const page of indices) {
    const { data, info } = await sharp(bytes, { page, pages: 1 })
      .resize(limit, limit, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 85 }).toBuffer({ resolveWithObject: true })
    size = { width: info.width, height: info.height }
    images.push(jpegBlock(data))
  }
  return { images, ...size, indices, total }
}

export async function getJobPreview(jobId: string, after?: number, requested = 4) {
  try {
    if (!getAppConfig().livePreview) return { status: 'disabled' } as const
    const result = await studioGet<{ preview: PreviewFrame | null; unchanged?: boolean }>(
      '/api/comfy/preview', { prompt_id: jobId, after }, 5000,
    )
    const frame = result.preview
    if (result.unchanged || (frame && after !== undefined && frame.timestamp <= after)) {
      return { status: 'unchanged' } as const
    }
    if (!frame) return { status: 'pending' } as const
    const { images, width, height, indices, total } = await previewFrames(frame, requested)
    return {
      status: 'ready', images,
      preview: {
        timestamp: frame.timestamp, pass: frame.pass ?? null,
        step: frame.step, steps_total: frame.total,
        width, height, mime: 'image/jpeg', source_mime: frame.mime,
        source_frames: total, frame_numbers: indices.map((i) => i + 1),
      },
    } as const
  } catch {
    // Получение/декодирование кадра не должно скрывать статус самой задачи.
    return { status: 'unavailable' } as const
  }
}
