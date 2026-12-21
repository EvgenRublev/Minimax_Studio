/**
 * (правка 874) /api/montage/audio — импорт звуковых файлов в монтажку.
 *
 * POST (multipart, поле 'file'): файл с диска пользователя сохраняется в
 * папку .montage-audio/ (env MONTAGE_AUDIO_DIR, по образцу .local-input из
 * lib/staging.ts) — вне output ComfyUI, чтобы не сорить в галерею. Имя
 * становится уникальным (timestamp+random, как stageFile). Ответ:
 * { file, name, duration, url } — длительность считает ffprobe на сервере.
 *
 * (правка 1064) POST с JSON { fromVideo: { name, subfolder } } — отделение
 * звука от видео монтажки, как «Detach Audio» в DaVinci Resolve: ffmpeg
 * вынимает дорожку из файла output ComfyUI в .montage-audio (m4a/AAC) и
 * возвращает тот же ответ, что импорт файла.
 *
 * GET ?f=<имя>: отдаёт файл потоком с поддержкой Range — это обязательно,
 * иначе <audio> не сможет делать seek по звуковой дорожке превью.
 */
import { NextRequest, NextResponse } from 'next/server'
import path from 'path'
import fsSync, { createReadStream, createWriteStream, promises as fs, existsSync } from 'fs'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import {
  readFirstMultipartPart,
  MultipartParseError,
  type MultipartFilePart,
} from '@/lib/multipart-stream'
import { resolveFfprobe, probeHasAudio } from '@/lib/video-probe'
import { getAppConfig } from '@/lib/app-config'
import { sanitizeFolderPath } from '@/lib/gallery-folders'
import { resolveFfmpeg } from '@/lib/thumb'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { st as stT } from '@/lib/i18n/server'
import { localRequestGuard } from '@/lib/local-request-guard'

const execFileAsync = promisify(execFile)

const AUDIO_DIR = path.resolve(process.env.MONTAGE_AUDIO_DIR || './.montage-audio')
const UNSAFE_CHARS = /[<>:"/\\|?*\x00-\x1f]/g
/** звук монтажки — файлы скромнее видео; 512 МБ за глаза для саундтрека */
const MAX_AUDIO_BYTES = 512 * 1024 * 1024

const AUDIO_EXT = new Set(['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.oga', '.flac', '.opus', '.wma', '.mka', '.mp2', '.mid', '.amr'])

const MIME: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.flac': 'audio/flac',
  '.opus': 'audio/opus',
  '.wma': 'audio/x-ms-wma',
  '.mka': 'audio/x-matroska',
  '.mp2': 'audio/mpeg',
  '.mid': 'audio/midi',
  '.amr': 'audio/amr',
}

/** (правка 874) ffprobe длительности любого медиафайла (format=duration). */
async function probeAudioDuration(file: string): Promise<number> {
  try {
    const ffprobe = await resolveFfprobe()
    const { stdout } = await execFileAsync(
      ffprobe,
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', file],
      { timeout: 20_000 },
    )
    const d = parseFloat((JSON.parse(stdout)?.format?.duration ?? '').toString())
    return Number.isFinite(d) && d > 0 ? Math.round(d * 1e6) / 1e6 : 0
  } catch {
    return 0 // ffprobe недоступен — клиент сам возьмёт длительность из <audio>
  }
}

/**
 * (правка 1423) Длительности потоков исходника для «Отделить аудио».
 * format.duration — то, что HTML-видео показывает как duration (длина шота на
 * таймлайне). Раньше отдавали длину извлечённого m4a как есть, а у H3-роликов
 * аудио короче видео (2.304 против 2.333 с): аудиоклип кончался раньше шота и
 * на стыке двух клипов получался провал.
 */
async function probeAvDurations(file: string): Promise<{ format: number; video: number; audio: number }> {
  try {
    const ffprobe = await resolveFfprobe()
    const { stdout } = await execFileAsync(
      ffprobe,
      ['-v', 'error', '-show_entries', 'stream=codec_type,duration:format=duration', '-of', 'json', file],
      { timeout: 20_000 },
    )
    const j = JSON.parse(stdout) as {
      streams?: Array<{ codec_type?: string; duration?: string }>
      format?: { duration?: string }
    }
    const num = (v: unknown) => {
      const n = Number.parseFloat(String(v ?? ''))
      return Number.isFinite(n) && n > 0 ? n : 0
    }
    const streams = Array.isArray(j.streams) ? j.streams : []
    return {
      format: num(j.format?.duration),
      video: num(streams.find((s) => s.codec_type === 'video')?.duration),
      audio: num(streams.find((s) => s.codec_type === 'audio')?.duration),
    }
  } catch {
    return { format: 0, video: 0, audio: 0 }
  }
}

