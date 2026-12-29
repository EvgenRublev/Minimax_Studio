/**
 * (правка 1420) Полные параметры генерации и Refine для встроенного MCP.
 *
 * Один источник правды для zod-схем инструментов и маппинга на поля
 * /api/comfy/generate и /api/comfy/refine. Имена в MCP — snake_case, в API —
 * camelCase; всё, что относится к «галочкам и ползункам» вкладок
 * «Генерация», «Изображения» и Refine, должно быть доступно здесь.
 *
 * Чистые схемы/маппинг без сети лежат отдельно от tools.ts, чтобы их можно
 * было прогнать контрактным тестом (scripts/mcp-tools-test.mjs).
 */
import { z } from 'zod'
import { EXTEND_CLIP_MAX_SECONDS, EXTEND_CLIP_MIN_SECONDS, MIN_FIRST_PASS_STEPS, PASS1_SCHEDULERS, VALID_KSAMPLERS } from '../comfy/minimax-h3-template'
import { DEFAULT_PHOTO_QUALITY, PHOTO_LENGTHS, PHOTO_PRESETS, REFINE_PHOTO_PRESETS } from '../comfy/photo-quality'
import { lockExtendPrompt } from '../comfy/extend-prompt'
import { REFINE_CHUNKS_SIGMA, REFINE_PASS2_SIGMA } from '../comfy/refine-sigmas'

type Payload = Record<string, unknown>

export const MCP_ASPECTS = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'] as const
export const MCP_RESOLUTIONS = ['480p', '720p', '1080p', '1440p', '2160p'] as const
export const MCP_SIGMA_VARIANTS = ['3step', '4step', '5step', '6step', '7step'] as const
export const MCP_BOUNDED_ATTENTION_MODES = ['auto', 'on', 'off'] as const
export const MCP_H3_SPLITTING = ['auto', 'off'] as const
export const MCP_LATENT_UPSCALER_BACKENDS = ['2d', '3d'] as const
export const MCP_REFINE_MODES = ['whole', 'chunks'] as const
export const MCP_REFINE_CHUNK_SECONDS = [2, 3, 5, 8] as const

export const MCP_PHOTO_QUALITY_INFO = {
  generation: { presets: [...PHOTO_PRESETS], lengths: [...PHOTO_LENGTHS] },
  refine: { presets: [...REFINE_PHOTO_PRESETS], lengths: [...PHOTO_LENGTHS] },
} as const

/** Ссылка на референс: просто строка (как в v1) или объект с её настройками. */
const referenceObjectSchema = z.object({
  source: z.string().min(1).describe('item_id из studio_list_gallery или абсолютный путь к файлу'),
  include_audio: z.boolean().optional()
    .describe('Видео-референс: использовать его звук (по умолчанию — да, если звук есть)'),
  compress: z.boolean().optional()
    .describe('Видео-референс: сжать до 480p перед подачей в модель (по умолчанию нет)'),
  trim_start: z.number().min(0).optional()
    .describe('Аудио-референс: начало обрезки, секунд (0 — с начала)'),
  trim_end: z.number().min(0).nullable().optional()
    .describe('Аудио-референс: конец обрезки, секунд; null или 0 — до конца файла'),
})

export const referenceInputSchema = z.union([z.string().min(1), referenceObjectSchema])

export type McpReferenceInput = z.infer<typeof referenceInputSchema>

/** Развернуть строку/объект референса в единый вид для загрузчика. */
export function readReferenceInput(ref: McpReferenceInput): {
  source: string
  includeAudio?: boolean
  compress?: boolean
  trimStart?: number
  trimEnd?: number | null
} {
  if (typeof ref === 'string') return { source: ref }
  return {
    source: ref.source,
    includeAudio: ref.include_audio,
    compress: ref.compress,
    trimStart: ref.trim_start,
    trimEnd: ref.trim_end,
  }
}

export const assetsSchema = z
  .array(z.union([
    z.string().min(1),
    z.object({ id: z.string().min(1), strength: z.number().min(0).max(1).optional() }),
  ]))
  .max(8)
  .optional()
  .describe('Ассеты (RefMod) из studio_list_assets: id или {id, strength 0..1}. Только для mode="reference"')

/* ───────────────────────── Общие настройки внимания/памяти ───────────────────────── */

