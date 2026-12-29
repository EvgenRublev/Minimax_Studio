import { NextRequest, NextResponse } from 'next/server'
import { promises as fs } from 'fs'
import { existsSync } from 'fs'
import os from 'os' // (правка 871)
import path from 'path'
import { refineStreamAvailable, submitRefine, submitWorkflowJson } from '@/lib/comfy/minimax-h3-client'
import { setActivePrompt } from '@/lib/comfy/progress-tracker'
import { getAppConfig } from '@/lib/app-config'
import { coreSupportsVeda, coreSupport, parseComfyVersion } from '@/lib/comfy/core-version'
import { AUDIO_DEFAULTS, AUDIO_FIX_PROMPT, AUDIO_REF_FILE, AUDIO_SAMPLERS, type AudioRefineOptions } from '@/lib/comfy/audio-refine'
import { sanitizeFolderPath } from '@/lib/gallery-folders' // (правка 495)
import { runGeneration, assertGenerationAllowed } from '@/lib/vram-arbiter'
import { refineDimensions, buildChunkedRefineWorkflow, planChunkWindows, refineChunkStages, windowedH3Geometry, refineFrameGrid, refineTileComposite, refineWindowFrames } from '@/lib/comfy/refine-template'
import { h3TransientGB, PHOTO_FRAMES, EXTEND_CLIP_MAX_FRAMES } from '@/lib/comfy/minimax-h3-template' // (правка 1095; 1278 — фото-кадр 22; 1283 — потолок длины «Целиком»)
import { isRefinePhotoQuality, refinePhotoFrames } from '@/lib/comfy/photo-quality'
import { recordPendingMetaRaw } from '@/lib/pending-meta'
import { readPromptChain, readPromptChainParts, readMetaImageRefs, readMetaLoop } from '@/lib/refine-meta'
import { probeHasAudio, probeVideoFile, refineVideoProbe } from '@/lib/video-probe'
import { stagedPath, deleteStaged } from '@/lib/staging'
import { REFINE_CHUNKS_SIGMA, refineSigmaLadder } from '@/lib/comfy/refine-sigmas'
import { getVideoFormatSettings } from '@/lib/video-format-server' // (правка 386)
import { enabledCustomLoras, loraTriggerSuffix } from '@/lib/loras-config'
import { REFINER_LORA_NAME, clampRefinerStrength } from '@/lib/comfy/refiner-lora'
import { resolveConfiguredDiffusionModel, modelExists, vedaPredictorAvailable } from '@/lib/model-downloader' // (правка 1282)
// (правка 1262) бэкенд латентного апскейлера и резкость 2D — из настроек
import type { LatentUpscalerBackend } from '@/lib/comfy/latent-upscaler'
// (правка 1058) Ручки тайлового режима Tessera: климпы/дефолты — и для
// воркфлоу, и для сайдкара (по мете видно, с какими настройками считали).
import { resolveTesseraTiles, type TesseraTileParams } from '@/lib/comfy/tessera-params'
import { gpuVramTotalGb, resolveBoundedAttention, normalizeBoundedAttentionMode } from '@/lib/comfy/gpu-vram' // (правка 1076, 1089)
import { autotuneH3Chunks } from '@/lib/comfy/h3-attention-autotune' // (правка 1312)
import { st } from '@/lib/i18n/server'
// (правка 1175) Ассеты (RefMod): разбор выбора + доступность нод пака.
import { resolveRefMods } from '@/lib/refmod-select'
import { refmodNodesAvailable } from '@/lib/comfy/refmod-nodes'
import { resolveSeed } from '@/lib/comfy/seed'

/**
 * POST /api/comfy/refine — генеративный v2v-апскейл готового видео
 * (латентная схема Pass 2: VAEEncode исходника → LatentUpscaler3D →
 * короткий проход по сигма-лестнице Pass 2).
 *
 * Body:
 *   sourceFilename  — имя файла в папке output ComfyUI (общая галерея)
 *   sourceSubfolder — подпапка output ('' = корень)
 *   target          — 'same' | 'x2' | 720 | 1080 (короткая сторона цели;
 *                     'x2' = удвоение разрешения — латентный ×2-рецепт)
 *   prompt?         — caption (default: enhance-промпт)
 *   seed?           — (-1/undefined = random)
 *   steps?          — сигма-лестница: 3 (default) | 4 | 5 | 6 | 7 шагов
 *   sigmaStart?     — σ_start лестницы (0.1–0.95, «сколько шума убирать»;
 *                     undefined = эталонная лестница)
 *   (режим «Частями», параметры куска):
 *   skipFrames?     — пропустить первые N кадров (старт куска)
 *   frameCap?       — загрузить N кадров (длина куска)
 *   chunkJob?       — джоб куска: выход без аудио, префикс refinepart
 *   inputName?      — реюз уже скопированного в input файла (со 2-го куска)
 *   sourceWidth?/sourceHeight? — размеры при реюже inputName (без ffprobe)
 *
 * Пайплайн: копия output → input (или реюз), ffprobe (W/H), сборка workflow
 * (buildRefineWorkflow) и отправка через общий VRAM-арбитр.
 */
export const dynamic = 'force-dynamic'

/** (правка 318) references в сайдкар — в том же формате, что пишет генерация
 *  (pending-meta.ts bodyToMetaParams): [{ type: 'image', path, role }]. */
function metaRefsForSidecar(refs: Array<{ path: string; role: string }>) {
  return refs.map((r) => ({ type: 'image', path: r.path, role: r.role }))
}

/**
 * (правка 1169) Свои референсы пользователя (файлы уже в ComfyUI input/ —
 * клиент грузит их через /api/comfy/upload). Для файла с диска это
 * единственные рефы, для галерейного источника — добавочные: они идут ПОСЛЕ
 * рефов из метаданных, чтобы теги <Picture 1..k> исходного промпта не
 * сдвинулись. Путь санитизируем basename'ом, как и остальные входы.
 */
function readUserRefImages(
  raw: unknown,
  inputDir: string,
  max: number,
): { ok: true; list: Array<{ path: string; role: string }> } | { ok: false; error: string } {
  const list: Array<{ path: string; role: string }> = []
  if (!Array.isArray(raw)) return { ok: true, list }
  for (const item of raw.slice(0, Math.max(0, max))) {
    const name = path.basename(String(item ?? ''))
    if (!name) continue
    if (!existsSync(path.join(inputDir, name))) {
      return { ok: false, error: `Референс не найден в input: ${name}` }
    }
    list.push({ path: name, role: '' })
  }
  return { ok: true, list }
}

/** (правка 494) Мегапиксели → короткая сторона (чётная), с сохранением
 *  пропорций источника. Потолок 2160 = короткая сторона 4K. */
function targetFromMp(srcW: number, srcH: number, mp: number): number {
  const clampMp = Math.min(8.3, Math.max(0.05, mp))
  const scale = Math.sqrt((clampMp * 1e6) / (srcW * srcH))
  const short = Math.min(srcW, srcH) * scale
  return Math.min(2160, Math.max(144, 2 * Math.round(short / 2)))
}

/** (правка 494) Эффективная цель: targetMp перебивает target. */
function effectiveTarget(
  body: { target?: 'same' | 'x2' | number; targetMp?: number },
  srcW: number,
  srcH: number,
): 'same' | 'x2' | number {
  if (typeof body.targetMp === 'number' && Number.isFinite(body.targetMp) && body.targetMp > 0) {
    return targetFromMp(srcW, srcH, body.targetMp)
  }
  return body.target === 'same' || body.target === 'x2' || typeof body.target === 'number'
    ? body.target
    : 'same'
}

/** Без потоковых нод VHS держит полные RGB-батчи при чтении и записи.
 * Оценка пика: float32 RGB с копиями и доборкой, бюджет — 90% RAM. */
function legacyVideoExceedsRam(
  probe: { width: number; height: number; frames: number },
  dims: { genW: number; genH: number },
  opts: { skipFrames?: number; frameCap?: number },
): boolean {
  if (probe.frames <= 0 || probe.width <= 0 || probe.height <= 0) return false
  const skip = Math.max(0, Math.round(opts.skipFrames ?? 0))
  let loaded = probe.frames - skip
  const cap = Math.max(0, Math.round(opts.frameCap ?? 0))
  if (cap > 0) loaded = Math.min(loaded, cap)
  if (loaded <= 0) return false
  const pixels = Math.max(probe.width * probe.height, dims.genW * dims.genH)
  return refineFrameGrid(loaded) * pixels * 3 * 4 * 2.2 > 0.9 * os.totalmem()
}

/**
 * (правка 1076 → 1078) Оценка «влезет ли» остаётся, но только как запись в лог.
 *
 * Правила продукта: жёстких ограничений на разрешение/длительность нет ни в
 * каком виде — слабое железо должно ИМЕТЬ ВОЗМОЖНОСТЬ попробовать большой
 * режим, пусть это и будет медленно. Поэтому про оценку нехватки VRAM сервер
 * пишет в консоль (по ней видно, что именно упиралось в карту), но задачу не
 * отклоняет.
 *
 * Ориентир для записи в лог — 0.11 Мп генерируемой площади на 1 ГБ VRAM
 * (2112×1088 = 2.3 Мп работает на 24 ГБ).
 */
const REFINER_PIXELS_PER_VRAM_GB = 110_000

/**
 * (правка 1283) Потолок длины ролика для режима «Целиком».
 *
 * Узлы H3 принимают `length` ≤ 3600, а сетка 17k+5 внутри графа даёт максимум
 * 3592 кадра (≈149 с). До этой правки длинный источник не отклонялся: `r_cap`
 * округлялся ВНИЗ и резался до 3592, кадры после — просто исчезали, зато
 * звуковая дорожка бралась целиком. На выходе картинка обрывалась на 150-й
 * секунде, а звук «досматривался» до конца — юзер видел рассинхрон и списывал
 * его на Refine. Теперь длинный роут отклоняет с просьбой включить «Частями»
 * (окна считаются по 17k+5, и для длинных роликов это единственный корректный
 * путь; плюс legacy-куски со `skipFrames`/`frameCap` продолжают работать).
 */
