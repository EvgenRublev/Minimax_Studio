/**
 * restoreFromMeta — восстанавливает параметры генерации из .meta.json
 * в useGenStore и переключает на вкладку «Генерация». Разрешение на
 * автоматические временные окна остаётся в настройках этой установки.
 *
 * (правка 1206) Для картинки из «Изображений» (сайдкар с photo: true) тем же
 * вызовом восстанавливается стор usePhotoStore и открывается своя вкладка:
 * набор параметров у пиксельного режима другой.
 *
 * Используется кнопкой «Повторить» на карточках галереи и в диалоге метаданных.
 */
import { toast } from '@/lib/toast'
import { useGenStore, type VideoRefItem } from './gen-store'
import { useRefineTarget, type AudioRefineDraft } from './refine-target-store'
import { AUDIO_DEFAULTS, AUDIO_SAMPLERS, AUDIO_REF_FILE } from './comfy/audio-refine'
// (правка 1206) «Повторить» для картинки — в стор вкладки «Изображения»
import { usePhotoStore, PHOTO_SIGMA_VARIANTS, type PhotoSettings } from './photo-store'
// (правка 1178) Возврат ассетов (RefMod) из сайдкара в выбор режимов.
import { normalizeMetaMods, useRefModSelection } from './refmod-selection-store'
import { FALLBACK_H3_PRESETS, collectResolutionValues } from '@/components/h3/video-shared'
import { MIN_FIRST_PASS_STEPS } from '@/lib/comfy/minimax-h3-template'
// (правка 1262) бэкенд латентного апскейлера из сайдкара → в стор настроек
import { clampSharpness, normalizeLatentUpscalerBackend } from '@/lib/comfy/latent-upscaler'
import { t } from '@/lib/i18n' // (правка 955) // (правка 890)

/** (правка 124) Все номиналы пресетов — чтобы «Повторить» вернул режим
 *  пресета, а не свободный MP (иначе итог снова не был бы точным). */
const PRESET_RESOLUTIONS = new Set<string>(collectResolutionValues(FALLBACK_H3_PRESETS))

/* ─── Meta JSON shape (sidecar written by use-video-gen) ─── */
interface MetaReference {
  type?: string
  path?: string
  role?: string
  image_intent?: string
  audio_intent?: string
  include_audio?: boolean
  /** (правка 493) Видео-реф: сжатие до 480p. */
  compress?: boolean
  /** (правка 1) Обрезка аудио-рефа, секунды (trim_end null/0 = до конца). */
  trim_start?: number
  trim_end?: number | null
}

