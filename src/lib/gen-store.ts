/**
 * Persistent store for the generation form values.
 *
 * Uses Zustand + localStorage so that:
 *   - Switching between tabs doesn't lose form state (components unmount on switch)
 *   - Page refresh preserves the last-used parameters
 *   - Generated videos are loaded from ComfyUI's output directory,
 *     not stored here (only references are kept)
 */
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { CropRect } from '@/lib/crop' // (правка 908)
import { createMirrorStorage } from '@/lib/settings-storage' // (правка 804)
import { MIN_FIRST_PASS_STEPS } from '@/lib/comfy/minimax-h3-template' // (правка 890)
import { REFINER_LORA_STRENGTH_DEFAULT } from '@/lib/comfy/refiner-lora' // (правка 1158)
// (правка 1262) бэкенд латентного апскейлера и пределы резкости — из общего модуля
import type { LatentUpscalerBackend } from '@/lib/comfy/latent-upscaler'
import { DEFAULT_BACKEND, SHARPNESS_DEFAULT, SHARPNESS_MAX, SHARPNESS_MIN } from '@/lib/comfy/latent-upscaler'
// (правка 1274) пресеты-добавки к промпту вкладки «Генерация»
import { PRESET_NONE, PROMPT_PRESETS } from '@/lib/comfy/prompt-presets'

/* ──────────────────────────── Video Gen ──────────────────────────── */

/**
 * One MiniMax H3 ref2va reference (reference manifest entry).
 * `path` is the ComfyUI input/ filename returned by /api/comfy/upload.
 */
export interface VideoRefItem {
  id: string
  kind: 'image' | 'video' | 'audio'
  /** ComfyUI input/ filename. */
  path: string
  /** Original file name (for display). */
  name: string
  /** Local blob URL preview — runtime only, stripped on persist. */
  previewUrl: string
  /** Free text: who/what this reference is (max 500 chars server-side). */
  role: string
  /** Images: how the reference is used by ref2va. */
  imageIntent: 'identity' | 'scene' | 'style' | 'composition'
  /** Videos: include the reference's own audio track. */
  includeAudio: boolean
  /** (правка 493) Videos: сжать до 480p перед подачей в conditioning. */
  compress?: boolean
  /** (правка 302) Audio: обрезка референса, секунды. trimEnd null/0 = до конца.
      Обрезка виртуальная (нода AudioTrim) — копий файла не создаётся. */
  trimStart?: number
  trimEnd?: number | null
  /** (правка 694) Audio: громкость референса 0–1 (default 0.5). Виртуальная
      (нода AudioGain) — без копий файла. */
  audioVolume?: number
  /** (правка 895) Изображения: кроп применяется сразу — в `path` лежит уже
      обрезанный файл. Здесь хранится нормализованный прямоугольник 0..1 от
      оригинала (для повторного кропа и показа рамки). (правка 908) Тип вынесен
      в src/lib/crop.ts — те же поля теперь у кадров, ControlNet и Refine. */
  crop?: CropRect
  /** (правка 895) Изображения: ComfyUI input/ файл ДО кропа. Нужен, чтобы
      повторный кроп всегда начинался с оригинала. */
  originalPath?: string
  /** (правка 895) Изображения: исходное имя файла (подпись при повторном кропе). */
  originalName?: string
  /** (правка 1102) Продление: имя ИСХОДНОГО видео, из чьей меты пришёл этот
   *  реф. Такие рефы наследуются автоматически и удаляются при смене/сбросе
   *  исходника — иначе к новому видео прилипали якоря старой сцены.
   *  У рефов, добавленных пользователем вручную, поля нет. */
  fromMeta?: string
}

/** FL2VA start/end frame upload slot. */
export interface VideoFrameSlot {
  /** ComfyUI input/ filename. */
  path: string
  name: string
  /** Local blob URL preview — runtime only, stripped on persist. */
  previewUrl: string
  /** (правка 152) Ширина изображения в пикселях (из первого кадра — для aspect ratio). */
  width?: number
  /** (правка 152) Высота изображения в пикселях. */
  height?: number
  /** (правка 908) Картинки: нормализованный кроп 0..1 от оригинала. В `path`
   *  лежит уже обрезанный файл — поля нужны для повторного кропа и подсказки. */
  crop?: CropRect
  /** (правка 908) Файл в input/ ДО кропа — повторный кроп начинается с него. */
  originalPath?: string
  /** (правка 908) Исходное имя файла (подпись при повторном кропе). */
  originalName?: string
}