const attentionShape = {
  low_vram_attention: z.boolean().optional()
    .describe('Low VRAM Attention — attention чанками по головам. По умолчанию включено'),
  low_vram_head_chunks: z.number().int().min(0).max(56).optional()
    .describe('Low VRAM: число групп голов, 0 — авто по VRAM, вручную 1–56 (по умолчанию 0)'),
  chunk_feed_forward: z.boolean().optional()
    .describe('Chunk FeedForward — считать FFN чанками. По умолчанию включено'),
  chunk_ff_chunks: z.number().int().min(1).max(8).optional()
    .describe('Chunk FF: число чанков 1–8 (по умолчанию 2)'),
  chunk_ff_threshold: z.number().int().min(1024).max(16384).optional()
    .describe('Chunk FF: порог длины последовательности 1024–16384 (по умолчанию 4096)'),
  bounded_attention: z.enum(MCP_BOUNDED_ATTENTION_MODES).optional()
    .describe('Bounded Attention: auto — по прогнозу VRAM; on / off — принудительно (по умолчанию auto)'),
  bounded_token_chunk: z.number().int().min(0).max(12288).optional()
    .describe('Bounded Attention: кусок токенов; 0 — авто по VRAM, вручную 1024–12288 (по умолчанию 0)'),
  h3_splitting: z.enum(MCP_H3_SPLITTING).optional()
    .describe('Общий выключатель дробления: off — «Не дробить ничего» (снимает LowVRAM/Bounded/Chunk FF/окна; риск OOM), auto — по умолчанию'),
  sparse_attention: z.boolean().optional()
    .describe('Sol-Attn — разреженное внимание. Взаимоисключается с Veda; по умолчанию выключено'),
  sparse_tau: z.number().min(0).max(4).optional()
    .describe('Sol-Attn: порог tau 0–4 (по умолчанию 1.3)'),
  sparse_start_percent: z.number().min(0).max(90).optional()
    .describe('Sol-Attn: с какого шага включать, проценты 0–90 (по умолчанию 20)'),
  sparse_end_percent: z.number().min(10).max(100).optional()
    .describe('Sol-Attn: до какого шага работать, проценты 10–100 (по умолчанию 100)'),
  sparse_min_tokens: z.number().int().min(1024).max(131072).optional()
    .describe('Sol-Attn: минимальная длина в токенах 1024–131072 (по умолчанию 12288)'),
  sparse_extra_tokens: z.number().int().min(0).max(8192).optional()
    .describe('Sol-Attn: дополнительный контекст в токенах 0–8192 (по умолчанию 256)'),
  veda_attention: z.boolean().optional()
    .describe('Veda Sparse Attention — обученный предиктор для длинных видео; заменяет Sol-Attn. По умолчанию выключено'),
  veda_generated_sparsity: z.number().int().min(50).max(95).optional()
    .describe('Veda: спарсити генерации, % 50–95 (по умолчанию 90 — быстрее, но грубее)'),
  veda_reference_sparsity: z.number().int().min(0).max(95).optional()
    .describe('Veda: спарсити референсов, % 0–95 (по умолчанию 90; 0 — полное внимание к референсам)'),
  veda_full_attention_layers: z.string().max(300).optional()
    .describe('Veda: 0-based слои DiT с полным вниманием, например "0, 1, 47-49"; пусто — все sparse'),
  veda_full_attention_steps: z.string().max(300).optional()
    .describe('Veda: 0-based шаги сэмплера с полным вниманием, например "0, 1"; пусто — все sparse'),
  veda_verbose: z.boolean().optional()
    .describe('Veda: подробный лог ноды (по умолчанию выключено)'),
  latent_upscaler: z.boolean().optional()
    .describe('«Апскейлер латентов»: true — обученный апскейлер между проходами, false — простое растяжение латента. По умолчанию включён'),
  latent_upscaler_backend: z.enum(MCP_LATENT_UPSCALER_BACKENDS).optional()
    .describe('Версия апскейлера латентов: 2d (своя резкость) или 3d; без 2D-весов сервер вернётся на 3d'),
  latent_upscaler_sharpness: z.number().int().min(1).max(6).optional()
    .describe('Резкость 2D-апскейлера 1–6 (по умолчанию 1; для 3D не используется)'),
}

const attentionObject = z.object(attentionShape)
export type McpAttentionTunables = z.infer<typeof attentionObject>

const sharedShape = {
  ...attentionShape,
  output_subfolder: z.string().max(400).optional()
    .describe('Папка проекта в output/, куда сохранить результат; "" — корень. Не задано — выбор маршрута (генерация — корень, Refine — папка исходника)'),
  reference_detail: z.enum(['match', 'max']).optional()
    .describe('«Рефы: режим размера»: match — быстрее, max — точнее сохраняет детали референсов (по умолчанию match)'),
  ref_mod_hint: z.boolean().optional()
    .describe('Дописывать в промпт описания выбранных ассетов (RefMod). По умолчанию включено'),
}