interface MetaJson {
  refine_mode?: string
  source_video?: { filename: string; subfolder?: string; type: 'input' | 'output' }
  audio_mode?: string
  audio_denoise?: number
  audio_cache_requested?: boolean
  sampler?: string
  steps?: number
  prompt?: string
  seed?: number
  /** (правка 146) Режим генерации: 'ref' | 't2v' | 'flf'. */
  generation_mode?: string
  /** ref + аудио-гайд; keep_original_audio — серверная замена дорожки. */
  audio_guide?: boolean
  keep_original_audio?: boolean
  /** (правка 146) FL2VA: имя файла первого кадра в ComfyUI input/. */
  first_frame?: string | null
  /** (правка 146) FL2VA: имя файла последнего кадра в ComfyUI input/. */
  last_frame?: string | null
  /** (правка 157) FL2VA: ширина первого кадра (px) — для «Повторить». */
  first_frame_width?: number | null
  /** (правка 157) FL2VA: высота первого кадра (px) — для «Повторить». */
  first_frame_height?: number | null
  /** (правка 158) FL2VA: итоговый номинал WxH — «Повторить» восстанавливает точные размеры. */
  flf_resolution?: string | null
  model_type?: string
  resolution?: string
  aspect_ratio?: string
  final_resolution_mp?: number
  low_res_mp?: number
  video_length?: number
  duration_seconds?: number
  fps?: number
  pass1_steps?: number
  /** Всего шагов в расписании pass 1 (для «6 из 6»; старые сайдкары без поля). */
  pass1_total_steps?: number
  pass2_steps?: number
  /** (правка 722) Пайплайн генерации: 'draft' (один проход) | 'full'. */
  pipeline?: string
  /** (правка 722) Шаги единственного прохода в режиме «Драфт». */
  draft_steps?: number
  sigma_variant?: string
  pass2_sampler?: string
  pass1_sampler?: string
  pass1_scheduler?: string
  minimax_h3_reference_detail?: string
  sparse_attention?: boolean // (правка 168)
  sparse_tau?: number // (правка 466)
  sparse_start_percent?: number // (правка 466)
  sparse_end_percent?: number // (правка 466)
  sparse_min_tokens?: number // (правка 466)
  sparse_extra_tokens?: number // (правка 466)
  veda_attention?: boolean // (правка 301)
  veda_generated_sparsity?: string // (правка 405)
  veda_reference_sparsity?: string // (правка 405)
  veda_full_attention_layers?: string // (правка 405)
  veda_full_attention_steps?: string // (правка 405)
  veda_verbose?: boolean // (правка 405)
  low_vram_attention?: boolean
  chunk_feed_forward?: boolean
  latent_upscaler_3d?: boolean // (правка 806)
  /** (правка 1262) чем апскейлили латент ('3d'|'2d') и резкость 2D 1–6. */
  latent_upscaler_backend?: string
  latent_upscaler_sharpness?: number
  chunk_ff_chunks?: number
  chunk_ff_threshold?: number
  /** (правка 1095) размеры кусков attention-цепочки: head_chunks и token_chunk
   *  (0 = авторазмер по VRAM). */
  low_vram_head_chunks?: number
  bounded_token_chunk?: number
  /** (правка 829) «Зациклено»: режим, клипы контекста и число видов. */
  loop?: boolean
  /** (правка 829) Длина самого цикла в кадрах (17k) — в mp4, а video_length
   *  хранит длину запроса (17k+5), по ней «Повторить» воспроизводит генерацию. */
  loop_frames?: number
  loop_pad_clips?: number
  loop_views?: number
  references?: MetaReference[]
  minimax_h3_references?: MetaReference[]
  /**
   * (правка 1178) Ассеты (RefMod), реально подмешанные в прогон:
   * `[{ id, strength, copies }]`. Пишет и генерация, и рефайн.
   */
  applied_refmods?: unknown
  /** (правка 1206) цена ассетов в токенах и факт, что их сняло ядро без пака. */
  applied_refmods_tokens?: number
  refmods_skipped?: boolean
  /**
   * (правка 1206) Пиксельный прогон вкладки «Изображения» (правка 1181): тот же
   * сайдкар, но «Повторить» обязан вернуть параметры в свою вкладку и свой стор.
   * Тип с `string`: поле писали разные версии, и старый сайдкар с 'true'
   * не должен теряться.
   */
  photo?: boolean | string
  /** (правка 1161) сила refiner-LoRA, если она реально легла в граф. */
  refiner_detail?: number
  job_id?: string
  created_at?: number
  generation_time?: number
  params?: Record<string, unknown>
}

function basename(p: string): string {
  return p.split(/[\\/]/).pop() || p
}

let refIdCounter = 0
function genId(): string {
  return `restore-${Date.now()}-${++refIdCounter}`
}

/**
 * (правка 1206) Жив ли файл в ComfyUI input/ — HEAD на /api/comfy/file.
 * Отбрасываем только точный 404: 502 (ComfyUI не отвечает) или сетевая ошибка
 * не значит, что файла нет на диске, молча потерять референс хуже.
 */
async function inputFileExists(filename: string): Promise<boolean> {
  return mediaFileExists(`/api/comfy/file?type=input&filename=${encodeURIComponent(filename)}`)
}

async function mediaFileExists(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, {
      method: 'HEAD',
      signal: AbortSignal.timeout(5000),
    })
    return res.status !== 404
  } catch {
    return true
  }
}

