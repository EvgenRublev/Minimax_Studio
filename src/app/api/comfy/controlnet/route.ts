import { NextRequest, NextResponse } from 'next/server'
import { promises as fs } from 'fs'
import { existsSync } from 'fs'
import path from 'path'
import { submitWorkflowJson } from '@/lib/comfy/minimax-h3-client'
import { setActivePrompt } from '@/lib/comfy/progress-tracker'
import { getAppConfig } from '@/lib/app-config'
import { resolveConfiguredDiffusionModel, modelExists, vedaPredictorAvailable } from '@/lib/model-downloader' // (правка 1262) проверка чекпоинта 2D-апскейлера; (правка 1282) — имя UNet и предиктор Veda
import { coreSupportsVeda } from '@/lib/comfy/core-version' // (правка 1282)
// (правка 1318) Ускорение видео-референсов CodecOPSD: вердикт по живому бэкенду.
import { codecRefsSageAvailable, codecRefsVerdict } from '@/lib/comfy/codec-refs-state'
import { sanitizeFolderPath } from '@/lib/gallery-folders'
import { runGeneration, assertGenerationAllowed } from '@/lib/vram-arbiter'
import {
  buildControlNetWorkflow,
  buildControlNetPreprocessWorkflow,
  controlNetFrames,
  controlNetSize,
  type ControlNetType,
} from '@/lib/comfy/controlnet-template'
import { recordPendingMetaRaw } from '@/lib/pending-meta'
import { readPromptChain, readMetaImageRefs } from '@/lib/refine-meta'
import { probeVideoFile } from '@/lib/video-probe'
import { compressRefVideo480 } from '@/lib/ref-video-compress'
import { getVideoFormatSettings } from '@/lib/video-format-server'
import { enabledCustomLoras, loraTriggerSuffix } from '@/lib/loras-config'
import { videoSamplerStages, MIN_FIRST_PASS_STEPS, h3TransientGB, type MiniMaxH3Params } from '@/lib/comfy/minimax-h3-template'
// (правка 1262) бэкенд латентного апскейлера и резкость — из настроек программы
import { clampSharpness, normalizeLatentUpscalerBackend, type LatentUpscalerBackend } from '@/lib/comfy/latent-upscaler'
import { gpuVramTotalGb, resolveBoundedAttention, normalizeBoundedAttentionMode } from '@/lib/comfy/gpu-vram' // (правка 1089)
import { autotuneH3Chunks } from '@/lib/comfy/h3-attention-autotune' // (правка 1312)
import { st } from '@/lib/i18n/server'
import { resolveSeed } from '@/lib/comfy/seed'

/**
 * POST /api/comfy/controlnet — генерация H3 по контрольному видео
 * (depth/canny → стандартный References-воркфлоу).
 *
 * Body:
 *   sourceFilename  — имя файла в папке output ComfyUI (или inputSource)
 *   sourceSubfolder — подпапка output (вложенные — 'a/b')
 *   inputSource?    — имя файла уже в ComfyUI input/ (файл с диска)
 *   prompt?         — caption
 *   seed?           — (-1/undefined = random)
 *   duration?       — секунды (default 5; клампится к длине исходника)
 *   targetShortSide?— короткая сторона генерации, px (default 480)
 *   controlType?    — 'depth' (default) | 'canny'
 *   refImages?      — картинки-референсы (имена файлов в input/, до 9)
 *   refImageSize?   — 'match' | 'max' (default 'match', правки 511 → 1117)
 *   preprocessOnly? — true = только карта (depth/canny видео без генерации)
 *   compress?       — сжать контрольное видео до 480p (все режимы)
 *   pipeline?       — 'draft' | 'full'
 *   lowResMP?       — канва pass 1 (только pipeline='full')
 *   firstSamplerSteps? — эффективные шаги pass 1 (SplitSigmas split, default 6)
 *   firstSamplerTotalSteps? — всего шагов в расписании pass 1 (default: = split, «6 из 6»)
 *   draftSteps?     — шаги единственного прохода (draft, default 4)
 *   pass1Sampler?   — сэмплер pass 1 (default 'euler')
 *   pass1Scheduler? — планировщик pass 1 (default 'simple')
 *   pass2Sampler?   — сэмплер pass 2 (default 'euler')
 *   sigmaVariant?   — sigma-профиль pass 2 (default '3step')
 *
 * Pipeline: копия output → input (или реюз inputSource), ffprobe,
 * сборка workflow (preprocess + standard references) и отправка.
 */