export interface VideoGenState {
  prompt: string
  seed: number
  /** Selected model_type (single workflow: minimax_h3_ref2va). */
  modelType: string
  /** (правка 146) Режим генерации: 'ref' | 't2v' | 'flf' | 'extend' (правка 161). Default 'ref'. */
  mode: 'ref' | 't2v' | 'flf' | 'extend'
  /** ref + аудио-реф: вести генерацию аудио-гайдом и подставить оригинальный
   *  звук в итоговое видео (опция на вкладке «Генерация»). */
  audioGuide: boolean
  /** Пайплайн: 'draft' — один проход на low-res канве (быстрый черновик,
   *  апгрейд вкладкой Refine); 'full' — два прохода, как раньше. Default 'full'. */
  pipeline: 'draft' | 'full'
  /** (правка 161) extend: клипы для продления. (правка 587) id — стабильный
   *  ключ карточки (key={i} после удаления из середины переносил внутреннее
   *  состояние MentionTextarea на соседний клип); у старых записей нет. */
  extendClips: Array<{ prompt: string; duration: number; seed: number; id?: string }>
  /** (правка 162) extend: ОТДЕЛЬНЫЕ картинки-рефы для продления (не путать с refs!). */
  extendImageRefs: VideoRefItem[]
  /** (правка 164) extend: имя файла исходного видео в ComfyUI input/ (или staged). */
  extendSourceVideoPath: string
  /** (правка 291) Длительность исходного видео в секундах (ffprobe на клиенте при
   *  выборе/импорте). Показывается в badges и карточках клипов — пользователь
   *  видит, сколько секунд будет по итогу вместе с оригиналом. */
  extendSourceDuration: number
  /** (правка 363) extend: подпапка output, из которой взят источник-ГАЛЕРЕЯ
   *  ('' = корень output). null = источник с диска / не из галереи — тогда
   *  результат продления идёт в outputFolder, как раньше. Источник из галереи
   *  → результат падает в папку оригинала (цепочки продлений не расползаются). */
  extendSourceSubfolder: string | null
  /** (правка 385) extend: ИМЯ файла-оригинала в output/ (до импорта в input/,
   *  где копия получает случайное имя). Вместе с extendSourceSubfolder —
   *  адрес сайдкара исходника: роут по нему наследует промпт и рефы. null = с диска. */
  extendSourceName: string | null
  /** (правка 423) extend: двухпроходный режим (low-res pass 1 → апскейл →
   *  pass 2 рефайн до размера исходника). Default false = один проход. */
  extendTwoPass: boolean
  /** Resolution label — ТОЧНЫЙ номинал (правка 124): "1280x720", "1920x1080", ... */
  resolution: string
  /** Total output frames (H3: 17n+5 grid, default 60 ≈ 2.5 с; минимум 1 с — правка 912). */
  videoLength: number
  /** ref2va reference detail: 'match' | 'max'. (правка 286) — в режиме продления всегда 'match'. */
  referenceDetail: 'match' | 'max'
  /** FL2VA: first frame (image_prompt_type 'S'). */
  startFrame: VideoFrameSlot | null
  /** FL2VA: last frame (image_prompt_type 'E'). */
  endFrame: VideoFrameSlot | null
  /** ref2va reference manifest entries. */
  refs: VideoRefItem[]
  /** Two-pass latent upscaler: target resolution in MP (0 = auto from quality). */
  finalResolution: number
  /** Free-resolution mode: ignore quality presets, drive finalResolution directly. */
  freeResolution: boolean
  /** Pass 1 low-res resolution in MP (default 0.2). */
  lowResMP: number
  /** (правка 1408) Пользователь сам менял Low-res MP. false — значение
   *  автоматически держится на безопасном floor'е (autoPass1Target) и
   *  пересчитывается при смене разрешения. Ручной выбор не сбрасывается
   *  ни перезагрузкой, ни переключением других настроек. */
  lowResMPManual: boolean
  /** (правка 802) Шаги pass 1 — единственный счётчик, сплита сигм нет (default 6, max 30). */
  firstSamplerSteps: number
  /** @deprecated (правка 802) Сплит убран — поле игнорируется, оставлено для старых состояний. */
  firstSamplerTotalSteps?: number
  /**
   * (правка 719) Шаги клипа в режиме продления.
   *
   * В Extend это НЕ точка сплита: там один BasicScheduler на клип
   * (steps = это значение, denoise = 1, сплита нет вообще) — смысл другой,
   * чем в генерации.
   * undefined = «авто»: шаги первого прохода исходника из его .meta.json
   * (продление продолжает видео — расписание клипа берётся из исходника),
   * без меты — firstSamplerSteps. Явное значение (2–30) побеждает авто.
   * (история: раньше поле из UI молча терялось в хуке и клипы всегда
   * генерились с firstSamplerSteps — теперь поле реально доходит до шаблона)
   */
  extendClipSteps?: number
  /** Draft pipeline: direct step count of the single pass (правка 1162: стандарт 6). */
  draftSteps: number
  /** Pass 2 sigma profile: '3step' | '4step' | '5step' | '6step' | '7step'. */
  sigmaVariant: string
  /** (правка 69) Pass 2 sampler (default 'euler'). */
  pass2Sampler: string
  /** (правка 70) Pass 1 sampler (default 'euler'). */
  pass1Sampler: string
  /** (правка 70) Pass 1 scheduler (default 'simple'). */
  pass1Scheduler: string
  /** (правки 1153, 1158, 1170) Сила refiner-LoRA Open-Regenerate 2K — ползунок
   *  «Детализация» (0..2, default 0). Здесь хранится значение ТОЛЬКО для
   *  Pass 2 двухпроходной генерации (pipeline 'full'); в draft не применяется.
   *  Refine и Tile Upscale держат силу в своих сторах — режимы не тянут
   *  настройки друг друга. */
  refinerDetail: number
  /** (правка 168) Разреженное внимание (Sol-Attn): ускоряет длинные последовательности. */
  sparseAttention: boolean
  /** (правка 466) Sol-Attn: порог разреженности tau (0–4, default 1.3). */
  sparseTau: number
  /** (правка 466) Sol-Attn: с какой доли шагов включается (0–0.9, default 0.2). */
  sparseStartPercent: number
  /** (правка 466) Sol-Attn: до какой доли шагов работает (0.1–1, default 1.0). */
  sparseEndPercent: number
  /** (правка 466) Sol-Attn: минимум токенов для включения (default 12288 — короткие клипы остаются плотными). */
  sparseMinTokens: number
  /** (правка 466) Sol-Attn: доп. токены контекста (default 256). */
  sparseExtraTokens: number
  /** (правка 301) Veda Sparse Attention: обученный предиктор, для длинных видео. */
  vedaAttention: boolean
  /** (правка 400) Veda: спарсити генерации, 'N%' (50–95, default '90%'). Выше = быстрее, но грубее. */
  vedaGeneratedSparsity: string
  /** (правка 400) Veda: спарсити референсов, 'N%' (0–95, default '90%'). 0% = полное внимание к референсам (точнее лицо, медленнее). */
  vedaReferenceSparsity: string
  /** (правка 400) Veda: 0-based блоки DiT с полным вниманием («0, 1, 47-49»; '' = все sparse). */
  vedaFullAttentionLayers: string
  /** (правка 400) Veda: 0-based шаги сэмплера с полным вниманием («0, 1»; '' = нет). */
  vedaFullAttentionSteps: string
  /** (правка 400) Veda: подробный лог ноды (default false). */
  vedaVerbose: boolean
  /** MiniMaxLowVRAMAttention: head-chunked attention (saves VRAM). */
  lowVramAttention: boolean
  /** MiniMaxChunkFeedForward: chunked FFN for long sequences (saves VRAM). */
  chunkFeedForward: boolean
  /** ChunkFF: number of feed-forward chunks. */
  chunkFFChunks: number
  /** ChunkFF: sequence length threshold above which chunking kicks in. */
  chunkFFThreshold: number
  /** (правка 1089) MiniMaxStudioBoundedAttention — поблочный attention,
   *  срезает пик VRAM на длинных последовательностях. 'auto' (default) —
   *  в генерации включается по результатам расчёта обоих проходов;
   *  'on'/'off' — принудительная установка пользователя для всех режимов
   *  (Генерация, Продление, ControlNet, Refine, Tile Upscale, Face Refine).
   *  С Veda Sparse Attention узел несовместим — всегда выключен. */
  boundedAttention: 'auto' | 'on' | 'off'
  /** (правка 1095) MiniMaxLowVRAMAttention: число групп голов (head_chunks).
   *  4 (default) — как было; 8–16 режут транзиенты ядра attention вдвое-вчетверо
   *  при НЕИЗМЕННОЙ математике (головы независимы), платим числом запусков ядра. */
  lowVramHeadChunks: number
  /** (правка 1095) MiniMaxStudioBoundedAttention: размер куска токенов.
   *  0 (default) — авторазмер по VRAM карты (на 24 ГБ кусок крупнее → меньше
   *  прогонов qkv_proj → быстрее); 2048–12288 — вручную. */
  boundedTokenChunk: number
  /** (правка 1131) Авто-временные окна в «Генерации»: если прогноз пика VRAM
   *  выше бюджета карты, сервер сам режет клип на окна 17n+5 кадров
   *  (MiniMaxH3ContextWindows). (правка 1438) false (default) — выключено. */
  autoContextWindows: boolean
  /**
   * (правка 1313) Главный выключатель дробления: 'auto' (по умолчанию) — студия
   * сама решает, нужно ли резать attention/FFN/клип на куски, по бюджету задачи;
   * 'off' — НЕ резать ничего: в графе нет ни MiniMaxLowVRAMAttention, ни
   * MiniMaxStudioBoundedAttention, ни MiniMaxChunkFeedForward, ни авто-временных
   * окон. Максимальная скорость и минимальный расход VRAM-«накладных», но на
   * большой канве пик может не влезть — будет OOM. Поле 'off' перекрывает
   * boundedAttention, lowVramHeadChunks, chunkFFChunks и autoContextWindows.
   */
  h3Splitting: 'auto' | 'off'
  /** (правка 806) MinimaxH3LatentUpscaler3D между pass 1 и pass 2.
   *  true (default) — обученный 3D-апскейлер латентов; false — простое
   *  растягивание латента (LatentUpscale): быстрее, легче по VRAM, хуже качество. */
  latentUpscaler3D: boolean
  /**
   * (правка 1262) Чем апскейлить латент между проходами: '2d' (default,
   * правка 1263) — MinimaxH3LatentUpscalerNode2D со своим чекпоинтом, '3d' —
   * MinimaxH3LatentUpscaler3D. Меняется ТОЛЬКО в настройках («Оптимизация»): на
   * вкладках генерации переключателя нет, потому что выбор относится к качеству
   * тракта, а не к конкретной сцене.
   */
  latentUpscalerBackend: LatentUpscalerBackend
  /** (правка 1262) Резкость 2D-апскейлера, 1–6 (1 = ближе всего к эталону).
   *  У 3D такой ручки нет — поле действует только при backend '2d'. */
  latentUpscalerSharpness: number
  /** (правка 91) Активная папка галереи: '' = общая, иначе имя подпапки output.
   *  Вкладка «Генерация» фильтрует галерею по ней и складывает новые видео в неё. */
  outputFolder: string
  /** (правка 829) «Зациклено»: бесшовный цикл — конец переходит в начало.
   *  В режиме продления не поддерживается. */
  loop: boolean
  /** (правка 829) «Зациклено»: клипов по 17 кадров обёрнутого контекста с
   *  каждой стороны цикла (default 1, 1–8). */
  loopPadClips: number
  /** (правка 829) «Зациклено»: 2 (default) — второй вид со сдвигом на
   *  полцикла для звука (~1.8× времени сэмплинга); 1 — один вид. */
  loopViews: number
  /**
   * (правка 1273/1274) Пресеты-добавки к промпту вкладки «Генерация»: id из
   * PROMPT_PRESETS или 'none' (по умолчанию) — тогда в промпт не уходит
   * ничего. Выбор доклеивается сервером НАПРЯМУЮ, минуя ассистента; в поле
   * ввода, истории и сайдкаре его нет (тот же контракт, что у картинок).
   * В режиме продления (extend) не участвуют — там промпты у клипов свои.
   */
  presetStyle: string
  presetGrade: string
  presetFilm: string
  presetCamera: string
  presetMotion: string
}