async function restoreAudioFromMeta(params: MetaJson): Promise<boolean> {
  const src = params.source_video
  if (!src?.filename || !['input', 'output'].includes(src.type)) throw new Error(t('Выберите исходное видео.'))
  const { filename, type } = src
  const subfolder = type === 'output' ? src.subfolder || '' : ''
  const url = `/api/comfy/file?${new URLSearchParams({ type, filename, subfolder })}`
  if (!await mediaFileExists(url)) throw new Error(t('Файл не найден: {{p1}}', { p1: filename }))
  // Не смещаем номера <Audio N>, если один из исходных референсов исчез.
  const refs: AudioRefineDraft['refs'] = []
  for (const ref of params.references ?? []) {
    if (ref.type !== 'audio') continue
    if (!ref.path || !AUDIO_REF_FILE.test(ref.path) || refs.length >= 3) throw new Error(t('Выберите до трёх доступных аудиофайлов.'))
    if (!await inputFileExists(ref.path)) throw new Error(t('Файл не найден: {{p1}}', { p1: ref.path }))
    refs.push({ path: ref.path, name: ref.path })
  }
  const denoise = params.audio_denoise ?? AUDIO_DEFAULTS.denoise
  const steps = params.steps ?? AUDIO_DEFAULTS.steps
  const store = useRefineTarget.getState()
  store.clear()
  store.setSource({ filename, subfolder, url, ...(type === 'input' && { inputSource: filename }) })
  store.patchAudio({
    mode: params.audio_mode === 'voice-over' ? 'voice-over' : 'fix',
    sampler: AUDIO_SAMPLERS.find(s => s === params.sampler) ?? AUDIO_DEFAULTS.sampler,
    denoise: denoise >= 0.1 && denoise <= 0.95 ? denoise : AUDIO_DEFAULTS.denoise,
    steps: Number.isInteger(steps) && steps >= 2 && steps <= 30 ? steps : AUDIO_DEFAULTS.steps,
    cache: params.audio_cache_requested === true, prompt: typeof params.prompt === 'string' ? params.prompt : '', refs,
  })
  store.setPanel('audio')
  window.dispatchEvent(new CustomEvent('h3:goto-refine'))
  toast.success(t('Параметры звука восстановлены'))
  return true
}

/** Map meta references → store VideoRefItem[]. */
function mapRefs(metaRefs: MetaReference[]): VideoRefItem[] {
  return metaRefs
    .filter((r) => r.path)
    .map((r) => {
      const kind = (r.type || 'image').toLowerCase() as 'image' | 'video' | 'audio'
      const role = r.role || r.image_intent || ''
      return {
        id: genId(),
        kind,
        path: r.path!,
        name: basename(r.path!),
        previewUrl: '', // will be loaded from server
        role,
        imageIntent: (r.image_intent || r.role || 'identity') as VideoRefItem['imageIntent'],
        includeAudio: r.include_audio !== false,
        compress: r.compress === true, // (правка 493)
        // (правка 1) Восстановление обрезки аудио-рефа из меты.
        trimStart: typeof r.trim_start === 'number' ? r.trim_start : undefined,
        trimEnd: typeof r.trim_end === 'number' ? r.trim_end : (r.trim_end ?? undefined),
      }
    })
}

/**
 * Fetch the .meta.json for a generated video and restore all parameters
 * into the generation store. Then switch to the Generate tab.
 *
 * @param filePath  Relative path: `subfolder/filename`
 */
/**
 * (правка 1206) «Повторить» для картинки из вкладки «Изображения».
 *
 * Сайдкар у картинки пишет тот же тракт, что и у видео (photo: true), но
 * набор настроек у режима «Изображений» свой: нет длины, цикла и аудио, зато
 * есть своя канва первого прохода и свой потолок шагов. Поэтому восстановление
 * идёт в стор «Изображений» и переключает на свою вкладку — в форме
 * «Генерации» картинка воспроизвелась бы видео.
 */