/**
 * (правка 1064) «Отделить аудио»: вынимаем звук из видеофайла output ComfyUI в
 * .montage-audio (m4a/AAC 192k). Перекодирование, а не copy: контейнер m4a
 * принимает только AAC/ALAC, а на входе бывает mp3/opus/ac3. Звук короткий по
 * сравнению с видео, так что это дёшево даже на слабых машинах.
 */
async function extractAudioFromVideo(req: NextRequest): Promise<NextResponse> {
  let destPath: string | null = null
  try {
    const body = await req.json().catch(() => null)
    const rawName = String(body?.fromVideo?.name || '')
    if (!rawName || rawName.includes('..') || /[\\/:]/.test(rawName)) {
      return NextResponse.json({ error: stT("Некорректное имя файла") }, { status: 400 })
    }
    const sub = sanitizeFolderPath(body?.fromVideo?.subfolder || '')
    const outputDir = getAppConfig().outputDir
    const outputRoot = path.resolve(outputDir)
    if (!outputDir || !existsSync(outputDir)) {
      return NextResponse.json({ error: stT("Не найдена папка output ComfyUI. Запустите ComfyUI.") }, { status: 500 })
    }
    const src = path.resolve(outputRoot, ...(sub ? sub.split('/') : []), rawName)
    if (!src.startsWith(outputRoot + path.sep) || !existsSync(src)) {
      return NextResponse.json({ error: stT("Файл не найден: {{p1}}", { p1: rawName }) }, { status: 404 })
    }
    const hasAudio = await probeHasAudio(src)
    if (hasAudio === false) {
      // noAudio — маркер для клиента: это не ошибка импорта, а штатное «звука нет»
      return NextResponse.json({ error: stT("В этом видео нет звуковой дорожки"), noAudio: true }, { status: 400 })
    }
    const ffmpeg = await resolveFfmpeg()
    if (!ffmpeg) {
      return NextResponse.json({ error: stT("FFmpeg не найден (runtime/ffmpeg).") }, { status: 500 })
    }

    await fs.mkdir(AUDIO_DIR, { recursive: true })
    const base = (path.basename(rawName, path.extname(rawName)).replace(UNSAFE_CHARS, '_') || 'audio').slice(0, 120)
    const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}-${base}.m4a`
    destPath = path.join(AUDIO_DIR, unique)

    // (правка 1423) Аудиоклип обязан длиться ровно столько же, сколько видео.
    //  • небольшой недобор (≤10%) — чуть замедляем atempo (тон сохраняется),
    //    чтобы звук звучал до самого стыка, а не обрывался за 20–30 мс до него;
    //  • большой недобор — добиваем тишиной до длины видео (apad);
    //  • -t обрезает возможный хвост и задаёт точную длину;
    //  • movie_timescale=48000 сохраняет длительность с точностью до сэмпла
    //    (без него m4a округлял 2.333333 до 2.333000).
    const av = await probeAvDurations(src)
    const targetDur = av.format || av.video
    const args = ['-y', '-v', 'error', '-i', src, '-vn', '-sn', '-dn']
    if (targetDur > 0) {
      const ratio = av.audio > 0 ? av.audio / targetDur : 1
      const filters: string[] = []
      if (av.audio > 0 && ratio < 0.9999 && ratio >= 0.9) filters.push(`atempo=${ratio.toFixed(6)}`)
      filters.push(`apad=whole_dur=${targetDur.toFixed(6)}`)
      args.push('-af', filters.join(','), '-t', targetDur.toFixed(6))
    }
    args.push('-ac', '2', '-ar', '48000', '-c:a', 'aac', '-b:a', '192k')
    if (targetDur > 0) args.push('-movie_timescale', '48000')
    args.push(destPath)
    await execFileAsync(ffmpeg, args, { timeout: 10 * 60_000, maxBuffer: 8 * 1024 * 1024 })
    if (!existsSync(destPath)) {
      return NextResponse.json({ error: stT("Не удалось отделить звук от видео") }, { status: 500 })
    }
    const duration = await probeAudioDuration(destPath)
    return NextResponse.json({
      file: unique,
      name: base,
      duration,
      url: `/api/montage/audio?f=${encodeURIComponent(unique)}`,
    })
  } catch (err) {
    if (destPath) await fs.unlink(destPath).catch(() => {})
    const msg = err instanceof Error ? err.message : String(err)
    return NextResponse.json({ error: stT("Не удалось отделить звук: {{p1}}", { p1: msg }) }, { status: 500 })
  }
}

export async function POST(req: NextRequest) {
  const blocked = localRequestGuard(req)
  if (blocked) return blocked

  // (правка 1064) отделение аудио от клипа видео («Отделить аудио»)
  if ((req.headers.get('content-type') || '').includes('application/json')) {
    return extractAudioFromVideo(req)
  }

  let part: MultipartFilePart | null = null
  let destPath: string | null = null
  try {
    const webBody = req.body
    if (!webBody) {
      return NextResponse.json({ error: stT("Пустой запрос") }, { status: 400 })
    }
    part = await readFirstMultipartPart(webBody, req.headers.get('content-type'))
    if (!part.filename) {
      part.cancel()
      return NextResponse.json({ error: stT("Файл не передан") }, { status: 400 })
    }
    const safeName = (path.basename(part.filename).replace(UNSAFE_CHARS, '_') || 'audio').slice(0, 200)
    const ext = path.extname(safeName).toLowerCase()
    if (!AUDIO_EXT.has(ext)) {
      part.cancel()
      return NextResponse.json(
        { error: stT("Не звуковой формат: {{p1}}. Поддержаны mp3, wav, m4a, ogg, flac, opus", { p1: ext || 'без расширения' }) },
        { status: 400 },
      )
    }

    await fs.mkdir(AUDIO_DIR, { recursive: true })
    const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}-${safeName}`
    destPath = path.join(AUDIO_DIR, unique)

    // потоковая запись с лимитом (по образцу /api/comfy/upload)
    let received = 0
    let tooLarge = false
    const limiter = new Transform({
      transform(chunk, _enc, cb) {
        received += (chunk as Buffer).length
        if (received > MAX_AUDIO_BYTES) {
          tooLarge = true
          cb(new Error('audio-too-large'))
          return
        }
        cb(null, chunk)
      },
    })
    try {
      await pipeline(part.stream, limiter, createWriteStream(destPath))
    } catch (e) {
      await fs.unlink(destPath).catch(() => {})
      destPath = null
      if (tooLarge) {
        part.cancel()
        return NextResponse.json({ error: stT("Файл слишком большой (лимит 512 МБ)") }, { status: 413 })
      }
      throw e
    }
    part = null // стрим закрыт pipeline'ом

    const duration = await probeAudioDuration(destPath)
    return NextResponse.json({
      file: unique,
      name: safeName.replace(/\.[^.]+$/, ''),
      duration,
      url: `/api/montage/audio?f=${encodeURIComponent(unique)}`,
    })
  } catch (err) {
    if (part) part.cancel()
    if (destPath) await fs.unlink(destPath).catch(() => {})
    const msg = err instanceof Error ? err.message : String(err)
    const status = err instanceof MultipartParseError ? 400 : 500
    return NextResponse.json({ error: msg }, { status })
  }
}

