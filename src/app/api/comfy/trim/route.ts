import { NextRequest, NextResponse } from 'next/server'
import { promises as fs } from 'fs'
import path from 'path'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { getAppConfig } from '@/lib/app-config'
import { sanitizeFolderPath } from '@/lib/gallery-folders' // (правка 495)
import { writeMetaSidecar } from '@/lib/pending-meta'
import { probeVideoFile, type VideoProbe } from '@/lib/video-probe' // (правка 722) — фактическая геометрия обрезки
import { resolveFfmpeg } from '@/lib/thumb'
import { ffmpegVideoArgs } from '@/lib/video-format'
import { getVideoFormatSettings } from '@/lib/video-format-server'
import { exactTrimFilters, exactTrimPlan } from '@/lib/trim-frames' // (правка 1434)
import { st } from '@/lib/i18n/server'

const execFileAsync = promisify(execFile)

/**
 * POST /api/comfy/trim
 *
 * Body: { filename: string, subfolder?: string, startFrame: number, endFrame: number }
 *   - filename: имя файла в output/ (или subfolder/output/)
 *   - subfolder: подпапка в output/ (пусто для корня)
 *   - startFrame: первый включённый кадр (>= 0)
 *   - endFrame: исключительная граница после последнего включённого кадра
 *   - start/end (секунды) ещё принимаются для старых вызовов и переводятся
 *     в ближайшие номера кадров; диалог всегда шлёт startFrame/endFrame.
 *   - plan: true — только вернуть точный кадровый план, ничего не писать.
 *
 * Результат: новый файл `<base>_trim_<start>-<end>.mp4` в той же папке.
 * Ответ: { filename, subfolder, url, duration }
 * (правка 307) Результату пишется .meta.json сайдкар: наследуется сайдкар
 * исходника целиком + workflow:'trim', source_video, trim_start/end/duration.
 */
