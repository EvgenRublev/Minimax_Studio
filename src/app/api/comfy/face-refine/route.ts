import { NextRequest, NextResponse } from 'next/server'
import { promises as fs } from 'fs'
import { existsSync } from 'fs'
import path from 'path'
import os from 'os'
import { submitWorkflowJson, COMFY_URL } from '@/lib/comfy/minimax-h3-client'
import { setActivePrompt } from '@/lib/comfy/progress-tracker'
import { getAppConfig } from '@/lib/app-config'
import { resolveConfiguredDiffusionModel } from '@/lib/model-downloader'

import { sanitizeFolderPath } from '@/lib/gallery-folders'
import { runGeneration, assertGenerationAllowed } from '@/lib/vram-arbiter'
import {
  buildFaceRefineWorkflow,
  DEFAULT_FACE_DENOISE,
  DEFAULT_FACE_STEPS,
  type FaceIdentityModel,
  type FacePasteRegion,
  type FaceSelectMode,
  type FaceUndetected,
} from '@/lib/comfy/face-refine-template'
import { recordPendingMetaRaw } from '@/lib/pending-meta'
import { readMetaImageRefs, readPromptChain } from '@/lib/refine-meta'
import { probeVideoFile } from '@/lib/video-probe'
import { getVideoFormatSettings } from '@/lib/video-format-server'
import { resolveFaceDetectors } from '@/lib/comfy/face-detectors'
import { gpuVramTotalGb, resolveBoundedAttention, normalizeBoundedAttentionMode } from '@/lib/comfy/gpu-vram' // (правка 1089)
import { h3TransientGB } from '@/lib/comfy/minimax-h3-template' // (правка 1312)
import { autotuneH3Chunks, formatH3Autotune } from '@/lib/comfy/h3-attention-autotune' // (правка 1312)
// (правка 1162) Face Refine не подставляет лоры: встроенных лор в студии нет.
import { st } from '@/lib/i18n/server'
import { promisify } from 'util'
import { execFile } from 'child_process'
import { resolveFfmpeg } from '@/lib/thumb'
import { resolveSeed } from '@/lib/comfy/seed'

const execFileAsync = promisify(execFile)

/**
 * (правка 1425) Face Refine на 32-ГБ машине падал на загрузке H3: после
 * нескольких генераций ComfyUI держал в RAM старые модели и кэш выходов, а
 * Face Track добавлял тяжёлый батч исходника (73×2520×1080 float ≈ 2.3 ГБ).
 * Даже если сам ComfyUI не может выделить 30 МБ, следующие запуски падают
 * на загрузке видео. Если свободной RAM меньше 45%, просим /free (сброс
 * кэша выходов + выгрузка моделей), ждём фактического освобождения и только
 * потом отправляем промпт. В остальное время модели не трогаем — обычные
 * подряд идущие генерации не платят повторную загрузку.
 */
async function releaseMemoryBeforeFaceRefine(): Promise<void> {
  const total = os.totalmem()
  const before = os.freemem()
  if (!(total > 0) || before >= total * 0.45) return
  console.log(`[face-refine] RAM свободно ${Math.round(before / 1048576)} из ${Math.round(total / 1048576)} МБ — освобождаю кэш ComfyUI`)
  try {
    await fetch(`${COMFY_URL}/free`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ unload_models: true, free_memory: true }),
      signal: AbortSignal.timeout(10_000),
    })
  } catch { return }
  // /free асинхронен: ComfyUI обрабатывает флаг в основном цикле. Не шлём
  // промпт, пока память реально не поднимется (иначе флаг применится уже
  // после его выполнения и будет поздно).
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250))
    if (os.freemem() >= before + 256 * 1024 * 1024) break
  }
  console.log(`[face-refine] RAM свободно после очистки: ${Math.round(os.freemem() / 1048576)} МБ`)
}

/** (правка 1382) Сетка H3 — 17k+5 кадров. */
const h3GridUp = (n: number): number => {
  const f = Math.max(5, Math.round(n))
  return f + (((5 - f) % 17) + 17) % 17
}
const h3GridDown = (n: number): number => {
  const f = Math.max(5, Math.round(n))
  return Math.max(5, 5 + 17 * Math.floor((f - 5) / 17))
}