const MAX_WHOLE_REFINE_FRAMES = EXTEND_CLIP_MAX_FRAMES // 3592 кадров ≈ 149 с

function wholeModeLengthError(frames: number): NextResponse | null {
  if (!(frames > MAX_WHOLE_REFINE_FRAMES)) return null
  return NextResponse.json(
    {
      error: st(
        "Refine «Целиком» поддерживает до {{p1}} с ({{p2}} кадров), а в исходнике {{p3}} кадров. Включи «Частями» — режим сам разобьёт ролик на окна; либо обрежь источник заранее.",
        { p1: String(Math.floor(MAX_WHOLE_REFINE_FRAMES / 24)), p2: String(MAX_WHOLE_REFINE_FRAMES), p3: String(frames) },
      ),
    },
    { status: 400 },
  )
}

function legacyStreamError(): NextResponse {
  return NextResponse.json({ error: st("Для этого видео нужна потоковая обработка Refine. Она подключится при следующем запуске обновлённой студии.") }, { status: 409 })
}

function vramNote(dims: { genW: number; genH: number }, vramGb: number | null): void {
  if (!vramGb || vramGb <= 0) return
  const area = dims.genW * dims.genH
  const budget = vramGb * REFINER_PIXELS_PER_VRAM_GB
  if (area <= budget) return
  console.warn(
    `[refine] цель ${dims.genW}×${dims.genH} (${(area / 1e6).toFixed(2)} Мп) больше ориентира ` +
    `${(budget / 1e6).toFixed(2)} Мп для ${vramGb.toFixed(1)} ГБ VRAM — прогон пойдёт медленно ` +
    `и может упасть с нехваткой видеопамяти; отправляем всё равно (ограничений нет).`,
  )
}

