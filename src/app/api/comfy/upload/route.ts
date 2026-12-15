import { NextRequest, NextResponse } from 'next/server'
import { uploadImage } from '@/lib/comfy/minimax-h3-client'
import { stageFileFromPath } from '@/lib/staging'
import path from 'path'
import { createWriteStream, promises as fs } from 'fs'
import { tmpDir } from '@/lib/tmp-dir' // (правка 1375) Temp за обёрткой — см. модуль
import { openAsBlob } from 'node:fs'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { probeVideoFile, probeHasAudio } from '@/lib/video-probe'
import {
  readFirstMultipartPart,
  MultipartParseError,
  type MultipartFilePart,
} from '@/lib/multipart-stream'
import { st } from '@/lib/i18n/server'
import { localRequestGuard } from '@/lib/local-request-guard'

/**
 * POST /api/comfy/upload
 * Body: FormData with 'image' field
 *
 * Uploads the file to ComfyUI's input/ directory. When ComfyUI is not
 * reachable, the file is staged locally (.local-input/) and transferred
 * to ComfyUI automatically at generation time — the response carries
 * `staged: true` so the UI can inform the user.
 *
 * (правка 347) Потоковая запись на диск (temp → openAsBlob в ComfyUI /
 * move в staging) вместо Buffer.from(await file.arrayBuffer()): видео-
 * референсы в сотни МБ раньше целиком буферизовались в heap. Лимит
 * размера — как у вложений ассистента (MAX_ATTACH_BYTES, 1 ГБ).
 * (правка 587) Сам multipart тоже парится потоково (readFirstMultipartPart,
 * как /api/loras): req.formData() буферизовал ВСЁ тело запроса в heap до
 * проверки лимита — гигабайтная загрузка раздувала память до отдачи 413.
 */
const MAX_UPLOAD_BYTES = 1024 * 1024 * 1024

const UNSAFE_CHARS = /[<>:"/\\|?*\x00-\x1f]/g

export async function POST(req: NextRequest) {
  const blocked = localRequestGuard(req)
  if (blocked) return blocked

  let tmpPath: string | null = null
  let part: MultipartFilePart | null = null
  try {
    const webBody = req.body
    if (!webBody) {
      return NextResponse.json({ error: 'Empty request body' }, { status: 400 })
    }
    part = await readFirstMultipartPart(webBody, req.headers.get('content-type'))
    if (!part.filename) {
      part.cancel()
      return NextResponse.json({ error: 'No file provided' }, { status: 400 })
    }
    // (правка 347) Базовая санитизация имени (basename + небезопасные символы).
    const safeName = (path.basename(part.filename).replace(UNSAFE_CHARS, '_') || 'upload').slice(0, 200)

    // Потоковая запись во временный файл с лимитом размера.
    tmpPath = path.join(
      tmpDir(),
      `mms-upload-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    )
    let received = 0
    let tooLarge = false
    const limiter = new Transform({
      transform(chunk, _enc, cb) {
        received += (chunk as Buffer).length
        if (received > MAX_UPLOAD_BYTES) {
          tooLarge = true
          cb(new Error('upload-too-large'))
          return
        }
        cb(null, chunk)
      },
    })
    try {
      await pipeline(part.stream, limiter, createWriteStream(tmpPath))
    } catch (e) {
      await fs.unlink(tmpPath).catch(() => {})
      tmpPath = null
      if (tooLarge) {
        part.cancel()
        return NextResponse.json({ error: st("Файл слишком большой (лимит 1 ГБ)") }, { status: 413 })
      }
      throw e
    }

    // (правка 291) Для видео-файлов возвращаем durationSec (ffprobe на сервере)
    // — клиент (extend-view) сразу знает длительность исходника и показывает
    // «итого ~X с» в badges/карточках клипов. Для изображений — нет.
    // (правка 783) Заодно определяем наличие аудиодорожки (hasAudio) — клиент
    // (generate-view) сам снимает «использовать звук» у видео без звука, иначе
    // LoadAudio роняет задачу в очереди ComfyUI. Зондим временный файл ДО
    // загрузки: тот же результат и для загруженного, и для staged файла.
    const ext = path.extname(safeName).toLowerCase()
    const isVideo = ['.mp4', '.m4v', '.mov', '.mkv', '.avi', '.webm', '.m2ts',
      '.mts', '.mxf', '.vob', '.wmv', '.flv', '.mpg', '.mpeg', '.ogv'].includes(ext)
    let durationSec: number | undefined
    let hasAudio: boolean | null = null
    if (isVideo) {
      try {
        const pr = await probeVideoFile(tmpPath)
        if (Number.isFinite(pr.durationSec) && pr.durationSec > 0) {
          durationSec = Math.round(pr.durationSec * 10) / 10
        }
      } catch { /* ffprobe недоступен — не критично, UI обработает 0 */ }
      hasAudio = await probeHasAudio(tmpPath)
    }
    try {
      const blob = await openAsBlob(tmpPath)
      const name = await uploadImage(blob, safeName)
      await fs.unlink(tmpPath).catch(() => {})
      tmpPath = null
      return NextResponse.json({
        name,
        ...(durationSec !== undefined ? { durationSec } : {}),
        ...(hasAudio !== null ? { hasAudio } : {}),
      })
    } catch (comfyErr) {
      // (правка 1337) 413 = ComfyUI на месте, но тело выше его потолка.
      // Стейджить тут — ловушка: тот же файл снова отобьётся 413 при
      // генерации. Отдаём честный 413 с человеческим текстом: клиент сам
      // ужмёт картинку и повторит загрузку (старые ядра, потолок 10 МиБ).
      const msg = comfyErr instanceof Error ? comfyErr.message : String(comfyErr)
      if (/\(413\)/.test(msg)) {
        if (tmpPath) await fs.unlink(tmpPath).catch(() => {})
        tmpPath = null
        return NextResponse.json({ error: st("Файл слишком большой для ComfyUI") }, { status: 413 })
      }
      // ComfyUI unreachable — stage locally instead of failing hard
      try {
        const stagedTmp = tmpPath
        tmpPath = null // владение передаём stageFileFromPath (move)
        const name = await stageFileFromPath(stagedTmp!, safeName)
        return NextResponse.json({
          name,
          staged: true,
          ...(durationSec !== undefined ? { durationSec } : {}),
          ...(hasAudio !== null ? { hasAudio } : {}),
        })
      } catch {
        const msg = comfyErr instanceof Error ? comfyErr.message : String(comfyErr)
        return NextResponse.json({ error: msg }, { status: 500 })
      }
    }
  } catch (err) {
    if (part) part.cancel()
    if (tmpPath) await fs.unlink(tmpPath).catch(() => {})
    const msg = err instanceof Error ? err.message : String(err)
    const status = err instanceof MultipartParseError ? 400 : 500
    return NextResponse.json({ error: msg }, { status })
  }
}
