/**
 * (правка 1236) «Перегенерация» карточки Доски.
 *
 * Карточка доски хранит ссылку на файл галереи; у файла, снятого внутри
 * студии, рядом лежит сайдкар `<имя>.meta.json` (пишет его и клиент, и
 * серверный pending-meta — см. restore-from-meta.ts и pending-meta.ts).
 * Этот модуль превращает сайдкар в тело `useVideoGen.generate()` — то есть
 * повтор происходит НЕ через заполнение формы вкладки «Генерация» (как
 * «Повторить» в галерее), а напрямую в общую очередь, с НОВЫМ сидом.
 *
 * Почему отдельный маппер, а не reuse restoreFromMeta: «Повторить» обязан
 * показать форму и дать пользователю нажать «Генерировать»; перегенерация с
 * доски — один клик, без смены вкладки и без порчи текущего черновика в
 * форме. Обратное отображение полей — то же самое, что пишет писатель меты
 * (genParamsMap в use-video-gen.ts и bodyToMetaParams в pending-meta.ts),
 * поэтому регресс-проверка в scripts/check-comfy-sync.mjs сверяет имена
 * полей с этими писателями.
 *
 * Модуль чистый и БЕЗ value-импортов: его импортирует check-comfy-sync.
 */

/** Снимок сайдкара, какие поля нам нужны (сайдкар — плоский JSON + редкий
 *  старый вложенный `params`). */
export interface SidecarMeta {
  prompt?: string
  seed?: number
  generation_mode?: string
  photo?: boolean | string
  model_type?: string
  resolution?: string
  final_resolution_mp?: number
  low_res_mp?: number
  video_length?: number
  pass1_steps?: number
  pass1_total_steps?: number
  pipeline?: string
  draft_steps?: number
  sigma_variant?: string
  pass1_sampler?: string
  pass1_scheduler?: string
  pass2_sampler?: string
  minimax_h3_reference_detail?: string
  audio_guide?: boolean
  first_frame?: string | null
  last_frame?: string | null
  first_frame_width?: number | null
  first_frame_height?: number | null
  flf_resolution?: string | null
  references?: Array<Record<string, unknown>>
  minimax_h3_references?: Array<Record<string, unknown>>
  applied_refmods?: unknown
  loop?: boolean
  loop_pad_clips?: number
  loop_views?: number
  sparse_attention?: boolean
  sparse_tau?: number
  sparse_start_percent?: number
  sparse_end_percent?: number
  sparse_min_tokens?: number
  sparse_extra_tokens?: number
  veda_attention?: boolean
  veda_generated_sparsity?: string
  veda_reference_sparsity?: string
  veda_full_attention_layers?: string
  veda_full_attention_steps?: string
  veda_verbose?: boolean
  low_vram_attention?: boolean
  chunk_feed_forward?: boolean
  chunk_ff_chunks?: number
  chunk_ff_threshold?: number
  latent_upscaler_3d?: boolean
  /** (правка 1262) чем апскейлили латент ('3d'|'2d') и резкость 2D 1–6.
   *  Модуль без value-импортов (его исполняет гейт), поэтому нормализация
   *  локальная и повторяет `latent-upscaler.ts` один в один. */
  latent_upscaler_backend?: string
  latent_upscaler_sharpness?: number
  low_vram_head_chunks?: number
  bounded_token_chunk?: number
  bounded_attention_mode?: string
  refiner_detail?: number
  output_subfolder?: string
  [key: string]: unknown
}

/* (правка 1262) нормализаторы бэкенда апскейлера и резкости — тот же закон,
   что в src/lib/comfy/latent-upscaler.ts. Модуль намеренно без value-импортов
   (его исполняет scripts/check-comfy-sync.mjs), поэтому закон повторяем здесь,
   а гейт сверяет обе копии. */
function normalizeBackend(v: unknown): '3d' | '2d' {
  return v === '2d' ? '2d' : '3d'
}
function normalizeSharpness(v: unknown): number {
  const n = Number(v)
  if (!Number.isFinite(n)) return 1
  return Math.min(6, Math.max(1, Math.round(n)))
}

export interface RegenMapOptions {
  /** An explicit board edit takes precedence over legacy nested params.prompt. */
  promptOverride?: string
  /** Номиналы пресетов разрешения — чтобы пресетный ролик повторялся через
   *  targetDimensions (точные размеры), а не через MP-путь. Совпадает с
   *  PRESET_RESOLUTIONS в restore-from-meta.ts. */
  presetResolutions: Set<string>
  /** Ассеты (RefMod) из сайдкара, уже нормализованные normalizeMetaMods(). */
  mods: Array<{ id: string; strength: number }>
  /** Пропорция карточки на доске — для живой карточки превью в галерее. */
  cardAspect?: number
  /** (правка 1444) Разрешение на авто-окна из текущих настроек генерации. */
  autoContextWindows?: boolean
}