const sharedObject = z.object(sharedShape)
export type McpSharedTunables = z.infer<typeof sharedObject>

function applySharedTunables(body: Payload, t: McpSharedTunables): void {
  if (t.output_subfolder !== undefined) body.outputSubfolder = t.output_subfolder
  if (t.reference_detail !== undefined) body.refImageSize = t.reference_detail
  if (t.ref_mod_hint !== undefined) body.refModHint = t.ref_mod_hint
  if (t.low_vram_attention !== undefined) body.lowVramAttention = t.low_vram_attention
  if (t.low_vram_head_chunks !== undefined) body.lowVramHeadChunks = t.low_vram_head_chunks
  if (t.chunk_feed_forward !== undefined) body.chunkFeedForward = t.chunk_feed_forward
  if (t.chunk_ff_chunks !== undefined) body.chunkFFChunks = t.chunk_ff_chunks
  if (t.chunk_ff_threshold !== undefined) body.chunkFFThreshold = t.chunk_ff_threshold
  if (t.bounded_attention !== undefined) body.boundedAttentionMode = t.bounded_attention
  if (t.bounded_token_chunk !== undefined) body.boundedTokenChunk = t.bounded_token_chunk
  if (t.h3_splitting !== undefined) body.h3Splitting = t.h3_splitting
  if (t.sparse_attention !== undefined) body.sparseAttention = t.sparse_attention
  if (t.sparse_tau !== undefined) body.sparseTau = t.sparse_tau
  if (t.sparse_start_percent !== undefined) body.sparseStartPercent = t.sparse_start_percent / 100
  if (t.sparse_end_percent !== undefined) body.sparseEndPercent = t.sparse_end_percent / 100
  if (t.sparse_min_tokens !== undefined) body.sparseMinTokens = t.sparse_min_tokens
  if (t.sparse_extra_tokens !== undefined) body.sparseExtraTokens = t.sparse_extra_tokens
  if (t.veda_attention !== undefined) body.vedaAttention = t.veda_attention
  if (t.veda_generated_sparsity !== undefined) body.vedaGeneratedSparsity = `${t.veda_generated_sparsity}%`
  if (t.veda_reference_sparsity !== undefined) body.vedaReferenceSparsity = `${t.veda_reference_sparsity}%`
  if (t.veda_full_attention_layers !== undefined) body.vedaFullAttentionLayers = t.veda_full_attention_layers
  if (t.veda_full_attention_steps !== undefined) body.vedaFullAttentionSteps = t.veda_full_attention_steps
  if (t.veda_verbose !== undefined) body.vedaVerbose = t.veda_verbose
  if (t.latent_upscaler !== undefined) body.latentUpscaler3D = t.latent_upscaler
  if (t.latent_upscaler_backend !== undefined) body.latentUpscalerBackend = t.latent_upscaler_backend
  if (t.latent_upscaler_sharpness !== undefined) body.latentUpscalerSharpness = t.latent_upscaler_sharpness
}

/* ───────────────────────── Генерация видео и изображений ───────────────────────── */

const generationOnlyShape = {
  accept_vram_risk: z.boolean().optional()
    .describe('Только после предупреждения о нехватке видеопамяти и явного согласия пользователя на риск: запустить это задание без изменения параметров. Не включает временные окна.'),
  auto_context_windows: z.boolean().optional()
    .describe('Авто-временные окна: длинный клип, не влезающий в VRAM, считается окнами. По умолчанию выключено'),
  free_resolution_mp: z.number().min(0.1).max(8.3).optional()
    .describe('Свободное разрешение, мегапикселей 0.1–8.3 (до 8.3 на карте ≥16 ГБ): включает свободный режим вместо пресета resolution; формат берётся из aspect. Не задано — обычный пресет resolution'),
  low_res_mp: z.number().min(0.1).max(8.3).optional()
    .describe('«Low-res разрешение (MP)» — канва Pass 1 (по умолчанию 0.2; для «Изображений» 0.6). Сервер зажмёт по размеру финального кадра'),
  first_sampler_steps: z.number().int().min(4).max(128).optional()
    .describe('«Шаги (pass 1)» — шаги чернового прохода full-пайплайна, 4–128 (по умолчанию 6; выше 30 заметно дольше)'),
  draft_steps: z.number().int().min(4).max(30).optional()
    .describe('«Шаги драфта» — шаги единственного прохода quality="draft", 4–30 (по умолчанию 6)'),
  sigma_variant: z.enum(MCP_SIGMA_VARIANTS).optional()
    .describe('«Sigma-профиль (шаги)» Pass 2: 3step (по умолчанию для видео), 4step … 7step; для «Изображений» стандарт 5step'),
  pass1_sampler: z.enum(VALID_KSAMPLERS).optional()
    .describe('Сэмплер Pass 1 (по умолчанию euler)'),
  pass1_scheduler: z.enum(PASS1_SCHEDULERS).optional()
    .describe('Планировщик Pass 1 (по умолчанию simple)'),
  pass2_sampler: z.enum(VALID_KSAMPLERS).optional()
    .describe('Сэмплер Pass 2 (по умолчанию euler)'),
  refiner_detail: z.number().min(0).max(2).optional()
    .describe('«Детализация» — сила refiner-LoRA Open-Regenerate 2K: 0–2 (в UI это 0–200%), по умолчанию 0. Работает только у full-пайплайна (Pass 2)'),
}

