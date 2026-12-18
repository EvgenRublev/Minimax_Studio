/**
 * Инструменты встроенного MCP-сервера — ядро v1 (правка 1410).
 *
 * Принцип: один инструмент = одно осмысленное действие агента, а не один
 * HTTP-маршрут. Инструменты вызывают локальные маршруты студии, поэтому
 * используют ту же очередь GPU, валидацию параметров и сайдкары метаданных,
 * что и интерфейс.
 *
 * Долгие задачи (видео, картинка, сборка ассета) не ждут завершения:
 * generate/create возвращают job_id, а состояние забирает studio_get_job.
 */
import type { CallToolResult, McpServer, ToolAnnotations } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { ASPECT_RATIO_LABELS, H3_RESOLUTION_PRESETS } from '../comfy/resolution-tiers'
import { PROMPT_PRESETS, type PresetCategory } from '../comfy/prompt-presets'
import { flfNominalDimensions } from '../comfy/minimax-h3-template'
import { getStudioBaseUrl, getStudioVersion } from './config'
import { fetchStudioBinary, studioGet, studioPost, StudioApiError } from './internal-api'
import { recordMcpExternalJob } from './jobs'
import {
  imageDimensions,
  makeGalleryItemId,
  resolveGalleryFile,
  resolveReference,
  uploadReference,
  type ReferenceFile,
} from './media'

type Payload = Record<string, unknown>
type ToolImage = { data: string; mimeType: string }

const READ_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
}
const WRITE_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
}

const ASPECTS = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'] as const
type AspectKey = (typeof ASPECTS)[number]
const RESOLUTIONS = ['480p', '720p', '1080p', '1440p', '2160p'] as const
type ResolutionTier = (typeof RESOLUTIONS)[number]

const REF_LIMITS = { images: 9, videos: 3, audios: 3, total: 15 } as const
const ASSET_LIMITS = { images: 16, videos: 8 } as const
const VIDEO_PRESET_CATEGORIES: readonly PresetCategory[] = ['style', 'grade', 'film', 'camera', 'motion']
const IMAGE_PRESET_CATEGORIES: readonly PresetCategory[] = ['style', 'grade', 'film', 'camera']

const TOOL_DEFAULTS = {
  aspect: '16:9',
  duration_seconds: 5,
  resolution: '720p',
  video_quality: 'full',
  seed: 'random',
} as const

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function jsonResult(data: Payload, images: ToolImage[] = []): CallToolResult {
  const content: CallToolResult['content'] = [{ type: 'text', text: JSON.stringify(data) }]
  for (const img of images) {
    content.push({ type: 'image', data: img.data, mimeType: img.mimeType })
  }
  return { content, structuredContent: data }
}

function toolError(err: unknown): CallToolResult {
  const message = errorText(err)
  const data: Payload = { error: message }
  if (err instanceof StudioApiError) data.http_status = err.status
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
    structuredContent: data,
  }
}

async function runTool(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn()
  } catch (err) {
    return toolError(err)
  }
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: string }