export const DEFAULT_VIDEO_STATE: VideoGenState = {
  prompt: '',
  seed: -1,
  modelType: 'minimax_h3_ref2va',
  mode: 'ref', // (правка 146)
  audioGuide: false, // аудио-гайд + оригинальный звук — опция, по умолчанию выкл
  pipeline: 'full', // два прохода (low-res → upscale → Pass 2) по умолчанию
  extendClips: [], // (правка 161) extend: клипы для продления
  extendImageRefs: [], // (правка 162) extend: отдельные картинки-рефы
  extendSourceVideoPath: '', // (правка 164) extend: путь к исходному видео
  extendSourceDuration: 0, // (правка 291) длительность исходника, с (0 = неизвестно)
  extendSourceSubfolder: null, // (правка 363) подпапка галереи-источника (null = с диска)
  extendSourceName: null, // (правка 385) имя файла-оригинала в output/ (null = с диска)
  extendTwoPass: false, // (правка 979) extend: только один проход
  resolution: '854x480', // (правка 138) дефолт 480p 16:9 — быстрее и дешевле в VRAM
  videoLength: 60, // (правка 912) дефолт 2.5 с; минимум в UI — 1 с (24 кадра, сетка 17n+5)
  referenceDetail: 'match', // (правка 286) по умолчанию — Match (быстро)
  startFrame: null,
  endFrame: null,
  refs: [],
  finalResolution: 0,
  freeResolution: false,
  lowResMP: 0.2,
  lowResMPManual: false,
  firstSamplerSteps: 6,
  // Всего шагов в расписании pass 1. По умолчанию столько же, сколько
  // забирает сплит, — «6 из 6». Можно увеличить (например, «6 из 8»).
  firstSamplerTotalSteps: 6,
  // Шаги клипа продления — undefined = «авто» (шаги исходника из его меты).
  extendClipSteps: undefined,
  draftSteps: 6, // (правки 890, 892) стандарт драфта; вручную — от 4 (ниже не сходится)
  sigmaVariant: '3step',
  pass2Sampler: 'euler',
  pass1Sampler: 'euler',
  pass1Scheduler: 'simple',
  refinerDetail: REFINER_LORA_STRENGTH_DEFAULT, // (правки 1153, 1158, 1170) «Детализация», 0% = лора не легла
  // (правка 809) SOL-Attn по умолчанию ВЫКЛЮЧЕН (раньше был ON — правка 575).
  // Заводской сброс тоже возвращает OFF; шаблоны уже трактуют «не true» как OFF.
  sparseAttention: false,
  sparseTau: 1.3, // (правка 466)
  sparseStartPercent: 0.2, // (правка 466)
  sparseEndPercent: 1.0, // (правка 466)
  sparseMinTokens: 12288, // (правка 466)
  sparseExtraTokens: 256, // (правка 466)
  // (правка 575) Veda по умолчанию и при сбросе к заводским — OFF.
  vedaAttention: false,
  vedaGeneratedSparsity: '90%', // (правка 400)
  vedaReferenceSparsity: '90%', // (правка 400)
  vedaFullAttentionLayers: '', // (правка 400)
  vedaFullAttentionSteps: '', // (правка 400)
  vedaVerbose: false, // (правка 400)
  lowVramAttention: true,
  chunkFeedForward: true,
  chunkFFChunks: 2,
  chunkFFThreshold: 4096,
  boundedAttention: 'auto', // (правка 1312) выбор учитывает бюджет задачи
  lowVramHeadChunks: 0, // (правка 1131) 0 = авто по VRAM (4/6/8/16 групп); было 4
  boundedTokenChunk: 0, // (правка 1095) 0 = авторазмер по VRAM карты
  autoContextWindows: false, // (правка 1438) заводской дефолт — выключено
  h3Splitting: 'auto', // (правка 1313) по умолчанию дробление решает студия
  latentUpscaler3D: true, // (правка 806)
  // (правка 1263) по умолчанию — 2D-апскейлер (DEFAULT_BACKEND); 3D остаётся
  // в настройках и обязателен в реестре: он fallback когда 2D-весов нет на
  // диске, и им же повторяются прежние работы (их бэкенд лежит в сайдкаре)
  latentUpscalerBackend: DEFAULT_BACKEND,
  latentUpscalerSharpness: SHARPNESS_DEFAULT,
  outputFolder: '',
  // (правка 829) «Зациклено» — по умолчанию выкл.
  loop: false,
  loopPadClips: 1,
  loopViews: 1,
  // (правка 1274) пресеты: по умолчанию «не применять» — промпт не меняется.
  presetStyle: PRESET_NONE,
  presetGrade: PRESET_NONE,
  presetFilm: PRESET_NONE,
  presetCamera: PRESET_NONE,
  presetMotion: PRESET_NONE,
}