async function restorePhotoFromMeta(params: MetaJson): Promise<boolean> {
  const photo = usePhotoStore.getState()
  const patch: Partial<PhotoSettings> = {}

  if (typeof params.prompt === 'string' && params.prompt) patch.prompt = params.prompt
  if (typeof params.seed === 'number' && params.seed >= 0) patch.seed = params.seed
  // Режим цепочки: картинка бывает «Референсы» или «Текст» (правка 1181).
  patch.mode = params.generation_mode === 't2v' ? 't2v' : 'ref'

  // Те же границы, что у сеттеров стора: сайдкар мог быть написан старой
  // версией, а патч проходит мимо валидации сеттеров.
  const clamp = (v: unknown, def: number, min: number, max: number) => {
    const n = Number(v)
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : def
  }
  if (typeof params.pass1_steps === 'number') patch.firstSteps = clamp(params.pass1_steps, 6, 4, 30)
  if (typeof params.sigma_variant === 'string'
    && (PHOTO_SIGMA_VARIANTS as readonly string[]).includes(params.sigma_variant)) {
    patch.sigmaVariant = params.sigma_variant
  }
  if (typeof params.low_res_mp === 'number') patch.lowResMP = clamp(params.low_res_mp, 0.2, 0.1, 2)
  // (правка 1161) поля нет — значит refiner-LoRA в граф не легла.
  patch.refinerDetail = clamp(params.refiner_detail, 0, 0, 2)

  // Разрешение — та же логика, что у видео (правка 124): известный номинал
  // возвращаем пресетом (повтор даёт ТОЧНЫЕ размеры), иначе — свободные MP.
  const metaRes = typeof params.resolution === 'string' ? params.resolution.trim() : ''
  if (metaRes && PRESET_RESOLUTIONS.has(metaRes)) {
    patch.resolution = metaRes
    patch.freeResolution = false
    patch.finalResolution = 0
  } else if (typeof params.final_resolution_mp === 'number' && params.final_resolution_mp > 0) {
    patch.finalResolution = params.final_resolution_mp
    patch.freeResolution = true
  }

  // Референсы: у картинки внешность держится на них, поэтому проверяем, что
  // файл жив в input/ (папку чистят мимо программы) — иначе прогон упадёт на
  // FileNotFoundError посреди очереди.
  const allRefs: MetaReference[] = Array.isArray(params.references)
    ? params.references
    : Array.isArray(params.minimax_h3_references)
      ? params.minimax_h3_references
      : []
  const imgRefs = allRefs.filter((r) => r?.path && (r.type || 'image') === 'image')
  const exists = await Promise.all(imgRefs.map((r) => inputFileExists(r.path!)))
  const present = imgRefs.filter((_, i) => exists[i])
  const missing = imgRefs.length - present.length

  // Полный список заменяем: «Повторить» обязан дать ровно ту композицию,
  // которая была у оригинала, а не домешивать к ней текущие картинки.
  photo.clearRefs()
  for (const r of present) {
    const name = basename(r.path!)
    photo.addRef({ id: genId(), name, path: name })
  }

  // (правка 1206) ассеты (RefMod), которые реально держали внешность оригинала.
  const mods = normalizeMetaMods(params.applied_refmods)
  useRefModSelection.getState().applyInherited('photo', mods)

  photo.patch(patch)

  window.dispatchEvent(new CustomEvent('h3:goto-photo'))

  if (missing > 0) {
    toast.warning(t("{{p1}} реф. не найдены в ComfyUI", { p1: missing }), {
      description: t("Файлы были удалены из input/. Остальные параметры восстановлены."),
    })
  }
  const bits: string[] = ['Промпт', 'seed', `режим «${patch.mode === 't2v' ? 'Текст' : 'Референсы'}»`]
  if (present.length > 0) bits.push(`${present.length} реф.`)
  if (mods.length > 0) bits.push(`${mods.length} ассет(а)`)
  toast.success(t("Параметры картинки восстановлены"), {
    description: t("{{p1}} загружены во вкладку «Изображения».", { p1: bits.join(', ') }),
  })
  return true
}