/**
 * POST /api/comfy/face-refine — перерисовка мелких лиц в готовом видео
 * (набор нод ComfyUI-H3-FaceRefine).
 *
 * Body:
 *   sourceFilename/sourceSubfolder — ролик из галереи (или inputSource — файл
 *                                    с диска, уже в ComfyUI input/)
 *   prompt?            — caption; по умолчанию берётся цепочка промптов из
 *                        сайдкара исходника (сцена и персонажи те же)
 *   seed?              — (-1 = random)
 *   canvas?            — канва H3, px (512 дешевле 768 в 2.25×). Default 512
 *   denoise?           — базовый denoise. Default 0.35
 *   steps?             — шаги. Default 4 (быстрый режим)
 *   select?            — правило выбора субъекта
 *   selectIndex?       — номер лица в рейтинге правила
 *   facePoint?         — (правка 723) {x, y, frame}: клик по лицу в превью
 *                        исходника; правило при этом игнорируется
 *   identityReference? — файл в input/: «перерисуй ЭТОГО человека»
 *   identityModel?     — insightface | clip_vision | ccip
 *   refImages?         — картинки-референсы персонажа (файлы в input/)
 */
export const dynamic = 'force-dynamic'

/**
 * (правка 722) GET — какие детекторы реально доступны. Значения комбо у
 * ComfyUI зависят от регистрации models/ultralytics, поэтому хардкод имени
 * face_yolov8m.pt после регистрации перестаёт быть валидным (появляется
 * bbox\face_yolov8m.pt). Вкладка спрашивает список, чтобы показать чекбокс
 * «далёкие планы» только когда модель человека есть.
 *
 * (правка 723) Ещё отдаёт параметры исходника (width/height/fps/frames), если
 * передать файл: ?input=<имя в input/> или ?filename=&subfolder= (output).
 * Вкладке нужен fps, чтобы превратить таймкод клика по превью в номер кадра:
 * X/Y в ноде — пиксели КАДРА, а frame_index — кадр, на котором мерить.
 */
export async function GET(req: NextRequest) {
  const { detector, fallbackDetector } = await resolveFaceDetectors()
  const q = req.nextUrl.searchParams
  const inputName = q.get('input')
  const filename = q.get('filename')
  if (!inputName && !filename) return NextResponse.json({ detector, fallbackDetector })

  const cfg = getAppConfig()
  let file: string
  if (inputName) {
    file = path.join(cfg.inputDir, path.basename(inputName))
  } else {
    const sub = sanitizeFolderPath(q.get('subfolder') || '')
    file = path.join(cfg.outputDir, sub, path.basename(filename as string))
    const outputRoot = path.resolve(cfg.outputDir)
    if (!path.resolve(file).startsWith(outputRoot + path.sep)) {
      return NextResponse.json({ error: 'Invalid path' }, { status: 400 })
    }
  }
  if (!existsSync(file)) return NextResponse.json({ detector, fallbackDetector, probe: null })
  try {
    return NextResponse.json({ detector, fallbackDetector, probe: await probeVideoFile(file) })
  } catch {
    // Превью всё равно откроется: клик по нему посчитается по fps=24.
    return NextResponse.json({ detector, fallbackDetector, probe: null })
  }
}