export const dynamic = 'force-dynamic'

export async function POST(req: NextRequest) {

  try {
    const body = await req.json() as {
      sourceFilename?: string
      sourceSubfolder?: string
      /** (правка 727) Папка результата ('' = общая). Не задана — папка исходника. */
      outputSubfolder?: string
      inputSource?: string
      prompt?: string
      seed?: number
      duration?: number
      targetShortSide?: number
      controlType?: ControlNetType
      refImages?: string[]
      refImageSize?: 'match' | 'max'
      preprocessOnly?: boolean
      compress?: boolean
      pipeline?: 'draft' | 'full'
      lowResMP?: number
      firstSamplerSteps?: number
      /** Всего шагов в расписании pass 1 (default: = split, «6 из 6»). */
      firstSamplerTotalSteps?: number
      draftSteps?: number
      pass1Sampler?: string
      pass1Scheduler?: string
      pass2Sampler?: string
      sigmaVariant?: string
      // (правка 512) Veda/Sparse/lowVRAM — из настроек приложения
      sparseAttention?: boolean
      sparseTau?: number
      sparseStartPercent?: number
      sparseEndPercent?: number
      sparseMinTokens?: number
      sparseExtraTokens?: number
      vedaAttention?: boolean
      vedaGeneratedSparsity?: string
      vedaReferenceSparsity?: string
      vedaFullAttentionLayers?: string
      vedaFullAttentionSteps?: string
      vedaVerbose?: boolean
      lowVramAttention?: boolean
      chunkFeedForward?: boolean
      chunkFFChunks?: number
      chunkFFThreshold?: number
      latentUpscaler3D?: boolean // (правка 806)
      latentUpscalerBackend?: LatentUpscalerBackend // (правка 1262)
      latentUpscalerSharpness?: number // (правка 1262)
      /** (правка 1089) «Bounded Attention» из настроек: 'auto' | 'on' | 'off'. */
      boundedAttentionMode?: unknown
      /** (правка 1313) Общий выключатель дробления: 'off' — обвязка модели не ставится. */
      h3Splitting?: 'auto' | 'off'
      /** (правка 1095) head_chunks LowVRAM Attention и token_chunk bounded
       *  attention (0 = авторазмер по VRAM). */
      lowVramHeadChunks?: number
      boundedTokenChunk?: number
    }

    if (!body?.sourceFilename && !body?.inputSource) {
      return NextResponse.json({ error: st("sourceFilename (или inputSource) обязателен") }, { status: 400 })
    }
    // (правка 1385) Фактический seed — в H3-граф и в сайдкар.
    body.seed = resolveSeed(body.seed)

    const quickBlock = assertGenerationAllowed()
    if (quickBlock) {
      return NextResponse.json({ error: quickBlock }, { status: 409 })
    }

    const cfg = getAppConfig()

    // (правка 1282) ControlNet строит модель стандартным билдером, и узел
    // VedaSparseAttention попадает в граф по галочке пользователя. Раньше здесь
    // не было ни одной проверки: ни версии ядра (правка 1115 закрыла это только
    // для «Генерации» и Refine), ни наличия предиктора models/veda/... Во обоих
    // случаях ComfyUI отклонял весь воркфлоу на валидации с невнятной ошибкой.
    if (body.vedaAttention === true && !coreSupportsVeda(cfg.comfyCore)) {
      console.warn('[controlnet] Veda Sparse Attention недоступна на ядре ' + (cfg.comfyCore || '?') + ' — выключена')
      body.vedaAttention = false
    }
    if (body.vedaAttention === true && !vedaPredictorAvailable()) {
      console.warn('[controlnet] Veda: предиктор в models/veda не найден на диске — режим выключен')
      body.vedaAttention = false
    }
    // (правка 1089) Bounded attention — как на вкладке «Генерация»: ControlNet
    // строит модель через стандартный билдер, и узел прокидывается в него.
    // (правка 1092) Порог считается по реальной канве (её даёт controlNetSize
    // после ffprobe источника), поэтому это функция, а не константа.
    // (правка 1095) туда же передаётся длина последовательности источника.
    const cnVramGb = await gpuVramTotalGb()
    // (правка 1312) «auto» для bounded решается по бюджету задачи, а не по
    // объёму карты: на 480p/коротких источниках поблочный attention только
    // тормозит. cfg даёт резерв и headroom, loraPatches — сколько лор ляжет.
    const cnCfg = getAppConfig()
    const cnLoraPatches = enabledCustomLoras().length
    const cnNoSplit = body.h3Splitting === 'off' // (правка 1313)
    const cnTune = (genW: number, genH: number, frames: number) => autotuneH3Chunks({
      seqTokens: h3TransientGB(genW, genH, frames).seq,
      vramGb: cnVramGb,
      reserveGb: cnCfg.reserveGb,
      headroomGb: cnCfg.vramHeadroom,
      loraPatches: cnLoraPatches,
      headChunks: body.lowVramHeadChunks,
      ffChunks: body.chunkFFChunks,
      tokenChunk: body.boundedTokenChunk,
      noSplitting: cnNoSplit,
    })
    const boundedFor = (genW: number, genH: number, frames: number) => (
      cnNoSplit ? false : resolveBoundedAttention(
        normalizeBoundedAttentionMode(body.boundedAttentionMode),
        cnVramGb,
        {
          vedaAttention: body.vedaAttention === true,
          genMP: (genW * genH) / 1e6,
          seqTokens: h3TransientGB(genW, genH, frames).seq,
          fitsWithoutBounded: cnTune(genW, genH, frames).profile !== 'safe',
        },
      ))

    // Пользовательские LoRA из настроек
    const customLoraEntries = enabledCustomLoras()
    const customLoras = customLoraEntries.length > 0
      ? customLoraEntries.map((e) => ({ name: e.name, strength: e.strength }))
      : undefined
    const loraSuffix = loraTriggerSuffix(customLoraEntries)
    const promptWithTriggers = (p: string | undefined): string | undefined => {
      if (!loraSuffix) return p
      const base = (p ?? '').trim()
      return base ? `${base} ${loraSuffix}` : loraSuffix
    }

    /* (правка 1262) 2D-апскейлер выбирают в настройках, а его чекпоинт
       опциональный (364 МБ). Без файла узел падал бы в середине прогона
       ошибкой ComfyUI — возвращаемся на 3D, он есть в любой установке.
       Правим ДО cnCommonMeta и ДО buildControlNetWorkflow: и сайдкар, и граф
       обязаны показать фактический тракт. */
    if (body.latentUpscalerBackend === '2d' && !modelExists('upscaler2d')) {
      console.warn('[controlnet] 2D-апскейлер выбран, но чекпоинт «Latent Upscaler 2D» не найден — апскейлим 3D')
      body.latentUpscalerBackend = '3d'
    }

    const controlType: ControlNetType = body.controlType === 'canny' ? 'canny' : (body.controlType === 'direct' ? 'direct' : (body.controlType === 'pose' ? 'pose' : 'depth')) // (правка 512)
    const userPrompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''

    // (правка 722) Параметры пайплайна ControlNet — в сайдкар. Раньше в
    // метаданных ControlNet-генерации были только разрешение/кадры/режим —
    // ни шагов, ни сэмплеров, ни настроек внимания, ни фактически применённых
    // LoRA. По сайдкару результата нельзя было понять, как он считался.
    const cnPipeline = body.pipeline === 'full' ? 'full' : 'draft'
    const cnCommonMeta = {
      pipeline: cnPipeline,
      // (правка 890) пол шагов = MIN_FIRST_PASS_STEPS (синхронно с шаблоном).
      pass1_steps: Math.max(MIN_FIRST_PASS_STEPS, body.firstSamplerSteps ?? 6),
      pass1_total_steps: Math.max(MIN_FIRST_PASS_STEPS, body.firstSamplerTotalSteps ?? body.firstSamplerSteps ?? 6),
      pass2_steps: { '3step': 3, '4step': 4, '5step': 5, '6step': 6, '7step': 7 }[body.sigmaVariant || '3step'] ?? 3,
      sigma_variant: body.sigmaVariant || '3step',
      pass1_sampler: body.pass1Sampler || 'euler',
      pass1_scheduler: body.pass1Scheduler || 'simple',
      pass2_sampler: body.pass2Sampler || 'euler',
      ...(cnPipeline === 'draft' && { draft_steps: Math.max(MIN_FIRST_PASS_STEPS, body.draftSteps ?? 6) }),
      low_res_mp: body.lowResMP ?? 0.2,
      sparse_attention: body.sparseAttention === true,
      ...(body.sparseAttention === true && {
        sparse_tau: body.sparseTau ?? 1.3,
        sparse_start_percent: body.sparseStartPercent ?? 0.2,
        sparse_end_percent: body.sparseEndPercent ?? 1.0,
        sparse_min_tokens: body.sparseMinTokens ?? 12288,
        sparse_extra_tokens: body.sparseExtraTokens ?? 256,
      }),
      veda_attention: body.vedaAttention === true,
      ...(body.vedaAttention === true && {
        veda_generated_sparsity: body.vedaGeneratedSparsity ?? '90%',
        veda_reference_sparsity: body.vedaReferenceSparsity ?? '90%',
        veda_full_attention_layers: body.vedaFullAttentionLayers ?? '',
        veda_full_attention_steps: body.vedaFullAttentionSteps ?? '',
        veda_verbose: body.vedaVerbose === true,
      }),
      low_vram_attention: body.lowVramAttention !== false,
      chunk_feed_forward: body.chunkFeedForward !== false,
      latent_upscaler_3d: body.latentUpscaler3D !== false, // (правка 806)
      // (правка 1262) чем апскейлили и с какой резкостью — пишет тот же закон,
      // что у генерации и у шаблона
      latent_upscaler_backend: normalizeLatentUpscalerBackend(body.latentUpscalerBackend),
      latent_upscaler_sharpness: clampSharpness(body.latentUpscalerSharpness),
      ...(body.chunkFeedForward !== false && {
        chunk_ff_chunks: body.chunkFFChunks ?? 2,
        chunk_ff_threshold: body.chunkFFThreshold ?? 4096,
      }),
      // (правка 1163) и структурированный список (имя + сила): строка имён силу
      // не переносит, и в метаданных лоры рисовались с ×1.00.
      ...(customLoras ? { lora: customLoras.map((l) => l.name).join(', '), custom_loras: customLoras } : {}),
    }

    // Картинки-референсы: basename + проверка существования в input/
    const refImages: string[] = []
    for (const raw of (body.refImages ?? []).slice(0, 9)) {
      const name = path.basename(String(raw ?? ''))
      if (!name) continue
      if (!existsSync(path.join(cfg.inputDir, name))) {
        // (правка 807) Понятная причина вместо голого «не найден»: файл мог
        // остаться в метаданных от другой установки/быть удалён вручную.
        return NextResponse.json(
          {
            error:
              st("Референс «{{p1}}» не найден в папке input/ ComfyUI. Так бывает, если настройки восстановлены после переустановки или файл удалён из input/ вручную. Уберите референс из списка и загрузите его заново.", { p1: name }),
          },
          { status: 404 },
        )
      }
      refImages.push(name)
    }

    const submit = async (opts: {
      inputName: string
      inputPath: string
      gallerySub: string | null
      galleryName: string | null
      /** (правка 727) Куда класть результат; null — папка исходника. */
      outSub?: string | null
    }) => {
      // Сжать видео (если запрошено)
      let inputName = opts.inputName
      let inputPath = opts.inputPath
      if (body.compress) {
        try {
          inputName = await compressRefVideo480(opts.inputName)
          inputPath = path.join(cfg.inputDir, inputName)
        } catch (e) {
          return {
            run: {
              ok: false as const,
              error: st("Не удалось сжать видео: {{p1}}", { p1: e instanceof Error ? e.message : String(e) }),
              status: 500,
            },
          }
        }
      }

      let probe: { width: number; height: number; frames: number }
      try {
        probe = await probeVideoFile(inputPath)
      } catch (e) {
        return {
          run: {
            ok: false as const,
            error: st("Не удалось прочитать видео: {{p1}}", { p1: e instanceof Error ? e.message : String(e) }),
            status: 400,
          },
        }
      }

      const preprocessOnly = body.preprocessOnly === true
      const frames = preprocessOnly
        ? Math.max(1, Math.min(Math.round((body.duration ?? 5) * 24), probe.frames))
        : controlNetFrames(body.duration ?? 5, probe.frames)
      const size = controlNetSize(probe.width, probe.height, body.targetShortSide ?? 480)

      // Промпт: пользовательский > цепочка из меты исходника (галерея)
      const draftPrompt = !userPrompt && opts.galleryName
        ? readPromptChain(opts.gallerySub ?? '', opts.galleryName)
        : null
      const resolvedPrompt = userPrompt || draftPrompt || undefined
      const promptSource = userPrompt ? 'user' : draftPrompt ? 'draft-meta' : 'default'

      /* (правка 1318) Ускорение видео-референсов CodecOPSD. В ControlNet роль
         видео-референса играет контрольное видео (оно и станет ref_video_0),
         поэтому он считается присутствующим всегда; узлы подменяются только
         при включённой настройке + установленных нодах + файле LoRA, иначе
         граф остаётся штатным. */
      const codec = await codecRefsVerdict(1)
      /* (правка 1322) те же ручки, что и в «Референсах»; SageAttention — только
         если пакет есть в Python бэкенда. */
      const tune = { ...getAppConfig().codecRefsTuning }
      if (tune.sage && !codecRefsSageAvailable()) {
        console.warn('[codec-refs] ControlNet: SageAttention включён в настройках, но пакета в бэкенде нет — обычное внимание')
        tune.sage = false
      }
      console.log(`[codec-refs] ControlNet: ${codec.use ? 'прореживание контрольного видео' : 'штатный граф'} — ${codec.why}`
        + (codec.use ? ` (режим ${tune.mode}, рефы ${tune.size}, LoRA ×${tune.strength})` : '')
        + (codec.warn ? ` — ${codec.warn}` : ''))

      let workflow: Record<string, unknown>
      let stages: string[][]
      // (правка 716) Префикс временной карты референса — уникален на задачу.
      const cnRefPrefix = `Minimax_Studio_cnref_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`

      if (preprocessOnly) {
        // Режим «Карта»: только препроцессинг
        workflow = buildControlNetPreprocessWorkflow({
          sourceVideo: inputName,
          sourceWidth: probe.width,
          sourceHeight: probe.height,
          sourceFrames: probe.frames,
          controlType,
          duration: body.duration,
          targetShortSide: body.targetShortSide,
          outputSubfolder: opts.outSub ?? opts.gallerySub ?? '',
          videoFormat: getVideoFormatSettings(),
        })
        stages = [] // (правка 520) VHS_VideoCombine не шлёт progress-события — стадия без смысла, трекер не регистрируем
      } else {
        // Режим генерации: препроцессинг + стандартный References
        workflow = buildControlNetWorkflow({
          sourceVideo: inputName,
          diffusionModel: resolveConfiguredDiffusionModel(), // (правка 1282)
          codecRefs: codec.use, // (правка 1318)
          codecRefsTuning: tune, // (правка 1322)
          sourceWidth: probe.width,
          sourceHeight: probe.height,
          sourceFrames: probe.frames,
          controlType,
          // (правка 1380) H3 должен получить ту же длину, что посчитали
          // controlNetFrames: с клампом под контрольное видео и на сетке
          // 17n+5. Иначе длительность в графе расходится с метаданными.
          duration: frames / 24,
          targetShortSide: body.targetShortSide,
          // (правка 716) Уникальный префикс временной карты референса:
          // cleanup будет удалять только карты ЭТОГО джоба (параллельные
              // ControlNet-задачи больше не теряют свои карты).
          cnRefPrefix: cnRefPrefix,
          prompt: promptWithTriggers(resolvedPrompt),
          seed: body.seed,
          refImages: refImages.length > 0 ? refImages : undefined,
          refImageSize: body.refImageSize,
          pipeline: body.pipeline === 'full' ? 'full' : 'draft',
          lowResMP: body.lowResMP,
          firstSamplerSteps: body.firstSamplerSteps,
          // Всего шагов в расписании pass 1 (default: = split, «6 из 6»).
          firstSamplerTotalSteps: body.firstSamplerTotalSteps ?? body.firstSamplerSteps ?? 6,
          draftSteps: body.draftSteps,
          pass1Sampler: body.pass1Sampler,
          pass1Scheduler: body.pass1Scheduler,
          pass2Sampler: body.pass2Sampler,
          sigmaVariant: body.sigmaVariant,
          customLoras,
          outputSubfolder: opts.outSub ?? opts.gallerySub ?? '',
          videoFormat: getVideoFormatSettings(),
          // (правка 512) Veda/Sparse/lowVRAM — как на вкладке «Генерация»
          sparseAttention: body.sparseAttention,
          sparseTau: body.sparseTau,
          sparseStartPercent: body.sparseStartPercent,
          sparseEndPercent: body.sparseEndPercent,
          sparseMinTokens: body.sparseMinTokens,
          sparseExtraTokens: body.sparseExtraTokens,
          vedaAttention: body.vedaAttention,
          vedaGeneratedSparsity: body.vedaGeneratedSparsity,
          vedaReferenceSparsity: body.vedaReferenceSparsity,
          vedaFullAttentionLayers: body.vedaFullAttentionLayers,
          vedaFullAttentionSteps: body.vedaFullAttentionSteps,
          vedaVerbose: body.vedaVerbose,
          lowVramAttention: body.lowVramAttention,
          chunkFeedForward: body.chunkFeedForward,
          chunkFFChunks: body.chunkFFChunks,
          chunkFFThreshold: body.chunkFFThreshold,
          // (правка 1095) head_chunks/token_chunk из настроек + VRAM карты.
          lowVramHeadChunks: body.lowVramHeadChunks,
          boundedTokenChunk: body.boundedTokenChunk,
          vramTotalGb: cnVramGb,
          // (правка 1380) считаем по фактической длине генерации, а не по
          // длине исходника: иначе короткий контроль и длинная карточка
          // дают заниженную оценку VRAM.
          boundedAttention: boundedFor(size.genW, size.genH, frames), // (правки 1089, 1092, 1095)
          vramFitsFull: cnTune(size.genW, size.genH, frames).profile !== 'safe', // (правка 1312)
          h3Splitting: body.h3Splitting === 'off' ? 'off' : 'auto', // (правка 1313)
          latentUpscaler3D: body.latentUpscaler3D, // (правка 806)
          // (правка 1262) бэкенд апскейлера и резкость — из настроек программы
          latentUpscalerBackend: body.latentUpscalerBackend,
          latentUpscalerSharpness: body.latentUpscalerSharpness,
        })
        // Стадии прогресса — как у стандартного ref-воркфлоу
        const stdParams: MiniMaxH3Params = {
          mode: 'ref',
          pipeline: body.pipeline === 'full' ? 'full' : 'draft',
          prompt: '',
          refImages: [],
          aspectRatio: '16:9',
          duration: 5,
          seed: 0,
        }
        stages = videoSamplerStages(stdParams)
      }

      const run = await runGeneration(() =>
        submitWorkflowJson(workflow, stages.length > 0 ? stages : undefined),
      )
      if (!run.ok) {
        return { run }
      }
      if (run.result.prompt_id) {
        setActivePrompt(run.result.prompt_id)
        const cnMetaRefs = opts.galleryName
          ? readMetaImageRefs(opts.gallerySub ?? '', opts.galleryName)
          : []
        const metaRefs = refImages.length > 0
          ? refImages.map((n) => ({ type: 'image', path: n, role: '' }))
          : cnMetaRefs.map((r) => ({ type: 'image', path: r.path, role: r.role }))

        if (preprocessOnly) {
          recordPendingMetaRaw(run.result.prompt_id, {
            prompt: '',
            model_type: 'minimax_h3_controlnet',
            workflow: 'controlnet-preprocess',
            generation_mode: 'controlnet',
            preprocess_only: true,
            // (правка 716) Префикс временной карты — для точечного cleanup.
            cn_ref_prefix: cnRefPrefix,
            control_type: controlType,
            resolution: `${size.width}x${size.height}`,
            video_length: frames,
            duration_seconds: frames / 24,
            fps: 24,
            ...cnCommonMeta, // (правка 722) параметры пайплайна
            source_video: opts.galleryName
              ? { filename: opts.galleryName, subfolder: opts.gallerySub ?? '' }
              : { filename: opts.inputName, subfolder: 'input' },
            source: { width: probe.width, height: probe.height, frames: probe.frames },
            ...(opts.galleryName ? {} : { input_source: true }),
          })
          return {
            run,
            response: {
              ...run.result,
              inputName: opts.inputName,
              inputSource: !opts.galleryName,
              source: { width: probe.width, height: probe.height, frames: probe.frames },
              effectiveFrames: frames,
              targetSize: size,
              preprocessOnly: true,
            },
          }
        }

        recordPendingMetaRaw(run.result.prompt_id, {
          prompt: resolvedPrompt ?? '',
          model_type: 'minimax_h3_ref2va',
          workflow: 'controlnet-std-refs',
          generation_mode: 'controlnet',
          // (правка 716) Префикс временной карты — для точечного cleanup.
          cn_ref_prefix: cnRefPrefix,
          resolution: `${size.width}x${size.height}`,
          video_length: frames,
          duration_seconds: frames / 24,
          fps: 24,
          control_type: controlType,
          target_short_side: body.targetShortSide ?? 480,
          minimax_h3_reference_detail: body.refImageSize ?? 'match',
          ...cnCommonMeta, // (правка 722) параметры пайплайна
          ...(body.compress === true && { compress_source: true }),
          source_video: opts.galleryName
            ? { filename: opts.galleryName, subfolder: opts.gallerySub ?? '' }
            : { filename: opts.inputName, subfolder: 'input' },
          source: { width: probe.width, height: probe.height, frames: probe.frames },
          seed: body.seed ?? -1,
          prompt_source: promptSource,
          ...(opts.galleryName ? {} : { input_source: true }),
          references: metaRefs,
        })
      }
      return {
        run,
        response: {
          ...run.result,
          inputName: opts.inputName,
          inputSource: !opts.galleryName,
          source: { width: probe.width, height: probe.height, frames: probe.frames },
          effectiveFrames: frames,
          targetSize: size,
          promptSource,
          promptUsed: resolvedPrompt ?? '',
        },
      }
    }

    // (правка 727) Папка результата: выбранная в UI (может быть '' — общая)
    // важнее папки исходника; не задана — кладём рядом с исходником.
    const outSub = typeof body.outputSubfolder === 'string'
      ? sanitizeFolderPath(body.outputSubfolder)
      : null

    // ─── Файл с диска (inputSource) ───
    if (typeof body.inputSource === 'string' && body.inputSource) {
      const inName = path.basename(body.inputSource)
      const inPath = path.join(cfg.inputDir, inName)
      if (!existsSync(inPath)) {
        return NextResponse.json({ error: st("Файл не найден в input: {{p1}}", { p1: inName }) }, { status: 404 })
      }
      const r = await submit({ inputName: inName, inputPath: inPath, gallerySub: null, galleryName: null, outSub: outSub ?? '' })
      if ('response' in r && r.response) return NextResponse.json(r.response)
      return NextResponse.json({ error: r.run.error }, { status: r.run.status })
    }

    // ─── Файл из галереи (output) ───
    const sub = sanitizeFolderPath(body.sourceSubfolder || '')
    // (правка 1048) sourceFilename — только строка (см. fps/route.ts)
    const safeName = path.basename(typeof body.sourceFilename === 'string' ? body.sourceFilename : '')
    const sourcePath = path.join(cfg.outputDir, sub, safeName)
    const outputRoot = path.resolve(cfg.outputDir)
    if (!path.resolve(sourcePath).startsWith(outputRoot + path.sep)) {
      return NextResponse.json({ error: 'Invalid path' }, { status: 400 })
    }
    if (!existsSync(sourcePath)) {
      return NextResponse.json({ error: st("Файл не найден: {{p1}}", { p1: safeName }) }, { status: 404 })
    }

    await fs.mkdir(cfg.inputDir, { recursive: true })
    let destName = safeName
    let destPath = path.join(cfg.inputDir, destName)
    let n = 1
    while (true) {
      try {
        await fs.copyFile(sourcePath, destPath, fs.constants.COPYFILE_EXCL)
        break
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
        const ext = path.extname(safeName)
        const stem = safeName.slice(0, safeName.length - ext.length)
        destName = `${stem}_cn${n++}${ext}`
        destPath = path.join(cfg.inputDir, destName)
        if (n > 100) return NextResponse.json({ error: 'Too many duplicates' }, { status: 500 })
      }
    }

    const r = await submit({ inputName: destName, inputPath: destPath, gallerySub: sub, galleryName: safeName, outSub: outSub ?? sub })
    if ('response' in r && r.response) return NextResponse.json(r.response)
    await fs.unlink(destPath).catch(() => {})
    return NextResponse.json({ error: r.run.error }, { status: r.run.status })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}