export const generationTunablesShape = { ...sharedShape, ...generationOnlyShape }
const generationTunablesObject = z.object(generationTunablesShape)
export type McpGenerationTunables = z.infer<typeof generationTunablesObject>

/** Перенести ползунки/галочки генерации в camelCase-тело /api/comfy/generate. */
export function applyGenerationTunables(body: Payload, t: McpGenerationTunables): void {
  applySharedTunables(body, t)
  if (t.accept_vram_risk === true) body.acceptVramRisk = true
  if (t.auto_context_windows !== undefined) body.autoContextWindows = t.auto_context_windows
  if (t.free_resolution_mp !== undefined) body.finalResolution = t.free_resolution_mp
  if (t.low_res_mp !== undefined) body.lowResMP = t.low_res_mp
  if (t.first_sampler_steps !== undefined) body.firstSamplerSteps = t.first_sampler_steps
  if (t.draft_steps !== undefined) body.draftSteps = t.draft_steps
  if (t.sigma_variant !== undefined) body.sigmaVariant = t.sigma_variant
  if (t.pass1_sampler !== undefined) body.pass1Sampler = t.pass1_sampler
  if (t.pass1_scheduler !== undefined) body.pass1Scheduler = t.pass1_scheduler
  if (t.pass2_sampler !== undefined) body.pass2Sampler = t.pass2_sampler
  if (t.refiner_detail !== undefined) body.refinerDetail = t.refiner_detail
}

/* ───────────────────────── Продление видео (extend) ───────────────────────── */

const extendClipSchema = z.object({
  prompt: z.string().max(8000).describe('Промпт клипа: что происходит дальше. <Video 1> и директива удержания камеры добавляются автоматически, как во вкладке «Продление»'),
  duration: z.number().min(EXTEND_CLIP_MIN_SECONDS).max(EXTEND_CLIP_MAX_SECONDS).default(5)
    .describe('Длительность клипа, секунд: 3–150 (по умолчанию 5). Ограничение только на один клип; клипов в вызове — до 64'),
  seed: z.number().int().min(-1).max(2147483647).optional()
    .describe('Сид клипа; -1 или не задано — случайный'),
})

const extendTunablesShape = {
  ...attentionShape,
  accept_vram_risk: generationOnlyShape.accept_vram_risk,
  output_subfolder: sharedShape.output_subfolder,
  reference_detail: sharedShape.reference_detail,
  low_res_mp: generationOnlyShape.low_res_mp,
  first_sampler_steps: generationOnlyShape.first_sampler_steps,
  sigma_variant: generationOnlyShape.sigma_variant,
  pass1_sampler: generationOnlyShape.pass1_sampler,
  pass1_scheduler: generationOnlyShape.pass1_scheduler,
  pass2_sampler: generationOnlyShape.pass2_sampler,
  extend_clip_steps: z.number().int().min(MIN_FIRST_PASS_STEPS).max(30).optional()
    .describe('«Шаги сэмплера» клипа, 4–30. Не задано — авто: шаги первого прохода исходника из его метаданных (для видео из галереи), иначе first_sampler_steps'),
}