export async function POST(req: NextRequest) {

  // (правка 716) copiedPath вынесен из try — внешний catch должен иметь
  // возможность удалить свежую копию в input/, если что-то упало ДО отправки
  // задачи в ComfyUI. Раньше переменная жила внутри try, и осиротевшие копии
  // (а каждый прогон рефайна копирует исходник в input/) накапливались.
  let copiedPath: string | null = null
  let submitted = false
  try {
    const body = await req.json() as {
      audio?: AudioRefineOptions
      sourceFilename?: string
      sourceSubfolder?: string
      /** (правка 997) куда сохранить результат; пусто = как у источника */
      outputSubfolder?: string
      target?: 'same' | 'x2' | number
      prompt?: string
      seed?: number
      steps?: number
      /** σ_start лестницы (0.1–0.95) — ползунок «сколько шума убирать». */
      sigmaStart?: number
      /** (правка 1153) Сила refiner-LoRA Open-Regenerate 2K (0..2). */
      refinerDetail?: number
      skipFrames?: number
      frameCap?: number
      chunkJob?: boolean
      inputName?: string
      sourceWidth?: number
      sourceHeight?: number
      /** (правка 253) 'chunks' — единый латент-маскированный воркфлоу. */
      mode?: 'whole' | 'chunks'
      /** (правка 1034) Оконный forward модели внутри одного прохода. */
      windowed?: boolean
      chunkSeconds?: number
      /** (правка 1057) «Частями по тайлам» (Tessera) — тайлы + чанки со
       *  стриминговым энкодом/декодом, тракт под слабые ГПУ (8 ГБ). */
      tessera?: boolean
      /** (правка 1058) Ручки тайлового режима: шов/контекст/чанки/композит/
       *  референсы/гайд (см. tessera-params.ts). */
      tesseraParams?: Partial<TesseraTileParams>
      /** (правка 1057) 3D-апскейлер для пластинки в тайловом тракте. */
      latentUpscaler3D?: boolean
      /** (правка 1262) бэкенд латентного апскейлера ('3d'|'2d') и резкость 2D. */
      latentUpscalerBackend?: LatentUpscalerBackend
      latentUpscalerSharpness?: number
      /** (правка 265) Имя файла, уже лежащего в ComfyUI input/ (файл с диска,
          загруженный через /api/comfy/upload). Источником считается этот файл,
          а не копия из output. */
      inputSource?: string
      /** (правка 317) Режим размера референсов ('match' | 'max', дефолт 'max'). */
      refImageSize?: 'match' | 'max'
      /** (правка 408) Veda Sparse Attention + настройки ноды. */
      vedaAttention?: boolean
      vedaGeneratedSparsity?: string
      vedaReferenceSparsity?: string
      vedaFullAttentionLayers?: string
      vedaFullAttentionSteps?: string
      vedaVerbose?: boolean
      /** (правка 466) Sol-Attn + настройки ноды (тоггл из настроек программы). */
      sparseAttention?: boolean
      sparseTau?: number
      sparseStartPercent?: number
      sparseEndPercent?: number
      sparseMinTokens?: number
      sparseExtraTokens?: number
      /** (правка 968) Low VRAM Attention / Chunk FeedForward — из настроек;
       *  раньше Refine всегда включал их, игнорируя тогглы. */
      lowVramAttention?: boolean
      chunkFeedForward?: boolean
      /** (правка 968) тюнинг Chunk FF из настроек. */
      chunkFFChunks?: number
      chunkFFThreshold?: number
      /** (правка 1089) «Bounded Attention» из настроек: 'auto' | 'on' | 'off'. */
      boundedAttentionMode?: unknown
      /** (правка 1313) Общий выключатель дробления: 'off' — обвязка модели не ставится. */
      h3Splitting?: 'auto' | 'off'
      /** (правка 1095) head_chunks LowVRAM Attention и token_chunk bounded
       *  attention (0 = авторазмер по VRAM) — из настроек. */
      lowVramHeadChunks?: number
      boundedTokenChunk?: number
      /** (правка 494) «Свободное разрешение»: цель в мегапикселях (до 4K =
       *  8.3 Мп). Перебивает target — конвертация в короткую сторону здесь,
       *  по реальным размерам mp4-источника. */
      targetMp?: number
      /** (правка 509) Картинки-референсы от пользователя (имена файлов в
       *  input/, до 8) — для источников с диска (inputSource), у которых
       *  нет .meta.json с референсами. Занимают слоты <Picture 1..N>,
       *  первый кадр исходника добавляется последним, как обычно. */
      refImages?: string[]
      /**
       * (правка 1175) Ассеты (RefMod): [{id, strength, copies}]. Разбирает
       * resolveRefMods — неизвестные имена отбиваются ещё до отправки промпта,
       * потому что нода-загрузчик пака на неизвестном имени роняет весь промпт.
       */
      refMods?: unknown
      /** (правка 1176) дописывать в промпт подсказку из описаний ассетов. */
      refModHint?: boolean
      /**
       * (правка 1278) Refine КАРТИНКИ: источник — PNG/JPEG из output (галерея
       * «Изображения»), а не mp4. Тракт тот же, но кадр размножается до
       * PHOTO_FRAMES и на выход пишется PNG (SaveImage) вместо mp4.
       */
      photoMode?: boolean
      /** (правка 1420) Качество Refine фото из API (MCP): число кадров одного прохода. */
      photoRefineQuality?: string
    }

    if (!body?.sourceFilename && !body?.inputSource) {
      return NextResponse.json({ error: st("sourceFilename (или inputSource) обязателен") }, { status: 400 })
    }
    // (правка 1385) Конкретный seed пишем в граф и сайдкар (0 — валиден).
    body.seed = resolveSeed(body.seed)
    const windowed = body.windowed === true && body.photoMode !== true && !body.chunkJob && body.mode !== 'chunks'
    const byParts = windowed || body.mode === 'chunks'
    if (body.audio !== undefined && (!body.audio || !['fix', 'voice-over'].includes(body.audio.mode)
      || body.photoMode || body.chunkJob || byParts || body.tessera || body.skipFrames || body.frameCap)) {
      return NextResponse.json({ error: st('Выберите один режим обработки звука для всего видео.') }, { status: 400 })
    }
    if (!body.photoMode && !body.audio) {
      // Два шага используют BasicScheduler с denoise=0.2, без ManualSigmas.
      const sigma = body.sigmaStart ?? (byParts ? REFINE_CHUNKS_SIGMA : undefined)
      body.sigmaStart = body.steps === 2 ? undefined : parseFloat(refineSigmaLadder(body.steps ?? 3, sigma))
    }
    const probeSource = async (file: string) => {
      const source = await probeVideoFile(file)
      return body.photoMode ? source : refineVideoProbe(source)
    }

    // Fast-path 409 (как в /api/comfy/generate): ассистент занят — не тратим
    // время на копирование и пробу файла.
    const quickBlock = assertGenerationAllowed()
    if (quickBlock) {
      return NextResponse.json({ error: quickBlock }, { status: 409 })
    }

    const cfg = getAppConfig()

    // (правка 1076) Объём VRAM нужен до сборки воркфлоу: (1) отказывать в цели,
    // которая заведомо не влезет, и (2) удешевлять живую подсказку — крошечный
    // VAE-декод превью на 12 ГБ не находится (в логе: «tiny VAE decode failed …
    // Free (according to CUDA): 0 bytes»).
    const vramGb = await gpuVramTotalGb()
    const lowVram = vramGb !== null && vramGb < 16
    // (правка 1088) Bounded attention для Refine без тайлов: на 8 ГБ «Целый»
    // 1080p упирался в QKV-буфер pass 2, а тайлы Tessera оставляют швы.
    // (правка 1089) — общая функция с учётом настройки auto/on/off.
    // (правка 1092) Порог считается по реальной канве рефайна (её знают только
    // после probe/resolve источника), поэтому это функция, а не константа.
    // (правка 1095) туда же передаётся длина последовательности: короткие окна
    // «Частями» и маленькие канвы поблочный attention только тормозят.
    // (правка 1312) Авто-профиль дробления DiT по бюджету задачи. Считается на
    // ту же канву и число кадров, что и bounded-решение, и запоминается: один
    // прогон на пару (канва, кадры).
    const tuneCache = new Map<string, ReturnType<typeof autotuneH3Chunks>>()
    const tuneFor = (d: { genW: number; genH: number }, frames: number) => {
      const key = `${d.genW}x${d.genH}:${frames}`
      const hit = tuneCache.get(key)
      if (hit) return hit
      const t = autotuneH3Chunks({
        seqTokens: h3TransientGB(d.genW, d.genH, frames).seq + (refModsSkipped ? 0 : resolvedMods.tokens),
        vramGb,
        reserveGb: cfg.reserveGb,
        headroomGb: cfg.vramHeadroom,
        loraPatches: customLoraEntries.length + (refinerOn ? 1 : 0),
        headChunks: body.lowVramHeadChunks,
        ffChunks: body.chunkFFChunks,
        tokenChunk: body.boundedTokenChunk,
        noSplitting: body.h3Splitting === 'off', // (правка 1313)
      })
      tuneCache.set(key, t)
      return t
    }
    const boundedFor = (d: { genW: number; genH: number }, frames: number) => (
      body.h3Splitting === 'off'
        ? false // (правка 1313) «не дробить ничего» — узел не ставим никогда
        : resolveBoundedAttention(
          normalizeBoundedAttentionMode(body.boundedAttentionMode),
          vramGb,
          {
            vedaAttention: body.vedaAttention === true,
            genMP: (d.genW * d.genH) / 1e6,
            seqTokens: h3TransientGB(d.genW, d.genH, frames).seq,
            fitsWithoutBounded: tuneFor(d, frames).profile !== 'safe',
          },
        ))
    // (правка 1095) длина последовательности для авторешения: в «Частях» это окно,
    // в «Целом» — весь клип.
    // (правка 1144) Жёсткий потолок куска по VRAM: на 8–12 ГБ окно 1080p/5 с
    // (~5.8 ГБ) + DiT не влезает даже с резервом 2+1 — карта уходит в shared
    // memory, и глючит весь ПК. Верхний предел: <10 ГБ — 2 с, <13 ГБ — 3 с,
    // иначе выбор пользователя (до 8 с). Меньше выбранного не поднимаем.
    const requestedChunkSeconds = Math.max(2, Math.min(8, Number(body.chunkSeconds) || 5))
    const maxChunkSeconds = vramGb === null ? 8 : vramGb < 10 ? 2 : vramGb < 13 ? 3 : 8
    const chunkSeconds = Math.min(requestedChunkSeconds, maxChunkSeconds)
    if (chunkSeconds !== requestedChunkSeconds) {
      console.warn(
        `[refine] кусок ${requestedChunkSeconds} с урезан до ${chunkSeconds} с: ` +
        `на ${vramGb?.toFixed(1)} ГБ VRAM большее окно 1080p не помещается`,
      )
    }
    const tesseraParams = windowed && body.tessera === true
      ? resolveTesseraTiles(body.tesseraParams, chunkSeconds, vramGb)
      : null
    const windowFrames = windowedH3Geometry(chunkSeconds).context_length
    const framesFor = (totalFrames: number) => windowed
      ? refineWindowFrames(totalFrames, chunkSeconds, tesseraParams) : refineFrameGrid(totalFrames)

    // (правка 1175) Ассеты (RefMod): те же правила, что и в генерации — имена
    // сверяются с models/refmods до отправки (нода-загрузчик на неизвестном
    // имени роняет весь промпт), а без нод пака в текущем ядре ассеты снимаются
    // и граф уходит ровно прежний.
    const resolvedMods = resolveRefMods(body.audio ? undefined : body.refMods)
    if (resolvedMods.unknown.length) {
      return NextResponse.json(
        { error: `${st('Ассетов нет в библиотеке')}: ${resolvedMods.unknown.join(', ')}` },
        { status: 400 },
      )
    }
    let refModsSkipped = false
    if (resolvedMods.mods.length > 0 && !(await refmodNodesAvailable())) {
      refModsSkipped = true
      console.warn('[refine] ноды MiniMaxH3RefMod* не отвечают — ассеты в этот прогон не добавлены')
    }
    const refMods = refModsSkipped || resolvedMods.mods.length === 0
      ? undefined
      : resolvedMods.mods
    if (refMods) {
      console.log(`[refine] ассеты (RefMod): ${refMods.map((m) => `${m.id}@${m.strength.toFixed(2)}×${m.copies}`).join(', ')} — ${resolvedMods.tokens} токенов референсов`)
    }
    // (правка 1176) Подсказка из описаний ассетов (формат пакового prompt_hint).
    // Идёт ТОЛЬКО в conditioning-промпт графа, в мету не пишется — иначе
    // повторный рефайн рефайна наращивал бы подсказку слой за слоем.
    // В legacy-режиме кусков (chunkJob) ассетов нет, значит и подсказки нет.
    const refModHintText = refMods && body.refModHint !== false ? resolvedMods.hint : ''
    if (refMods && body.chunkJob === true && resolvedMods.hint) {
      console.warn('[refine] chunkJob: ассеты и их подсказка в этот тракт не подставляются')
    }

    // (правка 483) LoRA из настроек — как в /api/comfy/generate: модель
    // получает их цепочкой customLoras (правка 1162: только пользовательские),
    // триггерные слова — суффиксом conditioning-промпта (promptSuffix).
    // В мету промпт пишется БЕЗ триггеров — «Повторить» добавит их заново
    // по актуальному списку, иначе бы они накапливались (правка 89).
    const customLoraEntries = body.audio ? [] : enabledCustomLoras()
    // (правка 1153) Refiner-LoRA Open-Regenerate 2K — ползунок «Детализация».
    // Работает ТОЛЬКО в Refine (целиком, «Частями», тайлы): в других режимах
    // её не подключаем. Файл обязательный (реестр 1151); если его нет на
    // диске — молча пропускаем, чтобы не сломать прогон.
    const refinerStrength = clampRefinerStrength(body.refinerDetail)
    const refinerOn = !body.audio && refinerStrength > 0 && modelExists('lora_open_regenerate_2k')
    const loraList = [
      ...customLoraEntries.map((e) => ({ name: e.name, strength: e.strength })),
      ...(refinerOn ? [{ name: REFINER_LORA_NAME, strength: refinerStrength }] : []),
    ]
    const customLoras = loraList.length > 0 ? loraList : undefined
    const loraSuffix = loraTriggerSuffix(customLoraEntries)
    const loraParams = {
      ...(customLoras ? { customLoras } : {}),
      ...(loraSuffix ? { promptSuffix: loraSuffix } : {}),
    }

    /* (правка 1262) 2D-апскейлер включается в настройках, но его чекпоинт
       опциональный. Без файла узел падал бы на середине прогона ошибкой
       ComfyUI — возвращаемся на 3D, он есть в любой установленной студии.
       Правка ДО записи меты: сайдкар обязан показать фактический тракт. */
    if (body.latentUpscalerBackend === '2d' && !modelExists('upscaler2d')) {
      console.warn('[refine] 2D-апскейлер выбран, но чекпоинт «Latent Upscaler 2D» не найден — апскейлим 3D')
      body.latentUpscalerBackend = '3d'
    }

    // (правка 317) Режим размера референсов: валидация, дефолт 'max'
    // (требование пользователя — точнее идентичность).
    const refImageSize: 'match' | 'max' = body.refImageSize === 'max' ? 'max' : 'match' // (правка 1117) дефолт match

    // (правка 408) Veda Sparse Attention: тоггл + параметры ноды (валидация
    // формата — в refine-template через clampVedaSparsity/sanitizeVedaIndexList).
    // (правка 1115) см. generate: Veda требует ядро >= 0.38
    if (body.vedaAttention === true && !coreSupportsVeda(cfg.comfyCore)) {
      console.warn('[refine] Veda Sparse Attention недоступна на этом ядре — выключена')
      body.vedaAttention = false
    }
    // (правка 1282) Ветки Refine всегда просят Veda (refine-view,
    // photo-refine-view), поэтому здесь проверка особенно важна: без файла
    // models/veda/... ComfyUI отклонил бы весь граф Refine на валидации.
    if (body.vedaAttention === true && !vedaPredictorAvailable()) {
      console.warn('[refine] Veda: предиктор в models/veda не найден на диске — режим выключен')
      body.vedaAttention = false
    }
    const veda = body.vedaAttention === true
      ? {
          vedaAttention: true as const,
          vedaGeneratedSparsity: body.vedaGeneratedSparsity,
          vedaReferenceSparsity: body.vedaReferenceSparsity,
          vedaFullAttentionLayers: body.vedaFullAttentionLayers,
          vedaFullAttentionSteps: body.vedaFullAttentionSteps,
          vedaVerbose: body.vedaVerbose === true,
        }
      : {}
    // То же — в сайдкар-мету, чтобы «Повторить» восстанавливал настройки.
    const vedaMeta = body.vedaAttention === true
      ? {
          veda_attention: true,
          veda_generated_sparsity: body.vedaGeneratedSparsity ?? '90%',
          veda_reference_sparsity: body.vedaReferenceSparsity ?? '90%',
          veda_full_attention_layers: body.vedaFullAttentionLayers ?? '',
          veda_full_attention_steps: body.vedaFullAttentionSteps ?? '',
          veda_verbose: body.vedaVerbose === true,
        }
      : {}

    // (правка 466) Sol-Attn: тоггл + параметры ноды (раньше в refine воркфлоу
    // Sol-Attn вообще не доходил — роут не пробрасывал sparseAttention).
    const sparse = body.sparseAttention === true
      ? {
          sparseAttention: true as const,
          sparseTau: body.sparseTau,
          sparseStartPercent: body.sparseStartPercent,
          sparseEndPercent: body.sparseEndPercent,
          sparseMinTokens: body.sparseMinTokens,
          sparseExtraTokens: body.sparseExtraTokens,
        }
      : {}

    // (правка 722) Sol-Attn — в сайдкар. Раньше настройки Sol-Attn уходили
    // только в воркфлоу, а в метаданные попадал лишь veda_* — «Повторить»
    // терял половину настроек внимания, а по метаданным нельзя было понять,
    // как именно считался ролик.
    const sparseMeta = body.sparseAttention === true
      ? {
          sparse_attention: true,
          sparse_tau: body.sparseTau ?? 1.3,
          sparse_start_percent: body.sparseStartPercent ?? 0.2,
          sparse_end_percent: body.sparseEndPercent ?? 1.0,
          sparse_min_tokens: body.sparseMinTokens ?? 12288,
          sparse_extra_tokens: body.sparseExtraTokens ?? 256,
        }
      : {}
    // (правка 722) Реально применённые кастомные LoRA — как в /api/comfy/generate
    // (там это делает bodyToMetaParams). Здесь роут сам знает список.
    // (правка 1163) Кроме имён пишем и структурированный список `custom_loras`
    // (имя + сила), и `refiner_detail`: без этого сайдкар рефайна показывал
    // refiner-LoRA с ×1.00 вместо реальной позиции ползунка «Детализация»
    // (имена строкой силу не несут, а в loras.json refiner-лоры нет — ей
    // управляет ползунок).
    const loraMeta = {
      ...(customLoras
        ? {
            lora: customLoras.map((l) => l.name).join(', '),
            custom_loras: customLoras,
          }
        : {}),
      ...(refinerOn ? { refiner_detail: refinerStrength } : {}),
    }
    // (правка 1058) Тайловый режим: финальные значения ручек (те же климпы,
    // что в шаблоне) — в воркфлоу и в сайдкар, чтобы по мете было видно,
    // с каким швом/контекстом считали ролик.
    const tesseraRequest = tesseraParams ? { tesseraParams } : {}
    const tesseraMeta = (frames: number) => tesseraParams
      ? {
          tessera: true,
          tessera_params: { ...tesseraParams, composite: refineTileComposite(tesseraParams, frames) },
          tessera_requested_composite: body.tesseraParams?.composite ?? 'latent',
          tessera_requested_window: body.tesseraParams?.temporalTile ?? 'auto',
          tessera_tile: tesseraParams.spatialTile === 'custom'
            ? `${tesseraParams.tileWidth}x${tesseraParams.tileHeight}`
            : tesseraParams.spatialTile,
          tessera_seam: tesseraParams.seamOverlap,
          tessera_context_border: tesseraParams.contextBorder,
          tessera_temporal_window: tesseraParams.nodeTemporalTile === 'off' ? 'off' : tesseraParams.nodeTemporalSize,
          tessera_temporal_overlap: tesseraParams.temporalOverlap,
          tessera_composite: refineTileComposite(tesseraParams, frames),
          tessera_ref_crop: tesseraParams.videoRefCrop,
          tessera_guide_release: tesseraParams.guideRelease,
        }
      : {}
    const videoModeMeta = (frames: number) => windowed
      ? { refine_mode: 'chunks', windowed: true, chunk_seconds: chunkSeconds,
          requested_chunk_seconds: requestedChunkSeconds, ...tesseraMeta(frames) }
      : { refine_mode: 'whole' }
    // (правка 722) Общие поля сайдкара рефайна. Раньше в метаданных рефайна
    // НЕ БЫЛО пайплайна, шагов, сэмплера и настроек внимания — по сайдкару
    // нельзя было понять, чем именно считался ролик. Значения — как в
    // refine-template.ts: сэмплер euler (res_multistep на «лёгком» 2-шаговом
    // проходе), LowVRAMAttention + ChunkFeedForward — из настроек (по умолчанию
    // включены).
    const refineCommonMeta = {
      pipeline: 'full',
      pass1_steps: body.steps ?? 3,
      pass1_sampler: body.steps === 2 ? 'res_multistep' : 'euler',
      pass1_scheduler: body.steps === 2 ? 'simple' : 'manual-sigmas',
      low_vram_attention: body.lowVramAttention !== false,
      chunk_feed_forward: body.chunkFeedForward !== false,
      // (правка 736, 737) Audio Guide по дорожке исходника теперь всегда
      // в графе рефайна — фиксируем в сайдкаре, как у Generate-ref.
      audio_guide: true,
      // (правка 737) И на выход всегда муксится оригинальная дорожка
      // исходника (вместо перегенерированного звука) — тоже всегда.
      keep_original_audio: true,
      // (правка 1178) Какие ассеты (RefMod) реально подмешаны в ЭТОТ рефайн.
      // Сайдкар результата нужен, чтобы повторный рефайн (рефайн рефайна) и
      // «Взять параметры с оригинала» брали их из меты, а не угадывали: пак
      // тегов не пишет, так что других следов ассета в файле нет.
      ...(refMods
        ? { applied_refmods: refMods, applied_refmods_tokens: resolvedMods.tokens }
        : {}),
      ...(refModsSkipped ? { refmods_skipped: true } : {}),
      ...sparseMeta,
      ...loraMeta,
    }

    // ─── Копия output → input (без перезаписи чужих файлов — суффикс при коллизии) ───
    // (правка 495) Вложенные папки: subfolder — многоуровневый относительный
    // путь ('a/b'); сегменты '.'/'..' отбрасываются (правки 317/338).
    const sub = sanitizeFolderPath(body.sourceSubfolder || '')
    const outSub = sanitizeFolderPath(
      typeof body.outputSubfolder === 'string' ? body.outputSubfolder : sub,
    )
    // (правка 1048) строковая проверка — см. fps/route.ts
    const safeName = path.basename(typeof body.sourceFilename === 'string' ? body.sourceFilename : '')

    if (body.audio) {
      const fail = (error: string, status = 400) => NextResponse.json({ error }, { status })
      const { mode, sampler = AUDIO_DEFAULTS.sampler, refs = [] } = body.audio
      const denoise = mode === 'fix' ? body.audio.denoise ?? AUDIO_DEFAULTS.denoise : 1
      const steps = body.steps ?? AUDIO_DEFAULTS.steps
      if (!Number.isInteger(steps) || steps < 2 || steps > 30 || !AUDIO_SAMPLERS.includes(sampler)
        || !Number.isFinite(denoise) || denoise < 0.1 || (mode === 'fix' && denoise > 0.95)) {
        return fail(st('Проверьте глубину перезаписи, сэмплер и число шагов.'))
      }
      const userPrompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
      if (mode === 'voice-over' && !userPrompt) return fail(st('Опишите, что должно звучать в ролике.'))
      const plainName = (name: unknown): name is string => typeof name === 'string' && !!name && !/[\\/:\0]/.test(name)
        && name !== '.' && name !== '..'
      const fromOutput = !body.inputSource
      const name = fromOutput ? body.sourceFilename : body.inputSource
      if (!plainName(name) || !/\.(mp4|m4v|mov|mkv|avi|webm|m2ts|mts|mxf|vob|wmv|flv|mpg|mpeg|ogv)$/i.test(name)) {
        return fail(st('Выберите исходное видео.'))
      }
      if (!Array.isArray(refs) || refs.length > 3 || refs.some(r => !plainName(r) || !AUDIO_REF_FILE.test(r))) {
        return fail(st('Выберите до трёх доступных аудиофайлов.'))
      }
      const version = parseComfyVersion(cfg.comfyCore)
      if (version && coreSupport(version) !== 'current') {
        return fail(st('Для обработки звука нужно актуальное ядро ComfyUI 0.44 или новее. Его можно выбрать в настройках.'), 409)
      }
      // Загрузки при выключенном ComfyUI уже имеют уникальные имена. Переносим
      // с диска без буферизации ролика в Node и без перезаписи файлов пользователя.
      for (const input of new Set(fromOutput ? refs : [name, ...refs])) {
        const dest = path.join(cfg.inputDir, input)
        const staged = await stagedPath(input)
        if (staged) {
          await fs.copyFile(staged, dest, fs.constants.COPYFILE_EXCL)
          await deleteStaged(input)
        } else if (!existsSync(dest)) return fail(st('Файл не найден: {{p1}}', { p1: input }), 404)
      }
      const video = fromOutput && sub ? `${sub}/${name}` : name
      const file = path.join(fromOutput ? cfg.outputDir : cfg.inputDir, video)
      if (!existsSync(file)) return fail(st('Файл не найден: {{p1}}', { p1: name }), 404)
      let original
      try {
        original = await probeVideoFile(file)
      } catch (err) {
        return fail(st('Не удалось прочитать видео: {{p1}}', { p1: String(err) }))
      }
      const probe = refineVideoProbe(original)
      if (probe.codec && !['h264', 'hevc', 'av1', 'vp9', 'mpeg4', 'mpeg2video', 'mjpeg'].includes(probe.codec)) {
        return fail(st('Видеопоток нельзя скопировать в MP4. Выберите видео H.264 или H.265.'))
      }
      if (!Number.isFinite(probe.durationSec) || probe.durationSec < 0.001 || !probe.frames || probe.frames > MAX_WHOLE_REFINE_FRAMES) {
        return fail(st('Выберите ролик длительностью до 149 секунд.'))
      }
      if (mode === 'fix' && await probeHasAudio(file) === false) {
        return fail(st('Звуковая дорожка не найдена. Выберите «Новая озвучка».'))
      }
      if (!(await refineStreamAvailable('MiniMaxStudioAudioSave'))) {
        return fail(st('Обработка звука станет доступна после перезапуска студии.'), 409)
      }
      // Ограничение относится только к контексту H3. Не меняем размер и FPS результата.
      const scale = Math.min(1, (lowVram ? 768 : 1344) / Math.max(probe.width, probe.height))
      const width = Math.max(32, Math.round(probe.width * scale))
      const height = Math.max(32, Math.round(probe.height * scale))
      const dims = refineDimensions(width, height, 'same')
      const grid = refineFrameGrid(probe.frames)
      const inherited = !userPrompt && fromOutput ? readPromptChain(sub, name)?.replace(/<Picture\s+\d+>/gi, '').trim() : ''
      const prompt = userPrompt || inherited || AUDIO_FIX_PROMPT
      const cache = body.audio.cache === true
      const run = await runGeneration(() => submitRefine({
        audio: { mode, denoise, refs, sampler, duration: probe.durationSec, fromOutput, cache },
        sourceVideo: video, sourceWidth: width, sourceHeight: height, sourceFrames: probe.frames,
        targetShortSide: 'same', outputSubfolder: outSub, prompt, steps, seed: body.seed,
        previewEnabled: false, diffusionModel: resolveConfiguredDiffusionModel(),
        vramTotalGb: vramGb, boundedAttention: boundedFor(dims, grid),
        vramFitsFull: tuneFor(dims, grid).profile !== 'safe',
        h3Splitting: body.h3Splitting === 'off' ? 'off' : 'auto', lowVramAttention: body.lowVramAttention !== false,
        lowVramHeadChunks: body.lowVramHeadChunks, boundedTokenChunk: body.boundedTokenChunk,
        chunkFeedForward: body.chunkFeedForward !== false, chunkFFChunks: body.chunkFFChunks,
        chunkFFThreshold: body.chunkFFThreshold, ...veda, ...sparse,
      }))
      if (!run.ok) return fail(run.error, run.status)
      const { prompt_id } = run.result
      setActivePrompt(prompt_id)
      recordPendingMetaRaw(prompt_id, {
        generation_mode: 'refine', refine_mode: 'audio', workflow: 'refine-audio', model_type: 'minimax_h3_ref2va',
        audio_mode: mode, audio_denoise: denoise, audio_cache_requested: cache, sampler, steps, seed: body.seed, prompt, cfg: 1,
        source_video: { filename: name, subfolder: fromOutput ? sub : '', type: fromOutput ? 'output' : 'input' },
        source: original, video_stream_copy: true, analysis_resolution: `${dims.genW}x${dims.genH}`,
        resolution: `${original.width}x${original.height}`, video_length: original.frames, fps: original.fps,
        duration_seconds: original.durationSec, loras: [],
        references: refs.map(path => ({ type: 'audio', path })), ...vedaMeta, ...sparseMeta,
      })
      return NextResponse.json({ ...run.result, source: original, promptUsed: prompt, refine_mode: 'audio' })
    }

    /**
     * (правка 1278) Refine КАРТИНКИ — общая отправка для обоих путей источника
     * (галерея output и файл из input/). Граф тот же, что у видео-Refine:
     * PNG повторяется до PHOTO_FRAMES кадров (RepeatImageBatch), звука нет —
     * тишина нужной длины, на выходе PNG первого кадра (SaveImage) без
     * VHS_VideoCombine и без сохранения латента.
     */
    const runPhotoRefine = async (args: {
      destName: string
      sourceFile: { filename: string; subfolder: string }
      srcW: number
      srcH: number
      probe: { width: number; height: number; frames: number }
      dims: { genW: number; genH: number; outW: number; outH: number }
      targetEff: 'same' | 'x2' | number
      prompt: string | undefined
      promptSource: string
      refs: Array<{ path: string; role: string }>
      viaInput: boolean
    }): Promise<NextResponse> => {
      const ext = path.extname(args.destName).toLowerCase()
      if (!['.png', '.jpg', '.jpeg', '.webp', '.bmp'].includes(ext)) {
        if (copiedPath) await fs.unlink(copiedPath).catch(() => {})
        copiedPath = null
        return NextResponse.json(
          { error: st("Refine картинки принимает только PNG, JPEG, WebP или BMP") },
          { status: 400 },
        )
      }
      // (правка 1420) Явное качество из API (MCP) важнее настройки студии.
      const photoRefineQuality = isRefinePhotoQuality(body.photoRefineQuality)
        ? body.photoRefineQuality
        : cfg.photoRefineQuality
      const photoFrames = refinePhotoFrames(photoRefineQuality)
      const run = await runGeneration(() =>
        submitRefine({
          // sourceVideo — обязательное поле типа; в фото-ветке граф берёт sourceImage.
          sourceVideo: args.destName,
          sourceImage: args.destName,
          photoMode: true,
          photoRefineQuality,
          diffusionModel: resolveConfiguredDiffusionModel(), // (правка 1282)
          lowVram, // (правка 1076)
          boundedAttention: boundedFor(args.dims, photoFrames),
          vramFitsFull: tuneFor(args.dims, photoFrames).profile !== 'safe', // (правка 1312)
          h3Splitting: body.h3Splitting === 'off' ? 'off' : 'auto', // (правка 1313)
          latentUpscaler3D: body.latentUpscaler3D !== false,
          latentUpscalerBackend: body.latentUpscalerBackend,
          latentUpscalerSharpness: body.latentUpscalerSharpness,
          sourceWidth: args.srcW,
          sourceHeight: args.srcH,
          sourceFrames: PHOTO_FRAMES,
          targetShortSide: args.targetEff,
          prompt: args.prompt,
          seed: body.seed,
          steps: body.steps,
          sigmaStart: body.sigmaStart,
          chunkSeconds, // только в общих авторазмерах геометрии
          refImageSize, // (правка 317)
          lowVramAttention: body.lowVramAttention !== false, // (правка 968)
          chunkFeedForward: body.chunkFeedForward !== false,
          chunkFFChunks: body.chunkFFChunks,
          chunkFFThreshold: body.chunkFFThreshold,
          lowVramHeadChunks: body.lowVramHeadChunks,
          boundedTokenChunk: body.boundedTokenChunk,
          vramTotalGb: vramGb,
          previewEnabled: cfg.livePreview, // (правка 1133)
          ...veda, // (правка 408)
          ...sparse, // (правка 466)
          ...loraParams, // (правка 483)
          outputSubfolder: outSub,
          ...(args.refs.length > 0 && { refImages: args.refs }),
          ...(refMods ? { refMods } : {}),
          ...(refMods && refModHintText ? { refModHintText } : {}),
        }),
      )
      if (!run.ok) {
        if (copiedPath) await fs.unlink(copiedPath).catch(() => {})
        copiedPath = null
        return NextResponse.json({ error: run.error }, { status: run.status })
      }
      submitted = true
      if (run.result.prompt_id) {
        setActivePrompt(run.result.prompt_id)
        recordPendingMetaRaw(run.result.prompt_id, {
          prompt: args.prompt ?? '',
          model_type: 'minimax_h3_ref2va',
          workflow: 'refine-photo',
          generation_mode: 'refine',
          refine_mode: 'photo',
          // (правка 1278) по этим флагам finalizePendingMeta пишет PNG-сайдкар
          // (картинка), а не mp4: фото-ветка уже умеет это для «Изображений».
          photo: true,
          photo_refine: true,
          photo_refine_quality: photoRefineQuality,
          photo_refine_frames: photoFrames,
          source_image: args.sourceFile,
          source_video: args.sourceFile,
          source: { width: args.probe.width, height: args.probe.height, frames: PHOTO_FRAMES },
          target: args.targetEff === 'same' ? 'same' : args.targetEff,
          steps: body.steps ?? 3,
          sigma_start: body.sigmaStart,
          seed: body.seed ?? -1,
          first_frame_ref: true,
          prompt_source: args.promptSource,
          minimax_h3_reference_detail: refImageSize, // (правка 317)
          ...refineCommonMeta, // (правка 722) пайплайн/шаги/сэмплер/LoRA/внимание
          // у картинки нет ни звука, ни Audio Guide
          audio_guide: false,
          keep_original_audio: false,
          ...vedaMeta, // (правка 408)
          ...(args.viaInput && { input_source: true }),
          ...(args.refs.length > 0 && { references: metaRefsForSidecar(args.refs) }),
        })
      }
      return NextResponse.json({
        ...run.result,
        inputName: args.destName,
        photo: true,
        photo_refine_frames: photoFrames,
        ...(args.viaInput && { inputSource: true }),
        source: { width: args.probe.width, height: args.probe.height, frames: PHOTO_FRAMES },
        targetDims: args.dims,
        promptSource: args.promptSource,
        promptUsed: args.prompt ?? '',
      })
    }

    // (правка 265) Источник уже в ComfyUI input/ (файл с диска, загруженный
    // через /api/comfy/upload) — работаем с ним напрямую, без копий из output.
    // Промпт берём только из пользовательского (сайдкара у диска-файла нет).
    if (typeof body.inputSource === 'string' && body.inputSource) {
      const inName = path.basename(body.inputSource)
      const inPath = path.join(cfg.inputDir, inName)
      if (!existsSync(inPath)) {
        return NextResponse.json({ error: st("Файл не найден в input: {{p1}}", { p1: inName }) }, { status: 404 })
      }
      const userPrompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
      // (правка 509) Референсы от пользователя: у файла с диска нет
      // .meta.json — картинки заливаются клиентом в input/ и подаются в
      // conditioning (слоты <Picture 1..N>, первый кадр — последним).
      const userRefImages: Array<{ path: string; role: string }> = []
      for (const raw of (body.refImages ?? []).slice(0, 8)) {
        const name = path.basename(String(raw ?? ''))
        if (!name) continue
        if (!existsSync(path.join(cfg.inputDir, name))) {
          return NextResponse.json({ error: st("Референс не найден в input: {{p1}}", { p1: name }) }, { status: 404 })
        }
        userRefImages.push({ path: name, role: '' })
      }
      // (правка 265, фикс) Файл уже в input/ — пробуем размеры/кадры и
      // дальше по общему пути (whole / chunks) с реальными dims.
      let probe: { width: number; height: number; frames: number }
      try {
        probe = await probeSource(inPath)
      } catch (e) {
        return NextResponse.json(
          { error: st(body.photoMode === true ? "Не удалось прочитать картинку: {{p1}}" : "Не удалось прочитать видео: {{p1}}", { p1: e instanceof Error ? e.message : String(e) }) },
          { status: 400 },
        )
      }
      // (правка 265) Дальше идёт общий путь: destName = inName, копий не делаем.
      // (правка 494) Цель: число/пресет из body.target, либо Мп (targetMp)
      // (правка 587) Валидация числового target — та же, что у галерейной
      // ветки ниже: мусор (5 / 99999) строил воркфлоу с бессмысленной канвой.
      if (
        typeof body.target === 'number' &&
        (!Number.isFinite(body.target) || body.target < 144 || body.target > 2160)
      ) {
        return NextResponse.json({ error: st("Недопустимое целевое разрешение") }, { status: 400 })
      }
      const target: 'same' | 'x2' | number = effectiveTarget(body, probe.width, probe.height)
      const dims = refineDimensions(probe.width, probe.height, target)
      const srcW = probe.width
      const srcH = probe.height
      // (правка 1078) ориентир по VRAM идёт в лог сервера, задачу не отклоняем.
      vramNote(dims, vramGb)
      // (правка 318) Best-effort: файл с диска может быть копией из галереи —
      // ищем сайдкар по его имени в корне output и наследуем image-референсы
      // в мету результата (якоря для повторного рефайна). В conditioning ветка
      // inputSource рефы не подаёт (поведение не меняем).
      const inMetaRefs = readMetaImageRefs('', inName).filter((r) => existsSync(path.join(cfg.inputDir, r.path)))

      // (правка 1278) Refine картинки из input/ (перетащенный файл): тот же
      // фото-тракт, что у галереи — только промпт пользователя, без меты.
      if (body.photoMode === true) {
        return runPhotoRefine({
          destName: inName,
          sourceFile: { filename: inName, subfolder: 'input' },
          srcW,
          srcH,
          probe,
          dims,
          targetEff: target,
          prompt: userPrompt || undefined,
          promptSource: 'user',
          refs: userRefImages,
          viaInput: true,
        })
      }

      // (правка 1283) Тот же потолок для «Целиком» и в ветке файла из input/.
      if (!byParts && !body.chunkJob) {
        const tooLong = wholeModeLengthError(probe.frames)
        if (tooLong) return tooLong
      }

      // Режим «Частями» — тот же воркфлоу, что и у галерейного пути.
      if (body.mode === 'chunks') {
        const windows = planChunkWindows(probe.frames, chunkSeconds)
        const run = await runGeneration(() =>
          submitWorkflowJson(
            buildChunkedRefineWorkflow({
              sourceVideo: inName,
              diffusionModel: resolveConfiguredDiffusionModel(), // (правка 1282)
              lowVram, // (правка 1076)
              boundedAttention: boundedFor(dims, windowFrames), // (правки 1088, 1092, 1095)
        vramFitsFull: tuneFor(dims, windowFrames).profile !== 'safe', // (правка 1312)
        h3Splitting: body.h3Splitting === 'off' ? 'off' : 'auto', // (правка 1313)
              sourceWidth: srcW,
              sourceHeight: srcH,
              sourceFrames: probe.frames,
              targetShortSide: target,
              chunkSeconds: chunkSeconds,
              prompt: userPrompt,
              seed: body.seed,
              steps: body.steps,
              sigmaStart: body.sigmaStart,
              refImageSize, // (правка 317)
              lowVramAttention: body.lowVramAttention !== false, // (правка 968)
              chunkFeedForward: body.chunkFeedForward !== false,
              chunkFFChunks: body.chunkFFChunks,
              chunkFFThreshold: body.chunkFFThreshold,
              // (правка 1095) head_chunks/token_chunk из настроек + VRAM карты
              // для авторазмера token_chunk в шаблоне.
              lowVramHeadChunks: body.lowVramHeadChunks,
              boundedTokenChunk: body.boundedTokenChunk,
              vramTotalGb: vramGb,
              previewEnabled: cfg.livePreview, // (правка 1133)
              // (правка 1381) файл с диска тоже уважает выбор папки (правка 997)
              outputSubfolder: outSub,
              ...veda, // (правка 408)
              ...sparse, // (правка 466)
              ...loraParams, // (правка 483)
              // (правка 509) Референсы от пользователя (файл с диска)
              ...(userRefImages.length > 0 && { refImages: userRefImages }),
            }),
            refineChunkStages(probe.frames, chunkSeconds),
          ),
        )
        if (!run.ok) {
          return NextResponse.json({ error: run.error }, { status: run.status })
        }
        if (run.result.prompt_id) {
          setActivePrompt(run.result.prompt_id)
          recordPendingMetaRaw(run.result.prompt_id, {
            prompt: userPrompt,
            model_type: 'minimax_h3_ref2va',
            workflow: 'refine-chunks-latent-chain',
            generation_mode: 'refine',
            refine_mode: 'chunks',
            source_video: { filename: inName, subfolder: 'input' },
            source: { width: srcW, height: srcH, frames: probe.frames },
            target: target === 'same' ? 'same' : target,
            steps: body.steps ?? 3,
            sigma_start: body.sigmaStart,
            seed: body.seed ?? -1,
            chunks: windows.length,
            chunk_seconds: chunkSeconds,
            prompt_source: 'user',
            input_source: true,
            minimax_h3_reference_detail: refImageSize, // (правка 317)
            ...refineCommonMeta, // (правка 722) пайплайн/шаги/сэмплер/LoRA/внимание
            ...vedaMeta, // (правка 408)
            // (правка 318) референсы исходника — якоря повторного рефайна;
            // (правка 509) приоритет — референсы, поданные пользователем.
            ...(userRefImages.length > 0
              ? { references: metaRefsForSidecar(userRefImages) }
              : inMetaRefs.length > 0 && { references: metaRefsForSidecar(inMetaRefs) }),
          })
        }
        return NextResponse.json({
          ...run.result,
          inputName: inName,
          inputSource: true,
          chunks: windows.length,
          source: { width: srcW, height: srcH, frames: probe.frames },
          targetDims: { genW: dims.genW, genH: dims.genH, outW: dims.outW, outH: dims.outH },
          promptSource: 'user',
        })
      }

      const streamVideo = await refineStreamAvailable()
      if (!streamVideo && (probe.frames > MAX_WHOLE_REFINE_FRAMES || legacyVideoExceedsRam(probe, dims, {}))) {
        return legacyStreamError()
      }
      const run = await runGeneration(() =>
        submitRefine({
          sourceVideo: inName,
          streamVideo,
          // (правка 1381) результат — в выбранную папку, как в галерейной ветке
          outputSubfolder: outSub,
          diffusionModel: resolveConfiguredDiffusionModel(), // (правка 1282)
          lowVram, // (правка 1076)
          boundedAttention: boundedFor(dims, framesFor(probe.frames)),
          vramFitsFull: tuneFor(dims, framesFor(probe.frames)).profile !== 'safe',
          h3Splitting: body.h3Splitting === 'off' ? 'off' : 'auto', // (правка 1313)
          windowed,
          // (правка 1056) «Частями»: длина части → геометрия окон H3
          chunkSeconds,
          // (правка 1057) «Частями по тайлам» (Tessera) — экономичный тракт для 8 ГБ
          tessera: body.tessera === true,
          ...tesseraRequest, // (правка 1058) ручки тайлового режима
          latentUpscaler3D: body.latentUpscaler3D !== false,
          // (правка 1262) бэкенд апскейлера и резкость — из настроек
          latentUpscalerBackend: body.latentUpscalerBackend,
          latentUpscalerSharpness: body.latentUpscalerSharpness,
          sourceWidth: srcW,
          sourceHeight: srcH,
          sourceFrames: probe.frames,
          targetShortSide: target,
          prompt: userPrompt,
          seed: body.seed,
          steps: body.steps,
          sigmaStart: body.sigmaStart,
          refImageSize, // (правка 317)
          lowVramAttention: body.lowVramAttention !== false, // (правка 968)
          chunkFeedForward: body.chunkFeedForward !== false,
          chunkFFChunks: body.chunkFFChunks,
          chunkFFThreshold: body.chunkFFThreshold,
          lowVramHeadChunks: body.lowVramHeadChunks,
          boundedTokenChunk: body.boundedTokenChunk,
          vramTotalGb: vramGb,
          previewEnabled: cfg.livePreview, // (правка 1133)
          ...veda, // (правка 408)
          ...sparse, // (правка 466)
          ...loraParams, // (правка 483)
          // (правка 509) Референсы от пользователя (файл с диска)
          ...(userRefImages.length > 0 && { refImages: userRefImages }),
          // (правка 1175) ассеты (RefMod) — см. разбор выше
          ...(refMods ? { refMods } : {}),
          // (правка 1176) их текстовая подсказка — только вместе с самими ассетами
          ...(refMods && refModHintText ? { refModHintText } : {}),
        }),
      )
      if (!run.ok) {
        return NextResponse.json({ error: run.error }, { status: run.status })
      }
      if (run.result.prompt_id) {
        setActivePrompt(run.result.prompt_id)
        recordPendingMetaRaw(run.result.prompt_id, {
          prompt: userPrompt,
          model_type: 'minimax_h3_ref2va',
          workflow: 'refine-v2v-latent-upscaler',
          generation_mode: 'refine',
          ...videoModeMeta(probe.frames),
          source_video: { filename: inName, subfolder: 'input' },
          source: { width: srcW, height: srcH, frames: probe.frames },
          target: target === 'same' ? 'same' : target,
          steps: body.steps ?? 3,
          sigma_start: body.sigmaStart,
          seed: body.seed ?? -1,
          first_frame_ref: true,
          prompt_source: 'user',
          input_source: true,
          minimax_h3_reference_detail: refImageSize, // (правка 317)
          ...refineCommonMeta, // (правка 722) пайплайн/шаги/сэмплер/LoRA/внимание
          ...vedaMeta, // (правка 408)
          // (правка 318) референсы исходника — якоря повторного рефайна;
          // (правка 509) приоритет — референсы, поданные пользователем.
          ...(userRefImages.length > 0
            ? { references: metaRefsForSidecar(userRefImages) }
            : inMetaRefs.length > 0 && { references: metaRefsForSidecar(inMetaRefs) }),
        })
      }
      return NextResponse.json({
        ...run.result,
        ...videoModeMeta(probe.frames),
        sigma_start: body.sigmaStart ?? null,
        inputName: inName,
        inputSource: true,
        source: { width: srcW, height: srcH, frames: probe.frames },
        targetDims: { genW: dims.genW, genH: dims.genH, outW: dims.outW, outH: dims.outH },
        promptSource: 'user',
      })
    }

    const sourcePath = path.join(cfg.outputDir, sub, safeName)
    if (!existsSync(sourcePath)) {
      return NextResponse.json({ error: st("Файл не найден: {{p1}}", { p1: safeName }) }, { status: 404 })
    }

    // ─── Копия output → input (без перезаписи чужих файлов — суффикс при
    // коллизии). Режим «Частями» со 2-го куска реюзит уже скопированный
    // файл (inputName + размеры из плана) — без повторной копии и пробы. ───
    const reuseName =
      typeof body.inputName === 'string' && body.inputName && existsSync(path.join(cfg.inputDir, path.basename(body.inputName)))
        ? path.basename(body.inputName)
        : null
    let destName: string
    let probe: { width: number; height: number; frames: number }
    // Путь свежескопированного файла (для отката при ошибке); null при реюзе.
    // (правка 716) Объявлен выше — во внешней области, чтобы внешний catch
    // мог удалить копию при падении до отправки задачи.
    // copiedPath = null
    if (reuseName && body.sourceWidth && body.sourceHeight) {
      // (правка 345) Реюз-ветка доверяла клиентским размерам вслепую:
      // 0/NaN/отрицательные уходили в refineDimensions/план кусков.
      const sw = Number(body.sourceWidth)
      const sh = Number(body.sourceHeight)
      if (!Number.isFinite(sw) || !Number.isFinite(sh) || sw <= 0 || sh <= 0) {
        return NextResponse.json({ error: 'Invalid sourceWidth/sourceHeight' }, { status: 400 })
      }
      // (правка 345) Режим «Частями» планируется по кадрам — при реюзе их
      // число неизвестно (probe.frames = 0) → план был бы пустым/битым.
      if (body.mode === 'chunks') {
        return NextResponse.json(
          { error: st("Режим «Частями» с реюзом inputName требует свежей копии (нет числа кадров)") },
          { status: 400 },
        )
      }
      destName = reuseName
      probe = body.chunkJob ? { width: sw, height: sh, frames: 0 }
        : await probeSource(path.join(cfg.inputDir, reuseName))
    } else {
      await fs.mkdir(cfg.inputDir, { recursive: true })
      destName = safeName
      let destPath = path.join(cfg.inputDir, destName)
      let n = 1
      while (true) {
        try {
          // (правка 346) COPYFILE_EXCL — атомарно, без unlink-окна;
          // ловим ТОЛЬКО EEXIST, остальные ошибки пробрасываем.
          await fs.copyFile(sourcePath, destPath, fs.constants.COPYFILE_EXCL)
          break
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
          const ext = path.extname(safeName)
          const stem = safeName.slice(0, safeName.length - ext.length)
          // (правка 362) Старый `${n++ > 1 ? n : ''}` давал первой коллизии
          // имя без номера и пропускал _refine1 → _refine3.
          destName = `${stem}_refine${n++}${ext}`
          destPath = path.join(cfg.inputDir, destName)
          if (n > 100) return NextResponse.json({ error: 'Too many duplicates' }, { status: 500 })
        }
      }
      copiedPath = destPath

      // ─── Проба исходника ───
      try {
        probe = await probeSource(destPath)
      } catch (e) {
        await fs.unlink(destPath).catch(() => {})
        return NextResponse.json(
          { error: st(body.photoMode === true ? "Не удалось прочитать картинку: {{p1}}" : "Не удалось прочитать видео: {{p1}}", { p1: e instanceof Error ? e.message : String(e) }) },
          { status: 400 },
        )
      }
    }

    // ─── Цель ───
    const target: 'same' | 'x2' | number =
      body.target === 'same' || body.target === 'x2' || typeof body.target === 'number'
        ? body.target
        : 'same'
    if (typeof target === 'number' && (!Number.isFinite(target) || target < 144 || target > 2160)) {
      if (copiedPath) await fs.unlink(copiedPath).catch(() => {})
      return NextResponse.json({ error: st("Недопустимое целевое разрешение") }, { status: 400 })
    }

    // ─── Промпт: пользовательский > цепочка из меты исходника > дефолт ───
    // (правка 310, заменяет раскладку правки 309) Референсы: картинки из меты
    // исходника занимают <Picture 1..k> (исходный порядок оригинальной
    // генерации), первый кадр — последним (<Picture k+1>; см. правка 315 в
    // refine-template.ts). Без мета-рефов первый кадр = <Picture 1>.
    // (правка 318) readPromptChain вместо readDraftPrompt: для extend-combined
    // наследуем ВСЮ цепочку «исходник → клипы», для обычной меты — как раньше.
    const userPrompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
    const draftPrompt = userPrompt ? null : readPromptChain(sub, safeName)
    const resolvedPrompt = userPrompt || draftPrompt || undefined
    const promptSource: string = userPrompt ? 'user' : draftPrompt ? 'draft-meta' : 'default'
    // (правка 311) Картинки-референсы из .meta.json исходника с ролями
    // (imageIntent) → <Picture 1..k>.
    // Graceful fallback: только те файлы, которые реально есть в input/.
    const allMetaRefs = readMetaImageRefs(sub, safeName)
    const metaRefImages = allMetaRefs.filter((r) => existsSync(path.join(cfg.inputDir, r.path)))
    if (allMetaRefs.length !== metaRefImages.length) {
      console.warn(`[refine] ${allMetaRefs.length - metaRefImages.length} реф(ов) из меты отсутствует(ют) в input/ — пропускаем`)
    }
    // (правка 1169) Добавочные референсы пользователя к галерейному видео:
    // после мета-рефов, всего ≤8 слотов (девятый — первый кадр исходника).
    const extraRefs = readUserRefImages(
      body.refImages,
      cfg.inputDir,
      Math.max(0, 8 - metaRefImages.length),
    )
    if (!extraRefs.ok) {
      if (copiedPath) await fs.unlink(copiedPath).catch(() => {})
      return NextResponse.json({ error: extraRefs.error }, { status: 404 })
    }
    const refineRefImages = [...metaRefImages, ...extraRefs.list]

    // (правка 829) «Зациклено»: флаг из сайдкара исходника. Тогда рефайн
    // идёт циклической цепочкой (Loop после сэмплера + Loop Decode),
    // иначе — обычный проход. «Частями» цикл не поддерживает: окна режутся
    // независимо, стык конец→начало так не собрать.
    const srcLoop = readMetaLoop(sub, safeName)
    if (srcLoop.loop && byParts) {
      console.warn(`[refine] ${safeName}: обработка частями без замыкания цикла`)
    }
    const loopParams = srcLoop.loop && !byParts
      ? { loop: true as const, loopPadClips: srcLoop.padClips, loopViews: srcLoop.views }
      : {}
    const loopMeta = srcLoop.loop && !byParts
      ? {
          loop: true,
          // (правка 829) В mp4 ровно один цикл — столько же кадров, сколько
          // у исходника (он уже 17k). Поля нужны следующему рефайну.
          loop_frames: probe.frames,
          loop_pad_clips: srcLoop.padClips,
          loop_views: srcLoop.views,
        }
      : {}

    // (правка 1435) Сырые .latent удалены из программы — Refine всегда
    // стартует с mp4 (VHS_LoadVideo → VAEEncode). Размеры — размеры mp4.
    const srcW = probe.width
    const srcH = probe.height
    // (правка 494) Свободное разрешение (Мп) — от РЕАЛЬНОЙ канвы mp4.
    const targetEff = typeof body.targetMp === 'number' && Number.isFinite(body.targetMp) && body.targetMp > 0
      ? targetFromMp(srcW, srcH, body.targetMp)
      : target
    const dims = refineDimensions(srcW, srcH, targetEff)

    // (правка 1076) тот же отказ по VRAM для галерейного пути (оба режима:
    // «Целый» и «Частями» — площадь кадра в них одинаковая).
    vramNote(dims, vramGb)

    // ─── (правка 1278) Refine КАРТИНКИ: тот же тракт, PNG на выходе ───
    if (body.photoMode === true) {
      return runPhotoRefine({
        destName,
        sourceFile: { filename: safeName, subfolder: sub },
        srcW,
        srcH,
        probe,
        dims,
        targetEff,
        prompt: resolvedPrompt,
        promptSource,
        refs: refineRefImages,
        viaInput: false,
      })
    }

    // (правка 1283) «Целиком» не переваривает ролики длиннее потолка ноды:
    // раньше граф молча брал первые 3592 кадра, а звук — целиком.
    if (!byParts && !body.chunkJob) {
      const tooLong = wholeModeLengthError(probe.frames)
      if (tooLong) {
        if (copiedPath) await fs.unlink(copiedPath).catch(() => {})
        return tooLong
      }
    }

    // ─── (правка 253) Режим «Частями»: ОДИН воркфлоу с цепочкой кусков
    // (latent masking) — план на сервере, клиент ждёт один джоб и
    // сшивает жёсткой конкатенацией. (правка 315) Картинки-рефы из меты
    // подаются якорем идентичности на все окна (<Picture 1..k>). ───
    if (body.mode === 'chunks') {
      const windows = planChunkWindows(probe.frames, chunkSeconds)
      // Сюжетный промпт — только первый элемент цепочки (промпт исходника):
      // билдер даёт его окну 0, окна 1+ идут с якорными подписью рефов без
      // сюжетного текста — промпт цепочки описывает сцены, которых в поздних
      // окнах нет, и путал модель. В мету результата пишется полная цепочка.
      const chainParts = userPrompt ? null : readPromptChainParts(sub, safeName)
      const firstChainPrompt = userPrompt || chainParts?.[0] || undefined
      const run = await runGeneration(() =>
        submitWorkflowJson(
          buildChunkedRefineWorkflow({
            sourceVideo: destName,
            diffusionModel: resolveConfiguredDiffusionModel(), // (правка 1282)
            lowVram, // (правка 1076)
            boundedAttention: boundedFor(dims, windowFrames), // (правки 1088, 1092, 1095)
        vramFitsFull: tuneFor(dims, windowFrames).profile !== 'safe', // (правка 1312)
        h3Splitting: body.h3Splitting === 'off' ? 'off' : 'auto', // (правка 1313)
            videoFormat: getVideoFormatSettings(), // (правка 386)
            sourceWidth: srcW,
            sourceHeight: srcH,
            sourceFrames: probe.frames,
            targetShortSide: targetEff,
            chunkSeconds: chunkSeconds,
            // Теги <Picture N> промпта меты сохранены sanitizeDraftPrompt
            // (правка 310) и валидны: билдер (правка 315) держит исходную
            // нумерацию; подписи слотов добавляет билдер (правка 316).
            prompt: firstChainPrompt,
            seed: body.seed,
            steps: body.steps,
            sigmaStart: body.sigmaStart,
            outputSubfolder: outSub,
            refImageSize, // (правка 317)
            lowVramAttention: body.lowVramAttention !== false, // (правка 968)
            chunkFeedForward: body.chunkFeedForward !== false,
              chunkFFChunks: body.chunkFFChunks,
              chunkFFThreshold: body.chunkFFThreshold,
              // (правка 1095) head_chunks/token_chunk из настроек + VRAM карты
              // для авторазмера token_chunk в шаблоне.
              lowVramHeadChunks: body.lowVramHeadChunks,
              boundedTokenChunk: body.boundedTokenChunk,
              vramTotalGb: vramGb,
              previewEnabled: cfg.livePreview, // (правка 1133)
            ...veda, // (правка 408)
            ...sparse, // (правка 466)
            ...loraParams, // (правка 483)
            // (правка 311) Картинки-рефы из меты исходника (с ролями)
            ...(refineRefImages.length > 0 && { refImages: refineRefImages }),
          }),
          // (правка 255) стадии = окна цепочки → прогресс 0–100 по кускам
          refineChunkStages(probe.frames, chunkSeconds),
        ),
      )
      if (!run.ok) {
        // (правка 344) Откат свежей копии в input/ — иначе осиротевший файл.
        if (copiedPath) await fs.unlink(copiedPath).catch(() => {})
        return NextResponse.json({ error: run.error }, { status: run.status })
      }
      if (run.result.prompt_id) {
        setActivePrompt(run.result.prompt_id)
        // (правка 260) Метаданные кусков: /api/comfy/status на 'done'
        // финализирует сайдкары даже без браузера. Исходник — оригинал из
        // галереи, из которого сделан рефайн.
        recordPendingMetaRaw(run.result.prompt_id, {
          prompt: resolvedPrompt ?? '',
          model_type: 'minimax_h3_ref2va',
          workflow: 'refine-chunks-latent-chain',
          generation_mode: 'refine',
          refine_mode: 'chunks',
          source_video: { filename: safeName, subfolder: sub },
          source: { width: probe.width, height: probe.height, frames: probe.frames },
          target: targetEff === 'same' ? 'same' : targetEff,
          steps: body.steps ?? 3,
          sigma_start: body.sigmaStart,
          seed: body.seed ?? -1,
          chunks: windows.length,
          chunk_seconds: chunkSeconds,
          prompt_source: promptSource,
          minimax_h3_reference_detail: refImageSize, // (правка 317)
          ...refineCommonMeta, // (правка 722) пайплайн/шаги/сэмплер/LoRA/внимание
          ...vedaMeta, // (правка 408)
          // (правка 305) число картинок-рефов из меты
          ...(metaRefImages.length > 0 && { meta_ref_count: metaRefImages.length }),
          // (правка 318) и сами референсы — якоря повторного рефайна
          ...(refineRefImages.length > 0 && { references: metaRefsForSidecar(refineRefImages) }),
        })
      }
      return NextResponse.json({
        ...run.result,
        inputName: destName,
        chunks: windows.length,
        source: { width: probe.width, height: probe.height, frames: probe.frames },
        targetDims: { genW: dims.genW, genH: dims.genH, outW: dims.outW, outH: dims.outH },
        promptSource,
        promptUsed: resolvedPrompt ?? '',
      })
    }

    // ─── Сборка + отправка ───
    const streamVideo = !body.chunkJob && !loopParams.loop && await refineStreamAvailable()
    if (!streamVideo && !body.chunkJob && !loopParams.loop &&
        (probe.frames > MAX_WHOLE_REFINE_FRAMES || legacyVideoExceedsRam(probe, dims, body))) {
      if (copiedPath) await fs.unlink(copiedPath).catch(() => {})
      return legacyStreamError()
    }
    const run = await runGeneration(() =>
      submitRefine({
        sourceVideo: destName,
        streamVideo,
        diffusionModel: resolveConfiguredDiffusionModel(), // (правка 1282)
        lowVram, // (правка 1076)
        boundedAttention: boundedFor(dims, framesFor(probe.frames)),
        vramFitsFull: tuneFor(dims, framesFor(probe.frames)).profile !== 'safe',
        h3Splitting: body.h3Splitting === 'off' ? 'off' : 'auto', // (правка 1313)
        windowed,
        // (правка 1056) «Частями»: длина части → геометрия окон H3
        chunkSeconds,
        // (правка 1057) «Частями по тайлам» (Tessera) — экономичный тракт для 8 ГБ
        tessera: body.tessera === true,
        ...tesseraRequest, // (правка 1058) ручки тайлового режима
        latentUpscaler3D: body.latentUpscaler3D !== false,
        // (правка 1262) бэкенд апскейлера и резкость — из настроек программы
        latentUpscalerBackend: body.latentUpscalerBackend,
        latentUpscalerSharpness: body.latentUpscalerSharpness,
        // (правка 829) цикл — по мете исходника (обёртка + Loop Decode)
        ...loopParams,
        sourceWidth: srcW,
        sourceHeight: srcH,
        sourceFrames: probe.frames,
        targetShortSide: targetEff,
        prompt: resolvedPrompt,
        seed: body.seed,
        steps: body.steps,
        sigmaStart: body.sigmaStart,
        skipFrames: body.skipFrames,
        frameCap: body.frameCap,
        chunkJob: body.chunkJob,
        refImageSize, // (правка 317)
        lowVramAttention: body.lowVramAttention !== false, // (правка 968)
        chunkFeedForward: body.chunkFeedForward !== false,
        chunkFFChunks: body.chunkFFChunks,
        chunkFFThreshold: body.chunkFFThreshold,
        lowVramHeadChunks: body.lowVramHeadChunks,
        boundedTokenChunk: body.boundedTokenChunk,
        vramTotalGb: vramGb,
        previewEnabled: cfg.livePreview, // (правка 1133)
        ...veda, // (правка 408)
        ...sparse, // (правка 466)
        ...loraParams, // (правка 483)
        // (правка 366) Результат — в папку оригинала (как у режима «Частями»);
        // источник из корня output → sub='' → общая папка, как раньше.
        outputSubfolder: outSub,
        // (правка 311) Картинки-рефы из меты исходника (с ролями)
        ...(refineRefImages.length > 0 && { refImages: refineRefImages }),
        // (правка 1175) ассеты (RefMod) — тот же разбор, что в режиме «Целый»
        ...(refMods ? { refMods } : {}),
        // (правка 1176) текстовая подсказка из их описаний
        ...(refMods && refModHintText ? { refModHintText } : {}),
      }),
    )
    if (!run.ok) {
      // (правка 344) Откат свежей копии в input/ — иначе осиротевший файл.
      if (copiedPath) await fs.unlink(copiedPath).catch(() => {})
      copiedPath = null
      return NextResponse.json({ error: run.error }, { status: run.status })
    }
    // (правка 716) Задача ушла в ComfyUI — копия больше не «осиротевшая».
    submitted = true
    if (run.result.prompt_id) {
      setActivePrompt(run.result.prompt_id)
      // (правка 260) Метаданные рефайна «Целый»: финализируются статусным
      // роутом на 'done' (работает и с закрытым браузером).
      recordPendingMetaRaw(run.result.prompt_id, {
        prompt: resolvedPrompt ?? '',
        model_type: 'minimax_h3_ref2va',
        workflow: 'refine-v2v-latent-upscaler',
        generation_mode: 'refine',
        ...videoModeMeta(probe.frames),
        source_video: { filename: safeName, subfolder: sub },
        source: { width: probe.width, height: probe.height, frames: probe.frames },
        target: targetEff === 'same' ? 'same' : targetEff,
        steps: body.steps ?? 3,
        sigma_start: body.sigmaStart,
        seed: body.seed ?? -1,
        first_frame_ref: true,
        // (правка 829) исходник зациклен — результат тоже цикл
        ...loopMeta,
        // (правка 309) число картинок-рефов из меты
        ...(metaRefImages.length > 0 && { meta_ref_count: metaRefImages.length }),
        // (правка 318) и сами референсы — якоря повторного рефайна
        ...(refineRefImages.length > 0 && { references: metaRefsForSidecar(refineRefImages) }),
        prompt_source: promptSource,
        minimax_h3_reference_detail: refImageSize, // (правка 317)
        ...refineCommonMeta, // (правка 722) пайплайн/шаги/сэмплер/LoRA/внимание
        ...vedaMeta, // (правка 408)
      })
    }

    return NextResponse.json({
      ...run.result,
      ...videoModeMeta(probe.frames),
      sigma_start: body.sigmaStart ?? null,
      inputName: destName,
      source: { width: probe.width, height: probe.height, frames: probe.frames },
      targetDims: { genW: dims.genW, genH: dims.genH, outW: dims.outW, outH: dims.outH },
      promptSource,
      promptUsed: resolvedPrompt ?? '',
    })
  } catch (err) {
    // (правка 716) Убираем осиротевшую копию в input/, если задача так и не
    // была отправлена в ComfyUI.
    if (copiedPath && !submitted) {
      await fs.unlink(copiedPath).catch(() => {})
      copiedPath = null
    }
    const msg = err instanceof Error ? err.message : String(err)
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}