export const MEMORY_PRESETS = ['8gb', '10gb', '12gb', 'medium', 'strong'] as const
export type MemoryPreset = typeof MEMORY_PRESETS[number]

/** Размер QKV-блока действует только при необходимости Bounded. */
export function videoMemoryPreset(kind: MemoryPreset) {
  return {
    reserve: kind === 'strong' ? 4 : 2,
    headroom: 1,
    video: {
      lowVramAttention: true,
      chunkFeedForward: true,
      lowVramHeadChunks: 0,
      boundedTokenChunk: { '8gb': 2048, '10gb': 3072, '12gb': 8192, medium: 0, strong: 0 }[kind],
      chunkFFChunks: 2,
      chunkFFThreshold: DEFAULT_VIDEO_STATE.chunkFFThreshold,
      boundedAttention: 'auto',
      autoContextWindows: DEFAULT_VIDEO_STATE.autoContextWindows,
      h3Splitting: 'auto',
    } satisfies Partial<VideoGenState>,
  }
}

export function activeVideoMemoryPreset(video: VideoGenState, reserve: number, headroom: number, dynamic: boolean) {
  if (!dynamic) return null
  return MEMORY_PRESETS.find(kind => {
    const preset = videoMemoryPreset(kind)
    return reserve === preset.reserve && headroom === preset.headroom
      && Object.entries(preset.video).every(([key, value]) => video[key as keyof VideoGenState] === value)
  }) ?? null
}

/**
 * (правка 1436) Поля video — это контент/выбор пользователя, а не параметры
 * панели: кнопка сброса не должна удалять промпт, референсы, кадры, клипы
 * продления, выбранный исходник и папку вывода. Всё остальное возвращаем к
 * DEFAULT_VIDEO_STATE.
 */
const VIDEO_PANEL_CONTENT_KEYS: ReadonlySet<keyof VideoGenState> = new Set<keyof VideoGenState>([
  'prompt', 'mode', 'refs', 'startFrame', 'endFrame',
  'extendClips', 'extendImageRefs', 'extendSourceVideoPath', 'extendSourceDuration',
  'extendSourceSubfolder', 'extendSourceName', 'outputFolder',
])

/** (правка 1436) Только настройки панели из заводского состояния video. */
export function videoPanelDefaults(): Partial<VideoGenState> {
  const out: Partial<VideoGenState> = {}
  for (const key of Object.keys(DEFAULT_VIDEO_STATE) as Array<keyof VideoGenState>) {
    if (!VIDEO_PANEL_CONTENT_KEYS.has(key)) {
      (out as Record<string, unknown>)[key] = DEFAULT_VIDEO_STATE[key]
    }
  }
  return out
}

/* ──────────────────────────── Store ──────────────────────────── */

/**
 * Освобождение blob-URL превью. URL.createObjectURL держит файл в памяти,
 * пока URL не отозван (или страница не закрыта) — без отзыва каждое
 * удаление/замена референса копило блобы на всю сессию.
 * Серверные URL (/api/…) не трогаем — отзыв применим только к blob:.
 */
function revokePreview(url?: string): void {
  if (url && url.startsWith('blob:') && typeof URL !== 'undefined' && URL.revokeObjectURL) {
    try { URL.revokeObjectURL(url) } catch { /* уже отозван */ }
  }
}

interface GenStoreState {
  video: VideoGenState

  // Video gen setters
  setVideoPrompt: (v: string) => void
  setVideoSeed: (v: number) => void
  setVideoModel: (v: string) => void
  setVideoResolution: (v: string) => void
  setVideoLength: (v: number) => void
  setVideoReferenceDetail: (v: 'match' | 'max') => void
  setVideoStartFrame: (slot: VideoFrameSlot | null) => void
  setVideoEndFrame: (slot: VideoFrameSlot | null) => void
  addVideoRefs: (items: VideoRefItem[]) => void
  updateVideoRef: (id: string, patch: Partial<Omit<VideoRefItem, 'id'>>) => void
  removeVideoRef: (id: string) => void
  moveVideoRef: (fromIndex: number, toIndex: number) => void
  clearVideoRefs: () => void
  /** Replace several video fields at once (model-change defaults). */
  patchVideo: (patch: Partial<VideoGenState>) => void
  /** (правка 1436) Сбросить настройки панели, сохранив промпт/рефы/режим/папку. */
  resetVideoPanelSettings: () => void
}