export const extendSchema = z.object({
  source: z.string().min(1)
    .describe('Исходное видео, которое продолжаем: item_id из studio_list_gallery или абсолютный путь к видеофайлу. Для галереи сервер сам импортирует файл в input/ и подхватит его метаданные'),
  clips: z.array(extendClipSchema).min(1).max(64)
    .describe('Клипы продления по порядку: у каждого свой промпт, длительность и сид. Хотя бы один промпт должен быть непустым'),
  references: z.array(z.string().min(1)).max(9).optional()
    .describe('Картинки-рефы (до 9): item_id или абсолютный путь. Для видео из галереи по умолчанию дополняются рефами исходника из метаданных'),
  inherit_source_refs: z.boolean().optional()
    .describe('Наследовать картинки-рефы исходника из его метаданных (видео из галереи). По умолчанию да; false — использовать только references'),
  seed: z.number().int().min(-1).max(2147483647).optional()
    .describe('Общий сид продления; -1 или не задано — случайный (в UI продление берёт общий seed из настроек)'),
  ...extendTunablesShape,
})

export type McpExtendInput = z.infer<typeof extendSchema>

/** Шаги клипа «авто»: pass1_steps/draft_steps исходника из его .meta.json (пол не ниже 4). */
export function extendClipStepsFromMeta(meta: unknown): number | null {
  if (!meta || typeof meta !== 'object') return null
  const root = meta as Record<string, unknown>
  const p = (root.params && typeof root.params === 'object' ? root.params : root) as Record<string, unknown>
  const steps = typeof p.pass1_steps === 'number' ? p.pass1_steps
    : typeof p.draft_steps === 'number' ? p.draft_steps : null
  if (steps == null) return null
  return steps >= MIN_FIRST_PASS_STEPS ? steps : MIN_FIRST_PASS_STEPS
}

/** Картинки-рефы исходника из .meta.json — тот же набор, что наследует вкладка «Продление». */
export function inheritedExtendRefsFromMeta(meta: unknown): string[] {
  if (!meta || typeof meta !== 'object') return []
  const d = meta as Record<string, unknown>
  const list = Array.isArray(d.references) ? d.references
    : Array.isArray(d.minimax_h3_references) ? d.minimax_h3_references : []
  const out: string[] = []
  for (const raw of list) {
    const r = raw as { type?: unknown; path?: unknown } | null
    if (r?.type === 'image' && typeof r.path === 'string' && r.path.length > 0 && !out.includes(r.path)) out.push(r.path)
  }
  if (d.generation_mode === 'flf' && typeof d.first_frame === 'string' && d.first_frame
      && !out.includes(d.first_frame)) {
    out.unshift(d.first_frame)
  }
  return out
}

/** Перенести ползунки/галочки продления в тело /api/comfy/generate. */
export function applyExtendTunables(body: Payload, t: McpExtendInput): void {
  applySharedTunables(body, t)
  if (t.accept_vram_risk === true) body.acceptVramRisk = true
  if (t.low_res_mp !== undefined) body.lowResMP = t.low_res_mp
  if (t.first_sampler_steps !== undefined) body.firstSamplerSteps = t.first_sampler_steps
  if (t.sigma_variant !== undefined) body.sigmaVariant = t.sigma_variant
  if (t.pass1_sampler !== undefined) body.pass1Sampler = t.pass1_sampler
  if (t.pass1_scheduler !== undefined) body.pass1Scheduler = t.pass1_scheduler
  if (t.pass2_sampler !== undefined) body.pass2Sampler = t.pass2_sampler
  if (t.extend_clip_steps !== undefined) body.extendClipSteps = t.extend_clip_steps
}

export interface ExtendBodyContext {
  /** basename видео в ComfyUI input/ — загруженный файл с диска или импортированный из галереи. */
  sourceVideo: string
  /** Для источника из галереи — оригинал в output/ (нужен для первозданного латента). */
  sourceName?: string
  sourceSubfolder?: string
  /** Итоговый список extendRefs (уже загруженные имена или унаследованные пути). */
  refImages?: string[]
  /** Авто-шаги клипа из метаданных исходника; явный extend_clip_steps важнее. */
  autoClipSteps?: number | null
}

/** Собрать JSON-тело POST /api/comfy/generate для продления видео. */
export function buildExtendBody(input: McpExtendInput, ctx: ExtendBodyContext): Payload {
  const clips = input.clips.map((c) => ({
    prompt: lockExtendPrompt(c.prompt, true),
    duration: c.duration,
    seed: c.seed ?? -1,
  }))
  const hasWords = (s: string) => /[a-zA-Zа-яА-ЯёЁ]{2,}/.test(s)
  const labelPrompt = input.clips.find((c) => hasWords(c.prompt))?.prompt.trim() ?? ''
  const body: Payload = {
    prompt: labelPrompt,
    mode: 'extend',
    seed: input.seed ?? -1,
    duration: Math.max(...clips.map((c) => c.duration)),
    extendClips: clips,
    extendSourceVideo: ctx.sourceVideo,
    ...(ctx.sourceName ? { extendSourceName: ctx.sourceName } : {}),
    ...(ctx.sourceSubfolder !== undefined ? { extendSourceSubfolder: ctx.sourceSubfolder } : {}),
    extendTwoPass: false,
    ...(ctx.refImages && ctx.refImages.length > 0 ? { extendRefs: ctx.refImages } : {}),
  }
  const clipSteps = input.extend_clip_steps ?? ctx.autoClipSteps ?? undefined
  if (clipSteps != null) body.extendClipSteps = clipSteps
  applyExtendTunables(body, input)
  return body
}