export async function POST(req: NextRequest) {

  try {
    const body = await req.json() as {
      filename?: string
      subfolder?: string
      start?: number
      end?: number
      /** (правка 1434) точный диапазон в номерах кадров: [startFrame, endFrame) */
      startFrame?: number
      endFrame?: number
      /** (правка 1434) только вернуть точный кадровый план, ничего не сохранять */
      plan?: boolean
    }

    const { filename, subfolder = '', plan: planOnly = false } = body
    if (!filename) {
      return NextResponse.json({ error: 'filename is required' }, { status: 400 })
    }
    const hasFrameBounds = body.startFrame !== undefined || body.endFrame !== undefined
    if (hasFrameBounds
      && (!Number.isInteger(body.startFrame) || !Number.isInteger(body.endFrame))) {
      return NextResponse.json({ error: 'startFrame/endFrame must be integers' }, { status: 400 })
    }
    // (правка 357) NaN/Infinity проходили typeof-проверку и уходили в
    // ffmpeg-аргументы/имя файла → 500 вместо понятного 400.
    if (body.start !== undefined && (typeof body.start !== 'number' || !Number.isFinite(body.start))) {
      return NextResponse.json({ error: 'start must be a finite number' }, { status: 400 })
    }
    if (body.end !== undefined && (typeof body.end !== 'number' || !Number.isFinite(body.end))) {
      return NextResponse.json({ error: 'end must be a finite number' }, { status: 400 })
    }

    const { outputDir } = getAppConfig()

    // Resolve source path
    // (правка 495) subfolder — многоуровневый относительный путь ('a/b').
    const safeName = path.basename(filename)
    const safeSub = subfolder ? sanitizeFolderPath(subfolder) : ''
    const sourcePath = path.join(outputDir, safeSub, safeName)

    // (правка 587) Отсутствующий исходник — 404, а не 500: файл могли
    // удалить из галереи прямо перед обрезкой (обычная гонка клиента).
    try {
      await fs.access(sourcePath)
    } catch {
      return NextResponse.json(
        { error: st("Файл не найден: {{p1}}{{p2}}", { p1: safeSub ? safeSub + '/' : '', p2: safeName }) },
        { status: 404 },
      )
    }

    // (правка 1434) Кадры — источник истины. ffprobe даёт фактические
    // fps/число кадров; секунды старого API переводим в ближайший кадр,
    // а не передаём в ffmpeg как дробное время.
    let srcProbe: VideoProbe | null = null
    try {
      srcProbe = await probeVideoFile(sourcePath)
    } catch (err) {
      console.error('[trim] probe error:', err instanceof Error ? err.message : String(err))
      return NextResponse.json({ error: st("Не удалось определить число кадров видео") }, { status: 500 })
    }
    if (!srcProbe) {
      return NextResponse.json({ error: st("Не удалось определить число кадров видео") }, { status: 500 })
    }
    const totalFrames = Math.round(srcProbe.frames || 0)
    const fps = srcProbe.fps && srcProbe.fps > 0 ? srcProbe.fps : 24
    if (totalFrames <= 0) {
      return NextResponse.json({ error: st("Не удалось определить число кадров видео") }, { status: 500 })
    }

    let startFrame: number
    let endFrame: number
    if (hasFrameBounds) {
      startFrame = body.startFrame as number
      endFrame = body.endFrame as number
    } else if (body.end !== undefined) {
      const legacyStart = body.start ?? 0
      if (legacyStart < 0 || body.end <= 0 || legacyStart >= body.end) {
        return NextResponse.json({ error: 'Invalid range: need 0 <= start < end' }, { status: 400 })
      }
      startFrame = Math.max(0, Math.min(totalFrames, Math.round(legacyStart * fps)))
      endFrame = Math.max(0, Math.min(totalFrames, Math.round(body.end * fps)))
    } else if (planOnly) {
      // (правка 1434) Запрос «какие у файла кадры?» без диапазона — отдаём весь ролик.
      startFrame = 0
      endFrame = totalFrames
    } else {
      return NextResponse.json({ error: 'filename, startFrame/endFrame are required' }, { status: 400 })
    }

    const exact = exactTrimPlan(startFrame, endFrame, fps)
    if (!exact || endFrame > totalFrames) {
      return NextResponse.json(
        { error: `Invalid frame range: need 0 <= startFrame < endFrame <= ${totalFrames}` },
        { status: 400 },
      )
    }
    const { startSec, endSec, frames: trimFrames } = exact

    // Build output filename: <base>_trim_<start>-<end>.<ext>
    const ext = path.extname(safeName) || '.mp4'
    const baseNoExt = path.basename(safeName, ext)
    // Round to 1 decimal for clean names
    const s = Math.round(startSec * 10) / 10
    const e = Math.round(endSec * 10) / 10
    const outName = `${baseNoExt}_trim_${s}-${e}${ext}`
    const outPath = path.join(outputDir, safeSub, outName)

    // If already exists, add a counter
    let finalOutPath = outPath
    let counter = 1
    while (true) {
      try {
        await fs.access(finalOutPath)
        // exists — increment
        finalOutPath = path.join(outputDir, safeSub, `${baseNoExt}_trim_${s}-${e}_${counter}${ext}`)
        counter++
      } catch {
        break // doesn't exist, good
      }
    }

    // (правка 1435) Сырые .latent больше не сохраняются и не режутся:
    // из сайдкара исходника берём только наследуемые поля (промпт, рефы…),
    // а старые латент-поля ниже выбрасываем.
    let srcMeta: Record<string, unknown> = {}
    try {
      const outputRoot0 = path.resolve(outputDir)
      const srcMetaFile = path.resolve(path.join(outputDir, safeSub, safeName + '.meta.json'))
      if (srcMetaFile.startsWith(outputRoot0 + path.sep)) {
        try {
          srcMeta = JSON.parse(await fs.readFile(srcMetaFile, 'utf-8')) as Record<string, unknown>
        } catch { /* битый сайдкар — пишем минимальный */ }
      }
    } catch { /* битый/недоступный сайдкар — обычный trim */ }

    // (правка 1434) Пробный запрос из диалога: отдаём фактические fps/кадры
    // исходника и точный план выбранного диапазона. Границы не меняются:
    // startFrame/endFrame — ровно то, что пришло в запросе.
    if (body.plan === true) {
      return NextResponse.json({
        plan: true,
        start: startSec,
        end: endSec,
        startFrame,
        endFrame,
        frames: trimFrames,
        totalFrames,
        fps,
      })
    }

    // Run ffmpeg trim (stream copy for speed — no re-encode)
    const bin = await resolveFfmpeg()
    if (!bin) throw new Error('ffmpeg-not-available')

    const duration = trimFrames / fps
    const filters = exactTrimFilters(exact)

    // (правка 306) Re-encode trim: -c copy даёт застывший кадр (нет I-frame на точке разреза).
    // Re-encode с veryfast — для 20s видео ~1 сек, результат корректный и играется сразу.
    // (правка 1434) Кадры выбираем фильтром по номерам (start_frame/end_frame),
    // а не секундами: -ss по дробному числу мог отдать соседний кадр. Звук
    // режется по тем же границам. -frames:v — страховка ровно N видео-кадров.
    await execFileAsync(
      bin,
      [
        '-hide_banner', '-loglevel', 'error',
        '-i', sourcePath,
        '-vf', filters.vf,
        '-af', filters.af,
        '-frames:v', String(trimFrames),
        // (правка 386) кодек/качество — из [video] настроек студии
        '-preset', 'veryfast', ...ffmpegVideoArgs(getVideoFormatSettings()),
        '-c:a', 'aac', '-b:a', '192k',
        '-movflags', '+faststart',
        '-y',
        finalOutPath,
      ],
      { timeout: 300_000 },
    )

    // Verify output exists
    const stat = await fs.stat(finalOutPath)
    if (stat.size === 0) throw new Error('Trim produced empty file')

    const finalName = path.basename(finalOutPath)

    // (правка 1434) Проверяем ФАКТ: в файле должно быть ровно столько кадров,
    // сколько выбрано. Раньше ошибка числа кадров тихо превращалась в «другой»
    // файл; теперь такой результат не отдаём пользователю вовсе.
    let probed: Record<string, unknown> = {}
    let outFrames = 0
    try {
      const pr = await probeVideoFile(finalOutPath)
      if (pr.width > 0 && pr.height > 0 && pr.frames > 0) {
        outFrames = pr.frames
        probed = {
          video_length: pr.frames,
          duration_seconds: Number(pr.durationSec.toFixed(2)),
          resolution: `${pr.width}x${pr.height}`,
          fps: pr.fps ?? 24,
        }
      }
    } catch { /* проба не критична — остаются унаследованные поля */ }
    if (outFrames > 0 && outFrames !== trimFrames) {
      console.warn(`[trim] кадр не совпал с выбранным диапазоном (${outFrames} ≠ ${trimFrames}) — файл удалён`)
      await fs.unlink(finalOutPath).catch(() => {})
      throw new Error(st("Обрезка дала {{p1}} кадров вместо {{p2}}", { p1: outFrames, p2: trimFrames }))
    }
    // (правка 307) Сайдкар результата: наследуем сайдкар исходника
    // (промпт/цепочка, references, seed и пр.) и добавляем служебные поля
    // обрезки. (правка 722) Геометрия — ФАКТИЧЕСКАЯ: probe обрезанного
    // файла → точные кадры/длительность/разрешение.
    // (правка 1435) Старые латент-поля не наследуем: сырые .latent удалены
    // из программы, и обрезок к ним больше не привязан.
    try {
      const {
        latent_file: _dropLatent,
        latent_source: _dropLatentSource,
        latent_trimmed: _dropLatentTrimmed,
        ...srcMetaNoLatent
      } = srcMeta
      const round3 = (n: number) => Math.round(n * 1000) / 1000

      writeMetaSidecar(finalName, safeSub, {
        ...srcMetaNoLatent,
        workflow: 'trim',
        // (правка 722) Метка «файл правили» — по ней галерея и любые
        // потребители метаданных отличают обрезку от исходной генерации.
        edited: true,
        source_video: { filename: safeName, subfolder: safeSub },
        // (правка 1434) Точные границы реза: и секунды, и номера кадров.
        trim_start: round3(startSec),
        trim_end: round3(endSec),
        trim_duration: round3(trimFrames / fps),
        trim_start_frame: startFrame,
        trim_end_frame: endFrame,
        trim_frames: trimFrames,
        trim_fps: fps,
        trim_actual_start: round3(startSec),
        trim_actual_end: round3(endSec),
        ...probed,
        job_id: `trim_${Date.now().toString(36)}`,
      })
    } catch { /* сайдкар не критичен для самой обрезки */ }

    const url = `/api/comfy/file?filename=${encodeURIComponent(finalName)}&subfolder=${encodeURIComponent(safeSub)}&type=output`

    return NextResponse.json({
      filename: finalName,
      subfolder: safeSub,
      url,
      duration: Math.round(duration * 100) / 100,
      size: stat.size,
      frames: trimFrames,
      startFrame,
      endFrame,
      fps,
    })
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[trim] ERROR:', msg)
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}