export const useGenStore = create<GenStoreState>()(
  persist(
    (set) => ({
      video: { ...DEFAULT_VIDEO_STATE },

      // Video gen setters
      setVideoPrompt: (v) => set((s) => ({ video: { ...s.video, prompt: v } })),
      setVideoSeed: (v) => set((s) => ({ video: { ...s.video, seed: v } })),
      setVideoModel: (v) => set((s) => ({ video: { ...s.video, modelType: v } })),
      setVideoResolution: (v) => set((s) => ({ video: { ...s.video, resolution: v } })),
      setVideoLength: (v) => set((s) => ({ video: { ...s.video, videoLength: v } })),
      setVideoReferenceDetail: (v) => set((s) => ({ video: { ...s.video, referenceDetail: v } })),
      // (правка 716) Отзыв blob-URL сравнивается по previewUrl, а НЕ по
      // identity объекта. Раньше `slot !== s.video.startFrame` срабатывал и
      // при эквивалентном, но новом объекте ({...slot}) — и отзывался URL,
      // который новый слот всё ещё показывает (битое превью). В patchVideo
      // (правка 339) это уже исправлено — здесь тоже.
      setVideoStartFrame: (slot) =>
        set((s) => {
          if (s.video.startFrame && s.video.startFrame.previewUrl !== slot?.previewUrl) {
            revokePreview(s.video.startFrame.previewUrl)
          }
          return { video: { ...s.video, startFrame: slot } }
        }),
      setVideoEndFrame: (slot) =>
        set((s) => {
          if (s.video.endFrame && s.video.endFrame.previewUrl !== slot?.previewUrl) {
            revokePreview(s.video.endFrame.previewUrl)
          }
          return { video: { ...s.video, endFrame: slot } }
        }),
      addVideoRefs: (items) =>
        set((s) => ({ video: { ...s.video, refs: [...s.video.refs, ...items] } })),
      updateVideoRef: (id, patch) =>
        set((s) => ({
          video: {
            ...s.video,
            refs: s.video.refs.map((r) => {
              if (r.id !== id) return r
              if (patch.previewUrl && patch.previewUrl !== r.previewUrl) revokePreview(r.previewUrl)
              return { ...r, ...patch }
            }),
          },
        })),
      removeVideoRef: (id) =>
        set((s) => {
          const removed = s.video.refs.find((r) => r.id === id)
          if (removed) revokePreview(removed.previewUrl)
          return { video: { ...s.video, refs: s.video.refs.filter((r) => r.id !== id) } }
        }),
      moveVideoRef: (fromIndex, toIndex) =>
        set((s) => {
          const refs = [...s.video.refs]
          if (fromIndex < 0 || fromIndex >= refs.length || toIndex < 0 || toIndex >= refs.length) return s
          const [moved] = refs.splice(fromIndex, 1)
          refs.splice(toIndex, 0, moved)
          return { video: { ...s.video, refs } }
        }),
      clearVideoRefs: () =>
        set((s) => {
          for (const r of s.video.refs) revokePreview(r.previewUrl)
          return { video: { ...s.video, refs: [] } }
        }),
      patchVideo: (patch) =>
        set((s) => {
          // Полная замена списков/слотов патчем (restore-from-meta) — отзываем
          // blob-URL того, что не переехало в новый список
          if (patch.refs) {
            const kept = new Set(patch.refs.map((r) => r.previewUrl))
            for (const r of s.video.refs) {
              if (!kept.has(r.previewUrl)) revokePreview(r.previewUrl)
            }
          }
          // (правка 339) Отзываем previewUrl только если у нового слота
          // ДРУГОЙ URL — иначе patch с тем же blob отзывал превью, которое
          // продолжает показываться новым слотом (битая картинка).
          if (patch.startFrame !== undefined && patch.startFrame?.previewUrl !== s.video.startFrame?.previewUrl) {
            revokePreview(s.video.startFrame?.previewUrl)
          }
          if (patch.endFrame !== undefined && patch.endFrame?.previewUrl !== s.video.endFrame?.previewUrl) {
            revokePreview(s.video.endFrame?.previewUrl)
          }
          return { video: { ...s.video, ...patch } }
        }),
      resetVideoPanelSettings: () => set((s) => ({ video: { ...s.video, ...videoPanelDefaults() } })),
    }),
    {
      name: 'h3-gen-store',
      // (правка 340) version 3: миграция draftSteps 8→4 перенесена из merge
      // (она срабатывала при КАЖДОЙ ре-гидратации и стирала осознанный выбор
      // пользователя «8 шагов») в разовый migrate по версии persist.
      // (правка 449) version 6: Veda снова default OFF (отмена правки 425).
      // version 7: новый дефолт точки сплита pass 1 = 6.
      // (Ниже, в DEFAULT_VIDEO_STATE, всего шагов тоже 6 — «6 из 6».)
      // version 8: extendClipSteps → «авто» (undefined). Поле раньше из UI
      // молча терялось в хуке и НЕ влияло на генерацию; хранённое значение
      // (обычно старый дефолт 4) вдруг стало бы работать — сбрасываем в авто,
      // чтобы поведение не изменилось молча. Ручной выбор делается ПОСЛЕ
      // миграции и уже сохраняется честно.
      // (правки 890, 892) version 9: нижняя граница шагов первого прохода — 4
      // (выставлять вручную можно от 4; стандарт — 6). Сохранённые 2–3 поднимаются
      // до 4: на них результат почти никогда не сходится.
      // (правка 1012) version 10: дефолт вида лупа — 1 (движение/rotate),
      // а не 2 (звук). Старый дефолт 2 мигрируем один раз; осознанный выбор
      // 2 после миграции сохраняется.
      // (правка 1158) version 13: заводской дефолт «Детализации» (сила
      // refiner-LoRA Open-Regenerate 2K) стал 50% вместо 100%: на полной силе
      // лора перешарпивает кожу/ткани. Сбрасываем ТОЛЬКО значение, равное
      // старому дефолту (1) — оно означает «ползунок не трогали». Осознанные
      // 0.6…2.0 сохраняются.
      // (правка 1170) version 15: заводская «Детализация» стала 0% — рефайнер
      // больше не легла в каждый двухпроходной прогон молча, её включают
      // ползунком. Сбрасываем ТОЛЬКО значение, равное прошлому дефолту (0.5),
      // — осознанные 0.1…2.0 и явный 0 остаются как есть.
      // (правка 1262) version 16: появились поля латентного апскейлера —
      // latentUpscalerBackend ('3d'|'2d') и latentUpscalerSharpness (1–6).
      // Старый персист получает заводской '3d': поведение прежних установок не
      // меняется, 2D человек включает сам в настройках.
      // (правка 1263) version 17: заводской апскейлер — 2D. Значение '3d' у
      // кого его не трогали (версия 16 жила только в неопубликованной сборке)
      // поднимается до 2D; осознанный выбор 3D после включения опции сохраняется.
      // (правка 1274) version 18: пресеты-добавки к промпту (presetStyle/…) —
      // у старых персистов полей нет, миграция ставит 'none'.
      // (правка 1408) version 19: lowResMPManual — ручной выбор Low-res MP.
      // Старое значение 0.2 было заводским и фактически всегда поднималось
      // floor'ом, поэтому считаем его авто; остальные значения сохраняем как
      // осознанный выбор пользователя.
      // (правка 1438) version 20: авто-временные окна по умолчанию выключены.
      // Прежний заводской true гасим разово; включение после правки остаётся.
      version: 20,
      // (правка 804) Настройки пишутся в два места: localStorage + файл на сервере
      // (data/settings/h3-gen-store.json). Выбирается более свежая копия, поэтому
      // жёсткое убийство процесса на выходе, чистка профиля или смена origin
      // (Electron 127.0.0.1 ↔ браузер localhost) больше не сбрасывают, например,
      // выключенный Sol-Attn обратно к заводскому «вкл».
      storage: createMirrorStorage(),
      // (правка 97) Новый дефолт шагов pass 1 = 4 (был 2).
      // Сбрасываем только значение, равное старому дефолту (2), — оно означает
      // «пользователь слайдер не трогал». Осознанный выбор (3–30) сохраняется.
      migrate: (persisted: any, oldVersion: number) => {
        const state = (persisted ?? {}) as any
        if (oldVersion < 2 && state?.video && state.video.firstSamplerSteps === 2) {
          state.video = { ...state.video, firstSamplerSteps: 4 }
        }
        // (правка 340) Разовая миграция старого дефолта draftSteps 8 → 4 —
        // только для состояний, сохранённых до v3.
        if (oldVersion < 3 && state?.video && state.video.draftSteps === 8) {
          state.video = { ...state.video, draftSteps: 4 }
        }
        // (правка 449) Veda снова default OFF (отменяет правку 425):
        // разово гасим сохранённое «вкл»; осознанное включение делается
        // свитчем ПОСЛЕ миграции (та же схема, что у правок 340/425).
        if (oldVersion < 6 && state?.video && state.video.vedaAttention === true) {
          state.video = { ...state.video, vedaAttention: false }
        }
        // (правка 979) Двухпроходный extend убран — принудительно выключаем
        // сохранённый тоггл у старых снимков.
        if (state?.video && state.video.extendTwoPass !== false) {
          state.video = { ...state.video, extendTwoPass: false }
        }
        // Новый дефолт точки сплита pass 1: 4 → 6.
        // Сбрасываем ТОЛЬКО старое значение дефолта (4) — оно означает
        // «пользователь ползунок не трогал». Осознанный выбор (2, 3, 5…30)
        // сохраняется.
        if (oldVersion < 7 && state?.video && state.video.firstSamplerSteps === 4) {
          state.video = { ...state.video, firstSamplerSteps: 6 }
        }
        // version 8: шаги клипа продления — «авто» (см. комментарий у version).
        if (oldVersion < 8 && state?.video && 'extendClipSteps' in state.video) {
          const { extendClipSteps: _wiped, ...rest } = state.video
          state.video = rest
        }
        // (правки 890, 892) version 9: счётчики шагов первого прохода — не ниже
        // пола (4). Значения 4–5 сохраняются: их выбрали осознанно.
        if (oldVersion < 9 && state?.video) {
          const v = state.video
          const patch: Record<string, unknown> = {}
          if (typeof v.draftSteps === 'number' && v.draftSteps < MIN_FIRST_PASS_STEPS) patch.draftSteps = MIN_FIRST_PASS_STEPS
          if (typeof v.firstSamplerSteps === 'number' && v.firstSamplerSteps < MIN_FIRST_PASS_STEPS) patch.firstSamplerSteps = MIN_FIRST_PASS_STEPS
          if (typeof v.extendClipSteps === 'number' && v.extendClipSteps < MIN_FIRST_PASS_STEPS) patch.extendClipSteps = MIN_FIRST_PASS_STEPS
          if (Object.keys(patch).length) state.video = { ...v, ...patch }
        }
        // (правка 1012) version 10: старый дефолт вида лупа 2 → новый 1.
        if (oldVersion < 10 && state?.video && state.video.loopViews === 2) {
          state.video = { ...state.video, loopViews: 1 }
        }
        // (правка 1119) Bounded Attention по умолчанию выкл. — как в V6, где
        // такого узла не было. Разово гасим сохранённый 'auto' (старый дефолт);
        // осознанные «Авто»/«Вкл» после миграции сохраняются.
        if (oldVersion < 11 && state?.video && state.video.boundedAttention === 'auto') {
          state.video = { ...state.video, boundedAttention: 'off' }
        }
        // (правка 1131) Курс развернулся: на 8–12 ГБ bounded attention — главный
        // рычаг памяти, и дефолт снова 'auto'. Миграция 11 только что погасила
        // старый 'auto', поэтому здесь возвращаем авто всем, кроме явного 'on'
        // и явного 'off', выставленного ПОСЛЕ 11-й миграции (его не отличить от
        // погашенного — поэтому возвращаем: пользователь сможет выключить снова).
        // Заодно 4 группы голов = старый дефолт → 0 = авто по VRAM.
        if (oldVersion < 12 && state?.video) {
          const v = state.video
          const patch: Record<string, unknown> = {}
          if (v.boundedAttention !== 'on') patch.boundedAttention = 'auto'
          if (v.lowVramHeadChunks === 4) patch.lowVramHeadChunks = 0
          if (typeof v.autoContextWindows !== 'boolean') patch.autoContextWindows = DEFAULT_VIDEO_STATE.autoContextWindows
          if (Object.keys(patch).length) state.video = { ...v, ...patch }
        }
        // (правка 1158) version 13: «Детализация» — старый дефолт 1.0 → 0.5.
        // Только значение, равное старому дефолту (пользователь ползунок не
        // трогал); осознанные 0.6…2.0 и явный 0 остаются как есть.
        // (правка 1170) 0.5 здесь именно литерал: дефолт константы с тех пор
        // стал 0, а миграция обязана помнить ИСТОРИЧЕСКОЕ значение.
        if (oldVersion < 13 && state?.video && state.video.refinerDetail === 1) {
          state.video = { ...state.video, refinerDetail: 0.5 }
        }
        // (правка 1170) version 15: заводская «Детализация» — 0% (узел
        // refiner-LoRA в графе не ставится). Сброс только для 0.5 = «ползунок
        // не трогали»; всё, что пользователь выбрал сам, остаётся.
        if (oldVersion < 15 && state?.video && state.video.refinerDetail === 0.5) {
          state.video = { ...state.video, refinerDetail: REFINER_LORA_STRENGTH_DEFAULT }
        }
        /* (правка 1263) version 17: заводским стал 2D-апскейлер латента. Снимается
           ТОЛЬКО значение, равное прошлому дефолту ('3d'): версия 16 прожила только
           в неопубликованной сборке с правкой 1262, поэтому '3d' в персисте может
           означать лишь «переключатель не трогали». Кто успел выбрать 3D осознанно
           на более новой версии — остаётся на 3D (миграция однократная).
           Персисты до 16 поля не имели: там значение подставляет merge из
           DEFAULT_VIDEO_STATE, а оно уже 2D. */
        if (oldVersion < 17 && state?.video && state.video.latentUpscalerBackend === '3d') {
          state.video = { ...state.video, latentUpscalerBackend: DEFAULT_BACKEND }
        }
        // (правка 1408) version 19: 0.2 — старый заводской дефолт, он не был
        // эффективным (шаблон поднимал канву до floor'а). Всё прочее сохраняем
        // как ручной выбор, чтобы новая авто-подстановка его не перебила.
        if (oldVersion < 19 && state?.video) {
          const lowRes = state.video.lowResMP
          state.video = {
            ...state.video,
            lowResMPManual: typeof lowRes === 'number' && Number.isFinite(lowRes) && lowRes !== 0.2,
          }
        }
        // (правка 1438) version 20: раньше авто-временные окна были включены
        // заводским дефолтом. Гасим сохранённый true разово; явное включение
        // после обновления переключатель снова запишет как true.
        if (oldVersion < 20 && state?.video && state.video.autoContextWindows === true) {
          state.video = { ...state.video, autoContextWindows: false }
        }
        return state
      },
      // Deep-merge persisted state with initial state so new fields get defaults
      merge: (persisted: any, current: any) => {
        const result = { ...current, ...persisted }
        if (persisted?.video) {
          result.video = { ...current.video, ...persisted.video }
          // Guard against undefined numeric fields from old localStorage
          if (typeof result.video.videoLength !== 'number' || isNaN(result.video.videoLength)) {
            result.video.videoLength = DEFAULT_VIDEO_STATE.videoLength
          }
          if (typeof result.video.lowResMP !== 'number' || isNaN(result.video.lowResMP)) {
            result.video.lowResMP = DEFAULT_VIDEO_STATE.lowResMP
          }
          if (typeof result.video.lowResMPManual !== 'boolean') {
            result.video.lowResMPManual = DEFAULT_VIDEO_STATE.lowResMPManual
          }
          if (typeof result.video.draftSteps !== 'number' || isNaN(result.video.draftSteps)) {
            result.video.draftSteps = DEFAULT_VIDEO_STATE.draftSteps
          }
          // (правки 890, 892) пол = MIN_FIRST_PASS_STEPS (4): ниже траектория почти
          // не сходится. Слайдеры не пускают ниже, это — страховка для старых
          // снимков localStorage.
          if (typeof result.video.draftSteps === 'number' && result.video.draftSteps < MIN_FIRST_PASS_STEPS) {
            result.video.draftSteps = MIN_FIRST_PASS_STEPS
          }
          if (typeof result.video.firstSamplerSteps === 'number' && result.video.firstSamplerSteps < MIN_FIRST_PASS_STEPS) {
            result.video.firstSamplerSteps = MIN_FIRST_PASS_STEPS
          }
          // (правка 340) Миграция draftSteps 8→4 перенесена в migrate
          // (version 3) — здесь она выполнялась при каждой ре-гидратации
          // и стирала осознанный выбор пользователя.
          if (typeof result.video.finalResolution !== 'number' || isNaN(result.video.finalResolution)) {
            result.video.finalResolution = DEFAULT_VIDEO_STATE.finalResolution
          }
          if (typeof result.video.freeResolution !== 'boolean') {
            result.video.freeResolution = DEFAULT_VIDEO_STATE.freeResolution
          }
          if (typeof result.video.sigmaVariant !== 'string' || !result.video.sigmaVariant) {
            result.video.sigmaVariant = DEFAULT_VIDEO_STATE.sigmaVariant
          }
          if (result.video.pipeline !== 'draft' && result.video.pipeline !== 'full') {
            result.video.pipeline = DEFAULT_VIDEO_STATE.pipeline
          }
          if (typeof result.video.pass2Sampler !== 'string' || !result.video.pass2Sampler) {
            result.video.pass2Sampler = DEFAULT_VIDEO_STATE.pass2Sampler
          }
          if (typeof result.video.pass1Sampler !== 'string' || !result.video.pass1Sampler) {
            result.video.pass1Sampler = DEFAULT_VIDEO_STATE.pass1Sampler
          }
          if (typeof result.video.pass1Scheduler !== 'string' || !result.video.pass1Scheduler) {
            result.video.pass1Scheduler = DEFAULT_VIDEO_STATE.pass1Scheduler
          }
          // (правка 1153) поле появилось в 7.3.1 — у старых снимков его нет
          if (typeof result.video.refinerDetail !== 'number' || isNaN(result.video.refinerDetail)) {
            result.video.refinerDetail = DEFAULT_VIDEO_STATE.refinerDetail
          }
          if (typeof result.video.sparseAttention !== 'boolean') {
            result.video.sparseAttention = DEFAULT_VIDEO_STATE.sparseAttention
          }
          // (правка 400) регидрация старых persist-снимков без veda-настроек
          if (typeof result.video.vedaGeneratedSparsity !== 'string') {
            result.video.vedaGeneratedSparsity = DEFAULT_VIDEO_STATE.vedaGeneratedSparsity
          }
          if (typeof result.video.vedaReferenceSparsity !== 'string') {
            result.video.vedaReferenceSparsity = DEFAULT_VIDEO_STATE.vedaReferenceSparsity
          }
          if (typeof result.video.vedaFullAttentionLayers !== 'string') {
            result.video.vedaFullAttentionLayers = DEFAULT_VIDEO_STATE.vedaFullAttentionLayers
          }
          if (typeof result.video.vedaFullAttentionSteps !== 'string') {
            result.video.vedaFullAttentionSteps = DEFAULT_VIDEO_STATE.vedaFullAttentionSteps
          }
          if (typeof result.video.vedaVerbose !== 'boolean') {
            result.video.vedaVerbose = DEFAULT_VIDEO_STATE.vedaVerbose
          }
          if (typeof result.video.lowVramAttention !== 'boolean') {
            result.video.lowVramAttention = DEFAULT_VIDEO_STATE.lowVramAttention
          }
          if (typeof result.video.chunkFeedForward !== 'boolean') {
            result.video.chunkFeedForward = DEFAULT_VIDEO_STATE.chunkFeedForward
          }
          if (typeof result.video.chunkFFChunks !== 'number' || isNaN(result.video.chunkFFChunks)) {
            result.video.chunkFFChunks = DEFAULT_VIDEO_STATE.chunkFFChunks
          }
          if (typeof result.video.chunkFFThreshold !== 'number' || isNaN(result.video.chunkFFThreshold)) {
            result.video.chunkFFThreshold = DEFAULT_VIDEO_STATE.chunkFFThreshold
          }
          // (правка 1089) bounded attention — три-state настройка; всё прочее = дефолт.
          // (правка 1119) 'auto' — валидное значение и не должно съедаться: дефолт
          // стал 'off', а прежняя проверка «не on/off → дефолт» превращала
          // осознанное «Авто» в «выкл» при каждой загрузке.
          if (result.video.boundedAttention !== 'on' && result.video.boundedAttention !== 'off'
            && result.video.boundedAttention !== 'auto') {
            result.video.boundedAttention = DEFAULT_VIDEO_STATE.boundedAttention
          }
          // (правка 1095) размеры кусков: head_chunks 0 (авто по VRAM) либо
          // 1..56 (потолок ноды), boundedTokenChunk 0 (авто) либо 512..32768.
          if (typeof result.video.lowVramHeadChunks !== 'number' || isNaN(result.video.lowVramHeadChunks)) {
            result.video.lowVramHeadChunks = DEFAULT_VIDEO_STATE.lowVramHeadChunks
          }
          result.video.lowVramHeadChunks = result.video.lowVramHeadChunks >= 1
            ? Math.min(56, Math.round(result.video.lowVramHeadChunks))
            : 0
          if (typeof result.video.boundedTokenChunk !== 'number' || isNaN(result.video.boundedTokenChunk)) {
            result.video.boundedTokenChunk = DEFAULT_VIDEO_STATE.boundedTokenChunk
          }
          result.video.boundedTokenChunk = result.video.boundedTokenChunk >= 512
            ? Math.min(32768, Math.round(result.video.boundedTokenChunk))
            : 0
          if (typeof result.video.autoContextWindows !== 'boolean') {
            result.video.autoContextWindows = DEFAULT_VIDEO_STATE.autoContextWindows
          }
          // (правка 1313) старого персиста у поля нет — «auto», как и до правки
          if (result.video.h3Splitting !== 'off') {
            result.video.h3Splitting = DEFAULT_VIDEO_STATE.h3Splitting
          }
          if (typeof result.video.latentUpscaler3D !== 'boolean') {
            result.video.latentUpscaler3D = DEFAULT_VIDEO_STATE.latentUpscaler3D
          }
          /* (правка 1262) бэкенд латентного апскейлера и резкость: старых
             персистов поля не имели — остаётся прежний 3D. Значение вне
             списка (ручная правка, кривое зеркало настроек) тоже сводим к 3D,
             иначе в граф уйдёт неизвестный class_type. */
          if (result.video.latentUpscalerBackend !== '2d' && result.video.latentUpscalerBackend !== '3d') {
            result.video.latentUpscalerBackend = DEFAULT_VIDEO_STATE.latentUpscalerBackend
          }
          if (typeof result.video.latentUpscalerSharpness !== 'number'
            || !Number.isFinite(result.video.latentUpscalerSharpness)) {
            result.video.latentUpscalerSharpness = DEFAULT_VIDEO_STATE.latentUpscalerSharpness
          } else {
            result.video.latentUpscalerSharpness = Math.min(
              SHARPNESS_MAX, Math.max(SHARPNESS_MIN, Math.round(result.video.latentUpscalerSharpness)))
          }
          // (правка 829) Регидрация старых снимков без полей цикла.
          if (typeof result.video.loop !== 'boolean') {
            result.video.loop = DEFAULT_VIDEO_STATE.loop
          }
          if (typeof result.video.loopPadClips !== 'number' || isNaN(result.video.loopPadClips)) {
            result.video.loopPadClips = DEFAULT_VIDEO_STATE.loopPadClips
          } else {
            result.video.loopPadClips = Math.max(1, Math.min(8, Math.round(result.video.loopPadClips)))
          }
          if (result.video.loopViews !== 1 && result.video.loopViews !== 2) {
            result.video.loopViews = DEFAULT_VIDEO_STATE.loopViews
          }
          // (правка 1274) пресеты-добавки: старых персистов полей нет — 'none'
          // (ничего не добавляем, поведение не меняется); неизвестный id
          // (ручная правка настроек) тоже гасим в 'none'.
          const presetKeyCat: Record<string, keyof typeof PROMPT_PRESETS> = {
            presetStyle: 'style', presetGrade: 'grade', presetFilm: 'film',
            presetCamera: 'camera', presetMotion: 'motion',
          }
          for (const [k, cat] of Object.entries(presetKeyCat)) {
            const v = result.video[k]
            const ok = v === PRESET_NONE || (typeof v === 'string' && (v.startsWith('custom-') || PROMPT_PRESETS[cat].some((p) => p.id === v)))
            if (!ok) result.video[k] = PRESET_NONE
          }
          if (!Array.isArray(result.video.refs)) {
            result.video.refs = []
          }
          if (!Array.isArray(result.video.extendClips)) {
            result.video.extendClips = []
          }
          if (!Array.isArray(result.video.extendImageRefs)) {
            result.video.extendImageRefs = []
          }
          if (typeof result.video.extendSourceVideoPath !== 'string') {
            result.video.extendSourceVideoPath = ''
          }
          if (typeof result.video.extendSourceDuration !== 'number' || isNaN(result.video.extendSourceDuration)) {
            result.video.extendSourceDuration = 0
          }
          // (правка 363) регидрация старых persist-снимков без поля
          if (typeof result.video.extendSourceSubfolder !== 'string' && result.video.extendSourceSubfolder !== null) {
            result.video.extendSourceSubfolder = null
          }
          // (правка 385) регидрация старых persist-снимков без поля
          if (typeof result.video.extendSourceName !== 'string' && result.video.extendSourceName !== null) {
            result.video.extendSourceName = null
          }
          // (правка 423) регидрация старых persist-снимков без поля
          if (typeof result.video.extendTwoPass !== 'boolean') {
            result.video.extendTwoPass = DEFAULT_VIDEO_STATE.extendTwoPass
          }
          // (правка 466) регидрация старых persist-снимков без полей Sol-Attn
          for (const k of ['sparseTau', 'sparseStartPercent', 'sparseEndPercent', 'sparseMinTokens', 'sparseExtraTokens'] as const) {
            if (typeof result.video[k] !== 'number' || isNaN(result.video[k])) {
              result.video[k] = DEFAULT_VIDEO_STATE[k]
            }
          }
        }
        return result
      },
      // Persist form values. Preview blob URLs don't survive reload —
      // strip them and rebuild previews from the server-side input files.
      partialize: (state) => ({
        video: {
          ...state.video,
          startFrame: state.video.startFrame ? { ...state.video.startFrame, previewUrl: '' } : null,
          endFrame: state.video.endFrame ? { ...state.video.endFrame, previewUrl: '' } : null,
          refs: state.video.refs.map((r) => ({ ...r, previewUrl: '' })),
          extendImageRefs: state.video.extendImageRefs.map((r) => ({ ...r, previewUrl: '' })),
        },
      }),
    }
  )
)