/* ───────────────────────── Refine (видео и изображения) ───────────────────────── */

const tesseraParamsSchema = z.object({
  spatialTile: z.enum(['low_vram', 'high_vram', 'custom']).optional()
    .describe('Размер тайла: low_vram (кап 768 px), high_vram (кап 1024 px) или custom'),
  tileWidth: z.number().int().min(256).max(2048).optional()
    .describe('Ширина тайла для spatialTile="custom", px, кратно 64, 256–2048'),
  tileHeight: z.number().int().min(256).max(2048).optional()
    .describe('Высота тайла для spatialTile="custom", px, кратно 64, 256–2048'),
  contextBorder: z.number().int().min(0).max(512).optional()
    .describe('Контекст соседних тайлов за швом, px, кратно 8, 0–512 (по умолчанию 64)'),
  seamOverlap: z.number().int().min(0).max(128).optional()
    .describe('Ширина полосы шва, px, кратно 32, 0–128; не больше contextBorder−32 (по умолчанию 32)'),
  temporalTile: z.enum(['auto', '73', '124', '192', 'off']).optional()
    .describe('Временное окно: auto, 73 / 124 / 192 кадра или off — весь клип. Лимит при VRAM <10 ГБ — 56 кадров, при 10–12 ГБ — 73 кадра, включая off.'),
  temporalOverlap: z.number().int().min(0).max(16).optional()
    .describe('Сколько латент-кадров чанк наследует из предыдущего, 0–16 (по умолчанию 4)'),
  composite: z.enum(['latent', 'pixel']).optional()
    .describe('Склейка тайлов: latent — один декод канваса, pixel — попиксельно (по умолчанию latent)'),
  videoRefCrop: z.enum(['per_tile', 'global']).optional()
    .describe('Видео-референсы: per_tile — свой кроп на тайл, global — один на весь кадр'),
  imageRefCrop: z.enum(['per_tile', 'whole']).optional()
    .describe('Картинки-референсы: per_tile или whole — общий для всего кадра'),
  guideRelease: z.number().min(0).max(1).optional()
    .describe('Доля фазы «отпускания» гайда 0–1, шаг 0.05 (по умолчанию 0.8)'),
  guideInherit: z.boolean().optional()
    .describe('Релей деталей: гайд следующих чанков несёт уже готовый канвас (по умолчанию включено)'),
  motionAdapt: z.boolean().optional()
    .describe('Гасить отпускание гайда на быстром движении (по умолчанию выключено)'),
  motionReleaseFloor: z.number().min(0).max(1).optional()
    .describe('Нижний предел отпускания гайда при motionAdapt, 0–1 (по умолчанию 0)'),
  flatSkip: z.number().min(0).max(64).optional()
    .describe('Порог пропуска плоских окон, 0 — выкл; рецепт Tessera — 4.0 (по умолчанию 0)'),
})