/** (правка 874) GET с Range — <audio> в превью требует seek по звуку. */
export async function GET(req: NextRequest) {
  const blocked = localRequestGuard(req)
  if (blocked) return blocked

  const f = req.nextUrl.searchParams.get('f') || ''
  if (!f) return NextResponse.json({ error: stT("Не указано f") }, { status: 400 })
  const target = path.resolve(path.join(AUDIO_DIR, path.basename(f)))
  if (!target.startsWith(AUDIO_DIR + path.sep) || !existsSync(target)) {
    return NextResponse.json({ error: stT("Файл не найден") }, { status: 404 })
  }
  const st = fsSync.statSync(target)
  if (!st.isFile()) return NextResponse.json({ error: stT("Файл не найден") }, { status: 404 })

  const ext = path.extname(target).toLowerCase()
  const mime = MIME[ext] || 'application/octet-stream'
  const range = req.headers.get('range')
  const m = range ? /^bytes=(\d*)-(\d*)$/.exec(range) : null
  if (m && (m[1] || m[2])) {
    let start = m[1] ? parseInt(m[1], 10) : 0
    let end = m[2] ? Math.min(parseInt(m[2], 10), st.size - 1) : st.size - 1
    if (!Number.isFinite(start) || start < 0) start = 0
    if (!Number.isFinite(end) || end >= st.size) end = st.size - 1
    if (start > end) {
      return new NextResponse(null, {
        status: 416,
        headers: { 'Content-Range': `bytes */${st.size}` },
      })
    }
    return new NextResponse(createReadStream(target, { start, end }) as unknown as ReadableStream, {
      status: 206,
      headers: {
        'Content-Type': mime,
        'Content-Length': String(end - start + 1),
        'Content-Range': `bytes ${start}-${end}/${st.size}`,
        'Accept-Ranges': 'bytes',
      },
    })
  }
  return new NextResponse(createReadStream(target) as unknown as ReadableStream, {
    status: 200,
    headers: { 'Content-Type': mime, 'Content-Length': String(st.size), 'Accept-Ranges': 'bytes' },
  })
}