export async function POST(req: NextRequest) {

  try {
    const body = await req.json() as {
      sourceFilename?: string
      sourceSubfolder?: string
      outputSubfolder?: string
      inputSource?: string
      prompt?: string
      seed?: number
      canvas?: number
      denoise?: number
      steps?: number
      sampler?: string
      select?: FaceSelectMode
      selectIndex?: number
      identityReference?: string
      identityModel?: FaceIdentityModel
      identityThreshold?: number
      identityTrack?: boolean
      cropFactor?: number
      confidence?: number
      pasteRegion?: FacePasteRegion
      feather?: number
      colourMatch?: number
      blend?: number
      undetectedFrames?: FaceUndetected
      denoiseSmall?: number
      denoiseLarge?: number
      refImages?: string[]
      refImageSize?: 'match' | 'max'
      /** (правка 889) Аудио-гайд мимики: дорожка исходника → MiniMaxH3AddGuide. */
      audioGuide?: boolean
      /** (правка 722) Детектор человека на кадрах, где лица не видно. */
      fallback?: boolean
      /** (правка 723) Клик по лицу в превью: пиксели кадра + его номер. */
      facePoint?: { x?: number; y?: number; frame?: number }
      /** (правка 1089) «Bounded Attention» из настроек: 'auto' | 'on' | 'off'. */
      boundedAttentionMode?: unknown
      /** (правка 1313) Общий выключатель дробления. */
      h3Splitting?: 'auto' | 'off'
      /** (правка 1095) token_chunk bounded attention (0 = 4096). */
      boundedTokenChunk?: number
    }

    if (!body?.sourceFilename && !body?.inputSource) {
      return NextResponse.json({ error: st("sourceFilename (или inputSource) обязателен") }, { status: 400 })
    }

    const quickBlock = assertGenerationAllowed()
    if (quickBlock) {
      return NextResponse.json({ error: quickBlock }, { status: 409 })
    }

    const cfg = getAppConfig()

    // ─── Источник: файл с диска (input/) или копия из галереи ───
    const sub = sanitizeFolderPath(body.sourceSubfolder || '')
    const outSub = sanitizeFolderPath(typeof body.outputSubfolder === 'string' ? body.outputSubfolder : sub)
    // (правка 1048) sourceFilename — только строка (см. fps/route.ts)
    const safeName = path.basename(typeof body.sourceFilename === 'string' ? body.sourceFilename : '')
    let inName: string
    let probe: { width: number; height: number; frames: number; durationSec: number; fps?: number }
    let promptSource: 'user' | 'draft-meta' | 'default' = 'user'
    let metaRefs: Array<{ path: string; role: string }> = []
    /** (правка 1125) сколько кадров оставить в итоге (вход добит клоном до сетки) */
    let trimFrames: number | undefined

    if (typeof body.inputSource === 'string' && body.inputSource) {
      inName = path.basename(body.inputSource)
      const inPath = path.join(cfg.inputDir, inName)
      if (!existsSync(inPath)) {
        return NextResponse.json({ error: st("Файл не найден в input: {{p1}}", { p1: inName }) }, { status: 404 })
      }
      try {
        probe = await probeVideoFile(inPath)
      } catch (e) {
        return NextResponse.json(
          { error: st("Не удалось прочитать видео: {{p1}}", { p1: e instanceof Error ? e.message : String(e) }) },
          { status: 400 },
        )
      }
    } else {
      const sourcePath = path.join(cfg.outputDir, sub, safeName)
      const outputRoot = path.resolve(cfg.outputDir)
      if (!path.resolve(sourcePath).startsWith(outputRoot + path.sep)) {
        return NextResponse.json({ error: 'Invalid path' }, { status: 400 })
      }
      if (!existsSync(sourcePath)) {
        return NextResponse.json({ error: st("Файл не найден: {{p1}}", { p1: safeName }) }, { status: 404 })
      }
      // Копия output → input (без перезаписи чужих файлов — суффикс при коллизии).
      await fs.mkdir(cfg.inputDir, { recursive: true })
      inName = safeName
      let destPath = path.join(cfg.inputDir, inName)
      let n = 1
      while (true) {
        try {
          await fs.copyFile(sourcePath, destPath, fs.constants.COPYFILE_EXCL)
          break
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
          const ext = path.extname(safeName)
          const stem = safeName.slice(0, safeName.length - ext.length)
          inName = `${stem}_facerefine${n++}${ext}`
          destPath = path.join(cfg.inputDir, inName)
          if (n > 100) return NextResponse.json({ error: 'Too many duplicates' }, { status: 500 })
        }
      }
      try {
        probe = await probeVideoFile(destPath)
      } catch (e) {
        await fs.unlink(destPath).catch(() => {})
        return NextResponse.json(
          { error: st("Не удалось прочитать видео: {{p1}}", { p1: e instanceof Error ? e.message : String(e) }) },
          { status: 400 },
        )
      }

      // Промпт и референсы — из сайдкара исходника: Face Refine перерисовывает
      // ЛИЦО, сцена и персонажи должны остаться теми же.
      const chain = readPromptChain(sub, safeName)
      if (chain && !body.prompt?.trim()) promptSource = 'draft-meta'
      metaRefs = readMetaImageRefs(sub, safeName)
    }

    // ─── (правки 1125, 1382, 1383) Подготовка входа для H3 ───
    // H3 работает на сетке 17k+5 и в 24 fps. Для файла с диска и копии из
    // галереи одинаково: если источник не 24 fps или не на сетке, делаем
    // производный 24-fps mp4 (аудио сохраняем!), добиваем хвост клоном
    // последнего кадра до сетки и режем итог вниз до валидной сетки.
    const sourceFps = probe.fps && probe.fps > 0 ? probe.fps : 24
    const needs24 = Math.abs(sourceFps - 24) > 0.01
    const baseFrames = Math.max(5, needs24
      ? Math.round(probe.durationSec * 24)
      : Math.round(probe.frames))
    const alignedFrames = h3GridUp(baseFrames)
    let workName = inName
    let workFrames = baseFrames
    // Кадр клика пришёл с превью исходника (его fps), а H3 увидит 24-fps вход.
    const frameScale = needs24 ? 24 / sourceFps : 1
    if (needs24 || alignedFrames !== baseFrames) {
      try {
        const bin = await resolveFfmpeg()
        const ext = path.extname(inName)
        const stem = inName.slice(0, inName.length - ext.length)
        const preparedName = `${stem}_h3prep.mp4`
        const preparedPath = path.join(cfg.inputDir, preparedName)
        const sourcePath = path.join(cfg.inputDir, inName)
        await execFileAsync(bin, [
          '-hide_banner', '-loglevel', 'error',
          '-i', sourcePath,
          '-map', '0:v:0', '-map', '0:a:0?',
          // fps=24 убирает рассинхрон 25/30/60 fps; tpad добивает клоном
          // последнего кадра; -frames:v фиксирует сетку. Аудио НЕ отбрасываем:
          // прежний паддинг с -an делал итоговый ролик без звука.
          '-vf', `fps=24,tpad=stop_mode=clone:stop_duration=${(alignedFrames / 24 + 1).toFixed(4)}`,
          '-frames:v', String(alignedFrames),
          '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '10',
          '-pix_fmt', 'yuv420p',
          '-c:a', 'aac', '-b:a', '192k',
          '-movflags', '+faststart', '-y', preparedPath,
        ])
        const pp = await probeVideoFile(preparedPath)
        if (pp.frames >= alignedFrames) {
          workName = preparedName
          workFrames = pp.frames
          if (alignedFrames !== baseFrames) trimFrames = h3GridDown(baseFrames)
          console.log(
            `[face-refine] вход ${inName}: ${probe.frames} кадров ${sourceFps} fps → ` +
            `${pp.frames} кадров 24 fps` +
            (trimFrames ? `, итог обрежется до ${trimFrames}` : ''),
          )
        } else {
          await fs.unlink(preparedPath).catch(() => {})
          console.warn(`[face-refine] подготовка входа не дала нужную длину (${pp.frames}), работаю без неё`)
        }
      } catch (e) {
        console.warn(`[face-refine] подготовка входа не удалась: ${e instanceof Error ? e.message : String(e)}`)
      }
    }

    // ─── Промпт: пользовательский > цепочка из меты исходника ───
    const userPrompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
    const chainPrompt = body.inputSource ? null : readPromptChain(sub, safeName)
    const prompt = userPrompt || chainPrompt || ''
    if (!userPrompt) promptSource = chainPrompt ? 'draft-meta' : 'default'

    // ─── Референсы персонажа: заданные > из меты исходника ───
    const refImages = (body.refImages ?? []).filter((n) => typeof n === 'string' && n.length > 0)
    const usedRefs = refImages.length > 0
      ? refImages
      : metaRefs.map((r) => r.path)

    // (правка 723) Точка клика: клампим к реальному кадру — ComfyUI отклонит
    // промпт, только если значение выйдет за max виджета (16384), а промах
    // на десяток пикселей из-за масштаба превью безвреден.
    const fp = body.facePoint
    const rawPointFrame = fp && Number.isFinite(fp.frame) ? Math.round(fp.frame as number) : 0
    // (правка 1383) клик пришёл с превью исходника; H3 увидит 24-fps вход.
    const pointFrame = Math.round(rawPointFrame * frameScale)
    const facePoint = fp && Number.isFinite(fp.x) && Number.isFinite(fp.y)
      ? {
          x: Math.max(0, Math.min(Math.max(1, probe.width) - 1, Math.round(fp.x as number))),
          y: Math.max(0, Math.min(Math.max(1, probe.height) - 1, Math.round(fp.y as number))),
          frame: Math.max(0, Math.min(Math.max(0, workFrames - 1), pointFrame)),
        }
      : undefined

    // Референс лица «этого человека» должен лежать в input/.
    //
    // (правка 1013) Точка выбирает конкретное лицо на кадре (X/Y),
    // identity_reference помогает удерживать этого человека дальше.
    // Раньше при точке референс вообще не подавался в workflow — теперь оба
    // параметра идут вместе.
    const identityReference = body.identityReference
      ? path.basename(body.identityReference)
      : undefined
    // (правка 1013) Точка и референс теперь работают вместе: точка выбирает
    // конкретное лицо на кадре, референс дальше помогает удержать именно его.
    const identityReferenceForRun = identityReference
    if (identityReferenceForRun && !existsSync(path.join(cfg.inputDir, identityReferenceForRun))) {
      return NextResponse.json(
        { error: st("Референс лица не найден в input: {{p1}}", { p1: identityReferenceForRun }) },
        { status: 404 },
      )
    }

    const steps = Math.max(1, Math.min(64, Math.round(body.steps ?? DEFAULT_FACE_STEPS)))
    const denoise = Math.max(0.01, Math.min(1, body.denoise ?? DEFAULT_FACE_DENOISE))
    const canvas = Math.max(128, Math.min(1344, Math.round((body.canvas ?? 512) / 32) * 32))
    // RandomNoise требует неотрицательный сид: -1 ComfyUI не принимает.
    // Конкретный сид разрешаем сами (как вкладка «Генерация») и пишем его в
    // метаданные — иначе повтор не воспроизвести.
    const seed = resolveSeed(body.seed)

    // (правка 1089) Bounded attention — общее авторешение по VRAM + настройка
    // auto/on/off (Face Refine не использует Veda, поэтому исключение не нужно).
    // (правка 1133) VRAM нужна шаблону: бюджет кадров живого превью.
    const vramGb = await gpuVramTotalGb()
    // (правка 1312) Face Refine перегенерирует кроп (канва 512–1344) горсткой
    // кадров: решение «дробить ли attention» считается по бюджету этой канвы,
    // а не по факту «карта меньше 12 ГБ».
    // (правка 1382) H3 увидит подготовленный вход (сетка/24 fps), а не сырой probe.
    const frSeq = h3TransientGB(canvas, canvas, Math.max(5, workFrames)).seq
    const frTune = autotuneH3Chunks({
      seqTokens: frSeq,
      vramGb,
      reserveGb: cfg.reserveGb,
      headroomGb: cfg.vramHeadroom,
      // Face Refine идёт на базовой модели без LoRA (правка 1162)
      loraPatches: 0,
      tokenChunk: body.boundedTokenChunk,
      noSplitting: body.h3Splitting === 'off', // (правка 1313)
    })
    const boundedAttention = body.h3Splitting === 'off'
      ? false
      : resolveBoundedAttention(
        normalizeBoundedAttentionMode(body.boundedAttentionMode),
        vramGb,
        { seqTokens: frSeq, fitsWithoutBounded: frTune.profile !== 'safe' },
      )
    console.log(formatH3Autotune(frTune, frSeq))

    // (правка 722) Детекторы берём из комбо живого ComfyUI: после регистрации
    // папки models/ultralytics имена приходят с подпапкой (bbox\face_yolov8m.pt),
    // и старое значение без подпапки валидация промпта отклонила бы.
    const detectors = await resolveFaceDetectors()
    const fallbackDetector =
      body.fallback === true && detectors.fallbackDetector ? detectors.fallbackDetector : 'none'
    const fallbackUnavailable = body.fallback === true && !detectors.fallbackDetector

    // (правка 1162) Face Refine идёт на базовой модели без LoRA: узел fr_lora
    // условный (p.lora не передаётся), поэтому в графе его нет.
    // (правка 1427) На 32-ГБ машине после H3 уже занято ~18 ГБ: ветка .latent
    // (ресайз всего итога 2520x1080 на ceil32-канву — ещё ~2.4 ГБ RAM) валит
    // следующий шаг. На машинах < 48 ГБ RAM её не строим; mp4 и Face Refine
    // работают, на 64-ГБ конфигурациях всё по-прежнему.
    const saveLatent = !(os.totalmem() > 0 && os.totalmem() < 48 * 1024 ** 3)
    const workflow = buildFaceRefineWorkflow({
      // (правки 1382, 1383) подготовленный вход (сетка H3, 24 fps), если он нужен
      sourceVideo: workName,
      diffusionModel: resolveConfiguredDiffusionModel(), // (правка 1282)
      boundedAttention, // (правка 1089)
      // (правка 1095) token_chunk из настроек (0 = 4096)
      boundedTokenChunk: body.boundedTokenChunk,
      sourceFrames: workFrames, // (правки 1132, 1382) длительность превью по факту
      vramTotalGb: vramGb, // (правка 1133)
      // (правка 1426) В Face Refine live-preview ModelPreviewOverrideKJ
      // (tiny-VAE `_tiny_vae_decode_to_pil`) на первом шаге сэмплинга даёт
      // Windows access violation и роняет ComfyUI. На вкладках Generation/
      // Refine он работает, поэтому отключаем превью только в этом графе.
      previewEnabled: false,
      prompt,
      seed,
      canvas,
      denoise,
      steps,
      sampler: body.sampler,
      select: body.select,
      selectIndex: body.selectIndex,
      facePoint,
      identityReference: identityReferenceForRun,
      identityModel: body.identityModel,
      identityThreshold: body.identityThreshold,
      identityTrack: body.identityTrack,
      cropFactor: body.cropFactor,
      confidence: body.confidence,
      detector: detectors.detector,
      fallbackDetector,
      pasteRegion: body.pasteRegion,
      feather: body.feather,
      colourMatch: body.colourMatch,
      blend: body.blend,
      undetectedFrames: body.undetectedFrames,
      denoiseSmall: body.denoiseSmall,
      denoiseLarge: body.denoiseLarge,
      refImages: usedRefs,
      refImageSize: body.refImageSize,
      // (правка 889) аудио-гайд: дорожка исходника как гайд мимики (см. шаблон).
      audioGuide: body.audioGuide === true,
      // Размеры/длина исходника — для .latent-сайдкара итога (ceil32-канва,
      // тишина нужной длины у беззвучных): повторный рефайн этого видео
      // пойдёт по lossless-латентному пути.
      width: probe.width,
      height: probe.height,
      saveLatent,
      frames: workFrames,
      // (правка 1125) сколько кадров оставить после stitch: вход мог быть
      // добит клоном хвоста до сетки H3, лишнее отрезаем в графе
      trimFrames,
      outputSubfolder: outSub,
      videoFormat: getVideoFormatSettings(),
    })

    const run = await runGeneration(async () => {
      await releaseMemoryBeforeFaceRefine()
      return submitWorkflowJson(workflow, [['fr_sample']])
    })
    if (!run.ok) {
      return NextResponse.json({ error: run.error }, { status: run.status })
    }

    if (run.result.prompt_id) {
      setActivePrompt(run.result.prompt_id)
      recordPendingMetaRaw(run.result.prompt_id, {
        prompt,
        model_type: 'minimax_h3_ref2va',
        workflow: 'face-refine-track-crop-stitch',
        generation_mode: 'facerefine',
        source_video: { filename: safeName || inName, subfolder: sub },
        source: { width: probe.width, height: probe.height, frames: probe.frames },
        seed,
        prompt_source: promptSource,
        canvas,
        denoise,
        // Шаги — в поле pass1_steps (единый контракт сайдкаров: его читает
        // строка «Шаги» в MetaDialog; так же пишет refine-роут). Старые
        // сайдкары с полем steps диалог понимает через fallback.
        pass1_steps: steps,
        sampler: body.sampler || 'euler',
        select: facePoint ? 'closest_to_xy' : (body.select || 'largest_face'),
        select_index: body.selectIndex ?? 0,
        ...(facePoint && {
          face_point: { x: facePoint.x, y: facePoint.y, frame: facePoint.frame },
        }),
        ...(identityReferenceForRun && { identity_reference: identityReferenceForRun }),
        ...(body.identityModel && { identity_model: body.identityModel }),
        // (правка 889) галочка «Использовать аудио» — в сайдкар для повторов.
        audio_guide: body.audioGuide === true,
        crop_factor: body.cropFactor ?? 2.5,
        confidence: body.confidence ?? 0.35,
        detector: detectors.detector,
        ...(fallbackDetector !== 'none' && { fallback_detector: fallbackDetector }),
        paste_region: body.pasteRegion || 'face_only',
        feather: body.feather ?? 6,
        colour_match: body.colourMatch ?? 1,
        blend: body.blend ?? 1,
        undetected_frames: body.undetectedFrames || 'fade_out',
        denoise_multiplier_small_face: body.denoiseSmall ?? 1.0,
        denoise_multiplier_large_face: body.denoiseLarge ?? 0.35,
        ...(usedRefs.length > 0 && {
          references: usedRefs.map((p) => ({
            type: 'image',
            path: p,
            role: metaRefs.find((r) => r.path === p)?.role || '',
          })),
        }),
      })
    }

    return NextResponse.json({
      ...run.result,
      inputName: inName,
      source: { width: probe.width, height: probe.height, frames: probe.frames },
      promptSource,
      detector: detectors.detector,
      fallbackDetector,
      fallbackUnavailable,
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[face-refine] ERROR:', msg)
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}