export const refineTunablesShape = {
  ...sharedShape,
  photo_quality: z.string().optional()
    .describe('Только для Refine изображения: качество = число кадров одного прохода: "1" | "5" | "9" | "13" | "22" | "custom:<1|5|9|13|17|18|22>". Не задано — настройка студии (по умолчанию "1")'),
  target: z.union([
    z.literal('same'), z.literal('x2'), z.literal('free'),
    z.number().int().min(144).max(2160),
  ]).default('same')
    .describe('Целевое разрешение: same — как в исходнике; x2 — удвоение; free — по target_mp; число — короткая сторона в px (обычно 720/1080/1440/2160)'),
  target_mp: z.number().min(0.2).max(8.3).optional()
    .describe('Цель в мегапикселях 0.2–8.3 (8.3 = 4K). При target="free" по умолчанию 2.0; иначе перебивает target'),
  steps: z.number().int().min(2).max(7).default(3)
    .describe('«Проход (шаги)» — длина сигма-лестницы Refine: 2–7 (по умолчанию 3; 2 — лёгкий ×2-рецепт)'),
  sigma_start: z.number().min(0.3).max(0.95).optional()
    .describe('«Влияние Refine» — σ_start лестницы 0.30–0.95. По умолчанию для видео: «Целиком» 0.9035, «Частями» 0.70. При 2 шагах действует фиксированный denoise 0.2, σ_start не применяется.'),
  refiner_detail: z.number().min(0).max(2).optional()
    .describe('«Детализация» — сила refiner-LoRA Open-Regenerate 2K 0–2 (в UI 0–200%), по умолчанию 0'),
  seed: z.number().int().min(-1).max(2147483647).optional()
    .describe('Сид; -1 или не задан — случайный (в UI Refine сид всегда случайный)'),
  prompt: z.string().optional()
    .describe('Свой промпт-подпись. Не задан/пуст — для галереи берётся промпт из метаданных исходника'),
  mode: z.enum(MCP_REFINE_MODES).default('whole')
    .describe('Только для видео: whole — «Целиком»; chunks — «Частями» (окнами; при 8–12 ГБ это основной путь для длинных видео)'),
  chunk_seconds: z.union([
    z.literal(2), z.literal(3), z.literal(5), z.literal(8),
  ]).default(5)
    .describe('Размер временного окна «Частями», секунд: 2, 3, 5 или 8 (по умолчанию 5; сервер зажмёт по VRAM)'),
  tessera: z.boolean().optional()
    .describe('«Частями по тайлам» (Tessera) — только mode="chunks": экономичный тракт для 8 ГБ (по умолчанию выключено)'),
  tessera_params: tesseraParamsSchema.optional()
    .describe('Ручные ручки тайлового режима Tessera (нужно tessera=true; ключи — как в TesseraTileParams)'),
  references: z.array(z.string().min(1)).max(9).optional()
    .describe('Дополнительные картинки-референсы: item_id или абсолютный путь (до 9). У галерейного видео свои рефы уже берутся из метаданных'),
  assets: assetsSchema,
}

export const refineSchema = z.object({
  source: z.string().min(1)
    .describe('Что улучшить: item_id из studio_list_gallery или абсолютный путь. Видео → Refine видео, картинка (PNG/JPEG/WebP/BMP) → Refine фото'),
  ...refineTunablesShape,
})

export type McpRefineInput = z.infer<typeof refineSchema>

export interface RefineBodyContext {
  /** Refine изображения (photoMode): включается по типу исходника. */
  photo: boolean
  sourceFilename: string
  sourceSubfolder: string
  /** Имя файла в input/ (для источника с диска); для галереи не задано. */
  inputSource?: string
  refImages?: string[]
  refMods?: Array<{ id: string; strength: number }>
}

/** Собрать JSON-тело POST /api/comfy/refine из разобранных аргументов MCP. */
export function buildRefineBody(input: McpRefineInput, ctx: RefineBodyContext): Payload {
  if (ctx.photo && input.mode === 'chunks') {
    throw new Error('mode="chunks" относится только к видео; Refine изображения идёт одним проходом')
  }
  if (input.tessera === true && (ctx.photo || input.mode !== 'chunks')) {
    throw new Error('tessera доступен только для видео в mode="chunks"')
  }
  if (input.tessera_params && input.tessera !== true) {
    throw new Error('tessera_params передан без tessera=true')
  }
  if (input.photo_quality !== undefined && !ctx.photo) {
    throw new Error('photo_quality относится только к Refine изображения')
  }
  const body: Payload = {
    sourceFilename: ctx.sourceFilename,
    sourceSubfolder: ctx.sourceSubfolder,
    ...(ctx.inputSource ? { inputSource: ctx.inputSource } : {}),
    ...(ctx.photo ? { photoMode: true } : {}),
    target: input.target,
    ...(input.target === 'free'
      ? { targetMp: input.target_mp ?? 2.0 }
      : input.target_mp !== undefined ? { targetMp: input.target_mp } : {}),
    steps: input.steps,
    seed: input.seed ?? -1,
    ...(input.sigma_start !== undefined ? { sigmaStart: input.sigma_start } : {}),
    ...(input.refiner_detail !== undefined ? { refinerDetail: input.refiner_detail } : {}),
    ...(input.prompt?.trim() ? { prompt: input.prompt.trim() } : {}),
    chunkSeconds: input.chunk_seconds,
    ...(input.photo_quality !== undefined ? { photoRefineQuality: input.photo_quality } : {}),
    ...(ctx.refImages && ctx.refImages.length > 0 ? { refImages: ctx.refImages } : {}),
    ...(ctx.refMods && ctx.refMods.length > 0 ? { refMods: ctx.refMods } : {}),
  }
  if (!ctx.photo) {
    body.windowed = input.mode === 'chunks'
    if (input.steps !== 2) body.sigmaStart = input.sigma_start ?? (body.windowed ? REFINE_CHUNKS_SIGMA : REFINE_PASS2_SIGMA)
    if (input.mode === 'chunks' && input.tessera === true) {
      body.tessera = true
      if (input.tessera_params) body.tesseraParams = input.tessera_params
    }
  }
  // Общие галочки внимания/памяти и апскейлера — те же поля, что у генерации.
  applySharedTunables(body, input)
  return body
}