export type RegenMapResult =
  | { ok: true; photo: boolean; params: Record<string, unknown> }
  /** причины отказа; текст для пользователя подбирает UI (i18n) */
  | { ok: false; reason: 'no-prompt' | 'extend' | 'bad-mode' }

/**
 * сайдкар → параметры generate(). Сид ВСЕГДА новый случайный (-1): смысл
 * кнопки — «тот же кадр, другой дубль».
 */
export function mapSidecarToRegenParams(
  raw: unknown,
  opts: RegenMapOptions,
): RegenMapResult {
  const m = (raw && typeof raw === 'object' && !Array.isArray(raw))
    ? { ...(raw as SidecarMeta) }
    : ({} as SidecarMeta)
  // старый_schema: параметры могли лежать вложенно (как в restoreFromMeta)
  if (m.params && typeof m.params === 'object' && !Array.isArray(m.params)) {
    Object.assign(m, m.params as object)
  }

  const photo = m.photo === true || m.photo === 'true'
  const modeRaw = typeof m.generation_mode === 'string' ? m.generation_mode.trim().toLowerCase() : ''
  if (modeRaw === 'extend') return { ok: false, reason: 'extend' }
  // старые сайдкары без поля — всегда были ref-режимом (тот же фолбэк, что у
  // restoreFromMeta); всё, что не ref/t2v/flf (монтаж, апскейлы, рефайны),
  // повторить как ГЕНЕРАЦИЮ нельзя.
  const mode: 'ref' | 't2v' | 'flf' | '' =
    modeRaw === 'ref' || modeRaw === 't2v' || modeRaw === 'flf' ? modeRaw : (modeRaw ? '' : 'ref')
  if (!mode) return { ok: false, reason: 'bad-mode' }

  const prompt = opts.promptOverride?.trim() ?? (typeof m.prompt === 'string' ? m.prompt.trim() : '')
  if (!prompt) return { ok: false, reason: 'no-prompt' }

  // Разрешение: flf берёт точный номинал из flf_resolution (правка 158),
  // известный пресет — через targetDimensions внутри generate(),
  // неизвестный — свободный MP-путь из final_resolution_mp.
  const metaRes = typeof m.resolution === 'string' ? m.resolution.trim() : ''
  const flfRes = typeof m.flf_resolution === 'string' ? m.flf_resolution.trim() : ''
  const resolution = (mode === 'flf' && flfRes) ? flfRes : metaRes
  const isPreset = !!resolution && opts.presetResolutions.has(resolution)
  const finalResolution = !isPreset && typeof m.final_resolution_mp === 'number' && m.final_resolution_mp > 0
    ? m.final_resolution_mp
    : undefined

  // Референсы: генератор сам фильтрует их под режим (t2v/flf оставляет только
    // аудио) — здесь отдаём всё как есть, теми же полями, что пишет мету.
  const metaRefs = Array.isArray(m.references)
    ? m.references
    : (Array.isArray(m.minimax_h3_references) ? m.minimax_h3_references : [])
  const references = metaRefs
    .filter((r) => typeof r?.path === 'string' && r.path)
    .map((r) => {
      const kind = String(r.type || 'image').toLowerCase()
      const intent = (typeof r.image_intent === 'string' && r.image_intent)
        || (typeof r.role === 'string' && r.role)
        || ''
      return {
        kind,
        path: String(r.path),
        role: intent || undefined,
        imageIntent: intent || undefined,
        ...(kind === 'video' && {
          includeAudio: r.include_audio !== false,
          compress: r.compress === true,
        }),
        ...(kind === 'audio' && {
          ...(typeof r.trim_start === 'number' && { trimStart: r.trim_start }),
          ...(typeof r.trim_end === 'number' && { trimEnd: r.trim_end }),
        }),
      }
    })

  const params: Record<string, unknown> = {
    modelType: typeof m.model_type === 'string' && m.model_type ? m.model_type : 'minimax_h3_ref2va',
    mode,
    prompt,
    // новый дубль: generate() сам разворачивает -1 в случайный сид и пишет
    // конкретный в сайдкар результата
    seed: -1,
    ...(photo ? { photoMode: true } : {}),
    pipeline: m.pipeline === 'draft' ? 'draft' : 'full',
    resolution: resolution || undefined,
    finalResolution,
    lowResMP: typeof m.low_res_mp === 'number' && m.low_res_mp > 0 ? m.low_res_mp : 0.2,
    videoLength: typeof m.video_length === 'number' && m.video_length > 0 ? m.video_length : 60,
    firstSamplerSteps: typeof m.pass1_steps === 'number' ? m.pass1_steps : 6,
    firstSamplerTotalSteps: typeof m.pass1_total_steps === 'number' ? m.pass1_total_steps : undefined,
    draftSteps: typeof m.draft_steps === 'number' ? m.draft_steps : undefined,
    sigmaVariant: typeof m.sigma_variant === 'string' ? m.sigma_variant : '3step',
    pass1Sampler: typeof m.pass1_sampler === 'string' ? m.pass1_sampler : 'euler',
    pass1Scheduler: typeof m.pass1_scheduler === 'string' ? m.pass1_scheduler : 'simple',
    pass2Sampler: typeof m.pass2_sampler === 'string' ? m.pass2_sampler : 'euler',
    referenceDetail: m.minimax_h3_reference_detail === 'max' ? 'max' : 'match',
    audioGuide: mode === 'ref' && m.audio_guide === true,
    firstFrame: mode === 'flf' ? (m.first_frame ?? undefined) : undefined,
    lastFrame: mode === 'flf' ? (m.last_frame ?? undefined) : undefined,
    firstFrameWidth: mode === 'flf' ? (m.first_frame_width ?? undefined) : undefined,
    firstFrameHeight: mode === 'flf' ? (m.first_frame_height ?? undefined) : undefined,
    references,
    // ассеты берём из сайдкара (use-video-gen: правка 1236 принимает снимок
    // из params, а не из текущего выбора в UI)
    refMods: opts.mods,
    ...(m.refmods_skipped === true ? { refModHint: false } : {}),
    loop: m.loop === true,
    loopPadClips: typeof m.loop_pad_clips === 'number' ? m.loop_pad_clips : undefined,
    loopViews: typeof m.loop_views === 'number' ? m.loop_views : undefined,
    sparseAttention: m.sparse_attention === true,
    sparseTau: m.sparse_tau,
    sparseStartPercent: m.sparse_start_percent,
    sparseEndPercent: m.sparse_end_percent,
    sparseMinTokens: m.sparse_min_tokens,
    sparseExtraTokens: m.sparse_extra_tokens,
    vedaAttention: m.veda_attention === true,
    vedaGeneratedSparsity: m.veda_generated_sparsity,
    vedaReferenceSparsity: m.veda_reference_sparsity,
    vedaFullAttentionLayers: m.veda_full_attention_layers,
    vedaFullAttentionSteps: m.veda_full_attention_steps,
    vedaVerbose: m.veda_verbose,
    lowVramAttention: m.low_vram_attention !== false,
    chunkFeedForward: m.chunk_feed_forward !== false,
    chunkFFChunks: m.chunk_ff_chunks,
    chunkFFThreshold: m.chunk_ff_threshold,
    latentUpscaler3D: m.latent_upscaler_3d !== false,
    // (правка 1262) повторяем тем же апскейлером, что и в оригинале: иначе
    // «Перегенерировать» молча соберёт другую картинку
    latentUpscalerBackend: normalizeBackend(m.latent_upscaler_backend),
    latentUpscalerSharpness: normalizeSharpness(m.latent_upscaler_sharpness),
    lowVramHeadChunks: typeof m.low_vram_head_chunks === 'number' ? m.low_vram_head_chunks : 0,
    boundedTokenChunk: typeof m.bounded_token_chunk === 'number' ? m.bounded_token_chunk : 0,
    boundedAttention: m.bounded_attention_mode === 'on' || m.bounded_attention_mode === 'off'
      ? m.bounded_attention_mode
      : 'auto',
    // (правка 1444) Как в галерее, старый сайдкар не включает авто-окна.
    autoContextWindows: opts.autoContextWindows === true,
    refinerDetail: typeof m.refiner_detail === 'number' ? m.refiner_detail : undefined,
    /* (правка 1257) картинка пишется в ту же папку, что и видео — в папку
       оригинала, если она записана в сайдкаре. Раньше фото-тракт жёстко
       писал в output/photos; теперь там лежат только прежние работы. */
    outputSubfolder: typeof m.output_subfolder === 'string' ? m.output_subfolder : '',
    // форма живой карточки в галерее — по пропорции карточки на доске
    previewAspect: opts.cardAspect,
  }
  return { ok: true, photo, params }
}

/**
 * Из outputs завершённого джоба (форма ответа /api/comfy/status) выбрать
 * файл, которым заменить карточку: для картинки — PNG, для видео — mp4.
 * Служебные клипы (extclip) в карточку не берём.
 */
export function pickRegenOutput(
  outputs: unknown,
  photo: boolean,
): { filename: string; subfolder: string } | null {
  const list = Array.isArray(outputs)
    ? outputs as Array<{ filename?: unknown; subfolder?: unknown }>
    : []
  const re = photo ? /\.(png|jpe?g|webp)$/i : /\.(mp4|webm|mov)$/i
  for (const o of list) {
    const filename = typeof o?.filename === 'string' ? o.filename : ''
    if (!filename || !re.test(filename)) continue
    if (filename.includes('extclip_')) continue
    return { filename, subfolder: typeof o.subfolder === 'string' ? o.subfolder : '' }
  }
  return null
}