export async function restoreFromMeta(filePath: string): Promise<boolean> {
  try {
    const res = await fetch(`/api/comfy/meta?path=${encodeURIComponent(filePath)}`)
    if (!res.ok) {
      const ct = res.headers.get('content-type') || ''
      if (ct.includes('json')) {
        const d = await res.json().catch(() => ({}))
        throw new Error(d.error || `HTTP ${res.status}`)
      }
      throw new Error(`HTTP ${res.status}`)
    }

    const meta: MetaJson = await res.json()

    // Meta may nest params under `params` (old schema)
    const params = (meta.params && typeof meta.params === 'object' && !Array.isArray(meta.params))
      ? { ...meta, ...(meta.params as object) }
      : meta

    if (params.refine_mode === 'audio') return await restoreAudioFromMeta(params)

    // (правка 1206) Картинка из «Изображений»: сайдкар тот же самый, но у неё
    // свой набор параметров и свой стор. Проверка стоит ДО видео-ветки, иначе
    // «Повторить» молча восстановил бы пиксельный прогон в форме «Генерации»
    // (у photo-джоба generation_mode = ref/t2v, отличий по нему не видно).
    // Строковое 'true' тоже принимается: поле писали разные версии писателя.
    if (params.photo === true || params.photo === 'true') {
      return await restorePhotoFromMeta(params as MetaJson)
    }

    const store = useGenStore.getState()

    // ── Build the patch ──
    const patch: Record<string, unknown> = {}

    // Prompt
    if (typeof params.prompt === 'string' && params.prompt) {
      patch.prompt = params.prompt
    }

    // Seed
    if (typeof params.seed === 'number' && params.seed >= 0) {
      patch.seed = params.seed
    }

    // Model type
    if (typeof params.model_type === 'string' && params.model_type) {
      patch.modelType = params.model_type
    }

    // Video length (frames)
    if (typeof params.video_length === 'number' && params.video_length > 0) {
      patch.videoLength = params.video_length
    }

    // Reference detail
    if (typeof params.minimax_h3_reference_detail === 'string') {
      const detail = params.minimax_h3_reference_detail
      if (detail === 'match' || detail === 'max') {
        patch.referenceDetail = detail
      }
    }

    // Pass 1 steps
    if (typeof params.pass1_steps === 'number') {
      // (правки 890, 892) повтор старых роликов с 2–3 шагами: поднимаем до пола.
      patch.firstSamplerSteps = Math.max(MIN_FIRST_PASS_STEPS, params.pass1_steps)
    }
    if (typeof params.pass1_total_steps === 'number') {
      patch.firstSamplerTotalSteps = Math.max(MIN_FIRST_PASS_STEPS, params.pass1_total_steps)
    }

    // (правка 722) Пайплайн «Драфт»/«Полное» — из сайдкара. Раньше он туда
    // записывался, но НЕ восстанавливался: «Повторить» драфтового ролика
    // открывал форму в режиме «Полное» (два прохода вместо одного) — то
    // есть повтор был совсем другой генерацией.
    if (params.pipeline === 'draft' || params.pipeline === 'full') {
      patch.pipeline = params.pipeline
    }

    // (правка 722) Шаги ЕДИНСТВЕННОГО прохода драфта. Сайдкар их хранил,
    // но форма их не подхватывала — драфт повторялся с дефолтными 4 шагами
    // вместо использованных.
    if (typeof params.draft_steps === 'number' && params.draft_steps > 0) {
      // (правка 890) тот же пол — сайдкары драфта эпохи «4 шагов».
      patch.draftSteps = Math.max(MIN_FIRST_PASS_STEPS, params.draft_steps)
    }

    // Sigma variant (pass 2 steps)
    if (typeof params.sigma_variant === 'string' && params.sigma_variant) {
      patch.sigmaVariant = params.sigma_variant
    }

    // Samplers
    if (typeof params.pass2_sampler === 'string' && params.pass2_sampler) {
      patch.pass2Sampler = params.pass2_sampler
    }
    if (typeof params.pass1_sampler === 'string' && params.pass1_sampler) {
      patch.pass1Sampler = params.pass1_sampler
    }
    if (typeof params.pass1_scheduler === 'string' && params.pass1_scheduler) {
      patch.pass1Scheduler = params.pass1_scheduler
    }

    // VRAM / chunking
    if (typeof params.sparse_attention === 'boolean') {
      patch.sparseAttention = params.sparse_attention // (правка 168)
    }
    // (правка 466) настройки Sol-Attn — «Повторить» восстанавливает параметры ноды
    if (typeof params.sparse_tau === 'number') patch.sparseTau = params.sparse_tau
    if (typeof params.sparse_start_percent === 'number') patch.sparseStartPercent = params.sparse_start_percent
    if (typeof params.sparse_end_percent === 'number') patch.sparseEndPercent = params.sparse_end_percent
    if (typeof params.sparse_min_tokens === 'number') patch.sparseMinTokens = params.sparse_min_tokens
    if (typeof params.sparse_extra_tokens === 'number') patch.sparseExtraTokens = params.sparse_extra_tokens
    if (typeof params.veda_attention === 'boolean') {
      patch.vedaAttention = params.veda_attention // (правка 301)
    }
    // (правка 405) veda-настройки — «Повторить» восстанавливает параметры ноды
    if (typeof params.veda_generated_sparsity === 'string') {
      patch.vedaGeneratedSparsity = params.veda_generated_sparsity
    }
    if (typeof params.veda_reference_sparsity === 'string') {
      patch.vedaReferenceSparsity = params.veda_reference_sparsity
    }
    if (typeof params.veda_full_attention_layers === 'string') {
      patch.vedaFullAttentionLayers = params.veda_full_attention_layers
    }
    if (typeof params.veda_full_attention_steps === 'string') {
      patch.vedaFullAttentionSteps = params.veda_full_attention_steps
    }
    if (typeof params.veda_verbose === 'boolean') {
      patch.vedaVerbose = params.veda_verbose
    }
    if (typeof params.low_vram_attention === 'boolean') {
      patch.lowVramAttention = params.low_vram_attention
    }
    if (typeof params.chunk_feed_forward === 'boolean') {
      patch.chunkFeedForward = params.chunk_feed_forward
    }
    if (typeof params.latent_upscaler_3d === 'boolean') {
      patch.latentUpscaler3D = params.latent_upscaler_3d // (правка 806)
    }
    /* (правка 1262) бэкенд апскейлера и резкость: повтор обязан собрать тот же
       тракт, что и оригинал. Старые сайдкары полей не имеют — там остаётся
       текущий выбор пользователя (дефолт студии — 3D, как и в тех работах). */
    if (params.latent_upscaler_backend === '2d' || params.latent_upscaler_backend === '3d') {
      patch.latentUpscalerBackend = normalizeLatentUpscalerBackend(params.latent_upscaler_backend)
    }
    if (typeof params.latent_upscaler_sharpness === 'number') {
      patch.latentUpscalerSharpness = clampSharpness(params.latent_upscaler_sharpness)
    }
    if (typeof params.chunk_ff_chunks === 'number') {
      patch.chunkFFChunks = params.chunk_ff_chunks
    }
    if (typeof params.chunk_ff_threshold === 'number') {
      patch.chunkFFThreshold = params.chunk_ff_threshold
    }
    // (правка 1095) размеры кусков: head_chunks и token_chunk (0 = авторазмер)
    if (typeof params.low_vram_head_chunks === 'number') {
      patch.lowVramHeadChunks = params.low_vram_head_chunks >= 1
        ? Math.min(56, Math.round(params.low_vram_head_chunks))
        : 0
    }
    if (typeof params.bounded_token_chunk === 'number') {
      patch.boundedTokenChunk =
        params.bounded_token_chunk >= 512 ? Math.min(32768, Math.round(params.bounded_token_chunk)) : 0
    }
    // (правка 1444) «Повторить» сохраняет текущий выбор авто-окон. У старых
    // роликов true мог появиться от заводского значения или пресета памяти.
    // (правка 829) «Зациклено»: повтор того же ролика должен снова быть
    // циклом с теми же pad/views — иначе mp4 выйдет на 5 кадров длиннее
    // и без обёрнутого контекста. Обычный ролик в сайдкаре `loop` не хранит
    // вовсе — явно сбрасываем в false, чтобы включённая галочка не «залипала».
    patch.loop = params.loop === true
    if (typeof params.loop_pad_clips === 'number') {
      patch.loopPadClips = Math.max(1, Math.min(8, Math.round(params.loop_pad_clips)))
    }
    if (typeof params.loop_views === 'number') {
      patch.loopViews = params.loop_views === 1 ? 1 : 2
    }

    // Resolution (правка 124): известный номинал → режим пресета
    // (freeResolution off, MP = 0) — повтор воспроизводит ТОЧНЫЕ размеры
    // (16:9 1080p → 1920×1080). Иначе — свободное разрешение по MP.
    // (правка 158) FL2VA: номинал из flfNominalDimensions (кадр + пресет UI) —
    // он НЕ входит в PRESET_RESOLUTIONS (напр. 854x480 для кадра 16:9), но это
    // РЕАЛЬНЫЙ размер генерации. Восстанавливаем как свободное разрешение (MP),
    // чтобы UI-бейдж совпадал с реальным.
    const metaRes = typeof params.resolution === 'string' ? params.resolution.trim() : ''
    const metaFlfRes = typeof params.flf_resolution === 'string' ? params.flf_resolution.trim() : ''
    const isFlfMode = (params.generation_mode || '').toLowerCase() === 'flf'

    if (isFlfMode && metaFlfRes) {
      // FL2VA: точный номинал из метаданных → свободное разрешение по MP
      const flfMatch = metaFlfRes.match(/(\d+)\s*x\s*(\d+)/i)
      if (flfMatch) {
        const fw = parseInt(flfMatch[1], 10)
        const fh = parseInt(flfMatch[2], 10)
        if (fw > 0 && fh > 0) {
          // (правка 887) flf теперь умеет свободное разрешение честно: короткий
          // путь — восстановить ТОЧНЫЙ номинал как пресет-путь. Короткая сторона
          // номинала (min(fw,fh)) + пропорция кадра при повторе дают ровно fw×fh
          // (та же формула flfNominalDimensions), поэтому free-режим не нужен.
          patch.resolution = metaFlfRes
          patch.freeResolution = false
          patch.finalResolution = 0
        }
      }
    } else if (metaRes && PRESET_RESOLUTIONS.has(metaRes)) {
      patch.resolution = metaRes
      patch.freeResolution = false
      patch.finalResolution = 0
    } else if (typeof params.final_resolution_mp === 'number' && params.final_resolution_mp > 0) {
      patch.finalResolution = params.final_resolution_mp
      patch.freeResolution = true
    }

    // Low-res MP (pass 1)
    if (typeof params.low_res_mp === 'number' && params.low_res_mp > 0) {
      patch.lowResMP = params.low_res_mp
      // (правка 1408) «Повторить» обязан воспроизвести именно эту канву,
      // а не пересчитать авто-минимум для восстановленного разрешения.
      patch.lowResMPManual = true
    }

    // (правка 147) Режим генерации — восстанавливаем ДО референсов, чтобы
    // отфильтровать рефы под режим (в t2v/flf поддерживаются только аудио).
    const metaMode = typeof params.generation_mode === 'string'
      ? params.generation_mode.trim().toLowerCase()
      : ''
    if (metaMode === 't2v' || metaMode === 'flf' || metaMode === 'ref') {
      patch.mode = metaMode
    } else {
      // Старые метаданные без generation_mode — всегда были ref-режимом.
      patch.mode = 'ref'
    }
    const effMode: 'ref' | 't2v' | 'flf' = (patch.mode as string) as 'ref' | 't2v' | 'flf'
    // ref + аудио-гайд: восстанавливаем галочку вместе с рефами.
    patch.audioGuide =
      effMode === 'ref' && (params.audio_guide === true || params.keep_original_audio === true)

    // ── References (отфильтрованы под режим) ──
    const allMetaRefs: MetaReference[] = Array.isArray(params.references)
      ? params.references
      : Array.isArray(params.minimax_h3_references)
        ? params.minimax_h3_references
        : []

    // (правка 147) В t2v/flf поддерживаются только аудио-референсы.
    // Старый «Повторить» восстанавливал ВСЕ рефы — картинки/видео в т2v/flf
    // молча игнорировались генерацией, а в UI показывались как активные.
    // Фильтруем сразу, чтобы в стор попали только то, что реально задействуется.
    const metaRefs: MetaReference[] =
      effMode === 'ref'
        ? allMetaRefs
        : allMetaRefs.filter((r) => (r.type || 'image').toLowerCase() === 'audio')
    const droppedByMode = allMetaRefs.length - metaRefs.length

    // (правка 147) FL2VA: кадры — это отдельные файлы в input/, восстанавливаем
    // в слоты startFrame/endFrame (как и рефы, проверяем существование).
    const firstFramePath = typeof params.first_frame === 'string' ? params.first_frame : ''
    const lastFramePath = typeof params.last_frame === 'string' ? params.last_frame : ''
    const frameSlots: Array<{ slot: 'start' | 'end'; path: string; name: string }> = []
    if (effMode === 'flf') {
      if (firstFramePath) frameSlots.push({ slot: 'start', path: firstFramePath, name: basename(firstFramePath) })
      if (lastFramePath) frameSlots.push({ slot: 'end', path: lastFramePath, name: basename(lastFramePath) })
    }

    // Референсы и кадры в ComfyUI input/ недолговечны (чистка input,
    // переустановка ComfyUI). «Повторить» с несуществующим файлом падал бы
    // посреди генерации сырым FileNotFoundError. Проверяем существование и
    // честно предупреждаем, что восстановлены не все.
    // (правка 587) Пробуем существование по ОДНОМУ списку: пути фильтруются
    // от пустых, а флаги exists[] раньше индексировались по НЕфильтрованному
    // metaRefs — при пустом path у рефа все флаги съезжали. Считаем и потребляем
    // filteredRefs (при непустых путях поведение прежнее).
    const filteredRefs: MetaReference[] = metaRefs.filter((r) => r.path)
    const refAndFramePaths: string[] = [
      ...filteredRefs.map((r) => r.path!),
      ...frameSlots.map((f) => f.path),
    ]

    if (refAndFramePaths.length > 0) {
      const exists: boolean[] = await Promise.all(
        refAndFramePaths.map(async (p) => {
          try {
            const res = await fetch(`/api/comfy/file?type=input&filename=${encodeURIComponent(p)}`, {
              method: 'HEAD',
              signal: AbortSignal.timeout(5000),
            })
            // (правка 782) Роут теперь отвечает на HEAD. Отбрасываем реф только
            // при точном 404 (файла нет ни на диске, ни в ComfyUI); 502 =
            // ComfyUI недоступен и на диске не нашли — не отбрасываем молча.
            return res.status !== 404
          } catch {
            return true // сервер недоступен — не отбрасываем молча
          }
        }),
      )

      // (правка 587) exists[] индексируется по filteredRefs (см. выше).
      const presentRefs = filteredRefs.filter((_, i) => exists[i])
      const missingRefs = metaRefs.length - presentRefs.length
      if (presentRefs.length > 0) {
        patch.refs = mapRefs(presentRefs)
      }
      if (missingRefs > 0) {
        toast.warning(t("{{p1}} реф. не найдены в ComfyUI", { p1: missingRefs }), {
          description: t("Файлы были удалены из input/. Остальные параметры восстановлены."),
        })
      }

      // Кадры: если файл первого кадра отсутствует — в flf-режиме генерация
      // не может вообще стартовать (start frame обязателен). Честно
      // предупреждаем и НЕ включаем режим flf, если кадр утерян.
      if (frameSlots.length > 0) {
        const refOffset = filteredRefs.length // (правка 587) сдвиг кадров — по filteredRefs
        let missingFrames = 0
        const restored: Partial<{ startFrame: typeof frameSlots[number]; endFrame: typeof frameSlots[number] }> = {}
        for (let i = 0; i < frameSlots.length; i++) {
          const fs = frameSlots[i]
          if (exists[refOffset + i]) {
            if (fs.slot === 'start') restored.startFrame = fs
            else restored.endFrame = fs
          } else {
            missingFrames++
          }
        }
        if (restored.startFrame) {
          // (правка 157) Восстанавливаем размеры кадра из метаданных —
          // без них flf-ветка use-video-gen не сработает и ориентация
          // снова будет браться из пресета UI, а не из кадра.
          patch.startFrame = {
            path: restored.startFrame.path,
            name: restored.startFrame.name,
            previewUrl: '',
            width: typeof params.first_frame_width === 'number' ? params.first_frame_width : undefined,
            height: typeof params.first_frame_height === 'number' ? params.first_frame_height : undefined,
          }
        }
        if (restored.endFrame) {
          patch.endFrame = { path: restored.endFrame.path, name: restored.endFrame.name, previewUrl: '' }
        }
        if (missingFrames > 0) {
          toast.warning(t("{{p1}} кадр(ов) не найдены в ComfyUI", { p1: missingFrames }), {
            description: t("Файлы кадров были удалены из input/. Перетащите их заново, если нужен именно flf-режим."),
          })
          // Если стартовый кадр потерян — flf-генерация не может стартовать,
          // деградируем до t2v, чтобы «Повторить» хотя бы запустился.
          if (!restored.startFrame && effMode === 'flf') {
            patch.mode = 't2v'
          }
        }
      }
    }

    if (droppedByMode > 0) {
      // Информационный тост: в режиме t2v/flf поддерживаются только аудио,
      // картинки/видео из метаданных отброшены (они были бы молча игнорированы).
      toast.info(t("Референсы картинок/видео отброшены"), {
        description: t("Режим {{p1}} использует только аудио-референсы. {{p2}} шт. не загружено.", { p1: effMode, p2: droppedByMode }),
      })
    }

    // ── Apply to store ──
    store.patchVideo(patch as Parameters<typeof store.patchVideo>[0])

    // (правка 1178) Ассеты (RefMod), реально подмешанные в тот прогон. Их
    // возвращаем в выбор «Генерации» — у RefMod нет тегов, так что без этих
    // id «Повторить» посчитал бы ролик без персонажа/локации, которые держали
    // оригинал. Строки становятся обычными: силу можно покрутить, лишнее убрать.
    const metaMods = normalizeMetaMods(params.applied_refmods)
    useRefModSelection.getState().applyInherited('generate', metaMods)

    // ── Switch to Generate tab ──
    window.dispatchEvent(new CustomEvent('h3:goto-generate'))

    // (правка 147) Финальный тост учитывает режим и кадры.
    const modeShort = effMode === 'flf' ? 'Кадры' : effMode === 't2v' ? 'Текст' : 'Референсы'
    const restoredFrames = (patch.startFrame ? 1 : 0) + (patch.endFrame ? 1 : 0)
    const bits: string[] = ['Промпт', 'seed', `режим «${modeShort}»`]
    if (restoredFrames > 0) bits.push(`${restoredFrames} кадр(а)`)
    if (metaRefs.length > 0) bits.push(`${metaRefs.length} реф.`)
    // (правка 1178) ассеты (RefMod) из сайдкара — их тоже восстановили
    if (metaMods.length > 0) bits.push(`${metaMods.length} ассет(а)`)
    toast.success(t("Параметры генерации восстановлены"), {
      description: t("{{p1}} загружены в форму генерации.", { p1: bits.join(', ') }),
    })

    return true
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    toast.error(t("Не удалось восстановить параметры"), { description: msg })
    return false
  }
}