/* ───────────────────────── Справка для studio_get_options ───────────────────────── */

/** Короткое значение настройки для человекочитаемой сводки (уведомление/очередь). */
export function formatMcpSettingValue(value: unknown): string {
  if (typeof value === 'boolean') return value ? 'да' : 'нет'
  if (typeof value === 'string') return value.length > 160 ? `${value.slice(0, 157)}…` : value
  if (typeof value === 'number') return String(value)
  if (Array.isArray(value)) return value.length > 4 ? `[${value.length}]` : JSON.stringify(value)
  if (value && typeof value === 'object') return JSON.stringify(value).slice(0, 300)
  return String(value)
}

/**
 * Сводка настроек, которые агент реально передал (undefined-поля не шумят).
 * Используется в уведомлении «что сделал агент» и в карточке очереди.
 */
export function describeMcpExplicitSettings(
  input: Record<string, unknown>,
  omit: readonly string[] = [],
): string {
  const skip = new Set(omit)
  const parts: string[] = []
  for (const [key, value] of Object.entries(input)) {
    if (skip.has(key) || value === undefined) continue
    parts.push(`${key}=${formatMcpSettingValue(value)}`)
  }
  return parts.join('; ')
}

export const MCP_TUNING_OPTIONS = {
  samplers: [...VALID_KSAMPLERS],
  pass1_schedulers: [...PASS1_SCHEDULERS],
  sigma_variants: [...MCP_SIGMA_VARIANTS],
  bounded_attention: [...MCP_BOUNDED_ATTENTION_MODES],
  h3_splitting: [...MCP_H3_SPLITTING],
  latent_upscaler_backends: [...MCP_LATENT_UPSCALER_BACKENDS],
  refine_modes: [...MCP_REFINE_MODES],
  refine_targets: ['same', 'x2', 'free', 720, 1080, 1440, 2160],
  refine_chunk_seconds: [...MCP_REFINE_CHUNK_SECONDS],
  photo_quality: MCP_PHOTO_QUALITY_INFO,
  tessera_temporal_tiles: ['auto', '73', '124', '192', 'off'],
  tessera_composite: ['latent', 'pixel'],
  tessera_spatial_tiles: ['low_vram', 'high_vram', 'custom'],
} as const

export const MCP_GENERATION_DEFAULTS = {
  video: {
    first_sampler_steps: 6,
    draft_steps: 6,
    sigma_variant: '3step',
    pass1_sampler: 'euler',
    pass1_scheduler: 'simple',
    pass2_sampler: 'euler',
    refiner_detail: 0,
    low_res_mp: 0.2,
    reference_detail: 'match',
    low_vram_attention: true,
    chunk_feed_forward: true,
    chunk_ff_chunks: 2,
    chunk_ff_threshold: 4096,
    bounded_attention: 'auto',
    auto_context_windows: false,
    sparse_attention: false,
    sparse_tau: 1.3,
    sparse_start_percent: 20,
    sparse_end_percent: 100,
    sparse_min_tokens: 12288,
    sparse_extra_tokens: 256,
    veda_attention: false,
    veda_generated_sparsity: 90,
    veda_reference_sparsity: 90,
    low_vram_head_chunks: 0,
    bounded_token_chunk: 0,
    h3_splitting: 'auto',
    latent_upscaler: true,
    latent_upscaler_sharpness: 1,
    loop: false,
    loop_views: 1,
    loop_pad_clips: 1,
  },
  image: {
    first_sampler_steps: 6,
    sigma_variant: '5step',
    refiner_detail: 0,
    low_res_mp: 0.6,
    photo_quality: DEFAULT_PHOTO_QUALITY,
  },
  refine: {
    target: 'same',
    target_mp: 2.0,
    steps: 3,
    sigma_start: REFINE_PASS2_SIGMA,
    chunks_sigma_start: REFINE_CHUNKS_SIGMA,
    refiner_detail: 0,
    mode: 'whole',
    chunk_seconds: 5,
    tessera: false,
    photo_quality: '1',
  },
} as const