async function settled<T>(promise: Promise<T>): Promise<Settled<T>> {
  try {
    return { ok: true, value: await promise }
  } catch (err) {
    return { ok: false, error: errorText(err) }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function resolutionDims(tier: ResolutionTier, aspect: AspectKey): { width: number; height: number } {
  const raw = H3_RESOLUTION_PRESETS[tier]?.[aspect]
  if (!raw) throw new Error(`Нет размера для ${tier} ${aspect}`)
  const [width, height] = raw.split('x').map((n) => Number.parseInt(n, 10))
  if (!Number.isFinite(width) || !Number.isFinite(height)) throw new Error(`Некорректный пресет ${raw}`)
  return { width, height }
}

function megapixels(width: number, height: number): number {
  return Math.round((width * height / 1_000_000) * 100) / 100
}

function isoFromMs(ms: number | null | undefined): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null
  const d = new Date(ms)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

function aspectLabelFromFrame(width: number, height: number): string {
  const ratio = width / height
  if (Math.abs(ratio - 21 / 9) < 0.2) return ASPECT_RATIO_LABELS['21:9']
  if (Math.abs(ratio - 16 / 9) < 0.15) return ASPECT_RATIO_LABELS['16:9']
  if (Math.abs(ratio - 9 / 16) < 0.15) return ASPECT_RATIO_LABELS['9:16']
  if (Math.abs(ratio - 1) < 0.1) return ASPECT_RATIO_LABELS['1:1']
  if (Math.abs(ratio - 4 / 3) < 0.15) return ASPECT_RATIO_LABELS['4:3']
  if (Math.abs(ratio - 3 / 4) < 0.15) return ASPECT_RATIO_LABELS['3:4']
  return ASPECT_RATIO_LABELS['16:9']
}

function presetSchema(categories: readonly PresetCategory[]) {
  const shape: Record<string, z.ZodOptional<z.ZodString>> = {}
  for (const category of categories) {
    shape[category] = z.string().optional().describe(
      `id из studio_get_options → presets.${category}; "none" — не добавлять`,
    )
  }
  return z.object(shape).optional().describe('Встроенные пресеты-добавки к промпту')
}

function pickPresets(
  input: Record<string, string | undefined> | undefined,
  categories: readonly PresetCategory[],
): Partial<Record<PresetCategory, string>> | undefined {
  if (!input) return undefined
  const out: Partial<Record<PresetCategory, string>> = {}
  for (const category of categories) {
    const id = input[category]
    if (!id || id === 'none') continue
    if (!PROMPT_PRESETS[category].some((p) => p.id === id)) {
      throw new Error(`Неизвестный пресет «${id}» в категории ${category}. Список — в studio_get_options.`)
    }
    out[category] = id
  }
  return Object.keys(out).length ? out : undefined
}

function resolveReferences(refs: string[]): ReferenceFile[] {
  const resolved = refs.map(resolveReference)
  const counts = { image: 0, video: 0, audio: 0 }
  for (const r of resolved) counts[r.kind] += 1
  if (counts.image > REF_LIMITS.images) throw new Error(`Слишком много картинок-референсов: максимум ${REF_LIMITS.images}`)
  if (counts.video > REF_LIMITS.videos) throw new Error(`Слишком много видео-референсов: максимум ${REF_LIMITS.videos}`)
  if (counts.audio > REF_LIMITS.audios) throw new Error(`Слишком много аудио-референсов: максимум ${REF_LIMITS.audios}`)
  if (resolved.length > REF_LIMITS.total) throw new Error(`Слишком много референсов: максимум ${REF_LIMITS.total}`)
  return resolved
}

interface UploadedReferences {
  images: string[]
  videos: Array<{ path: string; includeAudio: boolean }>
  audios: string[]
}

async function uploadReferences(refs: ReferenceFile[]): Promise<UploadedReferences> {
  const out: UploadedReferences = { images: [], videos: [], audios: [] }
  for (const ref of refs) {
    const uploaded = await uploadReference(ref)
    if (ref.kind === 'image') out.images.push(uploaded.name)
    else if (ref.kind === 'video') out.videos.push({ path: uploaded.name, includeAudio: uploaded.hasAudio !== false })
    else out.audios.push(uploaded.name)
  }
  return out
}

function normalizeAssets(
  assets: Array<string | { id: string; strength?: number }> | undefined,
): Array<{ id: string; strength: number }> {
  return (assets ?? []).map((a) => {
    if (typeof a === 'string') return { id: a, strength: 1 }
    return { id: a.id, strength: a.strength ?? 1 }
  })
}

const assetsSchema = z
  .array(z.union([
    z.string().min(1),
    z.object({ id: z.string().min(1), strength: z.number().min(0).max(1).optional() }),
  ]))
  .max(8)
  .optional()
  .describe('Ассеты (RefMod) из studio_list_assets: id или {id, strength 0..1}. Только для mode="reference"')

const commonGenerationShape = {
  prompt: z.string().min(1).describe('Текст задания / описание сцены'),
  mode: z.enum(['text', 'reference', 'first_last_frame']).default('text')
    .describe('text — только промпт; reference — референсы и/или ассеты; first_last_frame — первый (и опционально последний) кадр'),
  references: z.array(z.string().min(1)).max(15).optional()
    .describe('Только для reference: item_id из studio_list_gallery или абсолютный путь к файлу (картинка/видео/аудио)'),
  assets: assetsSchema,
  aspect: z.enum(ASPECTS).optional().describe('Формат кадра. По умолчанию 16:9; для first_last_frame берётся из первого кадра'),
  resolution: z.enum(RESOLUTIONS).default('720p').describe('Пресет разрешения'),
  seed: z.number().int().min(-1).max(2147483647).optional().describe('Сид; -1 или не задан — случайный'),
}

const videoPresetsSchema = presetSchema(VIDEO_PRESET_CATEGORIES)
const imagePresetsSchema = presetSchema(IMAGE_PRESET_CATEGORIES)

const generateVideoSchema = z.object({
  ...commonGenerationShape,
  first_frame: z.string().min(1).optional().describe('Для first_last_frame: item_id или абсолютный путь к картинке'),
  last_frame: z.string().min(1).optional().describe('Для first_last_frame: необязательный последний кадр'),
  duration: z.number().min(1).max(30).default(5).describe('Длительность, секунд (1–30)'),
  quality: z.enum(['draft', 'full']).default('full').describe('draft — один быстрый проход; full — двухпроходный финал'),
  presets: videoPresetsSchema,
})

const generateImageSchema = z.object({
  ...commonGenerationShape,
  mode: z.enum(['text', 'reference']).default('text')
    .describe('text — только промпт; reference — картинки-референсы и/или ассеты'),
  presets: imagePresetsSchema,
})

async function getStatusSnapshot(): Promise<CallToolResult> {
  const [setupR, healthR, activeR, statsR] = await Promise.all([
    settled(studioGet<{ ok?: boolean; status?: null | { state?: string; step?: number; total?: number; title?: string; hint?: string } }>('/api/setup-status', undefined, 10_000)),
    settled(studioGet<{ ok?: boolean; error?: string }>('/api/comfy/health', undefined, 20_000)),
    settled(studioGet<{ ok?: boolean; active?: boolean; prompts?: string[] }>('/api/comfy/active', undefined, 20_000)),
    settled(studioGet<{ cpu?: { percent?: number }; ram?: Payload; gpu?: Payload }>('/api/comfy/system-stats', undefined, 15_000)),
  ])

  const warnings: string[] = []
  const healthOk = healthR.ok && healthR.value.ok === true
  if (!healthR.ok) warnings.push(`ComfyUI: ${healthR.error}`)
  else if (!healthR.value.ok) warnings.push(`ComfyUI: ${healthR.value.error || 'недоступен'}`)
  if (!setupR.ok) warnings.push(`Статус установки: ${setupR.error}`)
  if (!activeR.ok) warnings.push(`Очередь ComfyUI: ${activeR.error}`)
  if (!statsR.ok) warnings.push(`Системная статистика: ${statsR.error}`)

  const prompts = activeR.ok && Array.isArray(activeR.value.prompts) ? activeR.value.prompts : []
  const setup = setupR.ok && setupR.value.status
    ? {
        state: setupR.value.status.state ?? null,
        step: setupR.value.status.step ?? null,
        total: setupR.value.status.total ?? null,
        title: setupR.value.status.title ?? null,
        hint: setupR.value.status.hint ?? null,
      }
    : null

  const stats = statsR.ok
    ? {
        cpu_percent: statsR.value.cpu?.percent ?? null,
        ram: statsR.value.ram ?? null,
        gpu: statsR.value.gpu ?? null,
      }
    : null

  return jsonResult({
    ok: healthOk,
    version: getStudioVersion(),
    comfyui: {
      reachable: healthOk,
      error: healthOk ? null : (!healthR.ok ? healthR.error : (healthR.value.error || 'недоступен')),
    },
    setup,
    active_jobs: {
      count: prompts.length,
      job_ids: prompts,
      queue_available: activeR.ok && activeR.value.ok === true,
    },
    system: stats,
    warnings,
  })
}

async function getOptionsSnapshot(kind: 'all' | 'video' | 'image' | undefined): Promise<CallToolResult> {
  const which = kind ?? 'all'
  const [modelsR, lorasR] = await Promise.all([
    settled(studioGet<{ models?: unknown; default?: unknown; current?: unknown }>('/api/comfy/diffusion-models', undefined, 15_000)),
    settled(studioGet<{ loras?: unknown }>('/api/loras', undefined, 15_000)),
  ])

  const presetCats = which === 'image' ? IMAGE_PRESET_CATEGORIES : VIDEO_PRESET_CATEGORIES
  const presets: Record<string, Array<{ id: string; label: string }>> = {}
  for (const category of presetCats) {
    presets[category] = PROMPT_PRESETS[category].map((p) => ({ id: p.id, label: p.label }))
  }

  const video = {
    modes: [
      { value: 'text', description: 'только промпт' },
      { value: 'reference', description: 'референсы (до 9 картинок, 3 видео, 3 аудио) и/или ассеты' },
      { value: 'first_last_frame', description: 'первый и необязательный последний кадр' },
    ],
    durations_seconds: { min: 1, max: 30, default: TOOL_DEFAULTS.duration_seconds },
    quality: ['draft', 'full'],
    aspect_default: TOOL_DEFAULTS.aspect,
    resolution_default: TOOL_DEFAULTS.resolution,
  }
  const image = {
    modes: [
      { value: 'text', description: 'только промпт' },
      { value: 'reference', description: 'картинки-референсы и/или ассеты' },
    ],
    aspect_default: TOOL_DEFAULTS.aspect,
    resolution_default: TOOL_DEFAULTS.resolution,
  }

  const data: Payload = {
    defaults: {
      video: {
        mode: 'text',
        aspect: TOOL_DEFAULTS.aspect,
        duration_seconds: TOOL_DEFAULTS.duration_seconds,
        resolution: TOOL_DEFAULTS.resolution,
        quality: TOOL_DEFAULTS.video_quality,
        seed: TOOL_DEFAULTS.seed,
      },
      image: {
        mode: 'text',
        aspect: TOOL_DEFAULTS.aspect,
        resolution: TOOL_DEFAULTS.resolution,
        seed: TOOL_DEFAULTS.seed,
      },
    },
    ...(which !== 'image' ? { video } : {}),
    ...(which !== 'video' ? { image } : {}),
    aspects: [...ASPECTS],
    resolutions: [...RESOLUTIONS],
    resolution_sizes: H3_RESOLUTION_PRESETS,
    reference_limits: { ...REF_LIMITS },
    asset_limits: { ...ASSET_LIMITS },
    presets,
    models: modelsR.ok
      ? {
          available: Array.isArray(modelsR.value.models) ? modelsR.value.models : [],
          default: modelsR.value.default ?? null,
          current: modelsR.value.current ?? null,
        }
      : { error: modelsR.error },
    loras: lorasR.ok && Array.isArray(lorasR.value.loras)
      ? (lorasR.value.loras as Array<Record<string, unknown>>).map((l) => ({
          name: l.name ?? null,
          enabled: l.enabled === true,
          strength: typeof l.strength === 'number' ? l.strength : null,
        }))
      : { error: lorasR.ok ? 'Список LoRA недоступен' : lorasR.error },
  }
  return jsonResult(data)
}

interface GalleryApiFile {
  filename: string
  subfolder?: string
  mtime?: number
  size?: number
  type?: string
  hasMeta?: boolean
  generationTime?: number | null
  pipeline?: string | null
  liked?: boolean
  width?: number | null
  height?: number | null
}

async function listGallerySnapshot(input: {
  kind: 'all' | 'video' | 'image'
  folder?: string
  query?: string
  favorite?: boolean
  limit: number
  cursor?: string
}): Promise<CallToolResult> {
  const res = await studioGet<{ files?: GalleryApiFile[]; folders?: string[] }>(
    '/api/comfy/files',
    { type: input.kind },
    30_000,
  )
  let files = Array.isArray(res.files) ? res.files : []
  if (input.folder !== undefined) {
    const folder = input.folder.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    files = files.filter((f) => String(f.subfolder || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') === folder)
  }
  if (input.query) {
    const q = input.query.toLocaleLowerCase('ru-RU')
    files = files.filter((f) => `${f.filename} ${f.subfolder || ''}`.toLocaleLowerCase('ru-RU').includes(q))
  }
  if (input.favorite !== undefined) {
    files = files.filter((f) => (f.liked === true) === input.favorite)
  }

  let offset = 0
  if (input.cursor !== undefined) {
    if (!/^\d+$/.test(input.cursor)) throw new Error('Некорректный cursor: используйте next_cursor из предыдущего ответа')
    offset = Number.parseInt(input.cursor, 10)
  }
  const total = files.length
  const page = files.slice(offset, offset + input.limit)
  const next = offset + page.length < total ? String(offset + page.length) : null
  const items = page.map((f) => ({
    item_id: makeGalleryItemId(f.subfolder || '', f.filename),
    kind: f.type === 'video' ? 'video' : f.type === 'image' ? 'image' : 'file',
    filename: f.filename,
    folder: f.subfolder || '',
    size_bytes: typeof f.size === 'number' ? f.size : null,
    modified_at: typeof f.mtime === 'number' ? new Date(f.mtime * 1000).toISOString() : null,
    liked: f.liked === true,
    has_metadata: f.hasMeta === true,
    width: f.width ?? null,
    height: f.height ?? null,
    pipeline: f.pipeline ?? null,
    generation_time_seconds: typeof f.generationTime === 'number' ? f.generationTime : null,
  }))

  return jsonResult({
    items,
    total_matched: total,
    returned: items.length,
    next_cursor: next,
    folders: Array.isArray(res.folders) ? res.folders : [],
  })
}

async function getGalleryItemSnapshot(itemId: string): Promise<CallToolResult> {
  const info = resolveGalleryFile(itemId)
  let metadata: unknown = null
  let metadataError: string | null = null
  try {
    metadata = await studioGet(`/api/comfy/meta`, { path: info.itemId }, 15_000)
  } catch (err) {
    metadataError = errorText(err)
  }

  const data: Payload = {
    item_id: info.itemId,
    filename: info.filename,
    folder: info.subfolder,
    kind: info.kind ?? 'file',
    size_bytes: info.size,
    modified_at: new Date(info.mtimeMs).toISOString(),
    local_path: info.absPath,
    metadata_available: metadataError === null && metadata !== null,
    metadata,
    metadata_error: metadataError,
  }
  if (metadata && typeof metadata === 'object' && (metadata as { liked?: unknown }).liked === true) {
    data.liked = true
  }

  const images: ToolImage[] = []
  if (info.kind === 'image' || info.kind === 'video') {
    const params = new URLSearchParams({
      filename: info.filename,
      subfolder: info.subfolder,
      type: 'output',
      width: '640',
    })
    const previewPath = `/api/comfy/file?${params.toString()}`
    data.preview_url = `${getStudioBaseUrl()}${previewPath}`
    const preview = await fetchStudioBinary(previewPath)
    if (preview) {
      images.push({ data: Buffer.from(preview.bytes).toString('base64'), mimeType: preview.type })
    }
  }

  return jsonResult(data, images)
}

interface AssetApiRecord {
  id?: unknown
  title?: unknown
  kind?: unknown
  folder?: unknown
  description?: unknown
  tokens?: unknown
  members?: unknown
  copies?: unknown
  size?: unknown
  mtime?: unknown
  building?: unknown
  ok?: unknown
  preview?: unknown
}

async function listAssetsSnapshot(input: { folder?: string; query?: string }): Promise<CallToolResult> {
  const res = await studioGet<{
    assets?: AssetApiRecord[]
    folders?: unknown[]
    nodesAvailable?: boolean
    kinds?: unknown[]
  }>('/api/refmods', undefined, 30_000)
  let assets = Array.isArray(res.assets) ? res.assets : []
  if (input.folder !== undefined) {
    const folder = input.folder.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    assets = assets.filter((a) => String(a.folder || '') === folder)
  }
  if (input.query) {
    const q = input.query.toLocaleLowerCase('ru-RU')
    assets = assets.filter((a) => `${a.title || ''} ${a.description || ''} ${a.id || ''}`.toLocaleLowerCase('ru-RU').includes(q))
  }
  const items = assets.map((a) => ({
    id: typeof a.id === 'string' ? a.id : '',
    title: typeof a.title === 'string' ? a.title : '',
    kind: typeof a.kind === 'string' ? a.kind : null,
    folder: typeof a.folder === 'string' ? a.folder : '',
    description: typeof a.description === 'string' ? a.description : '',
    tokens: typeof a.tokens === 'number' ? a.tokens : null,
    members: typeof a.members === 'number' ? a.members : null,
    copies: typeof a.copies === 'number' ? a.copies : null,
    size_bytes: typeof a.size === 'number' ? a.size : null,
    // /api/refmods отдаёт mtime в миллисекундах (st.mtimeMs), не в секундах.
    modified_at: isoFromMs(typeof a.mtime === 'number' && a.mtime > 0 ? a.mtime : null),
    building: a.building === true,
    ok: a.ok === true,
    has_preview: typeof a.preview === 'string' && a.preview.length > 0,
    preview_file: typeof a.preview === 'string' ? a.preview : '',
  }))

  return jsonResult({
    items,
    total_matched: items.length,
    folders: Array.isArray(res.folders) ? res.folders : [],
    kinds: Array.isArray(res.kinds) ? res.kinds : ['person', 'location', 'object'],
    nodes_available: res.nodesAvailable === true,
  })
}

interface RawJobStatus {
  status?: string
  detail?: string
  outputs?: Array<{ filename?: string; subfolder?: string; type?: string }>
}

interface RawJobProgress {
  progress?: null | { percent?: number; done?: boolean }
  stage?: number | null
  totalStages?: number | null
  step?: number | null
  total?: number | null
  title?: string | null
}

async function buildJobSnapshot(jobId: string): Promise<{ data: Payload; terminal: boolean }> {
  const raw = await studioGet<RawJobStatus>('/api/comfy/status', { prompt_id: jobId }, 45_000)
  const status = typeof raw.status === 'string' ? raw.status : 'unknown'
  const terminal = status !== 'queued' && status !== 'running'

  let progress: RawJobProgress | null = null
  if (status === 'running' || status === 'queued') {
    try {
      progress = await studioGet<RawJobProgress>('/api/comfy/progress', { prompt_id: jobId }, 10_000)
    } catch {
      progress = null
    }
  }

  const outputs = (Array.isArray(raw.outputs) ? raw.outputs : [])
    .filter((o) => o && typeof o.filename === 'string' && o.filename.length > 0)
    .map((o) => ({
      item_id: makeGalleryItemId(o.subfolder || '', o.filename as string),
      filename: o.filename,
      folder: o.subfolder || '',
      type: o.type || 'output',
      kind: (() => {
        const ext = (o.filename as string).toLowerCase()
        return /\.(mp4|webm|mov|avi|mkv|m4v)$/.test(ext) ? 'video' : /\.(png|jpe?g|webp|bmp|gif)$/.test(ext) ? 'image' : 'file'
      })(),
    }))
  const outputIds = outputs.filter((o) => o.type === 'output').map((o) => o.item_id)

  const data: Payload = {
    job_id: jobId,
    status,
    terminal,
    progress_percent: typeof progress?.progress?.percent === 'number' ? progress.progress.percent : null,
    stage: progress?.stage ?? null,
    stages_total: progress?.totalStages ?? null,
    step: progress?.step ?? null,
    steps_total: progress?.total ?? null,
    stage_title: progress?.title ?? null,
    output_item_ids: outputIds,
    outputs,
    detail: raw.detail ?? null,
  }
  if (status === 'error') data.error = raw.detail || 'Генерация завершилась с ошибкой'
  return { data, terminal }
}

function uploadRefsBody(uploaded: UploadedReferences): Payload {
  return {
    refImages: uploaded.images,
    ...(uploaded.videos.length ? { refVideos: uploaded.videos } : {}),
    ...(uploaded.audios.length ? { refAudios: uploaded.audios } : {}),
  }
}

async function generateVideo(input: z.infer<typeof generateVideoSchema>): Promise<CallToolResult> {
  const hasAssets = Array.isArray(input.assets) && input.assets.length > 0
  const hasRefs = Array.isArray(input.references) && input.references.length > 0

  if (input.mode === 'text') {
    if (hasRefs || hasAssets || input.first_frame || input.last_frame) {
      throw new Error('В mode="text" референсы, ассеты и кадры не используются. Выберите mode="reference" или "first_last_frame".')
    }
  } else if (input.mode === 'reference') {
    if (input.first_frame || input.last_frame) throw new Error('first_frame/last_frame используются только в mode="first_last_frame"')
    if (!hasRefs && !hasAssets) throw new Error('Для mode="reference" нужен хотя бы один элемент references или assets')
  } else {
    if (hasRefs || hasAssets) throw new Error('В mode="first_last_frame" используйте first_frame/last_frame, а не references/assets')
    if (!input.first_frame) throw new Error('Для mode="first_last_frame" нужен first_frame')
  }

  const resolvedRefs = input.mode === 'reference' && hasRefs ? resolveReferences(input.references ?? []) : []
  let uploaded: UploadedReferences = { images: [], videos: [], audios: [] }
  let firstFrame: string | undefined
  let lastFrame: string | undefined
  let firstDims: { width: number; height: number } | null = null
  let firstFrameWidth: number | undefined
  let firstFrameHeight: number | undefined
  let aspectLabel = ASPECT_RATIO_LABELS[input.aspect ?? '16:9'] ?? ASPECT_RATIO_LABELS['16:9']
  let targetDimensions = resolutionDims(input.resolution, input.aspect ?? '16:9')
  const warnings: string[] = []

  if (input.mode === 'reference') {
    uploaded = await uploadReferences(resolvedRefs)
  } else if (input.mode === 'first_last_frame' && input.first_frame) {
    const firstRef = resolveReference(input.first_frame)
    if (firstRef.kind !== 'image') throw new Error('first_frame должен быть картинкой')
    firstDims = await imageDimensions(firstRef.absPath)
    const upFirst = await uploadReference(firstRef)
    firstFrame = upFirst.name
    if (firstDims) {
      firstFrameWidth = firstDims.width
      firstFrameHeight = firstDims.height
      aspectLabel = aspectLabelFromFrame(firstDims.width, firstDims.height)
      const shortSide = Math.min(
        resolutionDims(input.resolution, '16:9').width,
        resolutionDims(input.resolution, '16:9').height,
      )
      const dims = flfNominalDimensions(shortSide, firstDims.width, firstDims.height)
      targetDimensions = { width: dims.w, height: dims.h }
    } else {
      warnings.push('Не удалось прочитать размеры first_frame — формат останется 16:9')
    }
    if (input.last_frame) {
      const lastRef = resolveReference(input.last_frame)
      if (lastRef.kind !== 'image') throw new Error('last_frame должен быть картинкой')
      lastFrame = (await uploadReference(lastRef)).name
    }
  }

  const presets = pickPresets(input.presets, VIDEO_PRESET_CATEGORIES)
  const refMods = normalizeAssets(input.assets)
  const body: Payload = {
    prompt: input.prompt,
    mode: input.mode === 'text' ? 't2v' : input.mode === 'reference' ? 'ref' : 'flf',
    pipeline: input.quality === 'draft' ? 'draft' : 'full',
    aspectRatio: aspectLabel,
    duration: input.duration,
    seed: input.seed ?? -1,
    targetDimensions,
    finalResolution: megapixels(targetDimensions.width, targetDimensions.height),
    ...uploadRefsBody(uploaded),
    ...(refMods.length ? { refMods } : {}),
    ...(firstFrame ? { firstFrame } : {}),
    ...(lastFrame ? { lastFrame } : {}),
    ...(firstFrameWidth && firstFrameHeight ? { firstFrameWidth, firstFrameHeight } : {}),
    ...(presets ? { promptPresets: presets } : {}),
  }

  const res = await studioPost<Record<string, unknown>>('/api/comfy/generate', body, 180_000)
  const jobId = typeof res.prompt_id === 'string' ? res.prompt_id : ''
  if (!jobId) throw new Error('Студия не вернула job_id (prompt_id) — задача не поставлена')
  recordMcpExternalJob({
    promptId: jobId,
    kind: 'video',
    title: input.prompt,
    previewAspect: targetDimensions.width / targetDimensions.height,
  })

  return jsonResult({
    job_id: jobId,
    kind: 'video',
    status: 'submitted',
    mode: input.mode,
    quality: input.quality,
    aspect: input.mode === 'first_last_frame' ? aspectLabel : (input.aspect ?? '16:9'),
    duration_seconds: input.duration,
    resolution: input.resolution,
    width: targetDimensions.width,
    height: targetDimensions.height,
    seed: input.seed ?? -1,
    applied_refmods: Array.isArray(res.applied_refmods) ? res.applied_refmods : [],
    refmods_skipped: res.refmods_skipped === true,
    warnings: [
      ...warnings,
      ...(res.refmods_skipped === true ? ['Ассеты не вошли в граф: ядро ComfyUI без поддержки RefMod'] : []),
    ],
    hint: 'Задача в очереди. Проверяйте studio_get_job с этим job_id.',
  })
}

async function generateImage(input: z.infer<typeof generateImageSchema>): Promise<CallToolResult> {
  const hasAssets = Array.isArray(input.assets) && input.assets.length > 0
  const hasRefs = Array.isArray(input.references) && input.references.length > 0

  if (input.mode === 'text') {
    if (hasRefs || hasAssets) throw new Error('В mode="text" референсы и ассеты не используются. Выберите mode="reference".')
  } else if (!hasRefs && !hasAssets) {
    throw new Error('Для mode="reference" нужен хотя бы один элемент references или assets')
  }

  const resolvedRefs = input.mode === 'reference' && hasRefs ? resolveReferences(input.references ?? []) : []
  const nonImages = resolvedRefs.filter((r) => r.kind !== 'image')
  if (nonImages.length) throw new Error('В studio_generate_image можно использовать только картинки-референсы и ассеты')
  const uploaded = resolvedRefs.length ? await uploadReferences(resolvedRefs) : { images: [], videos: [], audios: [] }

  const presets = pickPresets(input.presets, IMAGE_PRESET_CATEGORIES)
  const refMods = normalizeAssets(input.assets)
  const aspect = input.aspect ?? '16:9'
  const targetDimensions = resolutionDims(input.resolution, aspect)
  const body: Payload = {
    prompt: input.prompt,
    mode: input.mode === 'text' ? 't2v' : 'ref',
    photoMode: true,
    aspectRatio: ASPECT_RATIO_LABELS[aspect] ?? ASPECT_RATIO_LABELS['16:9'],
    seed: input.seed ?? -1,
    targetDimensions,
    finalResolution: megapixels(targetDimensions.width, targetDimensions.height),
    ...uploadRefsBody(uploaded),
    ...(refMods.length ? { refMods } : {}),
    ...(presets ? { promptPresets: presets } : {}),
  }

  const res = await studioPost<Record<string, unknown>>('/api/comfy/generate', body, 180_000)
  const jobId = typeof res.prompt_id === 'string' ? res.prompt_id : ''
  if (!jobId) throw new Error('Студия не вернула job_id (prompt_id) — задача не поставлена')
  recordMcpExternalJob({
    promptId: jobId,
    kind: 'image',
    title: input.prompt,
    previewAspect: targetDimensions.width / targetDimensions.height,
  })

  return jsonResult({
    job_id: jobId,
    kind: 'image',
    status: 'submitted',
    mode: input.mode,
    aspect,
    resolution: input.resolution,
    width: targetDimensions.width,
    height: targetDimensions.height,
    seed: input.seed ?? -1,
    applied_refmods: Array.isArray(res.applied_refmods) ? res.applied_refmods : [],
    refmods_skipped: res.refmods_skipped === true,
    warnings: res.refmods_skipped === true ? ['Ассеты не вошли в граф: ядро ComfyUI без поддержки RefMod'] : [],
    hint: 'Задача в очереди. Проверяйте studio_get_job с этим job_id.',
  })
}

async function createAsset(input: {
  title: string
  kind: 'person' | 'location' | 'object'
  description?: string
  sources: string[]
  folder?: string
  mode?: 'compressed' | 'full'
}): Promise<CallToolResult> {
  const resolved = input.sources.map(resolveReference)
  const images: string[] = []
  const videos: string[] = []
  let imageCount = 0
  let videoCount = 0
  for (const ref of resolved) {
    if (ref.kind === 'audio') throw new Error('Ассет собирается из картинок и видео; аудио не подходит')
    if (ref.kind === 'image') {
      imageCount += 1
      if (imageCount > ASSET_LIMITS.images) throw new Error(`Для ассета максимум ${ASSET_LIMITS.images} картинок`)
    } else {
      videoCount += 1
      if (videoCount > ASSET_LIMITS.videos) throw new Error(`Для ассета максимум ${ASSET_LIMITS.videos} видео`)
    }
  }

  for (const ref of resolved) {
    const up = await uploadReference(ref)
    if (ref.kind === 'image') images.push(up.name)
    else videos.push(up.name)
  }

  const body: Payload = {
    title: input.title,
    kind: input.kind,
    description: input.description ?? '',
    images,
    videos,
    ...(input.folder !== undefined ? { folder: input.folder } : {}),
    ...(input.mode ? { mode: input.mode } : {}),
  }
  const res = await studioPost<{ ok?: boolean; id?: string; promptId?: string }>('/api/refmods/create', body, 90_000)
  const jobId = typeof res.promptId === 'string' ? res.promptId : ''
  if (!res.ok || !res.id || !jobId) throw new Error('Студия не вернула id/promptId создаваемого ассета')
  recordMcpExternalJob({ promptId: jobId, kind: 'asset', title: input.title, assetId: res.id })

  return jsonResult({
    asset_id: res.id,
    job_id: jobId,
    status: 'submitted',
    title: input.title,
    kind: input.kind,
    images_count: images.length,
    videos_count: videos.length,
    hint: 'Ассет появится в studio_list_assets после завершения задачи. Проверяйте studio_get_job.',
  })
}

async function getJob(input: { job_id: string; wait_seconds?: number }): Promise<CallToolResult> {
  let snapshot = await buildJobSnapshot(input.job_id)
  const waitMs = Math.min(60, Math.max(0, input.wait_seconds ?? 0)) * 1000
  const deadline = Date.now() + waitMs
  while (!snapshot.terminal && Date.now() < deadline) {
    await delay(Math.min(1500, Math.max(100, deadline - Date.now())))
    snapshot = await buildJobSnapshot(input.job_id)
  }
  return jsonResult(snapshot.data)
}

export function registerStudioTools(server: McpServer): void {
  server.registerTool(
    'studio_status',
    {
      title: 'Состояние студии',
      description: 'Проверить готовность ComfyUI, очередь и активные задачи, загрузку GPU/RAM и состояние установки. Начните с этого инструмента.',
      inputSchema: z.object({}),
      annotations: READ_ANNOTATIONS,
    },
    async () => runTool(() => getStatusSnapshot()),
  )

  server.registerTool(
    'studio_get_options',
    {
      title: 'Доступные возможности и параметры',
      description: 'Вернуть допустимые режимы, форматы, разрешения, длительности, лимиты референсов, установленные модели/LoRA и встроенные пресеты — со значениями по умолчанию для инструментов генерации.',
      inputSchema: z.object({
        kind: z.enum(['all', 'video', 'image']).optional().describe('Какие параметры вернуть; по умолчанию все'),
      }),
      annotations: READ_ANNOTATIONS,
    },
    async (args) => runTool(() => getOptionsSnapshot(args.kind)),
  )

  server.registerTool(
    'studio_list_gallery',
    {
      title: 'Работы в галерее',
      description: 'Список готовых видео и изображений (новые сначала) с фильтрами по типу, папке, строке поиска и избранному. Возвращает item_id для references и studio_get_gallery_item.',
      inputSchema: z.object({
        kind: z.enum(['all', 'video', 'image']).default('all').describe('Тип работ'),
        folder: z.string().optional().describe('Точный путь папки через /; пустая строка — только корень; без параметра — все'),
        query: z.string().optional().describe('Подстрока имени файла или папки без учёта регистра'),
        favorite: z.boolean().optional().describe('true — только избранные, false — только без избранного'),
        limit: z.number().int().min(1).max(100).default(20),
        cursor: z.string().optional().describe('next_cursor из предыдущего ответа'),
      }),
      annotations: READ_ANNOTATIONS,
    },
    async (args) => runTool(() => listGallerySnapshot(args)),
  )

  server.registerTool(
    'studio_get_gallery_item',
    {
      title: 'Карточка работы',
      description: 'Полные сведения о работе из галереи: файл, путь, размер, метаданные (промпт, seed, настройки) и превью-картинка для визуального просмотра.',
      inputSchema: z.object({
        item_id: z.string().min(1).describe('item_id из studio_list_gallery или studio_get_job'),
      }),
      annotations: READ_ANNOTATIONS,
    },
    async (args) => runTool(() => getGalleryItemSnapshot(args.item_id)),
  )

  server.registerTool(
    'studio_list_assets',
    {
      title: 'Ассеты (RefMod)',
      description: 'Библиотека ассетов: id, название, тип, описание, папка, состав. id используется в параметре assets у генерации.',
      inputSchema: z.object({
        folder: z.string().optional().describe('Точный путь папки; без параметра — все'),
        query: z.string().optional().describe('Поиск по названию, описанию и id'),
      }),
      annotations: READ_ANNOTATIONS,
    },
    async (args) => runTool(() => listAssetsSnapshot(args)),
  )

  server.registerTool(
    'studio_generate_video',
    {
      title: 'Сгенерировать видео',
      description: 'Поставить видео-генерацию в очередь студии. Поддерживает текст, референсы и первый/последний кадр. Возвращает job_id мгновенно — прогресс и результат забирайте через studio_get_job.',
      inputSchema: generateVideoSchema,
      annotations: WRITE_ANNOTATIONS,
    },
    async (args) => runTool(() => generateVideo(args)),
  )

  server.registerTool(
    'studio_generate_image',
    {
      title: 'Сгенерировать изображение',
      description: 'Поставить генерацию одного PNG в очередь студии. Поддерживает текст, картинки-референсы и ассеты. Возвращает job_id — результат забирайте через studio_get_job.',
      inputSchema: generateImageSchema,
      annotations: WRITE_ANNOTATIONS,
    },
    async (args) => runTool(() => generateImage(args)),
  )

  server.registerTool(
    'studio_create_asset',
    {
      title: 'Создать ассет (RefMod)',
      description: 'Собрать ассет из картинок и/или видео (из галереи или файлов по абсолютному пути). Возвращает asset_id и job_id; готовый ассет появится в studio_list_assets.',
      inputSchema: z.object({
        title: z.string().min(1).max(80).describe('Название ассета'),
        kind: z.enum(['person', 'location', 'object']).default('object').describe('Тип: персонаж, локация или предмет'),
        description: z.string().max(500).optional().describe('Описание внешности/сцены/предмета'),
        sources: z.array(z.string().min(1)).min(1).max(24).describe('item_id галереи или абсолютный путь; картинки и видео'),
        folder: z.string().max(200).optional().describe('Папка библиотеки ассетов; пусто — корень'),
        mode: z.enum(['compressed', 'full']).optional().describe('compressed — быстрее, full — полное извлечение'),
      }),
      annotations: WRITE_ANNOTATIONS,
    },
    async (args) => runTool(() => createAsset(args)),
  )

  server.registerTool(
    'studio_get_job',
    {
      title: 'Статус задачи',
      description: 'Состояние задачи по job_id: queued/running/done/error/unknown, прогресс в процентах, этап, готовые item_id галереи и ошибка. Можно передать wait_seconds (0–60), чтобы подождать завершения.',
      inputSchema: z.object({
        job_id: z.string().min(1).describe('prompt_id из generate/create'),
        wait_seconds: z.number().int().min(0).max(60).optional().describe('Сколько ждать изменений, секунд (учитывайте таймаут MCP-клиента)'),
      }),
      annotations: READ_ANNOTATIONS,
    },
    async (args) => runTool(() => getJob(args)),
  )

  server.registerTool(
    'studio_cancel_job',
    {
      title: 'Отменить задачу',
      description: 'Попробовать отменить задачу по job_id (работающую или ожидающую в очереди). Готовые файлы не удаляются. После — проверьте studio_get_job.',
      inputSchema: z.object({
        job_id: z.string().min(1).describe('prompt_id задачи'),
      }),
      annotations: WRITE_ANNOTATIONS,
    },
    async (args) => runTool(async () => {
      const res = await studioPost<{ ok?: boolean }>('/api/comfy/cancel', { prompt_id: args.job_id }, 30_000)
      if (res.ok === false) throw new Error('ComfyUI не подтвердил отмену задачи')
      return jsonResult({
        ok: true,
        job_id: args.job_id,
        cancel_requested: true,
        hint: 'Отмена запрошена. Проверьте итог через studio_get_job; уже готовые файлы не затронуты.',
      })
    }),
  )
}
