import { vhsEncodeInputs, type VideoFormatSettings } from '../video-format' // (правка 386)
import { DEFAULT_DIFFUSION_MODEL } from './model-defaults'
import { PREVIEW_MAX_FRAMES } from './preview-limit'
import { REFINER_LORA_NAME, clampRefinerStrength } from './refiner-lora'
// (правка 1318) Ускорение видео-референсов: константы и подмена узлов CodecOPSD.
import {
  CODEC_REFS_ENCODE_NODE,
  CODEC_REFS_LORA_NODE,
  CODEC_REFS_LORA_NODE_ID,
  type CodecRefsTuning,
  codecRefsLoRAInputs,
  codecRefsSwapEncodeInputs,
} from './codec-refs'
// (правка 1175) Ассеты (RefMod): узлы вставки готовых референс-адаптеров.
import { insertRefMods, type RefModSelection } from './refmod-graph'
// (правка 1164) Тиры разрешений и границы по VRAM — общий справочник API и UI.
import { FREE_MAX_MP_4K, RESOLUTION_TO_ASPECT } from './resolution-tiers'
// (правка 1262) форма узла латентного апскейлера (3D/2D) — одна на все графы
import { latentUpscalerNode, latentUpscalerTitle, type LatentUpscalerBackend } from './latent-upscaler'
import { resolveSeed } from './seed'
import { photoPasses, trimPhotoAV } from './photo-quality'
/**
 * MiniMax H3 Reference-to-Video — Two-Pass Latent Upscaler workflow.
 *
 * Architecture:
 *   Pass 1: Low-res generation (0.2 MP, steps задаются одним слайдером)
 *   Upscale: MinimaxH3LatentUpscaler3D to target resolution (default 0.7 MP)
 *   Pass 2: High-res refinement (3 steps via ManualSigmas)
 *   Decode: Separate VAEDecode (video) + VAEDecodeAudio (audio)
 *
 * Model chain: UNET → [LowVRAM] → [ChunkFF] → [custom LoRAs] → SigmaShift → AttentionBackend → Preview
 * (LowVRAM Attention and Chunk FeedForward are optional, default ON;
 *  SageAttn and SLA patches were removed in favour of --use-ck-attention)
 *
 * Defaults (overridable via MiniMaxH3Params):
 *   - LoRA: customLoras из loras.json (правка 1162: встроенных лор в студии нет)
 *   - Pass 1: сэмплер + планировщик на выбор (default euler / simple, правки 67, 70)
 *     BasicScheduler (steps) — (правка 802) без SplitSigmas, полное расписание
 *   - Pass 2: сэмплер на выбор (default euler, правки 68–69) / ManualSigmas
 *   - Latent Upscaler: «target dimensions» (правка 124), enable_chunking: true (правка 68)
 *   - Pass 2: ManualSigmas (0.9035, 0.6316, 0.3158, 0.0000)
 *   - Low-res: 0.2 MP (default), диапазон 0.2–2 MP (правка 70)
 *   - Optimization nodes SigmaShift + Attention
 *
 *   (правка 124) Разрешение: генерация кратной 32, чуть больше номинала
 *   (16:9 1080p → 1920×1088), в конце — кроп чётко под номинал (1920×1080).
 */

/** (правки 69–70) Валидные к-сэмплеры для обоих проходов — подмножество
 *  KSAMPLER_NAMES установленной сборки ComfyUI (comfy/samplers.py).
 *  Default: euler. */
export const VALID_KSAMPLERS = [
  'er_sde',
  'euler',
  'dpmpp_2m',
  'dpmpp_3m_sde',
  'heun',
  'lcm',
  'res_multistep',
] as const

export const DEFAULT_PASS2_SAMPLER = 'euler'
export const DEFAULT_PASS1_SAMPLER = 'euler'
/** (правка 70) Валидные планировщики pass 1 — SCHEDULER_HANDLERS
 *  установленной сборки ComfyUI (comfy/samplers.py). Default: simple. */
export const PASS1_SCHEDULERS = [
  'sgm_uniform',
  'simple',
  'karras',
  'exponential',
  'ddim_uniform',
  'normal',
  'beta',
  'linear_quadratic',
  'kl_optimal',
] as const

export const DEFAULT_PASS1_SCHEDULER = 'simple'

/**
 * (правки 890, 892) НИЖНЯЯ ГРАНИЦА шагов первого прохода, которую можно выставить
 * вручную — 4. Это пол, а не рекомендация: по умолчанию везде стоит 6 (на 4 шагах
 * при сдвиге sigma 12 траектория иногда не сходится — тряска в «Кадрах», сетка в
 * «Референсах», — но часть сюжетов на 4 шагах работает и экономит время).
 * Кламп ниже 4 оставлен: 2–3 шага результат почти никогда не дают.
 */
export const MIN_FIRST_PASS_STEPS = 4

/** (правка 892) Рекомендуемое (дефолтное) число шагов первого прохода. */
export const DEFAULT_FIRST_PASS_STEPS = 6

/**
 * (правка 1096) Верхняя граница длительности ОДНОГО клипа продления — 150 с.
 * Номер не наш: это потолок ноды MiniMaxH3ReferenceToVideo, у которой вход
 * `length` ограничен 3600 кадрами при 24 fps (ComfyUI/comfy_extras/
 * nodes_minimax_h3.py), а обученный диапазон — 124–362 кадра (5–15 с), то есть
 * длиннее модель работает вне того, на чём тренировалась. Раньше студия держала
 * 30 с (719 кадров = frames_maximum в model-options/route.ts) — пользователи
 * просили больше, поэтому потолок поднят до границ ноды.
 * Суммарной границы на ВСЕ клипы нет намеренно: длинное видео собирается
 * числом карточек, каждая — до EXTEND_CLIP_MAX_SECONDS.
 */
export const EXTEND_CLIP_MAX_SECONDS = 150
export const EXTEND_CLIP_MIN_SECONDS = 3
/** Кадровый потолок окна одного клипа: max `length` ноды (3600), вниз по сетке 17k+5. */
export const EXTEND_CLIP_MAX_FRAMES = 3592 // 17·211 + 5 ≤ 3600

/* ── (правка 1181) Режим «Изображения» ── */

/**
 * Клип, из которого берётся картинка. Минимум кадров H3 — 5: время в латенте
 * квантуется сеткой `align_frame_count` (`length ≡ 5 (mod 17)`, а
 * `temporal_shape()` клампит вход к 5 — патч ядра
 * comfy_extras/nodes_minimax_h3.py), поэтому «изображение» — это ОДИН КАДР
 * короткого клипа (какой именно — PHOTO_FRAME_INDEX).
 *
 * (правка 1414) 22 — исходная длина до обрезки латента по настройке качества.
 * (правка 1186) Клип картинки — 22 кадра, а не 5: следующая легальная ступень
 * сетки 17n+5 (дальше 39, 56…; между 5 и 22 ничего нет). Кадров больше — больше
 * временного контекста и у DiT, и у причинного VAE, и первый кадр перестаёт
 * быть «недогретым»: на 5 кадрах он давал детали хуже, чем кадр из нормального
 * видео. Цена — латент t=2 → t=7 (`video_latent_t`), т.е. примерно ×3.5
 * токенов attention/FFN за проход.
 */
export const PHOTO_FRAMES = 22
/**
 * Длительность, дающая ровно PHOTO_FRAMES кадров и в TS (framesForDuration),
 * и в ноде '46:19' (`max(5, round(a*24)) + (5 - …%17)%17`): 22/24 с →
 * round(22)=22, а 22 ≡ 5 (mod 17), поэтому выравнивание не добавляет кадров.
 * (Было 0.2 с = 5 кадров; 0.25 с промахивалась: round(6)=6 → 22 кадра.)
 */
export const PHOTO_DURATION_SECONDS = 22 / 24
/**
 * Шаги первого (чернового) прохода в «Изображениях» — те же 6, что и в
 * двухпроходной «Генерации» (правка 1181).
 */
export const DEFAULT_PHOTO_STEPS = 6
/**
 * Sigma-профиль второго прохода в «Изображениях». (правка 1290) — '5step':
 * на статичном кадре 3 шага (как в эталонном видео) недотягивают микродетали,
 * а шаг на 22-кадровом графе дёшев. Видео по умолчанию остаётся на '3step'.
 */
export const DEFAULT_PHOTO_SIGMA_VARIANT = '5step'
/** Подпапка вывода картинок в ComfyUI `output/` (галерея фильтрует по ней). */
export const PHOTO_OUTPUT_SUBFOLDER = 'photos'
/**
 * Какой кадр клипа становится картинкой: 0 = ПЕРВЫЙ.
 * (правка 1183) Пробовали брать последний (`-1`) — на живых прогонах он оказался
 * ХУЖЕ первого: к концу короткого клипа модель успевает «поплыть» (плывёт поза и
 * фон), а детали при этом не лучше. (правка 1186) Вместо смены кадра удлинили
 * сам клип (PHOTO_FRAMES = 22), так что первый кадр теперь рисуется уже с
 * полным временным контекстом.
 * `ImageFromBatch` понимает и отрицательный индекс (`batch_index += batch_size`,
 * comfy_extras/nodes_images.py) — -1 вернёт экспериментальный последний кадр.
 */
export const PHOTO_FRAME_INDEX = 0
/**
 * (правка 1208) Хвост, который сервер приписывает к промпту ТОЛЬКО на проводе
 * (в поле формы, истории промптов и сайдкаре `.meta.json` его нет — иначе
 * «Повторить» наращивал бы хвост по кругу). H3 — видеомодель: без явного
 * «стоп-кадр» она склонна дорисовывать начало движения в первом кадре, а нам
 * нужна застывшая картинка.
 */
export const PHOTO_PROMPT_SUFFIX = 'still frame, frozen moment, no motion, a single static image'
/**
 * (правка 1188) Превью в «Изображениях» — ОДИН кадр, а не мини-анимация.
 * KJ ModelPreviewOverrideKJ при preview_frames=1 декодирует и отправляет
 * одиночный JPEG (`animate_video = preview_frames > 1`), поэтому живая карточка
 * показывает ровно тот кадр, который потом станет PNG, и tiny-VAE на каждом
 * шаге декодирует 1 кадр вместо 8.
 */
export const PHOTO_PREVIEW_FRAMES = 1

/* ── (правка 399) Veda Sparse Attention — настройки ноды ── */

/**
 * Спарсити вида '90%' (или целое число тайлов) → строка `${n}%`, кламп 0..95.
 * Нечитаемое значение → `${def}%`.
 */
export function clampVedaSparsity(v: unknown, def: number): string {
  let n: number
  if (typeof v === 'number') n = v
  else if (typeof v === 'string') n = Number.parseFloat(v.replace('%', '').trim())
  else n = NaN
  if (!Number.isFinite(n)) n = def
  n = Math.min(95, Math.max(0, Math.round(n)))
  return `${n}%`
}

/**
 * Список «0, 1, 47-49» (0-based блоки/шаги): цифры, запятые, дефисы, пробелы.
 * Что-либо ещё → '' (нода использует свой дефолт).
 */
export function sanitizeVedaIndexList(v: unknown): string {
  if (typeof v !== 'string') return ''
  const t = v.trim()
  return /^[\d\s,\-]*$/.test(t) ? t : ''
}

export interface MiniMaxH3Params {
  prompt: string
  /** Uploaded image filenames in ComfyUI input/ (max 9). */
  refImages: string[]
  /**
   * (правка 1175) Ассеты (RefMod) — готовые `.safetensors` из
   * `models/refmods`, которые дописываются в родную референс-цепочку H3.
   * `id` — относительный путь без расширения (как его видит ноды пака).
   * Пусто/undefined → в графе нет ни одного узла RefMod.
   */
  refMods?: RefModSelection[]
  /** (правка 146) Режим генерации:
   *  • 'ref' — референсы (как раньше, default): refImages/refVideos/refAudios
   *    через MiniMaxH3ReferenceToVideo;
   *  • 't2v' — только текст: MiniMaxH3ImageToVideo без кадров;
   *  • 'flf' — первый/последний кадр: MiniMaxH3ImageToVideo + firstFrame/lastFrame;
   *  • 'extend' — продление видео: цепочка клипов через MiniMaxH3Extender
   *    (tritant) + MiniMaxH3MotionContextDiskFinalDecode.
   *  В t2v/flf аудио-референсы подаются через цепочку MiniMaxH3AddGuide
   *  (у самой ноды аудио-входов нет). */
  mode?: 'ref' | 't2v' | 'flf' | 'extend'
  /**
   * (правка 1181) «Изображения»: тот же граф, но вывод — PNG, а не mp4.
   * (правка 1414) Заготовка на 22 кадра сокращается по photoQuality. `mode`
   * остаётся 'ref' или 't2v' — цепочки референсов/ассетов не меняются.
   */
  photoMode?: boolean
  photoQuality?: string
  /** (правка 161) extend: клипы для продления. Каждый клип — промпт + длительность + seed. */
  extendClips?: Array<{ prompt: string; duration: number; seed: number }>
  /** (правка 161) extend: имена файлов-рефов для метаданных («Повторить»).
   *  Для самой генерации используется extendRefDescriptors. */
  extendRefs?: string[]
  /** (правка 161) extend: descriptors картинок-рефов, загруженные в
   *  внутренний кэш Extender-ноды через /h3_extender/ref/upload.
   *  Каждый descriptor — {id: 64-hex, width, height, ...}. До 9 штук. */
  extendRefDescriptors?: Array<Record<string, unknown> & { id: string }>
  /** extend: имя исходного видео в ComfyUI input/ — подаётся через
   *  LoadVideo → GetVideoComponents → ref_video_1 (IMAGE frame batch).
   *  Нода использует его как reference video для продления. */
  extendSourceVideo?: string
  /** (правка 254) extend: фактическое число кадров исходника (ffprobe в
   *  роуте). План хвоста клампится к нему: LatentCut молча урезает латент
   *  короче плана, а маска считалась от плана → сдвиг preserved-зоны и
   *  «чистый шум» в начале клипа. */
  extendSourceFrames?: number
  /** (правка 385, ОТКАЧЕНА правкой 417) extend: путь к ЛАТЕНТУ исходника.
   *  Латент-пайплайн extend (сид/голова/комбайн из первозданного латента)
   *  откачен по результатам тестов (реплей исходника в белой зоне клипа);
   *  extend снова целиком mp4-based. Поля оставлены в интерфейсе для
   *  совместимости метаданных старых джобов — билдером НЕ используются. */
  extendSourceLatent?: string
  /** (правка 385, ОТКАЧЕНА правкой 417) Не используется, см. extendSourceLatent. */
  extendSourceTokens?: number
  /** (правка 385, ОТКАЧЕНА правкой 417) Не используется, см. extendSourceLatent. */
  extendSourceAudioSteps?: number
  /** (правка 420) extend: путь к .latent исходника (относительно output/) —
   *  НЕ для генерации (сид остаётся пиксельным, правка 409/419), а только
   *  для ПОСТ-СБОРКИ combined-латента ПОСЛЕ сэмплеров: латент итога
   *  склейки сохраняется одним файлом для lossless-рефайна/апскейла.
   *  Нет файла — исходник энкодится целиком один раз в графе. */
  extendSourceLatentFile?: string
  /** (правка 1044) Реальная spatial-канва latent-файла в пикселях (из шапки).
   *  У генераций с финальным crop она может быть больше mp4 (например,
   *  latent 704×288, mp4 672×288). Перед пост-сборкой extend такой латент
   *  центрированно обрезается до целевой канвы, иначе LatentConcat падает:
   *  Expected size 44 but got 42. */
  extendSourceLatentWidth?: number
  extendSourceLatentHeight?: number
  /** extend: число overlap-кадров между клипами (24 fps). Default 48 (2 sec). */
  extendOverlapFrames?: number
  /** (правка 423) extend: двухпроходный режим — клипы генерятся на low-res
   *  канве (lowResMP), затем каждый апскейлится LatentUpscaler3D до размера
   *  исходника и дорисовывается pass-2 сэмплером (ManualSigmas sigmaVariant).
   *  Default false = однопроходная схема (правка 247). */
  extendTwoPass?: boolean
  /** (правка 146) flf: имя файла первого кадра в ComfyUI input/. */
  firstFrame?: string
  /** (правка 146) flf: имя файла последнего кадра в ComfyUI input/ (опционально). */
  lastFrame?: string
  /** (правка 152) flf: ширина первого кадра в пикселях (для aspect ratio, чтобы не растягивать). */
  firstFrameWidth?: number
  /** (правка 152) flf: высота первого кадра в пикселях. */
  firstFrameHeight?: number
  /** Aspect ratio string for ResolutionSelector (e.g., "16:9", "21:9 (Ultrawide)"). */
  aspectRatio: string
  /** Duration in seconds */
  duration: number
  /** Seed (-1 = random) */
  seed: number
  /** Target megapixels for the latent upscaler output (default 0.7 ≈ 720p).
   *  (правка 124) Используется только в режиме свободного разрешения —
   *  при заданных targetDimensions приоритет у точных размеров. */
  finalResolution?: number
  /** Пайплайн: 'draft' — один проход на черновой low-res канве (быстрый отбор
   *  идей, апгрейд — вкладкой Refine); 'full' (default) — два прохода
   *  (low-res → LatentUpscaler3D → Pass 2), как раньше. */
  pipeline?: 'draft' | 'full'
  /** Шаги единственного прохода в пайплайне 'draft' (default 6;
   *  (правки 890, 892) вручную — от MIN_FIRST_PASS_STEPS = 4). */
  draftSteps?: number
  /** (правка 124) Точные номинальные (финальные) размеры видео, напр.
   *  1920×1080 для 16:9 1080p. Ставятся для пресетов качества: апскейлер
   *  работает в режиме «target dimensions» (gen = ceil32(nominal)), итог —
   *  центрированный кроп до nominalW×nominalH. */
  targetDimensions?: { width: number; height: number }
  /** Low-res pass 1 resolution in MP (default 0.2, диапазон 0.2–2, правка 70). */
  lowResMP?: number
  /**
   * (правка 802) Шаги Pass 1 — единственный счётчик: расписание
   * BasicScheduler строится ровно на столько сигм, сплита больше нет.
   * Default 6, max 30.
   */
  firstSamplerSteps?: number
  /**
   * @deprecated (правка 802) Сплит сигм убран — параметр игнорируется.
   * Оставлен, чтобы не ломать сохранённые состояния/метаданные.
   */
  firstSamplerTotalSteps?: number
  /**
   * (правка 719) Шаги клипа в режиме продления. В Extend это НЕ точка
   * сплита: там один BasicScheduler на клип (denoise = 1, сплита нет).
   * По умолчанию 4 — как в эталонном extend-воркфлоу.
   */
  extendClipSteps?: number
  /** Pass 2 sigma variant: '3step' | '4step' | '5step' | '6step' | '7step'. Default '3step'. */
  sigmaVariant?: string
  /** (правка 69) Pass 2 sampler (default 'euler'). Must be one of VALID_KSAMPLERS. */
  pass2Sampler?: string
  /** (правка 70) Pass 1 sampler (default 'euler'). Must be one of VALID_KSAMPLERS. */
  pass1Sampler?: string
  /** (правка 70) Pass 1 scheduler (default 'simple'). Must be one of PASS1_SCHEDULERS. */
  pass1Scheduler?: string
  /** (правка 168) Разреженное внимание (Sol-Attn) — ускоряет длинные последовательности.
   *  Короткие (< min_tokens) остаются плотными автоматически. Default true. */
  sparseAttention?: boolean
  /** (правка 301) Veda Sparse Attention — обученный предиктор. Default false.
   *  Если true, заменяет Sol-Attn. */
  vedaAttention?: boolean
  /** (правка 399) Veda: спарсити генерации, строка 'N%' (50–95, default '90%'). */
  vedaGeneratedSparsity?: string
  /** (правка 399) Veda: спарсити референсов, 'N%' (0–95, default '90%'; 0% = полное внимание к референсам). */
  vedaReferenceSparsity?: string
  /** (правка 399) Veda: 0-based блоки DiT с полным вниманием («0, 1, 47-49»; '' = все sparse). */
  vedaFullAttentionLayers?: string
  /** (правка 399) Veda: 0-based шаги сэмплера с полным вниманием («0, 1»; '' = нет). */
  vedaFullAttentionSteps?: string
  /** (правка 399) Veda: подробный лог (default false). */
  vedaVerbose?: boolean
  /** (правка 168) Sol-Attn: порог разреженности (0–4, default 1.3). */
  sparseTau?: number
  /** (правка 466) Sol-Attn: start_percent (default 0.2). */
  sparseStartPercent?: number
  /** (правка 466) Sol-Attn: end_percent (default 1.0). */
  sparseEndPercent?: number
  /** (правка 466) Sol-Attn: min_tokens (default 12288). */
  sparseMinTokens?: number
  /** (правка 466) Sol-Attn: extra_tokens (default 256). */
  sparseExtraTokens?: number
  /** Enable MiniMaxLowVRAMAttention (head-chunked attention, saves VRAM). Default true. */
  lowVramAttention?: boolean
  /** (правка 1088) Bounded attention: QKV/attention/out_proj блоками по токенам.
   *  Включается роутом на картах <12 ГБ; на 8 ГБ это единственный способ
   *  провести pass 2 в 1080p без тайлов. */
  boundedAttention?: boolean
  /** Enable MiniMaxChunkFeedForward (chunked FFN, saves VRAM on long sequences). Default true. */
  chunkFeedForward?: boolean
  /** ChunkFF: number of feed-forward chunks (default 2). */
  chunkFFChunks?: number
  /** ChunkFF: sequence length threshold above which chunking kicks in (default 4096). */
  chunkFFThreshold?: number
  /** (правка 1095) MiniMaxLowVRAMAttention: число групп голов (head_chunks,
   *  дефолт 4, максимум 56). Больше групп — меньше транзиенты ядра attention при
   *  той же математике; платим числом запусков ядра. */
  lowVramHeadChunks?: number
  /**
   * (правка 1312) Вердикт autotuneH3Chunks: задача влезает без поблочного
   * attention. Тогда авто-группы голов остаются 4, а FFN режется по цели
   * 1.4 ГБ — на 8–12 ГБ это и есть та цена, которую платили за «всегда
   * защищённый» профиль даже на 480p.
   */
  vramFitsFull?: boolean
  /**
   * (правка 1313) Общий выключатель дробления из настроек: 'off' — в граф не
   * ставятся ни MiniMaxLowVRAMAttention, ни MiniMaxStudioBoundedAttention, ни
   * MiniMaxChunkFeedForward (авто-временные окна снимает роут).
   */
  h3Splitting?: 'auto' | 'off'
  /**
   * (правка 1318) Ускорение видео-референсов CodecOPSD (внешние ноды, ставит
   * пользователь). true — в режиме «ref» вместо MiniMaxH3ReferenceToVideo
   * ставится CodecOPSDRef2VAEncode, а в цепочку патчей модели ПОСЛЕ
   * пользовательских LoRA добавляется CodecOPSDLoRA. Решает роут
   * (`decideCodecRefs`): настройка включена + у задачи есть видео-референс +
   * обе ноды зарегистрированы в запущенном ComfyUI + файл LoRA на месте.
   * Без видео-референса узел не подменяется никогда.
   */
  codecRefs?: boolean
  /**
   * (правка 1318) «Видео-референс подключат ПОСЛЕ сборки графа». Нужно
   * режиму ControlNet: его контрольное видео становится `ref_video_0` уже в
   * controlnet-template (файл карты рождается внутри графа), поэтому на момент
   * сборки счётчик видео-рефов пустой, но прореживать всё равно есть что.
   * Без этого флага подмена в ControlNet никогда бы не включилась.
   */
  codecRefsVideoRef?: boolean
  /**
   * (правка 1322) Ручки ускорения (режим/доля прореживания, сила LoRA, размеры
   * референсов, точность VLM, SageAttention) — приходят из Настроек программы.
   * Не заданы = заводской рецепт автора.
   */
  codecRefsTuning?: Partial<CodecRefsTuning>
  /** (правка 1095) MiniMaxStudioBoundedAttention: размер куска токенов
   *  (token_chunk). 0/undefined — авторазмер по VRAM (boundedTokenChunk): на
   *  больших картах крупнее кусок = меньше прогонов qkv_proj = быстрее. */
  boundedTokenChunk?: number
  /** (правка 1095) Полная VRAM карты (ГБ) — для авторазмера token_chunk; null —
   *  неизвестна (тогда авторазмер берёт консервативный бюджет 12 ГБ). */
  vramTotalGb?: number | null
  /** (правка 806) MinimaxH3LatentUpscaler3D между pass 1 и pass 2. Default true;
   *  false — простое растягивание латента (core LatentUpscale) вместо обученного
   *  3D-апскейлера: быстрее и без загрузки модели в VRAM, но качество хуже. */
  latentUpscaler3D?: boolean
  /** (правка 1262) Чем апскейлить латент: '2d' (default, правка 1263) или '3d'.
   *  Приходит из настроек («Оптимизация»), на вкладках генерации переключателя нет. */
  latentUpscalerBackend?: LatentUpscalerBackend
  /** (правка 1262) Резкость 2D-апскейлера 1–6 (1 = ближе к эталону). У 3D
   *  такой ручки нет, поле игнорируется при backend '3d'. */
  latentUpscalerSharpness?: number

  /* ── Video references (max 3) ── */
  /** Video filenames in ComfyUI input/. Each produces IMAGE frames for ref_video_N. */
  refVideos?: Array<{ path: string; includeAudio?: boolean; /** (правка 493) флаг «сжать до 480p» — обрабатывает роут /api/comfy/generate (подменяет path на сжатую копию), шаблон его не видит. */ compress?: boolean }>
  /* ── Standalone audio references (max 3) ── */
  /** Audio filenames in ComfyUI input/. Each maps to ref_audio_N. */
  refAudios?: string[]
  /** ref-режим: подать аудио-рефы как Audio Guide (якорь на кадре 0), а не
   *  только как ref_audios. Включается галочкой «сохранить оригинальный звук
   *  + вести по нему»; вместе с этим server-side заменяет итоговую дорожку. */
  audioGuide?: boolean
  /** Заменить итоговую аудиодорожку оригинальной (после done). */
  keepOriginalAudio?: boolean
  /** (правка 326) Обрезки аудио-рефов (параллельно refAudios): задано →
      между LoadAudio и потребителем вставляется MiniMaxStudioAudioTrim.
      Обрезка виртуальная (тензор), копии файлов не создаются. */
  refAudioTrims?: Array<{ start: number; end: number | null } | undefined>
  /** (правка 694, ОТМЕНЕНА правкой 918) Громкость аудио-рефов (0–1) для графа.
       Ползунок в редакторе обрезки теперь только для прослушивания, поэтому в
       генерацию дорожка всегда идёт со 100% уровнем. Поле оставлено: старые
       сайдкары («Повторить») и очереди могут его присылать — оно игнорируется. */
  refAudioVolumes?: Array<number | undefined>
  /* ── Custom LoRAs ── */
  /** Custom LoRAs to apply (правка 1162: встроенных лор нет, цепочка
   *  начинается сразу с пользовательских лор). */
  /**
   * (правка 1153) Сила refiner-LoRA Open-Regenerate 2K для Pass 2
   * двухпроходной генерации (0 = выключена). Патчим ТОЛЬКО pass 2:
   * pass 1 должен рисовать затравку без неё.
   */
  refinerLoraStrength?: number
  /** (правка 1153) Значение ползунка «Детализация» из UI (0..2); сервер
   *  превращает его в refinerLoraStrength, если режим это поддерживает. */
  refinerDetail?: number
  customLoras?: Array<{ name: string; strength: number }>
  /** Diffusion model filename (default — из model-defaults.ts: FastH3 VSA DataFree int8 convrot). */
  diffusionModel?: string
  /** (правка 91) Подпапка вывода (папка проекта галереи; '' = общая).
   *  Уходит в filename_prefix ноды VHS_VideoCombine как «folder/Minimax_Studio». */
  outputSubfolder?: string
  /** (правка 58) Reference image sizing mode (node input ref_image_size):
   *  'match' — shrink refs to the generation pixel area (default, faster);
   *  'max' — 2048px short edge for best identity fidelity (slower). */
  refImageSize?: 'match' | 'max'
  /** (правка 386) Формат/качество видео-выхода ([video] config.ini; сервер
   *  передаёт при сборке джоба, undefined = дефолт h264/CRF 12). */
  videoFormat?: VideoFormatSettings
  /** (правка 829) «Зациклено»: бесшовный цикл — конец переходит в начало.
   *  Модель патчится MiniMaxStudioLoop (круговой латент-паддинг: сэмплер
   *  видит латент с обёрнутыми клипами по краям), а декод идёт через
   *  MiniMaxStudioLoopDecode — на выходе ровно length−5 кадров (17k) и
   *  звук той же длины. Недоступно в режиме 'extend'. */
  loop?: boolean
  /** (правка 829) «Зациклено»: клипов по 17 кадров обёрнутого контекста с
   *  каждой стороны цикла (default 1, 1–8). Больше — чище стык, дольше
   *  сэмплинг. При pad 1 длина > 328 кадров выходит за обученный диапазон
   *  H3 (362 кадра уже после паддинга). */
  loopPadClips?: number
  /** (правка 829) «Зациклено»: 2 (default) — второй вид со сдвигом на
   *  полцикла для звука (убирает «кашу»/перегруз на стыке, ~1.8× времени
   *  сэмплинга); 1 — один вид. */
  loopViews?: number
  /** (правка 1131) Временные окна модели (MiniMaxH3ContextWindows) для
   *  «Генерации»: length/overlap в РЕАЛЬНЫХ кадрах, форма 17n+5. Сервер
   *  заполняет это поле по VRAM-плану (h3-vram-plan.ts), когда клип не
   *  влезает в бюджет одним окном. Математика та же, пик зависит от окна,
   *  а не от всей длины. Несовместимо с loop (там своя обёртка латента). */
  contextWindow?: { length: number; overlap: number }
  /** (правка 1419) Pass 1 идёт по отдельной ветке цепочки модели без
   *  MiniMaxH3ContextWindows: сервер ставит true, когда прогноз пика Pass 1
   *  (низкая канва, полная длина) укладывается в бюджет. Окна остаются только
   *  у Pass 2; если Pass 1 сам не влезает — false, окна у обоих проходов. */
  pass1NoWindow?: boolean
  /** (правка 1133) Живое превью шагов: false — узлы ModelPreviewOverrideKJ
   *  в граф не ставятся (настройка «Живое превью» в Оптимизации). */
  previewEnabled?: boolean
}

/** Node IDs for reference images (up to 9). */
const REF_IMAGE_NODE_IDS = ['101', '399', '401', '403', '405', '407', '409', '411', '413'] as const

/** Node IDs for reference videos (up to 3) — VHS_LoadVideo nodes. */
const REF_VIDEO_NODE_IDS = ['501', '502', '503'] as const

/** Node IDs for standalone audio references (up to 3) — LoadAudio nodes. */
const REF_AUDIO_NODE_IDS = ['510', '511', '512'] as const

/** (правка 146) flf: LoadImage-ноды первого/последнего кадра. */
const FIRST_FRAME_NODE_ID = '105'
const LAST_FRAME_NODE_ID = '107'

/** (правка 146) t2v/flf: цепочка MiniMaxH3AddGuide для аудио-референсов (до 3). */
const AUDIO_GUIDE_NODE_IDS = ['46:50', '46:51', '46:52'] as const

/**
 * Parse an aspect-ratio string "A:B" (decimals allowed, e.g. "2.35:1",
 * decorations like "(Ultrawide)" ignored) → [rw, rh].
 */
function parseAspect(s: string): [number, number] {
  const m = s.match(/^(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)/)
  if (!m) return [16, 9]
  return [parseFloat(m[1]), parseFloat(m[2])]
}

/**
 * EXACT math of ComfyUI's ResolutionSelector node (comfy_extras/
 * nodes_resolution.py): megapixels are BINARY (MP × 1024 × 1024), results
 * aligned to `multiple`. Doing it here (instead of wiring the node) allows
 * ANY aspect ratio — including "2.35:1", which the node's combo does not
 * offer (it silently collapsed to 21:9 before).
 */
export function selectResolution(
  aspect: string,
  megapixels: number,
  multiple = 32,
): { w: number; h: number } {
  const [rw, rh] = parseAspect(aspect)
  const total = megapixels * 1024 * 1024
  const scale = Math.sqrt(total / (rw * rh))
  const w = Math.round((rw * scale) / multiple) * multiple
  const h = Math.round((rh * scale) / multiple) * multiple
  return { w: Math.max(multiple, w), h: Math.max(multiple, h) }
}

/* ─── (правка 124) Точные соотношения сторон + ТОЧНОЕ итоговое разрешение ───
 *
 * Логика по запросу юзера (правка 124): сначала — разрешение генерации,
 * кратное 32 и чуть больше номинала; потом — генерация; в конце — точная
 * подгонка под выбранное соотношение + качество:
 *   1) номинал = ТОЧНО выбранное соотношение + качество
 *      (16:9 + 1080p → 1920×1080; короткая сторона = число «p»);
 *   2) gen-разрешение = номинал, поднятый по каждой оси до кратного 32
 *      (1920×1080 → 1920×1088) — анти-бандинг/VAE сохраняются;
 *   3) апскейлер работает в режиме «target dimensions» — выдаёт ровно
 *      genW×genH независимо от пропорции pass 1 (megapixels-mode держал
 *      пропорцию pass 1 и округлял оси независимо — из-за этого 16:9
 *      давало 1952×1098 и т.п.);
 *   4) в конце центрированный кроп ImageCrop genW×genH → номинал
 *      (1920×1088 → 1920×1080). Итог: видео ЧЁТКО 16:9 1080p.
 *
 * Свободное разрешение (MP) идёт вторым путём (finalDimsFromMegapixels):
 * генерация — по бинарным MP узла (MP×1024×1024), итог — максимальный
 * вписанный прямоугольник с точным соотношением (чётные стороны, yuv420p).
 *
 * computeFinalDimensions / finalDimsFromMegapixels — ЕДИНЫЙ источник
 * истины: workflow (target dimensions + ImageCrop), метаданные
 * (pending-meta, use-video-gen) и UI-бейджи — везде один и тот же результат.
 */

function gcd(a: number, b: number): number {
  a = Math.abs(a); b = Math.abs(b)
  while (b) { const t = a % b; a = b; b = t }
  return a || 1
}

/** Приводит дробное соотношение ("2.35:1") к несократимой целочисленной
 *  паре (47:20) — нужно для точного расчёта кропа. (правка 121) */
export function aspectToInts(aspect: string): [number, number] {
  const [rw, rh] = parseAspect(aspect)
  const dec = (v: number) => {
    const s = String(v)
    const i = s.indexOf('.')
    return i < 0 ? 0 : Math.min(6, s.length - i - 1)
  }
  const f = Math.pow(10, Math.max(dec(rw), dec(rh)))
  const w = Math.round(rw * f)
  const h = Math.round(rh * f)
  const g = gcd(w, h)
  return [w / g, h / g]
}

/** Python round() = half-to-even (узел апскейлера на Python). (правка 121) */
function pyRound(x: number): number {
  const f = Math.floor(x)
  const frac = x - f
  if (frac > 0.5) return f + 1
  if (frac < 0.5) return f
  return f % 2 === 0 ? f : f + 1
}

/** Округление к чётному (yuv420p). (правка 124) */
function roundToEven(n: number): number {
  const r = Math.round(n)
  return r % 2 === 0 ? r : r + 1
}

/**
 * (правка 124) Номинальные (финальные) размеры: короткая сторона = shortSide,
 * длинная = короткая × (rw/rh), округлённая до чётной (yuv420p).
 * 16:9 + 1080 → 1920×1080; 21:9 + 480 → 1120×480. Соотношение ТОЧНОЕ.
 */
export function nominalDimensions(aspect: string, shortSide: number): { w: number; h: number } {
  const [rw, rh] = parseAspect(aspect)
  const ratio = rw / rh
  if (ratio >= 1) {
    return { w: roundToEven(shortSide * ratio), h: roundToEven(shortSide) }
  }
  return { w: roundToEven(shortSide), h: roundToEven(shortSide / ratio) }
}

/**
 * (правка 157) flf-номинал: короткая сторона = заданный p (480/720/1080),
 * длинная = p × (fw/fh) — ТОЧНАЯ пропорция первого кадра (без квантования
 * к стандартным 16:9/9:16/…). Короткая сторона округляется до чётной
 * (yuv420p), чтобы итог всегда был кратно 2.
 *
 * В отличие от nominalDimensions() (которая квантует к ближайшему
 * стандартному соотношению), здесь пропорция берётся напрямую из размеров
 * кадра — горизонтальный кадр всегда даёт горизонтальное видео и т.д.
 */
export function flfNominalDimensions(
  shortSide: number,
  frameW: number,
  frameH: number,
): { w: number; h: number } {
  if (frameW >= frameH) {
    const h = roundToEven(shortSide)
    return { w: roundToEven(shortSide * (frameW / frameH)), h }
  }
  const w = roundToEven(shortSide)
  return { w, h: roundToEven(shortSide * (frameH / frameW)) }
}

/**
 * (правка 887) flf-номинал в свободном режиме: НЕ короткая сторона из пресета,
 * а общий размер в мегапикселях; пропорция — ТОЧНАЯ из первого кадра (как у
 * flfNominalDimensions). Стороны округляются до чётных (yuv420p), нижняя
 * граница 0.2 MP — как у ползунка «Свободное разрешение».
 * (правка 1092) Верхняя граница — FREE_MAX_MP: во flf pass 1 = pass 2
 * (singleCanvas), поэтому большая канва стоит сразу полного бюджета.
 */
export function flfNominalFromMegapixels(
  frameW: number,
  frameH: number,
  megapixels: number,
): { w: number; h: number } {
  const targetPx = Math.min(FREE_MAX_MP, Math.max(0.2, megapixels)) * 1024 * 1024
  const ratio = frameW / frameH
  if (ratio >= 1) {
    const h = Math.sqrt(targetPx / ratio)
    return { w: roundToEven(h * ratio), h: roundToEven(h) }
  }
  const w = Math.sqrt(targetPx * ratio)
  return { w: roundToEven(w), h: roundToEven(w / ratio) }
}

/**
 * (правка 930) Единая точка расчёта «канва генерации → итоговый файл» для
 * вкладки «Генерация» (и для single-pass режимов тоже). Раньше здесь было
 * три независимых копии (шаблон, use-video-gen, pending-meta), и в
 * однопроходных режимах («Кадры», «Драфт») расчёт начинался с УЖЕ округлённого
 * до 32 канваса → gen == out → кроп отключался, и вместо пресета 1080p
 * выходило 1920×1088 (в «Кадрах» 864×480 вместо 854×480).
 *
 * Правила:
 *  • пресет качества (targetDimensions = номинал, напр. 1920×1080) →
 *    генерация ceil32 (1920×1088), итог — ровно номинал через кроп;
 *  • свободное разрешение (MP-ползунок) → прежний путь finalDimsFromMegapixels
 *    (вписанный прямоугольник точного соотношения); в однопроходном режиме без
 *    пресета — как раньше, без кропа (округлённый MP-канвас и есть итог).
 */
export function resolveGenerationFinalDims(opts: {
  targetDimensions?: { width: number; height: number }
  aspect: string
  finalResMP: number
  singleCanvas: boolean
}): FinalDimensions {
  if (opts.targetDimensions) {
    return computeFinalDimensions(opts.targetDimensions.width, opts.targetDimensions.height)
  }
  if (opts.singleCanvas) {
    const r = selectResolution(opts.aspect, opts.finalResMP)
    return computeFinalDimensions(r.w, r.h)
  }
  return finalDimsFromMegapixels(opts.aspect, opts.finalResMP)
}

export interface FinalDimensions {
  /** Размеры, которые реально выдаст апскейлер (кратные 32, ≥ номинала). */
  genW: number
  genH: number
  /** Смещение центрального кропа (0 — кроп не нужен). */
  cropX: number
  cropY: number
  /** Итоговые размеры видео ПОСЛЕ кропа — точный номинал. */
  outW: number
  outH: number
}

/**
 * (правка 124) ЕДИНЫЙ источник истины для итоговых размеров видео.
 * Генерация = номинал, поднятый по каждой оси до кратного 32 (чуть больше
 * номинала, кратность 32 сохранена); итог = номинал через центрированный
 * кроп (ImageCrop). Используется workflow (upscaler «target dimensions» +
 * ImageCrop), метаданными (pending-meta, use-video-gen) и UI-бейджами —
 * везде один и тот же результат.
 */
export function computeFinalDimensions(
  nominalW: number,
  nominalH: number,
  multiple: number = 32,
): FinalDimensions {
  const genW = Math.max(multiple, Math.ceil(nominalW / multiple) * multiple)
  const genH = Math.max(multiple, Math.ceil(nominalH / multiple) * multiple)
  const outW = Math.min(Math.max(2, nominalW), genW)
  const outH = Math.min(Math.max(2, nominalH), genH)
  return {
    genW,
    genH,
    cropX: Math.floor((genW - outW) / 2),
    cropY: Math.floor((genH - outH) / 2),
    outW,
    outH,
  }
}

/**
 * (правка 124) Путь свободного разрешения (MP): размеры генерации —
 * та же формула, что у узла MinimaxH3LatentUpscaler3D (режим MEGAPIXELS:
 * бинарные MP × 1024×1024, Python round до кратного 32); итог —
 * максимальный вписанный прямоугольник с ТОЧНЫМ соотношением и чётными
 * сторонами (yuv420p). Узел получает эти gen-размеры в режиме
 * «target dimensions», поэтому его выход совпадает с расчётом 1:1.
 *
 * (правки 121, 124) Floor 0.2 MP: pass 1 фиксирован на 0.2 MP, а узел
 * апскейлера запрещает уменьшение (effective_scale < 1.0 и выход < вход
 * → ValueError). 0.2 MP — нижняя граница ползунка «Свободное разрешение»;
 * при floor = 0.2 gen всегда ≥ pass 1 (равенство → узел проходит early-return,
 * кроп всё равно даёт точное соотношение). Было Math.max(1, mp) — молча
 * поднимало любое <1 MP до 1 MP (бейдж «0.70 MP» генерил 1 MP — не так).
 */
export function finalDimsFromMegapixels(
  aspect: string,
  megapixels: number,
  multiple: number = 32,
): FinalDimensions {
  const [rw, rh] = parseAspect(aspect)
  const ratio = rw / rh
  // (правка 1092) Цель зажимается сверху FREE_MAX_MP: и UI, и сервер идут
  // через эту функцию, поэтому подпись в карточке всегда равна реальной канве.
  const targetPixels = Math.min(FREE_MAX_MP, Math.max(0.2, megapixels)) * 1024 * 1024
  const hT = Math.sqrt(targetPixels / ratio)
  const wT = hT * ratio
  const genW = Math.max(multiple, pyRound(wT / multiple) * multiple)
  const genH = Math.max(multiple, pyRound(hT / multiple) * multiple)
  const [aw, ah] = aspectToInts(aspect)
  let k = Math.min(Math.floor(genW / aw), Math.floor(genH / ah))
  if (aw % 2 !== 0 || ah % 2 !== 0) k = Math.floor(k / 2) * 2 // обе стороны чётные
  if (k < 1) k = 1
  const outW = aw * k
  const outH = ah * k
  return {
    genW,
    genH,
    cropX: Math.floor((genW - outW) / 2),
    cropY: Math.floor((genH - outH) / 2),
    outW,
    outH,
  }
}

/**
 * (правка 808) Размеры для core-ноды LatentUpscale в H3-цепочке (обход
 * 3D-апскейлера). H3-латент сжат в 16× (VAE 8 × patch 2): штатная нода
 * MinimaxH3LatentUpscaler3D считает latent = pixels / 16 (align 32).
 * Core LatentUpscale — SD-нода: она делит width/height на 8, т.е.
 * latent = arg / 8. Если передать ей пиксели напрямую, латент выходит
 * ВДВОЕ больше нужного: pass 2 считает 4× пикселей (в ~4 раза дольше), а
 * финальный кроп до outW×outH срезает половину кадра («зум» + артефакты).
 * Поэтому выравниваем цель как 3D-нода (кратно 32) и переводим латент в
 * «аргумент SD» умножением на 8: arg = (pixels / 16) * 8.
 */
export function h3LatentUpscaleArgs(genW: number, genH: number): { width: number; height: number } {
  const align = 32
  const toArg = (pixels: number) => {
    // genW/genH уже кратны 32 → pixels / 16 чётно (patch 2) — деления без потерь.
    const aligned = Math.max(align, Math.round(pixels / align) * align)
    return Math.max(8, Math.round(aligned / 16) * 8)
  }
  return { width: toArg(genW), height: toArg(genH) }
}

/**
 * Replicate ComfyUI's frame-count calculation (workflow node 46:19) exactly:
 *   max(5, round(seconds*fps)) snapped UP to the 17n+5 grid.
 * Single source of truth for metadata, shared by the client (use-video-gen)
 * and the server (pending-meta), so .video_length matches the ACTUAL frames
 * the server produces (правка 55). JS-safe Python-style modulo via
 * ((x % m) + m) % m.
 */
export function framesForDuration(seconds: number, fps = 24): number {
  const frames = Math.max(5, Math.round(seconds * fps))
  return frames + (((5 - frames) % 17) + 17) % 17
}

/* ─── Custom LoRA chain helpers (правка 44) ─── */

function loraNodeId(index: number): string {
  return `46:36_${index + 1}`
}

// (правка 483) Экспортированы для refine-template: цепочка customLoras
// вставляется между modelSrc и SigmaShift теми же хелперами (id '46:36_N'
// в refine-воркфлоу не конфликтуют с другими нодами).
export function buildCustomLoraNodes(
  loras: Array<{ name: string; strength: number }> | undefined,
  source: [string, number],
): Record<string, unknown> {
  if (!loras || loras.length === 0) return {}
  const nodes: Record<string, unknown> = {}
  let modelSrc = source
  for (let i = 0; i < loras.length; i++) {
    const id = loraNodeId(i)
    nodes[id] = {
      inputs: {
        lora_name: loras[i].name,
        strength_model: loras[i].strength,
        model: modelSrc,
      },
      class_type: 'LoraLoaderModelOnly',
      _meta: { title: `Custom LoRA ${i + 1}: ${loras[i].name}` },
    }
    modelSrc = [id, 0]
  }
  return nodes
}

export function getLastLoraOutput(
  loras: Array<{ name: string; strength: number }> | undefined,
  fallback: [string, number],
): [string, number] {
  if (!loras || loras.length === 0) return fallback
  return [loraNodeId(loras.length - 1), 0]
}

/**
 * (правка 1209) Максимальный линейный стретч между канвой pass 1 и финалом.
 * Было ×2 (¼ площади канвы), и на 1080p это ровно упиралось в предел: 960×544 →
 * 1920×1088. MinimaxH3LatentUpscaler3D растягивал латент вдвое, а pass 2 со
 * стартовым sigma 0.9035 обязан был дорисовать мелкую фактуру (борода, ткань) —
 * на живой картинке это дало цветную «чешую» из латентных клеток. ×1.5 —
 * тот же предел, что уже проверен в двухпроходном продлении (BYPASS_MAX_UPSCALE):
 * выше него апскейлер домысливает, ниже — только мылит.
 */
export const PASS1_MAX_STRETCH = 1.5
/** (правка 1209) Абсолютный минимум канвы pass 1: четвёрть канвы мелких
 *  пресетов (480p, 720p) меньше половины мегапикселя, и стретч там не главная
 *  беда — на такой канве мелкая фактура физически не рисуется. */
export const PASS1_MIN_MP = 0.5

/**
 * (правка 1408) Безопасный минимум канвы pass 1 («под капотом»): не меньше
 * ½ Мп и не меньше 1/2.25 финальной площади (линейный стретч ≤ ×1.5).
 * В «Генерации» UI выставляет это значение в ползунок при смене разрешения,
 * после чего ползунок применяется как есть (пользователь может поставить
 * меньше или больше). Для «Изображений» и запросов без lowResMP floor
 * по-прежнему жёсткий (computePass1Canvas(..., enforceFloor=true)).
 */
export function pass1FloorMP(finalMP: number): number {
  return Math.min(finalMP, Math.max(PASS1_MIN_MP, finalMP / (PASS1_MAX_STRETCH ** 2)))
}

/**
 * (правка 1408) Авто-значение Low-res для текущего выбора разрешения — ровно
 * тот floor, который раньше применялся только под капотом. Возвращает также
 * finalMP: по нему UI считает потолок ползунка (lowResCapMP).
 *
 * finalResolution > 0 — свободный режим (MP-путь); иначе берётся пресет
 * `WxH` из resolution. Логика совпадает с use-video-gen для обычной
 * генерации; для flf lowResMP не используется (там pass 1 = final).
 */
export function autoPass1Target(
  resolution: string,
  finalResolution?: number,
): { finalMP: number; lowResMP: number } {
  const aspect = RESOLUTION_TO_ASPECT[resolution] ?? '16:9 (Widescreen)'
  const freeMP = Number(finalResolution ?? 0)
  let final: FinalDimensions
  if (freeMP > 0) {
    final = finalDimsFromMegapixels(aspect, freeMP)
  } else {
    const m = resolution.match(/(\d+)\s*x\s*(\d+)/i)
    if (m && RESOLUTION_TO_ASPECT[resolution]) {
      final = computeFinalDimensions(parseInt(m[1], 10), parseInt(m[2], 10))
    } else if (m) {
      const mp = Math.round((parseInt(m[1], 10) * parseInt(m[2], 10) / 1e6) * 100) / 100
      final = finalDimsFromMegapixels(aspect, mp)
    } else {
      final = finalDimsFromMegapixels(aspect, 0.7)
    }
  }
  const finalMP = (final.genW * final.genH) / (1024 * 1024)
  return { finalMP, lowResMP: pass1FloorMP(finalMP) }
}

/**
 * (правка 1408) Кому включать безопасный floor под капотом: «Изображениям» и
 * запросам без lowResMP. В обычной генерации пользователь видит и может менять
 * Pass 1 (UI подставляет ползунку autoPass1Target), поэтому его значение
 * применяется как есть.
 */
export function pass1EnforcesFloor(p: Pick<MiniMaxH3Params, 'photoMode' | 'lowResMP'>): boolean {
  return p.photoMode === true || p.lowResMP === undefined
}

/** (правка 1408) Потолок Pass 1 в MP — тот же, что у clampLowResMP. */
export function lowResCapMP(finalRes: number): number {
  return Math.max(2, finalRes / (PASS1_MAX_STRETCH ** 2))
}

/**
 * Build the ComfyUI API-format workflow JSON for MiniMax H3 Two-Pass Latent Upscaler.
 */
/** (правка 258) Pass 1 (low-res) не может быть больше min(2.0, finalRes).
 *  Единая функция для workflow И метаданных — иначе сайдкар (и «Повторить»
 *  из него) нёс бы незаклёмпленный слайдер, разойдясь с реальным рендером. */
export function clampLowResMP(lowResMP: number, finalRes: number): number {
  // (правка 258) потолок первого прохода поднят 0.5 → 2.0 МП (дефолт 0.2 не
  // тронут): инвариант «pass 1 ≤ финального разрешения» сохраняется.
  // (правка 327) …кроме гарантированного минимума 1.0 МП: при финале 0.7 Мп
  // черновик можно поднять до 1.0 (лучше детализация первого прохода ценой
  // скорости). Выше финала (>1.0) pass 1 по-прежнему не уходит.
  // (правка 1408) для 2160p авто-floor (до ~4.7 МП на 21:9) больше 2 МП —
  // потолок растёт вместе с floor (finalRes / 2.25), иначе авто-значение
  // срезалось бы обратно к 2 МП.
  return Math.min(lowResMP, lowResCapMP(finalRes))
}

/** (правка 812) Ограничение коэффициента латентного апскейла (правка 810)
 *  временно отключено для теста: проверяем bislerp (правка 811) без поднятия
 *  канвы pass 1. Константа оставлена, чтобы быстро вернуть предел. */
export const BYPASS_MAX_UPSCALE = 1.5

/**
 * (правка 1095) Оценка транзиентов attention-цепочки для подбора head_chunks,
 * token_chunk и числа FFN-чанков. Размеры взяты из конфига H3
 * (comfy/ldm/minimax/model.py:478): hidden 5376, heads 56 × head_dim 128 →
 * inner 7168, ffn 14336, патч (1,2,2) при латенте /16 → сетка токенов = /32.
 * Отсюда QKV-буфер = S·3·inner·2 байт (3.2 ГБ на 75k токенов — ровно пик правки
 * 1088), а транзип SwiGLU = S·2·ffn·2 байт (4.4 ГБ на 1080p/5 с — пик, из-за
 * которого bounded форсит ChunkFF). S считается по канве: сетка /32 на латентное
 * время (сетка 17k+5) плюс строки кондёра (текст/аудио/референсы) — верхняя
 * граница: решение о ВКЛЮЧЕНИИ bounded attention здесь не принимается, только о
 * размере кусков (экономия по времени/пикам без изменения математики).
 */
export function h3TransientGB(
  canvasW: number,
  canvasH: number,
  frames: number,
): { seq: number; qkvGb: number; ffnGb: number } {
  const inner = 56 * 128
  const ffn = 14336
  const grid = Math.max(1, Math.round(canvasW / 32)) * Math.max(1, Math.round(canvasH / 32))
  const latentT = Math.max(2, Math.round(((frames - 5) / 17) * 5 + 2))
  const seq = latentT * grid + 3072
  return {
    seq,
    qkvGb: (seq * 3 * inner * 2) / 1024 ** 3,
    ffnGb: (seq * 2 * ffn * 2) / 1024 ** 3,
  }
}

/** (правка 1095) token_chunk для bounded attention. Узел считает qkv_proj два
 *  раза (K/V и Q) независимо от размера куска, но на каждом куске заново
 *  читает полные K/V: чем крупнее кусок, тем меньше трафик и прогонов SDPA,
 *  и тем больше буфер Q (chunk·inner·2 байт, inner = 7168). Поэтому авторазмер — это
 *  «крупнейший кусок, который не раздувает пик»: 2048 на картах <10 ГБ,
 *  3072 на 10–12 ГБ, 8192 на 12–16 ГБ, 12288 от 16 ГБ; сверху кусок ограничен
 *  длиной самой последовательности (иначе узел отдаёт управление LowVRAM).
 *  Математика attention от размера куска не зависит. */
export function boundedTokenChunk(
  vramGb: number | null,
  seq: number,
  tokenChunk: number | undefined,
): number {
  const manual = Math.round(Number(tokenChunk) || 0)
  if (manual >= 512) return Math.min(32768, manual)
  // (правка 1131) На 8 ГБ кусок 4096 — это 0.18 ГБ только под Q плюс рабочая
  // область SDPA; 2048 снимает ~0.1 ГБ пика ценой лишнего прогона проекций.
  const cap = !vramGb || vramGb < 10 ? 2048 : vramGb < 12 ? 3072 : vramGb < 16 ? 8192 : 12288
  return Math.max(2048, Math.min(cap, Math.round(Math.max(2048, seq) / 512) * 512))
}

/** (правка 1131) Число групп голов для MiniMaxLowVRAMAttention по объёму карты.
 *  Головы независимы — математика не меняется, платим только числом запусков
 *  ядра. 8–16 групп на 8–12 ГБ режут транзиенты attention в 2–4 раза, а
 *  именно они вместе с FFN и определяют пик pass 2. */
export function autoHeadChunks(vramGb: number | null, seq: number, fitsFull?: boolean): number {
  if (!vramGb || vramGb <= 0) return 4
  // (правка 1312) если прогноз пика влезает без поблочного attention, группы
  // голов тоже не размножаем: 16 групп на 480p — это тысячи лишних запусков
  // ядра на слабой карте при том, что памяти хватает
  if (fitsFull === true) return 4
  if (vramGb < 10) return seq >= 20000 ? 16 : 8
  if (vramGb < 12) return 8
  if (vramGb < 16) return 6
  return 4
}

/** (правка 1095) Чанки FFN: держим ≤1.4 ГБ на чанк — это бесплатно по качеству
 *  (per-row int8-квант и математика не меняются), а на 1080p снимает ~3 ГБ пика.
 *  (правка 1131) На 8–12 ГБ целевой чанк меньше (0.8–0.9 ГБ): разница между
 *  OOM и работой на 1080p — как раз один такой чанк. */
export function autoChunkFFChunks(
  ffnGb: number,
  userChunks: number | undefined,
  vramGb: number | null = null,
  // (правка 1312) явная цель по чанку: для «быстрого» профиля 1.4 ГБ независимо
  // от объёма карты — там мы сознательно не дробим, потому что пик влезает
  targetGb?: number,
): number {
  const target = targetGb && targetGb > 0
    ? targetGb
    : (!vramGb || vramGb >= 16 ? 1.4 : vramGb < 10 ? 0.8 : vramGb < 12 ? 0.9 : 1.4)
  const need = Math.ceil(ffnGb / target)
  return Math.max(1, Math.min(32, Math.max(Math.round(userChunks ?? 2), need)))
}

/**
 * (правка 1131) Геометрия временных окон H3 для «Генерации»: длина окна и
 * нахлёст только вида 17n+5 кадров (родная сетка H3, аудио синхронизировано).
 * Окна — единственный способ провести длинный клип на слабой карте: пик
 * attention/FFN зависит от ЧИСЛА ТОКЕНОВ окна, а не всего клипа.
 * Раньше эта формула жила только в Refine (правка 1056) — здесь общий источник.
 */
export function h3WindowGeometry(
  chunkSeconds?: number,
  // (правка 1195) «Плотный» нахлёст — не меньше половины окна в латентных
  // токенах. По умолчанию ВЫКЛ: у авто-окон «Генерации» (h3-vram-plan) он
  // удвоил бы число прогонов DiT на слабых картах, а жалоба на швы касалась
  // «Рефайна частями», где σ 0.9035 перерисовывает кадр почти целиком.
  denseOverlap = false,
): {
  context_length: number
  context_overlap: number
} {
  const sec = Math.max(2, Math.min(15, Number(chunkSeconds) || 5))
  const length = 17 * Math.max(1, Math.round((sec * 24 - 5) / 17)) + 5
  // (правка 1195) Нахлёст 31.5% окна даёт шаг (длина − нахлёст) БОЛЬШЕ нахлёста:
  // в середине шага остаются токены, которые делает ОДНО окно, а границы таких
  // зон идут чередой ~16–18 кадров. При рефайне это читается как «картинка
  // меняется каждые 17 кадров». Плотный нахлёст: ≥ половины окна в ЛАТЕНТНЫХ
  // токенах (окну в `length` кадров соответствуют 5·(length−5)/17 + 2 токена),
  // по-прежнему на сетке 17n+5. Пик VRAM не меняется — он зависит от длины
  // окна, а не от нахлёста; растёт только число прогонов (×1.4…2).
  const tokens = ((length - 5) / 17) * 5 + 2
  const overlap = denseOverlap
    ? 17 * Math.max(1, Math.ceil((tokens / 2 - 2) / 5)) + 5
    : 17 * Math.max(0, Math.round((0.315 * length - 5) / 17)) + 5
  // Нахлёст не может съедать окно целиком: минимум один клип нового содержимого.
  return { context_length: length, context_overlap: Math.min(overlap, length - 17) }
}

/**
 * (правка 1132) Кадры и скорость живого превью (KJ ModelPreviewOverrideKJ).
 *
 * Раньше превью получало ВСЕ кадры клипа и играло их на 6 fps: 5-секундный
 * ролик превращался в 20-секундный slow-motion, а в bounded-режиме (который
 * теперь включён по умолчанию) — в 8 кадров на 6 fps, то есть в 1.3-секундное
 * ускоренное мельтешение. Оба края плохие.
 *
 * Здесь превью сэмплируется с частотой 8 кадров/с реального времени и играет
 * на 8 fps — ролик в превью идёт с той же скоростью, что и финальный файл.
 * Кадров не больше, чем влезает в бюджет tiny-VAE (~1.2 ГБ на 12 ГБ-карте,
 * ~0.35 ГБ на 8 ГБ): 1080p/5 с → 40 кадров, 10 с → 40 кадров уже на 4 fps
 * (реальное время), 2K → 27 кадров на 5 fps.
 */
export function h3PreviewParams(
  vramGb: number | null,
  durationSec: number,
  width: number,
  height: number,
): { frames: number; fps: number } {
  const lowVram = typeof vramGb === 'number' && vramGb > 0 && vramGb < 10
  const mp = Math.max(0.25, (width * height) / 1e6)
  // 124 кадра 1080p ≈ 3.1 ГБ → ~25 МБ на кадр при 2.09 Мп.
  const frameMb = 25 * (mp / 2.09)
  const budgetMb = lowVram ? 350 : 1228
  const maxByMemory = Math.max(8, Math.floor(budgetMb / frameMb))
  const byTime = Math.round(Math.max(1, durationSec) * 8)
  const frames = Math.max(8, Math.min(PREVIEW_MAX_FRAMES, maxByMemory, byTime))
  // fps = кадры / секунды: превью не ускоряется. 8 fps — стандарт для 1080p/5 с.
  const fps = Math.max(1, Math.min(8, Math.round(frames / Math.max(1, durationSec))))
  return { frames, fps }
}

/**
 * (правка 1092) Верхняя граница «Свободного разрешения» во вкладке
 * «Генерация». Ниже FREE_WARN_MP — штатный режим, выше — только через
 * предупреждение. 4 Мп (≈2720×1536 для 16:9) — это уже ~151k токенов за
 * 5 с pass 2; ручное поле раньше пускало до 16 Мп (≈607k токенов, ×8
 * работы против пресета 1080p) без какой-либо защиты.
 *
 * (правка 1164) Это ТЕХНИЧЕСКИЙ потолок MP-пути — 8.3 Мп = 4K, тот же, что у
 * «Свободного» в Refine. Реальный потолок для конкретной карты считает
 * `freeMaxMpForVram()` (общий справочник resolution-tiers): 4 Мп по умолчанию
 * и 8.3 Мп на картах от 16 ГБ. Роут /api/comfy/generate зажимает запрос этим
 * значением, UI — потолком ползунка, поэтому число ниже не означает, что
 * 4K доступно всем.
 */
export const FREE_MAX_MP = FREE_MAX_MP_4K
/** (правка 1092) Выше этой цели pass 1 обязательно поднимается до минимума. */
export const FREE_WARN_MP = 2
/**
 * (правка 810) Канва pass 1 (низкое разрешение) — ЕДИНЫЙ источник истины
 * для workflow и метаданных (pending-meta, use-video-gen).
 *
 * (правка 525 REVISED) Пропорция pass 1 совпадает с final (апскейл
 * равномерный), при этом pass 1 не больше final ни по одной оси. В
 * singleCanvas (flf/draft) pass 1 = final (апскейлер early-return).
 * (правка 1209) В 'full' канва = selectResolution(aspect, max(floor, ползунок)),
 * floor — не меньше ½ Мп и не меньше 1/2.25 финальной площади (линейный
 * стретч ≤ ×1.5).
 * (правка 1408) enforceFloor=false — явный выбор пользователя из UI: канва
 * считается от lowResMP как есть (технический минимум 0.05 MP). Его
 * подставляют «Генерация» через autoPass1Target(); картинки и запросы без
 * lowResMP остаются с жёстким floor.
 */
export function computePass1Canvas(
  aspect: string,
  final: FinalDimensions,
  lowResMP: number,
  targetDimensions: { width: number; height: number } | undefined,
  singleCanvas: boolean,
  enforceFloor = true,
): { w: number; h: number } {
  let lowRes: { w: number; h: number }
  if (singleCanvas) {
    // flf/draft: lowRes = ceil32(targetDimensions) или selectResolution(finalRes)
    // (совпадает с final.gen — апскейлер делает early-return).
    lowRes = targetDimensions
      ? {
          w: Math.max(32, Math.ceil(targetDimensions.width / 32) * 32),
          h: Math.max(32, Math.ceil(targetDimensions.height / 32) * 32),
        }
      : { w: final.genW, h: final.genH }
  } else {
    // 'full' — и пресет, и свободное разрешение: канва = selectResolution от
    // целевого MP, но не меньше floor'а — иначе 3D-апскейлер растягивает латент
    // и pass 2 дорисовывает кадр из «мыла».
    //
    // (правка 1209) Раньше в пресетной ветке работал поиск по равномерности
    // стретча в диапазоне [¼ канвы, max(ползунок, 0.5, ¼)]: он всегда выбирал
    // МИНИМАЛЬНУЮ канву диапазона, так что ползунок «Low-res разрешение» ни на
    // что не влиял (0.2 и 2 Мп давали одинаковый результат), а стретч упирался
    // в ×2 — ровно та граница, где у 3D-апскейлера появляется «чешуя».
    // Теперь ползунок — нижняя граница запроса: pass 1 не меньше max(floor,
    // ползунок), floor = ½ Мп и не менее 1/2.25 финальной площади (линейно ×1.5).
    const finalMP = (final.genW * final.genH) / (1024 * 1024)
    const minPass1MP = Math.min(
      finalMP,
      Math.max(PASS1_MIN_MP, finalMP / (PASS1_MAX_STRETCH ** 2)),
    )
    const requestedMP = Number.isFinite(lowResMP) ? lowResMP : 0.2
    const wantMP = Math.min(
      finalMP,
      enforceFloor ? Math.max(minPass1MP, requestedMP) : Math.max(0.05, requestedMP),
    )
    lowRes = selectResolution(aspect, wantMP)
    let guard = 0
    while ((lowRes.w > final.genW || lowRes.h > final.genH) && guard++ < 20) {
      lowRes = selectResolution(aspect, (lowRes.w * lowRes.h) / (1024 * 1024) * 0.8)
    }
  }

  return lowRes
}

/**
 * (правка 255) Сэмплер-узлы по стадиям В ПОРЯДКЕ выполнения — для честного
 * 0→100% прогресса в трекере. Формируется из ТЕХ ЖЕ параметров, что и
 * workflow (дефолты зеркалят buildExtendWorkflow):
 *   - t2v/flf/ref: 'full' → [['46:21'], ['46:16']] (pass 1 + pass 2),
 *     'draft' → [['46:21']] (единственный проход);
 *   - extend → [['ext_samp_0'], ['ext_samp_1'], …] по клипам;
 *     (правка 423) extendTwoPass → после каждого клипа ещё его pass 2:
 *     [['ext_samp_0'], ['ext_samp2_0'], ['ext_samp_1'], ['ext_samp2_1'], …].
 */
export function videoSamplerStages(p: MiniMaxH3Params): string[][] {
  if (p.mode === 'extend') {
    const clips = p.extendClips && p.extendClips.length > 0
      ? p.extendClips
      : [{ prompt: p.prompt, duration: p.duration, seed: p.seed }]
    // (правка 979) Extend всегда однопроходный — pass 2 в продлении убран.
    return clips.map((_, i) => [`ext_samp_${i}`])
  }
  return p.pipeline === 'draft' ? [['46:21']] : [['46:21'], ['46:16']]
}

// (правка 423) Sigma variants для pass 2 — в module scope: используются и
// основным билдером ('46:33'), и двухпроходным extend (ext_sig2_*).
const SIGMA_VARIANTS: Record<string, string> = {
  '3step': '0.9035, 0.6316, 0.3158, 0.0000',
  '4step': '0.9035, 0.8000, 0.6316, 0.3158, 0.0000',
  '5step': '0.9231, 0.8780, 0.8000, 0.6316, 0.3158, 0.0000',
  '6step': '0.9412, 0.9100, 0.8780, 0.8000, 0.6316, 0.3158, 0.0000',
  '7step': '0.9500, 0.9280, 0.9100, 0.8780, 0.8000, 0.6316, 0.3158, 0.0000',
}

// (правка 815) Отдельная лестница Pass 2 для обхода 3D-апскейлера.
// CONST.noise_scaling = sigma*noise + (1-sigma)*latent (comfy/model_sampling.py):
// чем ВЫШЕ стартовый sigma, тем меньше входе вес bislerp-латента и тем
// сильнее pass 2 перерисовывает кадр заново. Эксперимент v1 (старт 0.50) и
// v2 (старт 0.70): модель держится за off-distribution латент — проступает
// сетка латентных патчей. Вывод (проверка на 1080p): нужно наоборот БОЛЬШЕ
// шума, чем в штатной лестнице (0.9035) — v3: старты 0.95–0.98.
// ВАЖНО: sigma >= 1.0 не ставим — при 1.0 вес латента pass 1 обнуляется
// полностью и pass 2 становится чистым re-generation без затравки.
const BYPASS_SIGMA_VARIANTS: Record<string, string> = {
  '3step': '0.95, 0.70, 0.35, 0.0000',
  '4step': '0.95, 0.85, 0.66, 0.33, 0.0000',
  '5step': '0.96, 0.90, 0.80, 0.60, 0.30, 0.0000',
  '6step': '0.97, 0.94, 0.87, 0.75, 0.52, 0.26, 0.0000',
  '7step': '0.98, 0.95, 0.91, 0.84, 0.70, 0.48, 0.24, 0.0000',
}

// (правка 815) Выбор лестницы по настройке 3D-апскейлера — общая для
// основного билдера ('46:33') и двухпроходного extend (ext_sig2_*).
function pickSigmaVariant(p: { sigmaVariant?: string; latentUpscaler3D?: boolean }): string {
  const key = p.sigmaVariant || '3step'
  if (p.latentUpscaler3D === false) {
    return BYPASS_SIGMA_VARIANTS[key] || BYPASS_SIGMA_VARIANTS['3step']
  }
  return SIGMA_VARIANTS[key] || SIGMA_VARIANTS['3step']
}

export function buildMiniMaxH3Workflow(p: MiniMaxH3Params): Record<string, unknown> {
  // (правка 1181) «Изображения»: картинка = один кадр 22-кадрового клипа.
  // Цепочка — ТАКАЯ ЖЕ двухпроходная, как у «Референсов · Полное»: pass 1 на
  // low-res канве (6 шагов), 3D-апскейл латента, pass 2 по sigma-профилю
  // «3 шага» (правка: однопроходный вариант давал мыло даже на 20 шагах).
  // Бессмысленное на 5 кадрах выключено: окна контекста, живое превью,
  // «Зациклено» и сохранение AV-латента (рефайн работает только с роликом).
  // Цеппочка «Текст»/«Референсы», ассеты, LoRA и сид — без изменений.
  const photo = p.photoMode === true
  if (photo) {
    p = {
      ...p,
      duration: PHOTO_DURATION_SECONDS,
      // «Драфт»/«Полное» — как в «Генерации»: один проход или два с 3D-апскейлом.
      pipeline: p.pipeline === 'draft' ? 'draft' : 'full',
      firstSamplerSteps: p.firstSamplerSteps ?? DEFAULT_PHOTO_STEPS,
      firstSamplerTotalSteps: p.firstSamplerTotalSteps ?? p.firstSamplerSteps ?? DEFAULT_PHOTO_STEPS,
      draftSteps: p.draftSteps ?? DEFAULT_PHOTO_STEPS,
      sigmaVariant: p.sigmaVariant || DEFAULT_PHOTO_SIGMA_VARIANT,
      loop: false,
      contextWindow: undefined,
    }
  }
  const seed = resolveSeed(p.seed) // (правка 1385)
  // (правка 386) входы VHS-вывода из настроек формата
  const vhsEnc = vhsEncodeInputs(p.videoFormat)
  const finalRes = p.finalResolution ?? 0.7
  const lowResMP = clampLowResMP(p.lowResMP ?? 0.2, finalRes)
  // (правка 802) Pass 1 — единственный счётчик шагов. Сплита сигм больше нет:
  // BasicScheduler отдаёт полное расписание прямо в сэмплер pass 1, а Pass 2
  // дорисовывает по своему sigma-профилю (ManualSigmas) после апскейла.
  const firstSteps = Math.max(MIN_FIRST_PASS_STEPS, Math.min(128, Math.round(p.firstSamplerSteps ?? DEFAULT_FIRST_PASS_STEPS)))

  // (правка 258) Ограничение: pass 1 (low-res) максимум min(2.0, finalResolution).
  // Это черновик — не должен быть больше финального разрешения.
  // Кламп вынесен в clampLowResMP — метаданные используют ТО ЖЕ значение.
  // Sigma variants for pass 2 (правка 423: таблица в module scope — SIGMA_VARIANTS;
  // (правка 815) при обходе 3D-апскейлера — отдельная лестница BYPASS_SIGMA_VARIANTS)
  const sigmaVariant = pickSigmaVariant(p)
  // (правка 69) Pass 2 sampler — из доп. настроек, валидация по белому списку
  const pass2Sampler = (VALID_KSAMPLERS as readonly string[]).includes(p.pass2Sampler || '')
    ? (p.pass2Sampler as string)
    : DEFAULT_PASS2_SAMPLER
  // (правка 70) Pass 1: сэмплер + планировщик из доп. настроек
  const pass1Sampler = (VALID_KSAMPLERS as readonly string[]).includes(p.pass1Sampler || '')
    ? (p.pass1Sampler as string)
    : DEFAULT_PASS1_SAMPLER
  const pass1Scheduler = (PASS1_SCHEDULERS as readonly string[]).includes(p.pass1Scheduler || '')
    ? (p.pass1Scheduler as string)
    : DEFAULT_PASS1_SCHEDULER
  // (правка 1162) встроенных лор нет: в цепочку идут только пользовательские LoRA,
  // порядок задаёт loras.json.

  // ─── (правка 146) Режим генерации ───
  const mode: 'ref' | 't2v' | 'flf' | 'extend' = p.mode === 't2v' || p.mode === 'flf' || p.mode === 'extend' ? p.mode : 'ref'

  // (правка 161) Режим продления — отдельный workflow через MiniMaxH3Extender
  if (mode === 'extend') {
    return buildExtendWorkflow(p)
  }

  // ─── Reference images (max 9) — только в режиме 'ref' ───
  // (правка 266) В режиме 'extend' картинки-рефы привязываются ВНУТРИ
  // buildExtendWorkflow к ext_cond_* узлам через ref_images.ref_image_N.
  // (правка 1047) refImages может прийти отсутствующим при прямом вызове API
  // (UI всегда шлёт массив) — без this guard падали на .length (500 вместо 400).
  const refCount = mode === 'ref' ? Math.min(p.refImages?.length ?? 0, 9) : 0
  const refImageNodes: Record<string, unknown> = {}
  const refImageLinks: Record<string, unknown> = {}

  for (let i = 0; i < refCount; i++) {
    const loadId = REF_IMAGE_NODE_IDS[i]
    refImageNodes[loadId] = {
      inputs: { image: p.refImages[i] },
      class_type: 'LoadImage',
      _meta: { title: `Reference ${i + 1}` },
    }
    refImageLinks[`ref_images.ref_image_${i}`] = [loadId, 0]
  }

  // ─── Reference videos (max 3) — VHS_LoadVideo → IMAGE frames + optional AUDIO — только 'ref' ───
  const refVideoCount = mode === 'ref' ? Math.min(p.refVideos?.length ?? 0, 3) : 0
  const refVideoNodes: Record<string, unknown> = {}
  const refVideoLinks: Record<string, unknown> = {}

  for (let i = 0; i < refVideoCount; i++) {
    const vid = p.refVideos![i]
    const nodeId = REF_VIDEO_NODE_IDS[i]
    refVideoNodes[nodeId] = {
      // (правка 320) force_rate 24: модель интерпретирует кадры как 1/24 с.
      // Было force_rate: 0 → реф 30 fps давал duration×30 кадров → референс
      // «проигрывался» моделью на 25% медленнее, а его аудио (оригинальной
      // длительности, VHS audio passthrough) не совпадало с кадрами.
      // force_rate дропает/дублирует кадры СОХРАНЯЯ длительность (VHS
      // cv/ffmpeg генераторы), поэтому аудио-реф остаётся синхронным.
      inputs: { video: vid.path, force_rate: 24, custom_width: 0, custom_height: 0, frame_load_cap: 0, skip_first_frames: 0, select_every_nth: 1 },
      class_type: 'VHS_LoadVideo',
      _meta: { title: `Video Ref ${i + 1}` },
    }
    // output[0] = IMAGE (frames) → ref_video_N
    refVideoLinks[`ref_videos.ref_video_${i}`] = [nodeId, 0]
    // If includeAudio, wire output[2] = AUDIO → ref_video_audio_N
    // (правка 916) через MiniMaxH3AudioOrSilent: у видео без дорожки VHS
    // бросает «failed to extract audio» при первом же обращении к waveform
    // (нода Reference читает его в _encode_ref_audio) и задание падает.
    // Нода отдаёт реальный звук как есть, а вместо отсутствующего — тишину.
    if (vid.includeAudio !== false) {
      const safeId = `${nodeId}_asafe`
      refVideoNodes[safeId] = {
        inputs: { audio: [nodeId, 2], fallback_seconds: 5.0 },
        class_type: 'MiniMaxH3AudioOrSilent',
        _meta: { title: `Звук видео-рефа ${i + 1} (или тишина)` },
      }
      refVideoLinks[`ref_video_audios.ref_video_audio_${i}`] = [safeId, 0]
    }
  }

  // ─── Standalone audio references (max 3) — LoadAudio → AUDIO ───
  // (правка 146) в режимах ref они идут в ref_audio_N основной ноды,
  // в t2v/flf — в цепочку MiniMaxH3AddGuide (см. ниже). В ref с audioGuide
  // (опция «оригинальный звук + вести по нему») ref_audios НЕ подключаются:
  // те же аудио идут в Audio Guide, а дорожку потом подставляет сервер.
  const refAudioCount = Math.min(p.refAudios?.length ?? 0, 3)
  const refAudioNodes: Record<string, unknown> = {}
  const refAudioLinks: Record<string, unknown> = {}
  // (правка 326) Итоговые источники AUDIO с учётом обрезки — для ref-линков
  // и цепочки Audio Guide (t2v/flf).
  const refAudioSrcs: Record<number, [string, number]> = {}

  for (let i = 0; i < refAudioCount; i++) {
    const nodeId = REF_AUDIO_NODE_IDS[i]
    refAudioNodes[nodeId] = {
      inputs: { audio: p.refAudios![i] },
      class_type: 'LoadAudio',
      _meta: { title: `Audio Ref ${i + 1}` },
    }
    // (правка 326) Обрезка аудио-рефа: LoadAudio → MiniMaxStudioAudioTrim →
    // потребитель (ref_audio_N / Audio Guide). Виртуально, без копий файла.
    let audioSrc: [string, number] = [nodeId, 0]
    const trim = p.refAudioTrims?.[i]
    if (trim && (trim.start > 0 || (trim.end != null && trim.end > 0))) {
      const trimId = `${nodeId}_trim`
      refAudioNodes[trimId] = {
        inputs: {
          audio: [nodeId, 0],
          start_seconds: trim.start,
          end_seconds: trim.end ?? 0,
        },
        class_type: 'MiniMaxStudioAudioTrim',
        _meta: { title: `Audio Ref ${i + 1}: обрезка ${trim.start}с → ${trim.end ?? 'конец'}` },
      }
      audioSrc = [trimId, 0]
    }
    // (правка 918) Громкость из редактора обрезки (правка 694) больше НЕ влияет
    // на подачу: ползунок нужен только чтобы слушать референс тихо/громко, а
    // модель всегда получает исходный уровень (100%). Нода MiniMaxStudioAudioGain
    // в граф не вставляется — приглушённая дорожка хуже вела липсинк в «Кадрах».
    if (mode === 'ref' && p.audioGuide !== true) {
      refAudioLinks[`ref_audios.ref_audio_${i}`] = audioSrc
    }
    // t2v/flf: источник для MiniMaxH3AddGuide (ниже) — с учётом обрезки.
    refAudioSrcs[i] = audioSrc
  }

  // ─── H3 node inputs ───
  // Resolution: pass 1 всегда lowResMP (кроме flf — там finalRes, правка 153)
  // (правка 152) В режиме flf с известными размерами кадра — используем их пропорцию
  let aspect = p.aspectRatio || '16:9 (Widescreen)'
  // (правка 152) Если есть размеры первого кадра — пересчитываем aspect ratio из них
  if (mode === 'flf' && p.firstFrameWidth && p.firstFrameHeight) {
    const ratio = p.firstFrameWidth / p.firstFrameHeight
    // Находим ближайший стандартный aspect ratio
    if (Math.abs(ratio - 21/9) < 0.2) aspect = '21:9 (Ultrawide)'
    else if (Math.abs(ratio - 16/9) < 0.15) aspect = '16:9 (Widescreen)'
    else if (Math.abs(ratio - 9/16) < 0.15) aspect = '9:16 (Portrait Widescreen)'
    else if (Math.abs(ratio - 1) < 0.1) aspect = '1:1 (Square)'
    else if (Math.abs(ratio - 4/3) < 0.15) aspect = '4:3 (Standard)'
    else if (Math.abs(ratio - 3/4) < 0.15) aspect = '3:4 (Portrait Standard)'
    else if (Math.abs(ratio - 3/2) < 0.15) aspect = '3:2 (Photo)'
    else if (Math.abs(ratio - 2/3) < 0.15) aspect = '2:3 (Portrait Photo)'
    else aspect = '16:9 (Widescreen)'
  }
  // (правка 525) Если targetDimensions задан (пресеты 480p/720p/1080p × aspect),
  // aspect ratio должен быть вычислен из него, чтобы lowRes (pass 1) имел ту же
  // пропорцию, что и final. Иначе апскейлер MinimaxH3LatentUpscaler3D в режиме
  // 'target dimensions' масштабирует lowRes → final с РАЗНЫМ коэффициентом по
  // осям → искажение (сплющивание). Пример: targetDimensions=640×480 (4:3), но
  // aspect='16:9' → lowRes=608×352 (пропорция 16:9) → upscale x1.05 y1.36.
  // (При singleCanvas — flf/draft — lowRes уже считается из targetDimensions,
  // так что aspect не важен, но пересчёт безвреден.)
  if (p.targetDimensions) {
    aspect = `${p.targetDimensions.width}:${p.targetDimensions.height}`
  }
  // (правка 153) В режиме flf pass 1 генерируется в ТОМ ЖЕ разрешении, что и pass 2.
  // Причина: keyframe кодируется ОДИН раз (vae.encode) под разрешение pass 1.
  // Если pass 1 ≠ pass 2, апскейлер масштабирует latent, но keyframe latent
  // остаётся "старым" (low-res) → фикс 149 перекодирует его под pass 2, но
  // vae.encode() под разными разрешениями даёт РАЗНЫЕ latent'ы → модель видит
  // "два разных кадра" → ghosting/двоение.
  //
  // Решение: в flf pass 1 = pass 2 разрешение. Тогда:
  //   1. Keyframe кодируется один раз под это разрешение
  //   2. Pass 1 работает в этом разрешении — keyframe latent совпадает
  //   3. Upscaler делает early-return (w_out == w_in && h_out == h_in)
  //   4. Pass 2 работает в том же разрешении — keyframe latent ИДЕНТИЧЕН pass 1
  //
  // Это устраняет "задвоение" в режиме кадров.
  //
  // ВАЖНО: selectResolution() и finalDimsFromMegapixels() используют РАЗНЫЕ
  // формулы (Math.round vs pyRound, разные расчёты scale), поэтому даже при
  // одном MP могут дать разные размеры. Чтобы гарантировать early-return
  // апскейлера, в flf мы: (а) считаем lowRes через selectResolution или из
  // targetDimensions, (б) передаём его как final — тогда final = computeFinalDimensions
  // даст genW = lowRes.w, genH = lowRes.h (ceil32 уже сделан).
  // (правка 155) В flf с пресетом (480p/720p/1080p) targetDimensions = номинал,
  // чтобы 480p и 720p давали разные разрешения (480×854 vs 720×1280 для 9:16).
  // Без пресета — finalRes MP (по умолчанию 0.7).
  const flfSinglePass = mode === 'flf'
  // Пайплайн «Драфт»: ОДИН проход по ПОЛНОМУ графику BasicScheduler
  // (шаги = draftSteps). Без апскейлера и второго прохода. Выход = черновик
  // для отбора; апгрейд — вкладка Refine.
  const draft = p.pipeline === 'draft'
  const draftSteps = Math.min(30, Math.max(MIN_FIRST_PASS_STEPS, Math.round(p.draftSteps ?? DEFAULT_FIRST_PASS_STEPS)))
  // Канва одиночного прохода (flf и draft) берётся из ОСНОВНЫХ настроек
  // разрешения: пресет → targetDimensions (ceil32), свободное → finalRes MP.
  // lowResMP из доп. настроек управляет только канвой Pass 1 в 'full'.
  // (правка 156) В режиме flf single-pass: pass 1 должен генерироваться в ТОМ ЖЕ
  // разрешении, что и pass 2. Если есть targetDimensions — используем их для lowRes,
  // иначе finalRes MP. Это гарантирует, что lowRes == final и апскейлер делает
  // early-return (нет масштабирования → нет изменения пропорций).
  // ВАЖНО: ComfyUI требует кратность 32 для latent-размеров. targetDimensions из
  // пресетов (480×854, 720×1280) не кратны 32 — округляем до кратного 32 (ceil32).
  // (драфт) Канва одиночного прохода — как во flf: из ОСНОВНЫХ настроек.
  const singleCanvas = flfSinglePass || draft
  // (правка 124) Точное соотношение сторон + ТОЧНОЕ итоговое разрешение:
  //   • пресеты качества — номинальные размеры (targetDimensions),
  //     gen = ceil32(nominal), апскейлер «target dimensions», итог —
  //     кроп ровно до номинала (16:9 1080p → 1920×1088 → 1920×1080);
  //   • свободное разрешение — бинарные MP узла + вписанный кроп
  //     (finalDimsFromMegapixels).
  // (правка 153) В flf single-pass: final = computeFinalDimensions(lowRes)
  // — апскейлер делает early-return, keyframe latent остаётся идентичным.
  // (правка 155) В flf с targetDimensions — используем номинал (480p/720p/1080p),
  // без — lowRes (из finalRes MP).
  // computeFinalDimensions / finalDimsFromMegapixels — единый источник
  // истины для workflow (target dimensions + ImageCrop), метаданных
  // (pending-meta, use-video-gen) и UI-бейджей — везде один результат.
  // (правка 156) Одиночная канва (flf/draft): final = computeFinalDimensions
  // (ceil32) — апскейлер делает early-return / не нужен, кропа нет.
  // В других режимах — targetDimensions (номинал) или finalRes MP.
  const final = resolveGenerationFinalDims({
    targetDimensions: p.targetDimensions,
    aspect,
    finalResMP: finalRes,
    singleCanvas,
  })
  // (правка 525 REVISED) Канва pass 1: подбираем lowResMP так, чтобы
  // selectResolution(aspect, lowResMP) имел ту же пропорцию, что и final
  // (или как можно ближе). Тогда апскейл lowRes → final будет равномерным
  // (x_factor ≈ y_factor) — без искажения. Pass 1 будет МЕНЬШЕ final
  // (быстрее генерация), но с той же пропорцией.
  //
  // Алгоритм: ищем lowResMP в диапазоне [0.05, 0.5] (или ниже, если userMP < 0.05)
  // так, чтобы minimize |x_factor - y_factor|, где:
  //   x_factor = final.genW / lowRes.w
  //   y_factor = final.genH / lowRes.h
  //
  // Ограничения:
  //  - lowRes НИ ПО ОДНОЙ ОСИ не должен превышать final (иначе ValueError)
  //  - если x_factor и y_factor оба < 1.25 — pass 1 = final (правка 439 аналог)
  //
  // В singleCanvas (flf/draft) lowRes = ceil32(targetDimensions) или
  // selectResolution(aspect, finalRes) — апскейлер early-return.
   // Пропорция pass 1 та же, что у final, но масштаб раньше равнялся ползунку:
   // 0.2 MP при цели 8 MP = стретч x6.3. С правки 1092 у pass 1 есть нижняя
   // граница, с 1209 — линейно x1.5.
  // (правка 810) Канва pass 1 — общий расчёт (workflow/метаданные), включая
  // ограничение масштаба при обходе 3D-апскейлера.
  const lowRes = computePass1Canvas(
    aspect,
    final,
    lowResMP,
    p.targetDimensions,
    singleCanvas,
    pass1EnforcesFloor(p),
  )
  const needsCrop = final.genW !== final.outW || final.genH !== final.outH
  // (правка 146) Главный H3-узел зависит от режима: референсы →
  // MiniMaxH3ReferenceToVideo (как раньше), t2v/flf → MiniMaxH3ImageToVideo
  // (+ LoadImage ноды кадров для flf). Выходы у обеих одинаковые
  // (conditioning + latent) — весь последующий конвейер не меняется.
  const flfNodes: Record<string, unknown> = {}
  let h3Class = 'MiniMaxH3ReferenceToVideo'
  let h3Title = 'MiniMax H3 Reference to Video'
  let h3Inputs: Record<string, unknown>
  // (правка 1318) Флаг подмены encode-узла на CodecOPSD. Ставится ТОЛЬКО здесь,
  // в режиме «ref» и только при наличии видео-референса: прореживание кодека
  // работает по видеотокенам, а без видео-референса подмена лишь поменяла бы
  // правила размера картинок (у их ноды нет нашего ref_image_size).
  let codecRefsOn = false
  if (mode === 'ref') {
    h3Inputs = {
      prompt: p.prompt,
      width: lowRes.w,
      height: lowRes.h,
      length: ['46:19', 1],
      ref_image_size: p.refImageSize || 'match', // (правка 58) match | max — из доп. настроек
      clip: ['46:15', 0],
      vae: ['46:3', 0],
      audio_vae: ['46:4', 0],
      ...refImageLinks,
      ...refVideoLinks,
      ...refAudioLinks,
    }
    if (p.codecRefs === true && (refVideoCount > 0 || p.codecRefsVideoRef === true)) {
      codecRefsOn = true
      h3Class = CODEC_REFS_ENCODE_NODE
      h3Title = 'MiniMax H3 Reference to Video (CodecOPSD)'
      h3Inputs = codecRefsSwapEncodeInputs(h3Inputs, p.codecRefsTuning)
    }
  } else {
    h3Class = 'MiniMaxH3ImageToVideo'
    h3Title = mode === 'flf'
      ? 'MiniMax H3 First/Last Frame to Video'
      : 'MiniMax H3 Text to Video'
    h3Inputs = {
      prompt: p.prompt,
      width: lowRes.w,
      height: lowRes.h,
      length: ['46:19', 1],
      clip: ['46:15', 0],
      vae: ['46:3', 0],
    }
    if (mode === 'flf') {
      if (!p.firstFrame) {
        throw new Error('Режим «первый/последний кадр»: не задан первый кадр')
      }
      flfNodes[FIRST_FRAME_NODE_ID] = {
        inputs: { image: p.firstFrame },
        class_type: 'LoadImage',
        _meta: { title: 'First frame' },
      }
      h3Inputs.first_frame = [FIRST_FRAME_NODE_ID, 0]
      if (p.lastFrame) {
        flfNodes[LAST_FRAME_NODE_ID] = {
          inputs: { image: p.lastFrame },
          class_type: 'LoadImage',
          _meta: { title: 'Last frame' },
        }
        h3Inputs.last_frame = [LAST_FRAME_NODE_ID, 0]
      }
    }
  }

  // (правка 146) t2v/flf: аудио-референсы подаются цепочкой MiniMaxH3AddGuide —
  // у MiniMaxH3ImageToVideo аудио-входов нет. Каждый гайд якорит свой аудио на
  // кадр 0 (озвучка всего клипа); conditioning следующих узлов идёт с хвоста
  // цепочки.
  const audioGuideNodes: Record<string, unknown> = {}
  let condSrc: [string, number] = ['46:11', 0]
  // (правка 888) латент-выход цепочки гайдов: MiniMaxH3AddGuide дописывает
  // гайд-аудио в аудио-стрим латента (маска 0 на этих рядах) — сэмплер pass 1
  // обязан получить обновлённый латент, иначе фикс тряски не работает.
  let latentGuideSrc: [string, number] = ['46:11', 1]
  if ((mode !== 'ref' || p.audioGuide === true) && refAudioCount > 0) {
    for (let i = 0; i < refAudioCount; i++) {
      const gid = AUDIO_GUIDE_NODE_IDS[i]
      audioGuideNodes[gid] = {
        inputs: {
          positive: condSrc,
          latent: latentGuideSrc,
          frame_idx: 0,
          audio: refAudioSrcs[i] ?? [REF_AUDIO_NODE_IDS[i], 0], // (правка 326) с учётом обрезки
          audio_vae: ['46:4', 0],
        },
        class_type: 'MiniMaxH3AddGuide',
        _meta: { title: `Audio Guide ${i + 1}` },
      }
      condSrc = [gid, 0]
      latentGuideSrc = [gid, 1]
    }
  }

  // (правка 1175) Ассеты (RefMod) — факультативная вставка в conditioning:
  // загрузчик выбранных файлов + Apply, который дописывает их латенты в родную
  // референс-цепочку H3 (minimax_refs). Дальше по graph всё идёт как раньше:
  // оба guider’а (pass 1 и pass 2) берут condSrc, поэтому ассеты видны в обоих
  // проходах. Если ассетов нет — узлы не добавляются вовсе (тот же приём, что
  // с refiner-Лорой при силе 0, правка 1170): ни одного лишнего узла, ни одного
  // лишнего прогона. Ноды пака роут проверяет до сборки графа.
  const refModChain = insertRefMods(p.refMods, condSrc)
  condSrc = refModChain.condSrc

  // (правка 1414) Нода H3 создаёт пустой AV на 22 кадра. Режем до генерации
  // шума; в гибридном режиме сохраняем контекст первого прохода до апскейла.
  const photoNodes: Record<string, unknown> = {}
  const passes = photo ? photoPasses(p.photoQuality) : null
  if (passes && passes.first < PHOTO_FRAMES) {
    photoNodes.photo_split = { class_type: 'LTXVSeparateAVLatent', inputs: { av_latent: latentGuideSrc } }
    photoNodes.photo_join = {
      class_type: 'LTXVConcatAVLatent',
      inputs: trimPhotoAV(photoNodes, 'photo_first', passes.first, ['photo_split', 0], ['photo_split', 1]),
    }
    latentGuideSrc = ['photo_join', 0]
  }
  const secondPassAV = passes && !draft && passes.second < passes.first
    ? trimPhotoAV(photoNodes, 'photo_second', passes.second, ['46:26', 0], ['46:35', 1])
    : null

  // ─── Model optimization chain (optional nodes) ───
  // UNET → [LowVRAM] → [ChunkFF] → (LoRA input). `modelSrc` walks down
  // the chain as nodes get enabled, so the LoRA always receives the
  // last patch in the chain (or the raw UNET when both are off).
  // (правка 1313) «не дробить ничего» — вся защитная обвязка модели снимается:
  // ни LowVRAM-attention, ни Bounded, ни ChunkFF. Математика модели остаётся
  // сырой, скорость максимальная, пик VRAM — на совести пользователя.
  const noSplit = p.h3Splitting === 'off'
  const lowVram = !noSplit && p.lowVramAttention !== false
  // (правка 1088) Bounded attention — обёртка над уже пропатченным forward:
  // на длинной последовательности режет QKV/attention/out_proj по токенам,
  // на короткой отдаёт управление LowVRAM. В этом режиме FFN обязан быть
  // порезан, иначе его пик (4,3 ГБ на 1080p) съедает выигрыш.
  const boundedAttn = !noSplit && p.boundedAttention === true
  // (правка 1095) Размеры кусков подбираем по канве: head_chunks, token_chunk и
  // число FFN-чанков — бесплатные по качеству рычаги (математика не меняется),
  // а FFN-чанки поднимаем автоматически, если транзиент FFN больше ~1.4 ГБ.
  // Порядок chain: LowVRAM (головы) → Bounded (токены) → ChunkFF.
  const chainVramGb = typeof p.vramTotalGb === 'number' ? p.vramTotalGb : null
  // (правка 1131) Временные окна: длинный клип на слабой карте идёт не одним
  // проходом, а окнами 17n+5 кадров. С «Зациклено» несовместимо (там своя
  // обёртка латента). Размеры кусков считаем по ОКНУ, иначе шаблон резал бы
  // FFN по длине всего клипа и делал лишние чанки.
  const contextWindow = p.contextWindow && p.contextWindow.length > 0 && p.loop !== true
    ? p.contextWindow
    : null
  const chainFrames = contextWindow ? contextWindow.length : framesForDuration(p.duration ?? 5)
  const transients = h3TransientGB(final.genW, final.genH, chainFrames)
  // (правка 1132) Превью — 8 fps реального времени, кадров не больше бюджета
  // tiny-VAE (см. h3PreviewParams). От bounded attention больше не зависит.
  // (правка 1133) Живое превью можно выключить совсем (настройка [ui] live_preview):
  // тогда узлы превью не ставятся, а сэмплеры/гайдеры берут модель напрямую.
  const previewOn = p.previewEnabled !== false
  // (правка 1188) В «Изображениях» превью — ОДИН статичный кадр: у картиночного
  // клипа 22 кадра, и гонять tiny-VAE на 8 из них бессмысленно — пользователь
  // ждёт именно тот кадр, который станет PNG. KJ-нода при preview_frames=1
  // отправляет одиночный JPEG (animate_video = preview_frames > 1), поэтому
  // карточка превью сама становится статичной, без анимации.
  const preview = photo
    ? { frames: PHOTO_PREVIEW_FRAMES, fps: 1 }
    : h3PreviewParams(chainVramGb, p.duration ?? 5, final.genW, final.genH)
  // (правка 1131) На 8–12 ГБ число групп голов и чанков FFN подбирается по
  // объёму карты (математика та же, меньше транзиентов). Пользовательское
  // значение >0 по-прежнему главнее.
  const headChunks = p.lowVramHeadChunks && p.lowVramHeadChunks > 0
    ? Math.max(1, Math.min(56, Math.round(p.lowVramHeadChunks)))
    : autoHeadChunks(chainVramGb, transients.seq, p.vramFitsFull)
  const tokenChunk = boundedTokenChunk(chainVramGb, transients.seq, p.boundedTokenChunk)
  const chunkFF = !noSplit && (p.chunkFeedForward !== false || boundedAttn)
  const ffChunks = autoChunkFFChunks(transients.ffnGb, p.chunkFFChunks, chainVramGb,
    // (правка 1312) в «быстром» профиле FFN не дробится сверх цели 1.4 ГБ
    p.vramFitsFull === true ? 1.4 : undefined)
  const modelNodes: Record<string, unknown> = {}
  let modelSrc: [string, number] = ['46:30', 0]
  if (lowVram) {
    modelNodes['46:43'] = {
      inputs: { head_chunks: headChunks, model: modelSrc },
      class_type: 'MiniMaxLowVRAMAttention',
      _meta: { title: 'Low VRAM Attention' },
    }
    modelSrc = ['46:43', 0]
  }
  if (boundedAttn) {
    modelNodes['46:45'] = {
      inputs: { token_chunk: tokenChunk, model: modelSrc },
      class_type: 'MiniMaxStudioBoundedAttention',
      _meta: { title: 'Bounded Attention (low VRAM)' },
    }
    modelSrc = ['46:45', 0]
  }
  if (chunkFF) {
    modelNodes['46:40'] = {
      inputs: {
        chunks: boundedAttn ? Math.max(8, ffChunks) : ffChunks,
        seq_threshold: Math.max(0, Math.round(p.chunkFFThreshold ?? 4096)),
        model: modelSrc,
      },
      class_type: 'MiniMaxChunkFeedForward',
      _meta: { title: boundedAttn ? 'Chunk FeedForward (bounded)' : 'Chunk FeedForward' },
    }
    modelSrc = ['46:40', 0]
  }

  // ─── (правка 829) «Зациклено» — бесшовный цикл ───
  // Круговой латент-паддинг: сэмплер видит латент, у которого по краям
  // добавлены клипы, обёрнутые с другого конца цикла. Поэтому стык
  // конец→начало денойзится как обычная граница клипов, а края уходят в
  // контекст, который потом выбрасывается.
  // Декод — отдельным узлом (MiniMaxStudioLoopDecode): VAE получает тот же
  // латент с обёрнутым контекстом с двух сторон и отдаёт ровно один цикл
  // (length−5 кадров = 17k) и звук той же длины.
  const loopOn = p.loop === true
  const loopPadClips = Math.max(1, Math.min(8, Math.round(p.loopPadClips ?? 1)))
  const loopViews = p.loopViews === 2 ? 2 : 1
  // (правка 1131) contextWindow объявлен выше, до расчёта транзиентов: размеры
  // кусков должны считаться по окну, а не по всей длине клипа.
  // (правка 829) хвост цепочки модели: sparse-нода, если включена, иначе backend
  const preWindowTail: [string, number] = (p.vedaAttention || p.sparseAttention === true)
    ? ['46:44', 0]
    : ['46:37', 0]
  const modelChainTail: [string, number] = contextWindow ? ['46:70', 0] : preWindowTail
  // «Зациклено»: патч цикла — ПОСЛЕДНИМ в цепочке, чтобы сэмплер, гайдер и
  // превью получили модель с уже навешенной обёрткой.
  const modelTail: [string, number] = loopOn ? ['46:60', 0] : modelChainTail
  // (правка 1419) Pass 1 без временных окон: отдельная ветка цепочки модели —
  // та же оптимизация/LoRA/SigmaShift/attention, но мимо узла 46:70. Окна
  // (если они есть) остаются только у Pass 2; в draft Pass 2 нет, поэтому
  // ветка не разделяется. Сэмплер/гайдер/превью Pass 1 берут pass1ModelTail.
  const pass1ModelTail: [string, number] = contextWindow && !loopOn && !draft && p.pass1NoWindow === true
    ? preWindowTail
    : modelTail
  // (правка 1153) Refiner-LoRA Open-Regenerate 2K — ТОЛЬКО Pass 2 (догенерация):
  // pass 1 рисует затравку без неё, поэтому цепочка модели для pass 2 и его
  // превью/гайдера идёт через отдельный LoraLoaderModelOnly. В draft-режиме
  // (одного прохода) узла нет вовсе.
  const refinerStrength = clampRefinerStrength(p.refinerLoraStrength)
  const pass2ModelTail: [string, number] = !draft && refinerStrength > 0 ? ['46:39r', 0] : modelTail
  // Источники кадров/звука для кропа и VHS: обычный декод или Loop Decode.
  const decodeImageSrc: [string, number] = loopOn ? ['46:60:dec', 0] : ['46:25', 0]
  const decodeAudioSrc: [string, number] = loopOn ? ['46:60:dec', 1] : ['46:14', 0]

  const workflow: Record<string, unknown> = {
    // ═══════════════════════════════════════════════
    //  INPUTS
    // ═══════════════════════════════════════════════

    // Duration → Frames calculation
    '17': {
      inputs: { value: p.duration },
      class_type: 'PrimitiveFloat',
      _meta: { title: 'Duration (seconds)' },
    },
    '46:19': {
      inputs: {
        expression: 'max(5, round(a * 24)) + (5 - (max(5, round(a * 24)) % 17)) % 17',
        'values.a': ['17', 0],
      },
      class_type: 'ComfyMathExpression',
      _meta: { title: 'Frames Calculation' },
    },
    // (правка 1045) KJ ModelPreviewOverrideKJ принимает максимум 1024 кадра.
    // Превью не должно валить длинную генерацию; сама генерация не ограничена.
    // (правка 1088) tiny-VAE декодирует КАЖДЫЙ кадр в полном разрешении: 124
    // кадра 1080p — это 3,1 ГБ на каждом шаге, поэтому кадров не больше
    // бюджета (1,2 ГБ на 12 ГБ, 0,35 ГБ на 8 ГБ).
    // (правка 1132) Зато скорость превью — как у файла: 8 кадров/с времени
    // клипа и 8 fps воспроизведения. Раньше bounded-режим отдавал 8 кадров на
    // 6 fps, и превью «ускорялось» в 5–7 раз.
    ...(previewOn ? {
    '46:19c': {
      inputs: {
        expression: `min(a, ${preview.frames})`,
        'values.a': ['46:19', 1],
      },
      class_type: 'ComfyMathExpression',
      _meta: { title: `Превью: до ${preview.frames} кадров, ${preview.fps} fps` },
    },
    } : {}),

    // Low-res resolution is computed server-side (selectResolution) and fed
    // to the H3 node as plain ints — no ResolutionSelector node needed
    // (it cannot express e.g. 2.35:1).

    // (правка 124) Нода '23' (PrimitiveFloat final MP) удалена: апскейлер
    // получает точные размеры напрямую (mode.width / mode.height).

    // ═══════════════════════════════════════════════
    //  MODEL LOADING
    // ═══════════════════════════════════════════════

    '46:30': {
      inputs: {
        // (правка 1170) базовая модель — FastH3 VSA DataFree (int8 convrot);
        // имя — из model-defaults.ts, чтобы реестр/селектор/шаблоны не разъезжались
        unet_name: p.diffusionModel || DEFAULT_DIFFUSION_MODEL,
        weight_dtype: 'default',
      },
      class_type: 'UNETLoader',
      _meta: { title: 'Загрузить модель диффузии' },
    },
    '46:15': {
      inputs: {
        clip_name: 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors',
        type: 'minimax',
        device: 'default',
      },
      class_type: 'CLIPLoader',
      _meta: { title: 'Загрузить CLIP' },
    },
    '46:3': {
      inputs: { vae_name: 'minimax_h3_video_vae_int8_convrot.safetensors' },
      class_type: 'VAELoader',
      _meta: { title: 'VAE (video)' },
    },
    '46:4': {
      inputs: { vae_name: 'minimax_h3_audio_vae_fp32.safetensors' },
      class_type: 'VAELoader',
      _meta: { title: 'VAE (audio)' },
    },

    // ═══════════════════════════════════════════════
    //  MODEL OPTIMIZATION CHAIN (optional nodes)
    //  UNET → [LowVRAM] → [ChunkFF] → LoRA → SigmaShift → Attention → Preview
    // ═══════════════════════════════════════════════

    ...modelNodes,

    // (правка 1153) Refiner-LoRA — отдельный узел, только для Pass 2.
    ...(!draft && refinerStrength > 0 ? {
      '46:39r': {
        inputs: {
          model: modelTail,
          lora_name: REFINER_LORA_NAME,
          strength_model: refinerStrength,
        },
        class_type: 'LoraLoaderModelOnly',
        _meta: { title: `Refiner LoRA (Open-Regenerate 2K · ${refinerStrength.toFixed(2)})` },
      },
    } : {}),

    // (правка 1162) встроенных лор нет — в цепочке только пользовательские LoRA;
    // порядок задаёт loras.json.
    ...buildCustomLoraNodes(p.customLoras, modelSrc),
    // (правка 1318) LoRA CodecOPSD — ПОСЛЕ пользовательских LoRA и ПЕРЕД
    // SigmaShift: она патчит блоки DiT под прореженные строки-условия и ставит
    // обёртку_drop токенов. Порядок как в рабочих графах автора
    // (LoraLoaderModelOnly → CodecOPSDLoRA → guider).
    ...(codecRefsOn ? {
      [CODEC_REFS_LORA_NODE_ID]: {
        inputs: {
          model: getLastLoraOutput(p.customLoras, modelSrc),
          ...codecRefsLoRAInputs(p.codecRefsTuning),
        },
        class_type: CODEC_REFS_LORA_NODE,
        _meta: { title: 'CodecOPSD LoRA (прореженные видео-референсы)' },
      },
    } : {}),
    // Sigma Shift (receives last node in the LoRA chain)
    '46:38': {
      inputs: {
        shift_video: 12,
        shift_audio: 3,
        model: codecRefsOn
          ? [CODEC_REFS_LORA_NODE_ID, 0]
          : getLastLoraOutput(p.customLoras, modelSrc),
      },
      class_type: 'MiniMaxH3SigmaShift',
      _meta: { title: 'Sigma Shift' },
    },
    // (правка 301) Sparse attention: Veda (если включена) или Sol-Attn (по умолчанию).
    // Veda: для длинных видео (10+ сек) и 8+ шагов. Sol-Attn: для коротких клипов.
    ...(p.vedaAttention ? {
      '46:44': {
        inputs: {
          // (правка 422) Veda ПОСЛЕ Attention Backend: обе ноды пишут
          // transformer_options['optimized_attention_override'], Veda
          // композитит поверх текущего, backend — перезаписывает. Если
          // backend идёт после Veda, хуки Veda затираются и она не работает.
          model: ['46:37', 0],
          predictor: 'minimax_h3_t2va_veda_8nfe_600step_preview_fp8.safetensors',
          // (правка 399) параметры ноды — из настроек программы
          generated_sparsity: clampVedaSparsity(p.vedaGeneratedSparsity, 90),
          reference_sparsity: clampVedaSparsity(p.vedaReferenceSparsity, 90),
          full_attention_layers: sanitizeVedaIndexList(p.vedaFullAttentionLayers),
          full_attention_steps: sanitizeVedaIndexList(p.vedaFullAttentionSteps),
          verbose: p.vedaVerbose === true,
        },
        class_type: 'VedaSparseAttention',
        _meta: { title: 'Veda Sparse Attention' },
      },
    } : p.sparseAttention === true ? { // (правка 387) Sol-Attn по умолчанию OFF
      '46:44': {
        inputs: {
          model: ['46:37', 0], // (правка 422) sparse — ПОСЛЕ Attention Backend, см. выше
          // (правка 466) Параметры — из Настроек → Оптимизация генерации
          tau: p.sparseTau ?? 1.3,
          start_percent: p.sparseStartPercent ?? 0.2,
          end_percent: p.sparseEndPercent ?? 1.0,
          min_tokens: p.sparseMinTokens ?? 12288,
          extra_tokens: p.sparseExtraTokens ?? 256,
        },
        class_type: 'MiniMaxSparseAttention',
        _meta: { title: 'Sparse Attention (Sol-Attn)' },
      },
    } : {}),
    // Attention Backend (подключается к SigmaShift или к sparse attention узлу)
    '46:37': {
      inputs: {
        attention: 'comfy kitchen attention',
        // (правка 422) Backend сразу после SigmaShift; sparse-нода ('46:44')
        // теперь идёт ПОСЛЕ него — последним патчем attention перед сэмплером.
        model: ['46:38', 0],
      },
      class_type: 'ModelAttentionBackend',
      _meta: { title: 'Attention Backend' },
    },
    // (правка 1131) Временные окна H3 (встроенный узел ядра, 0.33 и 0.44):
    // сэмплер видит окно 17n+5 кадров, а не весь клип — пик attention/FFN и
    // требование к VRAM падают пропорционально длине окна. Слияние — pyramid +
    // FreeNoise, как в Refine «Части» (правка 1040). Ставится после backend и
    // после sparse, чтобы патчить финальную модель.
    ...(contextWindow ? {
      '46:70': {
        inputs: {
          // (правка 1419) тот же хвост, что у preWindowTail: sparse-нода или backend
          model: preWindowTail,
          context_length: contextWindow.length,
          context_overlap: contextWindow.overlap,
          fuse_method: 'pyramid',
          freenoise: true,
          split_conds_to_windows: false,
        },
        class_type: 'MiniMaxH3ContextWindows',
        _meta: { title: `Context Windows (${contextWindow.length} кадров, низкий VRAM)` },
      },
    } : {}),
    // (правка 829) «Зациклено»: патч модели последним в цепочке.
    // pad_clips — клипов обёрнутого контекста с каждой стороны, views=2 —
    // второй вид со сдвигом на полцикла для звука (см. minimax_studio_loop).
    ...(loopOn ? {
      '46:60': {
        inputs: {
          model: modelChainTail,
          pad_clips: loopPadClips,
          views: loopViews,
          rotate: true,
        },
        class_type: 'MiniMaxStudioLoop',
        _meta: { title: `Loop: бесшовный цикл (pad ${loopPadClips}, views ${loopViews})` },
      },
    } : {}),
    // Live Preview (attached to pass 1 only). (правка 1133) Выключено — узла нет.
    ...(previewOn ? {
    '12': {
      inputs: {
        // (правка 829) хвост цепочки: патч цикла, иначе sparse-нода/backend
        // (правка 1419) Pass 1 без окон берёт свою ветку (pass1ModelTail)
        model: pass1ModelTail,
        vae: ['46:3', 0],
        tiny_vae: 'taeh3.safetensors',
        max_resolution: 1024,
        jpeg_quality: 80,
        suppress_default_preview: true,
        preview_frames: ['46:19c', 1],
        preview_fps: preview.fps,
      },
      class_type: 'ModelPreviewOverrideKJ',
      _meta: { title: 'Model Preview Override' },
    },
    } : {}),

    // ═══════════════════════════════════════════════
    //  MAIN H3 NODE (Reference to Video)
    // ═══════════════════════════════════════════════

    '46:11': {
      inputs: h3Inputs,
      class_type: h3Class,
      _meta: { title: h3Title },
    },

    // (правка 146) flf: LoadImage первого/последнего кадра
    ...flfNodes,
    // (правка 146) t2v/flf: цепочка аудио-гайдов
    ...audioGuideNodes,
    ...photoNodes,
    // (правка 1175) узлы ассетов (RefMod) — только когда ассеты выбраны
    ...refModChain.nodes,

    // ═══════════════════════════════════════════════
    //  SAMPLING COMMON
    // ═══════════════════════════════════════════════

    // (правки 67, 70) Pass 1: сэмплер + планировщик на выбор (default euler / simple).
    // (правки 68–69) Pass 2: сэмплер на выбор (default euler) —
    // сигмы остаются ManualSigmas.
    '46:18a': {
      inputs: { sampler_name: pass1Sampler },
      class_type: 'KSamplerSelect',
      _meta: { title: `KSampler Pass 1 (${pass1Sampler})` },
    },
    '46:18': {
      inputs: { sampler_name: pass2Sampler },
      class_type: 'KSamplerSelect',
      _meta: { title: `KSampler Pass 2 (${pass2Sampler})` },
    },
    '46:31': {
      inputs: { noise_seed: seed },
      class_type: 'RandomNoise',
      _meta: { title: 'Случайный шум' },
    },

    // ═══════════════════════════════════════════════
    //  PASS 1: Low-res (0.2 MP, firstSteps/draftSteps)
    // ═══════════════════════════════════════════════

    // BasicScheduler: (правка 802) полное расписание на firstSteps сигм —
    // SplitSigmas убран, pass 1 использует расписание целиком.
    // 'draft' — тот же путь, просто со своими шагами (draftSteps).
    '46:24': {
      inputs: {
        scheduler: pass1Scheduler,
        steps: draft ? draftSteps : firstSteps,
        denoise: 1,
        model: ['46:30', 0],
      },
      class_type: 'BasicScheduler',
      _meta: {
        title: `Pass 1 Scheduler (${draft ? `${draftSteps} steps (draft)` : `${firstSteps} steps`}, ${pass1Scheduler})`,
      },
    },
    // BasicGuider (pass 1 — Preview model или хвост цепочки, если превью выкл.)
    '46:29': {
      inputs: {
        model: previewOn ? ['12', 0] : pass1ModelTail,
        conditioning: condSrc, // (правка 146) хвост цепочки аудио-гайдов в t2v/flf
      },
      class_type: 'BasicGuider',
      _meta: { title: 'Pass 1 Guider' },
    },
    // SamplerCustomAdvanced (pass 1). (правка 802) Полное расписание
    // BasicScheduler ('46:24') в обоих пайплайнах: 'full' — pass 1 рисует
    // весь график от σ=1 до 0, хвост детализации делает Pass 2 после апскейла;
    // 'draft' — единственный проход, выход сразу в decode.
    '46:21': {
      inputs: {
        noise: ['46:31', 0],
        guider: ['46:29', 0],
        sampler: ['46:18a', 0],
        sigmas: ['46:24', 0],
        // (правка 888) латент из хвоста цепочки гайдов (пустой цепочки = '46:11') —
        // содержит зашитое гайд-аудио с нулевой маской (фикс тряски).
        latent_image: latentGuideSrc,
      },
      class_type: 'SamplerCustomAdvanced',
      _meta: { title: draft ? 'Draft Sampler (single pass, full schedule)' : 'Pass 1 Sampler (low-res, full schedule)' },
    },

    // ═══════════════════════════════════════════════
    //  LATENT UPSAMPLE (только 'full')
    // ═══════════════════════════════════════════════

    ...(!draft && {
      // (правка 1055) Сброс после Pass 1: выгрузить DiT/TE и флашить аллокатор
      // до загрузки апскейлера и Pass 2 — при нескольких прогонах модели в одной
      // задаче резидентность VBAR деградирует (comfy-aimdo #117/#118/#133).
      'h3_rst_mid': {
        inputs: { flow: ['46:21', 1], label: 'после Pass 1' },
        class_type: 'MiniMaxStudioVRAMReset',
        _meta: { title: 'VRAM Reset (Pass 1 → Upscale)' },
      },
      // Separate AV latent from pass 1
      '46:35': {
        inputs: { av_latent: ['h3_rst_mid', 0] },
        class_type: 'LTXVSeparateAVLatent',
        _meta: { title: 'Separate AV Latent' },
      },
      // (правка 829) В цикле апскейл делаем в ПИКСЕЛЯХ (декод → lanczos →
      // VAE-энкод), как в рефайне (там это правка 750 V7.1). Причина:
      // латентный 3D-апскейлер на зацикленном латенте Pass 1 срывается в
      // «чешуйку» — решётку в одну латент-клетку в ярких областях, — и шов
      // после этого не держится. Пиксельный путь его вообще не касается:
      // Pass 2 получает обычный VAE-энкод кадров.
      ...(loopOn ? {
        // (правка 1082) Pass 1 в цикле декодируем ТЕМ ЖЕ LoopDecode, что и финал.
        // Обычный VAEDecode начинает и заканчивает декодер внутри цикла и кладёт
        // битый шов в первые/последние кадры — Pass 2 получал его обратно через
        // VAEEncode, и высокий sigma превращал шов в разрыв/артефакты. LoopDecode
        // декодирует цикл с обёрнутым контекстом с двух сторон и отдаёт ровно 17k.
        '46:26:dec': {
          inputs: {
            samples: ['h3_rst_mid', 0],
            vae: ['46:3', 0],
            audio_vae: ['46:4', 0],
            pad_clips: loopPadClips,
          },
          class_type: 'MiniMaxStudioLoopDecode',
          _meta: { title: 'Loop Decode Pass 1 (цикл без шва)' },
        },
        // (правка 1082) Хвост 17k+5: первые 5 кадров цикла дописываем как
        // продолжение (как 'r_pad' в Refine). Иначе VAEEncode получает 17k кадров
        // и сетка латента съезжает (5k-3 вместо 5k+2).
        '46:26:head': {
          inputs: { image: ['46:26:dec', 0], batch_index: 0, length: 5 },
          class_type: 'ImageFromBatch',
          _meta: { title: 'Первые 5 кадров (хвост цикла)' },
        },
        '46:26:pad': {
          inputs: { image1: ['46:26:dec', 0], image2: ['46:26:head', 0] },
          class_type: 'ImageBatch',
          _meta: { title: 'Цикл + хвост 5 кадров (17k+5)' },
        },
        '46:26:res': {
          inputs: {
            image: ['46:26:pad', 0],
            width: final.genW,
            height: final.genH,
            upscale_method: 'lanczos',
            keep_proportion: 'stretch',
            pad_color: '0, 0, 0',
            crop_position: 'center',
            divisible_by: 32,
            device: 'cpu',
          },
          class_type: 'ImageResizeKJv2',
          _meta: { title: `Pass 1 → ${final.genW}×${final.genH} (пиксельный апскейл)` },
        },
        '46:26:enc': {
          inputs: { pixels: ['46:26:res', 0], vae: ['46:3', 0] },
          class_type: 'VAEEncode',
          _meta: { title: 'VAE-энкод затравки Pass 2' },
        },
      } : {
        // Upscale video latent to target resolution
        // (правка 124) Режим «target dimensions»: узел выдаёт ровно genW×genH,
        // независимо от пропорции pass 1 (megapixels-mode держал пропорцию
        // входа и округлял оси — из-за этого 16:9 не получалось точным).
        // (правка 806) Если 3D-апскейлер выключен в настройках — обычное
        // растягивание латента (core LatentUpscale): обученная модель не
        // грузится и не выполняется — быстрее и легче по VRAM.
        // (правка 808) width/height — НЕ пиксели: LatentUpscale делит их на 8,
        // а H3-латент 16×. h3LatentUpscaleArgs переводит цель в нужные единицы.
        // (правка 811) bislerp вместо bilinear: bilinear на латенте давал
        // «перхоть»/одиночные артефакты в pass 2; bislerp — латент-ориентированная
        // интерполяция ComfyUI (сферическая, по каналам), заметно чище на 2×.
        '46:26': p.latentUpscaler3D === false ? {
          inputs: {
            samples: ['46:35', 0],
            upscale_method: 'bislerp',
            width: h3LatentUpscaleArgs(final.genW, final.genH).width,
            height: h3LatentUpscaleArgs(final.genW, final.genH).height,
            crop: 'disabled',
          },
          class_type: 'LatentUpscale',
          _meta: { title: `Растяжка латента → ${final.genW}×${final.genH}` },
        } : {
          /* (правка 1262) форма узла — из общего конструктора: в «Настройках»
             можно переключить апскейлер на 2D-версию (MinimaxH3LatentUpscalerNode2D,
             свой чекпоинт, ручка резкости). Дефолт — прежний 3D. */
          ...latentUpscalerNode({
            backend: p.latentUpscalerBackend,
            sharpness: p.latentUpscalerSharpness,
            latent: ['46:35', 0],
            width: final.genW,
            height: final.genH,
            align: 32,
          }),
          _meta: { title: latentUpscalerTitle(p.latentUpscalerBackend, final.genW, final.genH) },
        },
      }),
      // Re-combine upscaled video + audio latent
      '46:10': {
        inputs: secondPassAV ?? {
          video_latent: loopOn ? ['46:26:enc', 0] : ['46:26', 0],
          audio_latent: ['46:35', 1],
        },
        class_type: 'LTXVConcatAVLatent',
        _meta: { title: 'Concat AV Latent' },
      },
    }),

    // ═══════════════════════════════════════════════
    //  PASS 2: High-res refinement (3 steps) — только 'full'
    // ═══════════════════════════════════════════════

    ...(!draft && {
      // ManualSigmas лестницей Pass 2 (ре-рендер затравки от апскейлера)
      '46:33': {
        inputs: {
          sigmas: sigmaVariant,
        },
        class_type: 'ManualSigmas',
        _meta: { title: `Pass 2 Sigmas (${(p.sigmaVariant || '3step')}${p.latentUpscaler3D === false ? ', bypass' : ''})` },
      },
      // Live Preview (attached to pass 2). (правка 1133) Выключено — узла нет.
      ...(previewOn ? {
      '13': {
        inputs: {
          // (правка 829, 1153) хвост цепочки + refiner-LoRA (только Pass 2)
          model: pass2ModelTail,
          vae: ['46:3', 0],
          tiny_vae: 'taeh3.safetensors',
          max_resolution: 1024,
          jpeg_quality: 80,
          suppress_default_preview: true,
          preview_frames: ['46:19c', 1],
          preview_fps: preview.fps,
        },
        class_type: 'ModelPreviewOverrideKJ',
        _meta: { title: 'Model Preview Override (Pass 2)' },
      },
      } : {}),
      // BasicGuider (pass 2 — Preview model или хвост цепочки, если превью выкл.)
      '46:32': {
        inputs: {
          model: previewOn ? ['13', 0] : pass2ModelTail,
          conditioning: condSrc, // (правка 146) хвост цепочки аудио-гайдов в t2v/flf
        },
        class_type: 'BasicGuider',
        _meta: { title: 'Pass 2 Guider' },
      },
      // SamplerCustomAdvanced (pass 2)
      '46:16': {
        inputs: {
          noise: ['46:31', 0],
          guider: ['46:32', 0],
          sampler: ['46:18', 0],
          sigmas: ['46:33', 0],
          latent_image: ['46:10', 0],
        },
        class_type: 'SamplerCustomAdvanced',
        _meta: { title: 'Pass 2 Sampler (high-res)' },
      },
    }),

    // ═══════════════════════════════════════════════
    //  DECODE (separate video + audio)
    // ═══════════════════════════════════════════════

    // (правка 1055) Сброс перед декодом: сэмплерные модели больше не нужны,
    // освободить всплеск VAE-декода и NVENC; все три потребителя латента
    // ('46:25'/'46:14'/LoopDecode) и сохранение латента идут через сброс,
    // чтобы порядок «сначала флаш» был гарантирован.
    'h3_rst_dec': {
      inputs: { flow: draft ? ['46:21', 0] : ['46:16', 0], label: 'перед декодом' },
      class_type: 'MiniMaxStudioVRAMReset',
      _meta: { title: 'VRAM Reset (Sampler → Decode)' },
    },

    // (правка 829) «Зациклено»: один узел вместо VAEDecode + VAEDecodeAudio.
    // VAE получает латент с обёрнутым контекстом с двух сторон, поэтому
    // декодер не начинается и не заканчивается внутри цикла (иначе шов
    // проявляется в первых/последних кадрах), и отдаёт ровно один цикл:
    // 17k кадров и звук той же длины.
    ...(loopOn ? {
      '46:60:dec': {
        inputs: {
          samples: ['h3_rst_dec', 0],
          vae: ['46:3', 0],
          audio_vae: ['46:4', 0],
          pad_clips: loopPadClips,
        },
        class_type: 'MiniMaxStudioLoopDecode',
        _meta: { title: `Loop Decode (pad ${loopPadClips})` },
      },
    } : {
      '46:25': {
        inputs: {
          // 'draft': единственный проход ('46:21'); 'full': Pass 2 ('46:16')
          samples: ['h3_rst_dec', 0],
          vae: ['46:3', 0],
        },
        class_type: 'VAEDecode',
        _meta: { title: 'Decode Video' },
      },
    }),

    // (правка 124) Кроп gen-разрешения (кратное 32, чуть больше номинала)
    // до ТОЧНОГО номинала (например 16:9 1080p: 1920×1088 → 1920×1080).
    // Нода ставится только когда gen ≠ номинал — иначе цепочка без изменений.
    // (правка 930) В «Драфте» и «Кадрах» кроп тоже нужен: раньше он тут
    // выключался условием `!draft`, и однопроходные режимы отдавали
    // округлённый канвас (1920×1088) вместо выбранного пресета.
    ...(needsCrop && {
      '46:48': {
        inputs: {
          image: decodeImageSrc,
          width: final.outW,
          height: final.outH,
          x: final.cropX,
          y: final.cropY,
        },
        class_type: 'ImageCrop',
        _meta: { title: `Точный кроп → ${final.outW}×${final.outH}` },
      },
    }),
    // (правка 1181) В «Изображениях» звука нет — аудиоголова декодируется
    // впустую, узел не ставится.
    ...(!loopOn && !photo ? {
      '46:14': {
        inputs: {
          samples: ['h3_rst_dec', 0],
          vae: ['46:4', 0],
        },
        class_type: 'VAEDecodeAudio',
        _meta: { title: 'Decode Audio' },
      },
    } : {}),

    // ═══════════════════════════════════════════════
    //  OUTPUT
    // ═══════════════════════════════════════════════

    // (правка 1181) Картинка: SaveImage вместо VHS_VideoCombine. Кадр ВСЕГДА
    // один: тумблер «все кадры» из ранней версии убран, несколько одинаковых PNG
    // только засоряли галерею. Какой именно кадр — PHOTO_FRAME_INDEX: правка 1186
    // вернула ПЕРВЫЙ (правка 1183 брала последний, но на коротком клипе к концу
    // плывёт поза и фон), а сам клип удлинён до 22 кадров — чтобы первый кадр
    // рисовался уже с полным временным контекстом. Папку вывода задаёт
    // outputSubfolder (правка 1257) — ту же, что у роликов; в служебной
    // output/photos лежат только работы прежних версий.
    ...(photo ? {
      '45:pick': {
        inputs: {
          image: needsCrop ? ['46:48', 0] : decodeImageSrc,
          batch_index: PHOTO_FRAME_INDEX,
          length: 1,
        },
        class_type: 'ImageFromBatch',
        _meta: { title: PHOTO_FRAME_INDEX < 0 ? 'Последний кадр' : 'Первый кадр' },
      },
      '45': {
        inputs: {
          images: ['45:pick', 0],
          /* (правка 1257) картинка пишется в ТУ ЖЕ папку проекта, что и видео:
             режим «Изображения» получил выбор папки, и PNG лежит рядом с
             роликами (в одной папке могут быть и картинки, и видео). Пустая
             папка = корень output, как у «Генерации». Служебная `photos`
             осталась только там, где картинки лежат с прежних версий. */
          filename_prefix: p.outputSubfolder ? `${p.outputSubfolder}/Minimax_Studio` : 'Minimax_Studio',
        },
        class_type: 'SaveImage',
        _meta: { title: PHOTO_FRAME_INDEX < 0 ? 'Save Image (последний кадр)' : 'Save Image (первый кадр)' },
      },
    } : {
      '45': {
      inputs: {
        frame_rate: 24,
        loop_count: 0,
        // (правка 91) Подпапка = папка проекта: VHS пишет в output/<folder>/.
        // Имя уже санитизировано на сервере (generate-роут, один сегмент).
        filename_prefix: p.outputSubfolder ? `${p.outputSubfolder}/Minimax_Studio` : 'Minimax_Studio',
        // (правка 386) формат/качество — из [video] настроек студии
        ...vhsEnc,
        save_metadata: false,
        pingpong: false,
        save_output: true,
        // (правка 121) через кроп-ноду, если соотношению нужен точный кроп
        // (правка 930) — во всех пайплайнах, включая «Драфт» и «Кадры»
        images: needsCrop ? ['46:48', 0] : decodeImageSrc,
        audio: decodeAudioSrc,
      },
      class_type: 'VHS_VideoCombine',
      _meta: { title: 'Video Combine' },
      },
    }),

    // ═══════════════════════════════════════════════
    //  SAVE AV LATENT (правка 375) — латент-пайплайн «драфт → рефайн»
    // ═══════════════════════════════════════════════
    // Сохраняем ТОТ ЖЕ выход сэмплера, что уходит в decode/mp4 ('46:25'/'46:14'):
    // draft → единственный проход '46:21', full → Pass 2 '46:16' (выход 0 =
    // финальный латент полной лестницы, заканчивающейся на σ=0). Связка с mp4
    // — НЕ по совпадению счётчиков (они у нод независимые), а по фактическому
    // пути из ui.latents: status-роут при финализации меты пишет его в сайдкар
    // как latent_file (pending-meta.ts). Рефайн при наличии латента стартует
    // с него напрямую, минуя h264-декод + повторный VAEEncode (lossless-путь).
    // Файл: output/<подпапка>/latents/Minimax_Studio_XXXXX_.latent (~1–10 МБ).
    // (правка 829) «Зациклено» латент НЕ сохраняем: в нём 17k+5 кадров (цикл +
    // 5 кадров хвоста модели), а в mp4 — ровно 17k. Рефайн с такого латента
    // сделал бы ролик на 5 кадров длиннее mp4, поэтому для цикла пусть идёт
    // обычный путь через mp4 (кадры совпадают).
    // (правка 1181) В «Изображениях» латент НЕ сохраняем вовсе: рефайн умеет
    // работать только с роликом (mp4 + его сайдкар), а сохранённый латент остался
    // бы мусором рядом с картинкой, который не за кем подчистить.
    ...(!loopOn && !photo ? {
    '46:49': {
      inputs: {
        samples: ['h3_rst_dec', 0],
        filename_prefix: p.outputSubfolder
          ? `${p.outputSubfolder}/latents/Minimax_Studio`
          : 'latents/Minimax_Studio',
        vae_name: 'minimax_h3_video_vae_int8_convrot.safetensors',
      },
      class_type: 'MiniMaxStudioSaveAVLatent',
      _meta: { title: 'Save AV Latent (для lossless-рефайна)' },
    },
    } : {}),

    // ─── Reference image nodes (правка 55: up to 9) ───
    ...refImageNodes,

    // ─── Reference video nodes (VHS_LoadVideo) ───
    ...refVideoNodes,

    // ─── Reference audio nodes (LoadAudio) ───
    ...refAudioNodes,
  }

  return workflow
}

/* ═══════════════════════════════════════════════════════════
 * Режим продления — ОДНОПРОХОДНЫЙ.
 * (правка 247) Второй проход (апскейл + мягкий рефайн) УДАЛЁН:
 * ре-рендер каждого клипа своими сигмами ломал непрерывность на
 * стыках (те же артефакты, что раньше). Extender работает один —
 * на канве РАЗРЕШЕНИЯ ИСХОДНИКА (final.genW×genH), его внутренний
 * сэмплер (steps/sampler/scheduler, denoise 1.0) — полный траекторий.
 * Апгрейд разрешения продлённого видео — потом, вкладкой Refine.
 *
 *   LoadVideo (24 fps) → хвост (сетка 17n+5) → Resize(gen) → VAEEncode
 *     → AV-латент хвоста → preserved-голова клипа 0 (латент-маскинг,
 *     правка 252)
 *   (правка 419, эталон «V2V Extend Any Video»): окно контекста исходника
 *     2 с (56 кадров), а не 5 с; ВЕСЬ клин подаётся в conditioning как
 *     ref_image (батч кадров, слот после картинок юзера), ref_videos не
 *     используется; перекрытие сегмент-к-сегменту = 56 кадров.
 *   На каждый клип i: один сэмплер (латент-маскинг) → VAEDecode
 *     (+ VAEDecodeAudio) → VHS_VideoCombine extclip_<i>
 *     (клип i>0 — со срезом 22-кадровой preserved-головы в воркфлоу;
 *     клип 0 пишется С головой-хвостом исходника: её перекрытие
 *     17 кадров глушит ffmpeg-склейка клиента — Trim 9 + xfade 8)
 *   Клиент склеивает [исходник, клип0, клип1, …] через
 *   /api/comfy/concat (правка 417 — ОТКАТ латент-пайплайна extend:
 *   комбинированный латент, сегментный декод и единый вывод правок
 *   383/384/385/416 удалены — с пиксельной/латентной головой модель
 *   реплела исходник с кадра 0 либо замораживала конец; старая схема
 *   «каждый клип — свой mp4 + ffmpeg-склейка» проверена пользователем).
 *
 *   Превью: extpv (ModelPreviewOverrideKJ) оборачивает модель
 *   ДЛЯ Extender'а — обёртка срабатывает только если сэмплер
 *   получает ВЫХОД preview-ноды.
 */
function buildExtendWorkflow(p: MiniMaxH3Params): Record<string, unknown> {
  const seed = resolveSeed(p.seed) // (правка 1385)
  const vhsEnc = vhsEncodeInputs(p.videoFormat) // (правка 386)

  // Клипы: из extendClips или из одного промпта
  const clips = p.extendClips && p.extendClips.length > 0
    ? p.extendClips
    : [{ prompt: p.prompt, duration: p.duration, seed: p.seed }]

  // ─── Разрешение ───
  const finalRes = p.finalResolution ?? 0.7
  // (правки 227 → 247) Однопроходная схема: ЕДИНСТВЕННАЯ канва = исходник,
  // ceil32 до сетки латента (роут ставит targetDimensions из ffprobe
  // исходника). Семейство целых множителей (правка 227b) держало инвариант
  // «аспект pass 1 = аспект gen» МЕЖДУ проходами — проходов больше нет,
  // инвариант не нужен; канва совпадает с исходником с точностью до ≤31 px.
  // (правка 431) Кратность 32, НЕ 16: VAE 16× даёт латент W/16 — при канве,
  // кратной лишь 16, латент НЕЧЁТНЫЙ (1680×720 → 105×45), а модель паддит
  // его до чётного (106×46). Тогда пост-сборка combined-латента (правка 420)
  // падает на LatentConcat: энкод исходника 105×45 ≠ клипы 106×46
  // («Expected size 46 but got size 45»). При /32 латент всегда чётный.
  // Без targetDimensions (продление без исходника) — MP-путь.
  const final = p.targetDimensions
    // (правка 930) Номинал = размеры исходника; gen = ceil32 (сетка латента,
    // правка 431); итог — ровно размер исходника через кроп (ext_crop_i ниже).
    // Раньше сюда подавался УЖЕ округлённый до 32 размер → gen == out → кроп
    // выключался, и продление меняло разрешение файла (1920×1080 → 1920×1088).
    ? computeFinalDimensions(p.targetDimensions.width, p.targetDimensions.height)
    : finalDimsFromMegapixels(p.aspectRatio || '16:9 (Widescreen)', finalRes)
  const needsCrop = final.genW !== final.outW || final.genH !== final.outH

  // (правка 1044) Латент исходника мог быть сохранён на большей канве, чем
  // итоговый mp4: генерация рисует ceil32-канву, а финальный точный кроп
  // уменьшает картинку (например 704×288 latent → 672×288 mp4). Для extend
  // пост-сборка должна резать исходник на ТУ ЖЕ канву, что и клипы, иначе
  // LatentConcat падает «Expected size 44 but got 42».
  const sourceLatentCrop = (() => {
    const swPx = p.extendSourceLatentWidth
    const shPx = p.extendSourceLatentHeight
    if (!p.extendSourceLatentFile || !swPx || !shPx) return null
    const sw = Math.max(1, Math.round(swPx / 16))
    const sh = Math.max(1, Math.round(shPx / 16))
    const tw = Math.max(1, Math.round(final.genW / 16))
    const th = Math.max(1, Math.round(final.genH / 16))
    if (sw < tw || sh < th) return null
    return {
      needed: sw !== tw || sh !== th,
      sw, sh, tw, th,
      dx: Math.floor((sw - tw) / 2),
      dy: Math.floor((sh - th) / 2),
    }
  })()

  // (правка 423) Двухпроходный extend (опция, default OFF): pass 1 клипов
  // работает на low-res канве (lowResMP, как «full»-пайплайн генерации),
  // затем каждый клип апскейлится LatentUpscaler3D до размера исходника
  // и дорисовывается pass-2 сэмплером (ManualSigmas sigmaVariant). Если
  // апскейл-фактор ниже 1.5×, pass 1 сразу идёт в разрешении final (guard
  // ниже): LatentUpscaler3D на таком масштабе мылит, а не детализирует.
  // При выключенном флаге поведение однопроходное (правка 247), passW = final.
  // Темпоральная геометрия (токены/срезы/маски по времени) в обоих проходах
  // ИДЕНТИЧНА — апскейлер меняет только пространственные оси.
  // (правка 979) Двухпроходный extend убран полностью. Параметр оставлен
  // только для совместимости старых запросов — всегда один проход.
  const twoPass: boolean = false
  const finalMP = (final.genW * final.genH) / (1024 * 1024)
  // (правка 424) Канва pass 1 НИ ПО ОДНОЙ ОСИ не должна превышать final:
  // MinimaxH3LatentUpscaler3D умеет только upscale (effective_scale >= 1.0,
  // иначе ValueError в ноде). clampLowResMP имеет пол max(final, 1.0 МП)
  // (правка 327, для вкладки «Генерация») — на мелком исходнике extend он
  // разрешал канву pass 1 БОЛЬШЕ исходника (1312×576 при final ~1280×544)
  // и ронял апскейлер. Дополнительно страхуемся от округления к 32 в
  // selectResolution: уменьшаем MP, пока обе оси не влезут в final
  // (равенство допустимо — нода делает early-return).
  const lowRes = (() => {
    if (!twoPass) return { w: final.genW, h: final.genH }
    const aspect = `${final.genW}:${final.genH}`
    let mp = Math.min(clampLowResMP(p.lowResMP ?? 0.2, finalMP), finalMP)
    let r = selectResolution(aspect, mp)
    let guard = 0
    while ((r.w > final.genW || r.h > final.genH) && guard++ < 20 && mp > 0.05) {
      mp *= 0.8
      r = selectResolution(aspect, mp)
    }
    // (правка 439) Апскейл-фактор ниже 1.5× бессмысленен и вреден:
    // генеративный LatentUpscaler3D обучен на крупные целевые размеры и при
    // 1.1–1.4× (напр. 864×480, lowResMP 0.2 → 38×22 латента) деталей не
    // добавляет, а мылит латент; 3-шаговый pass 2 это мыло не вытягивает →
    // мутные клипы и сильный шов с чётким оригиналом (ещё и голова клипа 0
    // несёт даунскейл→апскейл хвоста). Вместо этого pass 1 поднимаем до
    // канвы final: upscaler делает early-return (scale 1.0), а pass 2
    // работает чистым рефайном деталей на полном разрешении.
    // 1.5× — проверенный режим (1120×480 → 1680×720); ниже него апскейлер
    // уже даёт мыло (видно на 864×480: 1.39× хуже однопроходного).
    if (final.genW / r.w < 1.5 && final.genH / r.h < 1.5) {
      r = { w: final.genW, h: final.genH }
    }
    return r
  })()
  const passW = lowRes.w
  const passH = lowRes.h
  const sigmaVariant = pickSigmaVariant(p) // (правка 815: bypass-лестница при выключенном 3D)
  const pass2Sampler = p.pass2Sampler || 'euler'

  // Model chain: UNET → [LowVRAM] → [Bounded] → [ChunkFF] → [custom LoRAs] → SigmaShift → [Sparse] → Attention
  // (правка 1313) «не дробить ничего» — см. «Генерацию», продление живёт той же
  // цепочкой.
  const noSplit = p.h3Splitting === 'off'
  const lowVram = !noSplit && p.lowVramAttention !== false
  // (правка 1089) Bounded attention и в продлении: pass 1 гоняет окна той же
  // геометрии, что «Генерация», и на 8 ГБ упирался в тот же QKV-пик.
  const boundedAttn = !noSplit && p.boundedAttention === true
  // (правка 1095) Те же авторазмеры кусков, что и в «Генерации» (бесплатно по
  // качеству): pass 2 продления идёт по финальной канве, pass 1 — по окнам.
  const chainVramGb = typeof p.vramTotalGb === 'number' ? p.vramTotalGb : null
  const transients = h3TransientGB(final.genW, final.genH, framesForDuration(p.duration ?? 5))
  // (правка 1131) На 8–12 ГБ число групп голов и чанков FFN подбирается по
  // объёму карты (математика та же, меньше транзиентов). Пользовательское
  // значение >0 по-прежнему главнее.
  const headChunks = p.lowVramHeadChunks && p.lowVramHeadChunks > 0
    ? Math.max(1, Math.min(56, Math.round(p.lowVramHeadChunks)))
    : autoHeadChunks(chainVramGb, transients.seq, p.vramFitsFull)
  const tokenChunk = boundedTokenChunk(chainVramGb, transients.seq, p.boundedTokenChunk)
  const chunkFF = !noSplit && (p.chunkFeedForward !== false || boundedAttn)
  const ffChunks = autoChunkFFChunks(transients.ffnGb, p.chunkFFChunks, chainVramGb,
    // (правка 1312) в «быстром» профиле FFN не дробится сверх цели 1.4 ГБ
    p.vramFitsFull === true ? 1.4 : undefined)
  const modelNodes: Record<string, unknown> = {}
  let modelSrc: [string, number] = ['46:30', 0]

  if (lowVram) {
    modelNodes['46:43'] = {
      inputs: { head_chunks: headChunks, model: modelSrc },
      class_type: 'MiniMaxLowVRAMAttention',
      _meta: { title: 'Low VRAM Attention' },
    }
    modelSrc = ['46:43', 0]
  }
  if (boundedAttn) {
    modelNodes['46:45'] = {
      inputs: { token_chunk: tokenChunk, model: modelSrc },
      class_type: 'MiniMaxStudioBoundedAttention',
      _meta: { title: 'Bounded Attention (low VRAM)' },
    }
    modelSrc = ['46:45', 0]
  }
  if (chunkFF) {
    modelNodes['46:40'] = {
      inputs: {
        chunks: boundedAttn ? Math.max(8, ffChunks) : ffChunks,
        seq_threshold: Math.max(0, Math.round(p.chunkFFThreshold ?? 4096)),
        model: modelSrc,
      },
      class_type: 'MiniMaxChunkFeedForward',
      _meta: { title: boundedAttn ? 'Chunk FeedForward (bounded)' : 'Chunk FeedForward' },
    }
    modelSrc = ['46:40', 0]
  }

  // (правка 207) Преамбула продолжения из эталонного V2V-Extend workflow.
  // Вшивается в clips_json для клипа 0, чтобы её видели ОБА прохода:
  // Extender (pass 1) и MiniMaxH3ExtenderPass2 (ребилдит кондишен из
  // clips_json). <Video 1> указывает на ref_video_1 (хвост исходника).
  const CONTINUATION_PREAMBLE =
    '[Video Continuation] A direct, seamless continuation of <Video 1> ' +
    'starting precisely from its final frame. The camera movement, subject ' +
    'position, clothing, and environment maintain identical continuity ' +
    'without cuts or jumps.\n\n' +
    '[Audio Continuation] The stereo sound design and ambient audio flow ' +
    'seamlessly forward, preserving the exact vocal timbre, speaking rhythm ' +
    'and background track dynamics without interruption or re-triggering. ' +
    'The character continues speaking and moving naturally as the timeline ' +
    'progresses.\n\n' +
    '[Shot 1]\nTarget video is a seamless continuation of <Video 1>. ' +
    'First frame of [Shot 1] is the last frame of <Video 1>.\n\n'

  // (правка 252) Латент-маскирующая цепочка: хелперы геометрии.
  // Токены видео-латента: T = ((F − 5)/17)*5 + 2 (сетка 17k+5);
  // аудио-шаги: round(F × 5/3) (F кадров × 40 Гц / 24).
  const tok = (frames: number) => Math.round(((frames - 5) / 17) * 5 + 2)
  const snapUp = (n: number) => {
    let x = Math.max(5, Math.round(n))
    while ((x - 5) % 17 !== 0) x += 1
    return x
  }
  // Перекрытие клипов i>0 (сетка 17k+5): preserved-голова латента.
  // (правка 419) Эталон «V2V Extend Any Video»: перекрытие сегмент-к-сегменту
  // = тому же 2-секундному окну контекста (56 кадров), что и стык с исходником.
  const CHAIN_OVERLAP_FRAMES = 56
  // (правка 1097) БЕСШОВНЫЙ СТЫК КЛИПОВ: голова клипа i>0 — это ровно хвост
  // клипа i−1 (латент залочен MiniMaxStudioLatentLock, т.е. пиксели совпадают
  // с точностью до контекста VAE-декода). Раньше вся голова срезалась в
  // воркфлоу, и клиент склеивал клипы ЖЁСТКИМ cut'ом — на границе двух
  // независимых декодов виден скачок (микроконтраст/цвет и «прыжок» первого
  // нового кадра). Теперь в файле клипа остаётся SEAM_BLEND_FRAMES кадров
  // дублированного хвоста, а /api/comfy/concat перекрывает стык xfade'ом
  // ровно по этим кадрам: смешиваются ПОПАРНО СОВПАДАЮЩИЕ изображения (как на
  // стыке «исходник → клип 0», правка 251), поэтому фейд невидим и не двоит.
  // Схема масштабируется: клипы по-прежнему декодируются по одному и не
  // упираются в VRAM длинного единого декода.
  const SEAM_BLEND_FRAMES = 12
  // Фраза непрерывности для клипов i>0: последний кадр
  // предыдущего клипа приходит <Picture N>-референсом (нода ext_lf_i ниже) —
  // якорь внешнего вида для ВСЕГО нового содержимого клипа, а не только шва.
  // (правка 1099) Фраза непрерывности: к «продолжай с последнего кадра» добавлен
  // ЖЁСТКИЙ якорь окружения и цвета. Наблюдение по реальному прогону: стык по
  // яркости/цвету выровнен (color_match в seam-polish), а сцена уезжает потому,
  // что модель вместе с новым действием перерисовывает фон. Официальные правила
  // H3 Extender требуют ровно этого: в КАЖДОМ клипе заново объявлять активные
  // референсы и держать стабильные якоря окружения, а цвет привязывать к
  // картинке-референсу, а не к «своему» видению сцены.
  const continuityPhrase = (pic: number) =>
    `Continuity: <Picture ${pic}> is the last frame of the previous shot of this video. ` +
    `Continue seamlessly from it and keep characters, faces, clothing, lighting and ` +
    `details consistent with <Picture ${pic}>. ` +
    `The location stays the same: same background, same set dressing, same props, same ` +
    `architecture and the same light sources as in <Picture ${pic}>. Do not redesign, ` +
    `replace or re-light the environment; only the action moves forward. ` +
    `Colour grading, saturation, contrast, exposure and white balance stay exactly as in ` +
    `<Picture ${pic}>.`
  // Промпт клипа: клип 0 — с преамбулой продолжения (правка 207); клипы i>0 —
  // с фразой непрерывности про последний кадр предыдущего (слот picSlot).
  const clipPrompt = (idx: number, picSlot: number) => {
    if (idx === 0) {
      return clips[idx].prompt.includes('[Video Continuation]')
        ? clips[idx].prompt
        : CONTINUATION_PREAMBLE + clips[idx].prompt
    }
    return continuityPhrase(picSlot) + '\n\n' + clips[idx].prompt
  }
  const clipSeed = (idx: number) => (clips[idx].seed < 0 ? seed + idx : clips[idx].seed)
  // (правка 1096) Голова контекста клипа: хвост исходника для клипа 0,
  // иначе 56 кадров хвоста предыдущего клипа.
  const clipOverlapFrames = (idx: number) => (idx === 0 ? tailFrames : CHAIN_OVERLAP_FRAMES)
  // (правка 1096) НОВОЕ содержимое клипа в кадрах, уложенное в потолок ноды
  // MiniMaxH3ReferenceToVideo (length ≤ 3600 кадров = 150 с при 24 fps). Без
  // клампа 150-секундная карточка даёт length = голова 56 + 3600 = 3656 и
  // ComfyUI отвергает весь граф на валидации. Шаг −17 держит сетку 17k+5.
  const clipNewFrames = (idx: number) => {
    const overlap = clipOverlapFrames(idx)
    let x = framesForDuration(clips[idx].duration)
    while (x > 5 && snapUp(overlap + x) > EXTEND_CLIP_MAX_FRAMES) x -= 17
    return Math.max(5, x)
  }
  // Полная длина клипа idx в кадрах (сетка 17k+5) — та же формула, что в
  // цикле ниже: нужна заранее для ext_lf (последний кадр клипа idx).
  const clipTotalFrames = (idx: number) => snapUp(clipOverlapFrames(idx) + clipNewFrames(idx))

  // Длительность для ноды расчёта кадров превью (как '17'+'46:19' вкладки
  // «Генерация»): берём самый длинный клип — превью анимируется по максимуму.
  const maxClipDuration = clips.reduce((m, c) => Math.max(m, c.duration), 0) || 5
  // (правка 1132) То же превью, что в «Генерации»: 8 fps реального времени,
  // кадров не больше бюджета tiny-VAE.
  const preview = h3PreviewParams(chainVramGb, maxClipDuration, final.genW, final.genH)
  // (правка 1133) Живое превью в продлении: выключено — узлов extpv/extpv2 нет,
  // гайдеры и лок берут модель напрямую.
  const previewOn = p.previewEnabled !== false
  const extBaseModel: [string, number] = (p.vedaAttention || p.sparseAttention === true)
    ? ['46:44', 0]
    : ['46:37', 0]
  const extPreviewSrc: [string, number] = previewOn ? ['extpv', 0] : extBaseModel
  const extPreview2Src: [string, number] = previewOn ? ['extpv2', 0] : extBaseModel
  // (правка 419) Окно контекста исходника = 2 с (56 кадров), как в эталоне
  // «V2V Extend Any Video (latent masking)» (нода OVERLAP/CONTEXT = 2 с).
  // Замена правилам 202/322 (хвост = самый длинный клип / минимум 5 с):
  // при 5-секундных исходниках 5-с окно скармливало модели ВЕСЬ клип — и в
  // затравку, и в референс — модель «до-рендерила» исходник заново вместо
  // продолжения (реплей с кадра 0). Эталон держит окно коротким (2 с):
  // затравка = последние 2 с, остальное модель знает только из референса.
  // (правка 254) Кламп к фактической длине исходника (ffprobe) со
  // выравниванием ВНИЗ по сетке 17n+5 — см. выше.
  const tailFrames = (() => {
    const planned = framesForDuration(2)
    const cap =
      p.extendSourceFrames && p.extendSourceFrames >= 5
        ? Math.min(planned, p.extendSourceFrames)
        : planned
    let x = Math.max(5, Math.round(cap))
    while ((x - 5) % 17 !== 0) x -= 1
    return Math.max(5, x)
  })()
  // (правка 251) Геометрия стыка «исходник → клип 0»: preserved-голова
  // клипа 0 дублирует хвост исходника (17 кадров — исторический Trim 9 +
  // Fade 8 ffmpeg-склейки; клип 0 пишется в файл extclip_0 С головой,
  // дублирование глушит ffmpeg-конкат клиента). (правка 414, ОТКАЧЕНА
  // правкой 417) срез клипа 0 от tailFrames в комбинированном латенте —
  // комбайн удалён.
  const hasSeed = !!p.extendSourceVideo
  // (правка 385, ОТКАЧЕНА правкой 417) Латент исходника в extend-графе
  // (ext_src_lat/ext_src_lsep, срезы для комбайна и головы клипа 0) —
  // удалён вместе со всем латент-пайплайном extend.
  // (правка 416, ОТКАЧЕНА правкой 417) Голова клипа 0 из среза
  // первозданного латента: заморозка/реплей лечились ею лишь частично
  // (n=1), а комбайн всё равно реплел; по решению пользователя extend
  // возвращён на проверенную mp4-схему — голова клипа 0 ВСЕГДА из
  // пиксельного encode хвоста (extv_ssep, правка 409).

  return {
    // ═══════════════════════════════════════════════
    //  MODEL LOADING
    // ═══════════════════════════════════════════════
    '46:30': {
      inputs: {
        // (правка 293) Дефолт — вернули основную модель
        unet_name: p.diffusionModel || DEFAULT_DIFFUSION_MODEL,
        weight_dtype: 'default',
      },
      class_type: 'UNETLoader',
      _meta: { title: 'Загрузить модель диффузии' },
    },
    '46:15': {
      inputs: {
        clip_name: 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors',
        type: 'minimax',
        device: 'default',
      },
      class_type: 'CLIPLoader',
      _meta: { title: 'Загрузить CLIP' },
    },
    '46:3': {
      inputs: { vae_name: 'minimax_h3_video_vae_int8_convrot.safetensors' },
      class_type: 'VAELoader',
      _meta: { title: 'VAE (video)' },
    },
    '46:4': {
      inputs: { vae_name: 'minimax_h3_audio_vae_fp32.safetensors' },
      class_type: 'VAELoader',
      _meta: { title: 'VAE (audio)' },
    },

    // ═══════════════════════════════════════════════
    //  MODEL OPTIMIZATION CHAIN
    // ═══════════════════════════════════════════════
    ...modelNodes,

    ...buildCustomLoraNodes(p.customLoras, modelSrc),

    '46:38': {
      inputs: {
        shift_video: 12,
        shift_audio: 3,
        model: getLastLoraOutput(p.customLoras, modelSrc),
      },
      class_type: 'MiniMaxH3SigmaShift',
      _meta: { title: 'Sigma Shift' },
    },

    // (правка 301) Sparse attention: Veda или Sol-Attn — draft pass
    ...(p.vedaAttention ? {
      '46:44': {
        inputs: {
          // (правка 422) Veda ПОСЛЕ Attention Backend: обе ноды пишут
          // transformer_options['optimized_attention_override'], Veda
          // композитит поверх текущего, backend — перезаписывает. Если
          // backend идёт после Veda, хуки Veda затираются и она не работает.
          model: ['46:37', 0],
          predictor: 'minimax_h3_t2va_veda_8nfe_600step_preview_fp8.safetensors',
          // (правка 399) параметры ноды — из настроек программы
          generated_sparsity: clampVedaSparsity(p.vedaGeneratedSparsity, 90),
          reference_sparsity: clampVedaSparsity(p.vedaReferenceSparsity, 90),
          full_attention_layers: sanitizeVedaIndexList(p.vedaFullAttentionLayers),
          full_attention_steps: sanitizeVedaIndexList(p.vedaFullAttentionSteps),
          verbose: p.vedaVerbose === true,
        },
        class_type: 'VedaSparseAttention',
        _meta: { title: 'Veda Sparse Attention' },
      },
    } : p.sparseAttention === true ? { // (правка 387) Sol-Attn по умолчанию OFF
      '46:44': {
        inputs: {
          model: ['46:37', 0], // (правка 422) sparse — ПОСЛЕ Attention Backend, см. выше
          // (правка 466) Параметры — из Настроек → Оптимизация генерации
          tau: p.sparseTau ?? 1.3,
          start_percent: p.sparseStartPercent ?? 0.2,
          end_percent: p.sparseEndPercent ?? 1.0,
          min_tokens: p.sparseMinTokens ?? 12288,
          extra_tokens: p.sparseExtraTokens ?? 256,
        },
        class_type: 'MiniMaxSparseAttention',
        _meta: { title: 'Sparse Attention (Sol-Attn)' },
      },
    } : {}),

    '46:37': {
      inputs: {
        attention: 'comfy kitchen attention',
        // (правка 422) Backend сразу после SigmaShift; sparse-нода ('46:44')
        // теперь идёт ПОСЛЕ него — последним патчем attention перед сэмплером.
        model: ['46:38', 0],
      },
      class_type: 'ModelAttentionBackend',
      _meta: { title: 'Attention Backend' },
    },

    // (правка 252) Сэмплер клипов (pass1-сэмплер, как в основном билдере)
    '46:18a': {
      inputs: { sampler_name: p.pass1Sampler || 'euler' },
      class_type: 'KSamplerSelect',
      _meta: { title: `KSampler клипов (${p.pass1Sampler || 'euler'})` },
    },

    // (правка 423) Двухпроходный extend: pass-2 сэмплер + вторая превью-нода
    // (как '46:18'/'13' основного билдера). Только при extendTwoPass.
    ...(twoPass ? {
      '46:18': {
        inputs: { sampler_name: pass2Sampler },
        class_type: 'KSamplerSelect',
        _meta: { title: `KSampler клипов Pass 2 (${pass2Sampler})` },
      },
      ...(previewOn ? {
      'extpv2': {
        inputs: {
          // (правка 422) хвост цепочки: sparse-нода, если включена, иначе backend
          model: extBaseModel,
          vae: ['46:3', 0],
          tiny_vae: 'taeh3.safetensors',
          max_resolution: 1024,
          jpeg_quality: 80,
          suppress_default_preview: true,
          preview_frames: ['46:19c', 1],
          preview_fps: preview.fps,
        },
        class_type: 'ModelPreviewOverrideKJ',
        _meta: { title: 'Model Preview Override (Pass 2)' },
      },
      } : {}),
    } : {}),

    // ═══════════════════════════════════════════════
    //  Кадры для превью (как '17' + '46:19' вкладки «Генерация»)
    // ═══════════════════════════════════════════════
    '17': {
      inputs: { value: maxClipDuration },
      class_type: 'PrimitiveFloat',
      _meta: { title: 'Duration (seconds)' },
    },
    '46:19': {
      inputs: {
        expression: 'max(5, round(a * 24)) + (5 - (max(5, round(a * 24)) % 17)) % 17',
        'values.a': ['17', 0],
      },
      class_type: 'ComfyMathExpression',
      _meta: { title: 'Frames Calculation' },
    },
    // (правка 1045) KJ ModelPreviewOverrideKJ принимает максимум 1024 кадра.
    // Превью не должно валить длинную генерацию; сама генерация не ограничена.
    // (правка 1132) Как в «Генерации»: 8 кадров/с времени клипа, скорость
    // воспроизведения — реальная (см. h3PreviewParams).
    '46:19c': {
      inputs: {
        expression: `min(a, ${preview.frames})`,
        'values.a': ['46:19', 1],
      },
      class_type: 'ComfyMathExpression',
      _meta: { title: `Превью: до ${preview.frames} кадров, ${preview.fps} fps` },
    },

    // ═══════════════════════════════════════════════
    //  LIVE PREVIEW — настройки ноды '12' вкладки «Генерация».
    //  ВАЖНО: обёрнутая модель должна идти В сэмплер (Extender),
    //  иначе превью не срабатывает.
    // ═══════════════════════════════════════════════
    ...(previewOn ? {
    'extpv': {
      inputs: {
        // (правка 422) хвост цепочки: sparse-нода, если включена, иначе backend
        model: extBaseModel,
        vae: ['46:3', 0],
        tiny_vae: 'taeh3.safetensors',
        max_resolution: 1024,
        jpeg_quality: 80,
        suppress_default_preview: true,
        preview_frames: ['46:19c', 1],
        preview_fps: preview.fps,
      },
      class_type: 'ModelPreviewOverrideKJ',
      _meta: { title: 'Model Preview Override' },
    },
    } : {}),

    // ═══════════════════════════════════════════════
    //  SOURCE VIDEO CHAIN — выходы GetVideoComponents:
    //  [0]=images, [1]=audio, [2]=fps.
    //  (правка 202) Нода Extender (как и официальная MiniMaxH3ReferenceToVideo)
    //  режет видео-реф ПРЕФИКСОМ до длительности клипа. Для ПРОДОЛЖЕНИЯ нужен
    //  конец исходника: срезаем последние tailFrames кадров и подаём их —
    //  тогда префикс-кроп ноды берёт ровно хвост. ImageFromBatch безопасно
    //  клампит индекс/длину, если исходник короче.
    // ═══════════════════════════════════════════════
    ...((p.extendSourceVideo ? {
      // (правка 211) VHS_LoadVideo вместо LoadVideo: у него есть force_rate.
      // Хвост ДОЛЖЕН приходить в таймбазе 24 fps — модель обучена на 24;
      // исходник 25/30 fps без нормализации даёт скачок скорости на шве
      // (продолжение «замедляется») и подёргивание.
      'extv_load': {
        inputs: {
          video: p.extendSourceVideo,
          force_rate: 24,
          custom_width: 0,
          custom_height: 0,
          frame_load_cap: 0,
          skip_first_frames: 0,
          select_every_nth: 1,
        },
        class_type: 'VHS_LoadVideo',
        _meta: { title: 'Загрузить видео (источник, 24 fps)' },
      },
      // (правка 916) звук исходника может отсутствовать, а его читают сразу
      // MiniMaxH3AudioSliceFrom и VAEEncodeAudio — оба падали на
      // «VHS failed to extract audio». Guard подставляет тишину длиной
      // с исходник (fallback — хвост клипа, если ffprobe не знает кадров).
      'extv_asafe': {
        inputs: {
          audio: ['extv_load', 2],
          fallback_seconds: Number((Math.max(5, p.extendSourceFrames ?? tailFrames) / 24).toFixed(2)),
        },
        class_type: 'MiniMaxH3AudioOrSilent',
        _meta: { title: 'Звук исходника (или тишина)' },
      },
      // Кол-во кадров исходника
      'extv_cnt': {
        inputs: { image: ['extv_load', 0] },
        class_type: 'GetImageSizeAndCount',
        _meta: { title: 'Кадров в исходнике' },
      },
      // Нужная длина хвоста = кадры самого длинного клипа (сетка 17n+5)
      'extv_tailn': {
        inputs: { value: tailFrames },
        class_type: 'PrimitiveInt',
        _meta: { title: 'Хвост (кадры)' },
      },
      // batch_index = max(0, count - tail)
      'extv_tailidx': {
        inputs: {
          expression: 'max(0, a - b)',
          'values.a': ['extv_cnt', 3],
          'values.b': ['extv_tailn', 0],
        },
        class_type: 'ComfyMathExpression',
        _meta: { title: 'Индекс хвоста' },
      },
      // ХВОСТ исходника → ref_video_1
      'extv_tail': {
        inputs: {
          image: ['extv_load', 0],
          batch_index: ['extv_tailidx', 1],
          length: tailFrames,
        },
        class_type: 'ImageFromBatch',
        _meta: { title: 'Хвост исходника' },
      },
      // (правка 205) ЖЁСТКАЯ привязка: хвост → ресайз под геометрию pass 1 →
      // VAE-кодирование (видео + аудио) → AV-латент → seed_latent вход
      // Extender'а. Клип 1 продолжает ЛАТЕНТ хвоста через motion context —
      // семантика multitrackProject (их сегменты чейнются латентами), а не
      // мягкая Ref2VA-подача «оригинал → пустой латент».
      // (правка 385, ОТКАЧЕНА правкой 417) узлы ext_src_lat/ext_src_lsep
      // (латент исходника в extend-графе) удалены вместе с комбайном.
      // (правка 409) СИД-ХВОСТ — ВСЕГДА encode пикселей mp4-хвоста: тот же
      // контент/характер, что видит conditioning (ref_video_0 = extv_tail).
      // Это preserved-голова клипа 0 (extv_ssep ниже) и аудио-часть
      // AV-сид-латента; кондишнинг пиксельный и не зависит от этого энкода.
      'extv_tres': {
        inputs: {
          image: ['extv_tail', 0],
          // (правка 1016) НЕ ресайз и НЕ stretch: при 1296×720 канва
          // Extender'а 1312×736, и любой масштаб менял размер лица/фона.
          // Дополняем кадр полями 1:1; выходной ImageCrop уберёт их обратно.
          left: final.cropX,
          right: final.genW - final.outW - final.cropX,
          top: final.cropY,
          bottom: final.genH - final.outH - final.cropY,
          extra_padding: 0,
          pad_mode: 'edge',
          color: '0, 0, 0',
        },
        class_type: 'ImagePadKJ',
        _meta: { title: `Хвост → ${passW}×${passH} (канва Extender, без масштаба)` },
      },
      // (правка 419) Референс исходника для кондишнинга: ВЕСЬ клин (батч
      // кадров), поданный как ref_image (картинка) — как в эталоне
      // «V2V Extend Any Video»: там исходник идёт в ref_images.ref_image_0,
      // а не в ref_videos. Затравка (extv_tres/extv_tenc) при этом — только
      // короткий 2-с хвост: модель продолжает хвост, а весь клин знает из
      // этого референса.
      'extv_fres': {
        inputs: {
          image: ['extv_load', 0],
          // (правка 1016) см. extv_tres: сохраняем масштаб исходника 1:1.
          left: final.cropX,
          right: final.genW - final.outW - final.cropX,
          top: final.cropY,
          bottom: final.genH - final.outH - final.cropY,
          extra_padding: 0,
          pad_mode: 'edge',
          color: '0, 0, 0',
        },
        class_type: 'ImagePadKJ',
        _meta: { title: `Исходник-реф → ${final.genW}×${final.genH} (весь клин, без масштаба)` },
      },
      'extv_tenc': {
        inputs: {
          pixels: ['extv_tres', 0],
          vae: ['46:3', 0],
        },
        class_type: 'VAEEncode',
        _meta: { title: 'VAE-кодирование хвоста (видео)' },
      },
      'extv_asl_seed': {
        inputs: {
          audio: ['extv_asafe', 0],
          start_seconds: Number((-tailFrames / 24).toFixed(4)),
        },
        class_type: 'MiniMaxH3AudioSliceFrom',
        _meta: { title: `Аудио-хвост ${Number((tailFrames / 24).toFixed(2))} с` },
      },
      // аудио-энкод хвоста — часть AV-сид-латента extv_seed (голова
      // клипа 0). (правка 419) в conditioning больше не подаётся:
      // аудио-продолжение идёт из preserved-аудио-латента, как в эталоне.
      'extv_taenc': {
        inputs: {
          // (правка 221) Аудио-ХВОСТ той же длины, что и видео-хвост
          // (отрицательный start = с конца): аудио целого исходника при
          // видео-хвосте рассогласовывало seed-латент (якорь деградировал
          // → галюцинации на исходниках длиннее хвоста).
          audio: ['extv_asl_seed', 0],
          vae: ['46:4', 0],
        },
        class_type: 'VAEEncodeAudio',
        _meta: { title: 'VAE-кодирование аудио' },
      },
      'extv_seed': {
        inputs: {
          video_latent: ['extv_tenc', 0],
          audio_latent: ['extv_taenc', 0],
        },
        class_type: 'LTXVConcatAVLatent',
        _meta: { title: 'AV-латент хвоста (seed)' },
      },

      // ─── (правка 420) ЛАТЕНТ ИСХОДНИКА ДЛЯ ПОСТ-СБОРКИ ИТОГА ───
      // В генерацию НЕ подаётся (сид — пиксельный хвост выше, правки
      // 409/419): этот латент нужен только ПОСЛЕ сэмплеров, чтобы собрать
      // combined-латент таймлайна склейки для lossless-рефайна. Есть файл
      // (резолвер роута, первозданный) — грузим его; нет — один VAE-энкод
      // целого клина (extv_fres уже приведён к канве).
      ...(p.extendSourceLatentFile ? {
        'ext_srcload': {
          inputs: { latent: p.extendSourceLatentFile },
          class_type: 'MiniMaxStudioLoadAVLatent',
          _meta: { title: 'Латент исходника (первозданный)' },
        },
        'ext_srclsep': {
          inputs: { av_latent: ['ext_srcload', 0] },
          class_type: 'LTXVSeparateAVLatent',
          _meta: { title: 'Разделение латента исходника' },
        },
        ...(sourceLatentCrop?.needed ? {
          'ext_srcfit_w': {
            inputs: {
              samples: ['ext_srclsep', 0],
              dim: 'x',
              index: sourceLatentCrop.dx,
              amount: sourceLatentCrop.tw,
            },
            class_type: 'LatentCut',
            _meta: { title: `Исходник: кроп ширины ${sourceLatentCrop.sw}→${sourceLatentCrop.tw}` },
          },
          'ext_srcfit': {
            inputs: {
              samples: ['ext_srcfit_w', 0],
              dim: 'y',
              index: sourceLatentCrop.dy,
              amount: sourceLatentCrop.th,
            },
            class_type: 'LatentCut',
            _meta: { title: `Исходник: кроп высоты ${sourceLatentCrop.sh}→${sourceLatentCrop.th}` },
          },
        } : {}),
      } : {
        'extv_fenc': {
          inputs: {
            pixels: ['extv_fres', 0],
            vae: ['46:3', 0],
          },
          class_type: 'VAEEncode',
          _meta: { title: 'VAE-кодирование исходника целиком (пост-сборка)' },
        },
        'extv_aful': {
          inputs: {
            audio: ['extv_asafe', 0],
            vae: ['46:4', 0],
          },
          class_type: 'VAEEncodeAudio',
          _meta: { title: 'VAE-кодирование аудио исходника целиком' },
        },
      }),
    } : {})),

    // ═══════════════════════════════════════════════
    //  (правка 252) ЛАТЕНТ-МАСКИРУЮЩАЯ ЦЕПОЧКА КЛИПОВ
    //  По референсу «V2V Extend Any Video (latent masking)»:
    //  латент клипа = [preserved-хвост (маска 0 — сэмплер не трогает)]
    //  ⊕ [новая часть (маска 1 — генерация)]; LatentCut/Concat по токенам
    //  сетки; SetLatentNoiseMask; один сэмплер на клип; единый декод.
    //  Клип 0: preserved-голова = кодированный хвост исходника
    //  (extv_seed; пиксельный VAE-энкод, правка 409 — единственная схема
    //  после отката 417).
    //  Клип i>0: preserved-голова = хвост ВЫХОДА сэмплера клипа i−1.
    //  Каждый клип декодируется ОТДЕЛЬНО в свой файл extclip_<i>
    //  (правка 417): клип i>0 — со срезом 22-кадровой головы в воркфлоу,
    //  клип 0 — с головой-хвостом, её 17-кадровое дублирование глушит
    //  ffmpeg-склейка клиента (Trim 9 + xfade 8).
    // ═══════════════════════════════════════════════
    ...(hasSeed && {
      'extv_ssep': {
        inputs: { av_latent: ['extv_seed', 0] },
        class_type: 'LTXVSeparateAVLatent',
        _meta: { title: 'Разделение латента хвоста' },
      },
    }),
    ...(() => {
      const nodes: Record<string, unknown> = {}
      // (правка 423) Пространственный размер латента канвы pass 1
      // (однопроходный режим: passW = final.genW) — видео-маска pass 1
      // удалена (keyframes + лок), осталась только
      // геометрия pass 2 (lw2/lh2 ниже).
      // (правка 423) Двухпроходный: маски pass 2 — в геометрии final.
      const lw2 = Math.max(1, Math.round(final.genW / 16))
      const lh2 = Math.max(1, Math.round(final.genH / 16))
      // Аудио-длины клипов (aTotal на индекс) — для аудио-контекста keyframe
      // клипа i+1 (сколько звука доступно в клипе i до перекрытия).
      const audioTotals: number[] = []

      // (правка 266) Картинки-рефы: LoadImage-ноды + привязка к КАЖДОМУ
      // ext_cond_i через ref_images.ref_image_N (как в режиме 'ref').
      // Без этого рефы, загруженные пользователем, НЕ применялись к клипам.
      const extRefCount = Math.min(p.refImages?.length ?? 0, 9) // (правка 1047)
      const extRefLinks: Record<string, unknown> = {}
      for (let ri = 0; ri < extRefCount; ri++) {
        const loadId = REF_IMAGE_NODE_IDS[ri]
        nodes[loadId] = {
          inputs: { image: p.refImages[ri] },
          class_type: 'LoadImage',
          _meta: { title: `Reference ${ri + 1}` },
        }
        extRefLinks[`ref_images.ref_image_${ri}`] = [loadId, 0]
      }

      // (правка 325, уточнено правкой 434) Правка 324 (v2v-прогон хвоста)
      // ОТКАЧЕНА по решению пользователя: вместо латентных экспериментов
      // длительность клипов продления ограничена снизу (UI-кламп 3 с, было
      // 5 с — при 5-секундных клипах стык «исходник → клип 0» стабильно
      // чистый, проверено пользователем на одной и той же сцене).
      // Клип 0 берёт кодированный хвост (extv_ssep).
      for (let i = 0; i < clips.length; i++) {
        // (правка 1096) Длины через clipOverlapFrames/clipTotalFrames: новое
        // содержимое клампится потолком ноды (3600 кадров), сетка 17k+5 не ломается.
        const overlapFrames = clipOverlapFrames(i)
        // (правка 1097) Сколько кадров дублированного хвоста остаётся в файле
        // клипа под xfade на стыке (0 у клипа 0 — у него своя схема шва).
        const seamKeep = i > 0 ? Math.min(overlapFrames, SEAM_BLEND_FRAMES) : 0
        const totalFrames = clipTotalFrames(i)
        const oTok = tok(overlapFrames)
        const tTok = tok(totalFrames)
        const aOver = Math.round((overlapFrames * 5) / 3)
        const aTotal = Math.round((totalFrames * 5) / 3)
        // Длина аудио-ленты предыдущего клипа (для аудио-контекста keyframe).
        // Клип 0: хвост исходника (аудио кодируется ровно на tailFrames).
        const prevATotal = i === 0 ? Math.round((tailFrames * 5) / 3) : audioTotals[i - 1]
        audioTotals.push(aTotal)

        // Conditioning клипа + пустой латент totalFrames
        // (правка 423) Размеры кондишнинга/пустого латента — канва pass 1
        // (в однопроходном режиме passW = final.genW). Pass 2 переиспользует
        // тот же conditioning — как в основном билдере (там кондишнинг
        // строится на lowRes и идёт в оба прохода).
        // Клипы i>0 дополнительно получают ПОСЛЕДНИЙ
        // КАДР клипа i−1 как <Picture>-референс (ext_lf_i): якорь внешнего
        // вида для нового содержимого — раньше клип i>0 не имел вообще
        // никакого визуального якоря, и контент генерировался «вслепую»
        // (гостинг/двоения, накапливающиеся по цепочке).
        if (i > 0 && extRefCount + 1 < 9) {
          nodes[`ext_lf_${i}`] = {
            inputs: {
              images: [`ext_decv_${i - 1}`, 0],
              start_index: clipTotalFrames(i - 1) - 1,
              num_frames: 1,
            },
            class_type: 'GetImageRangeFromBatch',
            _meta: { title: `Последний кадр клипа ${i} (якорь <Picture>)` },
          }
        }
        nodes[`ext_cond_${i}`] = {
          inputs: {
            prompt: clipPrompt(i, extRefCount + 2),
            width: passW,
            height: passH,
            length: totalFrames,
            // (правка 1099) В продлении референсы — не «стилистическая
            // подсказка», а якорь сцены: держим их в максимальном разрешении
            // (match даунскейлит картинку и модель теряет мелкие детали фона —
            // ровно то, что перерисовывается на стыке). Канва продления и так
            // не больше исходника, поэтому по VRAM это почти бесплатно.
            ref_image_size: 'max',
            clip: ['46:15', 0],
            vae: ['46:3', 0],
            audio_vae: ['46:4', 0],
            ...(Object.keys(extRefLinks).length > 0 ? extRefLinks : {}),
            // (правка 419) Исходник — как ref_image (батч кадров всего
            // клина, эталон V2V Extend), слотом ПОСЛЕ картинок юзера.
            // ref_videos/ref_video_audios упразднены: аудио-продолжение
            // идёт из preserved-аудио-латента.
            ...(hasSeed && extRefCount < 9 && {
              [`ref_images.ref_image_${extRefCount}`]: ['extv_fres', 0],
            }),
            // последний кадр клипа i−1 — слотом после
            // хвоста исходника; на него указывает фраза непрерывности.
            ...(i > 0 && extRefCount + 1 < 9 && {
              [`ref_images.ref_image_${extRefCount + 1}`]: [`ext_lf_${i}`, 0],
            }),
          },
          class_type: 'MiniMaxH3ReferenceToVideo',
          _meta: { title: `Conditioning клип ${i + 1} (${totalFrames} кадров)` },
        }
        nodes[`ext_empty_${i}`] = {
          inputs: { width: passW, height: passH, length: totalFrames },
          class_type: 'EmptyMiniMaxH3LatentAV',
          _meta: { title: `Пустой AV-латент клип ${i + 1}` },
        }
        nodes[`ext_esep_${i}`] = {
          inputs: { av_latent: [`ext_empty_${i}`, 0] },
          class_type: 'LTXVSeparateAVLatent',
          _meta: { title: `Separate пустого латента ${i + 1}` },
        }
        // Прошлый выход: клип 0 — хвост исходника; i>0 — выход сэмплера i−1.
        // Без исходника у клипа 0 preserved-головы нет — чистая генерация.
        const useOld = i > 0 || hasSeed
        // (правка 416, ОТКАЧЕНА правкой 417) Голова клипа 0 из среза
        // первозданного латента убрана вместе с латент-пайплайном extend:
        // голова клипа 0 ВСЕГДА из пиксельного encode хвоста (extv_ssep,
        // правка 409).
        // (правка 426) Двухпроходный режим: preserved-голова клипа i цепляется
        // за ФИНАЛЬНЫЙ (pass-2) выход клипа i−1, а не за его low-res черновик.
        // Иначе клип i продолжает «другую версию» видео: pass 2 рефайнит и
        // меняет хвост клипа i−1, а в файл уходит именно финал; стык i−1→i
        // в склейке жёсткий (fade=0) — расхождение видно как скачок.
        // Схема = как у стыка с исходником (правка 409, она чистая): хвост
        // уже декодированного финала клипа i−1 (ext_decv) → ресайз на канву
        // pass 1 → VAE-encode → seed-латент. Аудио — срез хвоста из
        // декодированного финала (ext_deca) → VAE-encode. Геометрия масок
        // (oTok/aOver) не меняется: энкод ровно CHAIN_OVERLAP_FRAMES кадров.
        let prevVideo: [string, number] = i === 0 ? ['extv_ssep', 0] : [`ext_ssep_${i - 1}`, 0]
        let prevAudio: [string, number] = i === 0 ? ['extv_ssep', 1] : [`ext_ssep_${i - 1}`, 1]
        if (twoPass && i > 0) {
          const prevTotal = clipTotalFrames(i - 1)
          const aTailSec = Number((CHAIN_OVERLAP_FRAMES / 24).toFixed(4))
          Object.assign(nodes, {
            [`ext_p2tail_${i}`]: {
              inputs: {
                images: [`ext_decv_${i - 1}`, 0],
                start_index: prevTotal - CHAIN_OVERLAP_FRAMES,
                num_frames: CHAIN_OVERLAP_FRAMES,
              },
              class_type: 'GetImageRangeFromBatch',
              _meta: { title: `Хвост финала клипа ${i} (${CHAIN_OVERLAP_FRAMES} кадров)` },
            },
            [`ext_p2res_${i}`]: {
              inputs: {
                image: [`ext_p2tail_${i}`, 0],
                width: passW,
                height: passH,
                upscale_method: 'lanczos',
                keep_proportion: 'stretch',
                pad_color: '0, 0, 0',
                crop_position: 'center',
                divisible_by: 16,
                device: 'cpu',
              },
              class_type: 'ImageResizeKJv2',
              _meta: { title: `Хвост финала ${i} → ${passW}×${passH} (канва pass 1)` },
            },
            [`ext_p2venc_${i}`]: {
              inputs: { pixels: [`ext_p2res_${i}`, 0], vae: ['46:3', 0] },
              class_type: 'VAEEncode',
              _meta: { title: `VAE-кодирование хвоста финала ${i} (видео)` },
            },
            [`ext_p2asl_${i}`]: {
              inputs: { audio: [`ext_deca_${i - 1}`, 0], start_seconds: -aTailSec },
              class_type: 'MiniMaxH3AudioSliceFrom',
              _meta: { title: `Аудио-хвост финала клипа ${i} (${aTailSec} с)` },
            },
            [`ext_p2aenc_${i}`]: {
              inputs: { audio: [`ext_p2asl_${i}`, 0], vae: ['46:4', 0] },
              class_type: 'VAEEncodeAudio',
              _meta: { title: `VAE-кодирование аудио-хвоста финала ${i}` },
            },
          })
          prevVideo = [`ext_p2venc_${i}`, 0]
          prevAudio = [`ext_p2aenc_${i}`, 0]
        }

        // Хвост якорится ДВУМЯ механизмами вместо
        // видео-SetLatentNoiseMask (она лишь держала токены в траектории
        // сэмплера — DiT не видел хвост как контекст и генерировал новое
        // содержимое «вслепую», отсюда гостинг на клипах 2+):
        //   1. ext_kf_i — хвост в conditioning каналом minimax_keyframes:
        //      PackedLayout пакует его cond-строками (img_update=0), модель
        //      видит его чистым на каждом шаге. Аудио — с контекстом ДО
        //      перекрытия (модель «слышит» продолжение, а не шум).
        //   2. ext_lock_i — обёртка модели: предсказание x0 в залоченных
        //      позициях принудительно = чистый латент хвоста (дрейф
        //      невозможен физически). KJ-превью не конфликтует: оно на
        //      OUTER_SAMPLE-обёртке, лок — на function wrapper.
        // Аудио-маска (ext_amask/ext_aset ниже) ОСТАЁТСЯ: ядро превращает
        // её в audio_denoise_mask conds — модель знает чистый timestep.
        // Видео: прошлый хвост ⊕ пустой, обрезка до total токенов.
        if (useOld) {
          // Аудио-контекст keyframe: звук до перекрытия (≤1 с, кратно 5),
          // заканчивается на границе перекрытия; frame-индекс отрицательный
          // (5 аудио-шагов = 3 пиксельных кадра, FRAME_RESCALE 5/3).
          const audioCtx = Math.max(0, Math.min(40, prevATotal - aOver))
          const audioCtx5 = Math.floor(audioCtx / 5) * 5
          nodes[`ext_actx_${i}`] = {
            inputs: {
              samples: prevAudio,
              dim: 'x',
              index: -(aOver + audioCtx5),
              amount: aOver + audioCtx5,
            },
            class_type: 'LatentCut',
            _meta: { title: `Аудио-контекст клип ${i + 1}: перекрытие ${aOver} + ${audioCtx5} шагов до него` },
          }
          nodes[`ext_vold_${i}`] = {
            inputs: { samples: prevVideo, dim: 't', index: -oTok, amount: oTok },
            class_type: 'LatentCut',
            _meta: { title: `Хвост прошлого (видео) ${i + 1}: ${oTok} ток.` },
          }
          nodes[`ext_vcat_${i}`] = {
            inputs: { samples1: [`ext_vold_${i}`, 0], samples2: [`ext_esep_${i}`, 0], dim: 't' },
            class_type: 'LatentConcat',
            _meta: { title: `Concat видео ${i + 1}` },
          }
          nodes[`ext_aold_${i}`] = {
            inputs: { samples: prevAudio, dim: 'x', index: -aOver, amount: aOver },
            class_type: 'LatentCut',
            _meta: { title: `Хвост прошлого (аудио) ${i + 1}: ${aOver}` },
          }
          // Хвост клипа i в conditioning (нативный keyframe-канал H3).
          nodes[`ext_kf_${i}`] = {
            inputs: {
              conditioning: [`ext_cond_${i}`, 0],
              video_latent: [`ext_vold_${i}`, 0],
              video_frame: 0,
              audio_latent: [`ext_actx_${i}`, 0],
              audio_frame: -Math.floor((audioCtx5 * 3) / 5),
            },
            class_type: 'MiniMaxStudioExtendKeyframes',
            _meta: { title: `Keyframe-якорь хвоста клип ${i + 1}` },
          }
          // Жёсткий лок перекрытия (перезапись предсказания x0).
          // Лок-тензоры — ПОЛНЫЕ init-латенты клипа (хвост в начале,
          // дальше нули с весом 0), lock = video с
          // вписанным хвостом): размеры совпадают с выходом модели.
          nodes[`ext_lock_${i}`] = {
            inputs: {
              model: extPreviewSrc,
              lock_video: [`ext_vtrim_${i}`, 0],
              video_tokens_locked: oTok,
              video_tokens_total: tTok,
              lock_audio: [`ext_atrim_${i}`, 0],
              audio_steps_locked: aOver,
              audio_steps_total: aTotal,
              // (правка 1118) последний токен головы отпускаем плавно (вес 0.5):
              // жёсткая граница «залочено/сгенерировано» давала микродёрганье
              // первого нового кадра на стыке продления.
              video_handoff_ramp: 1,
            },
            class_type: 'MiniMaxStudioLatentLock',
            _meta: { title: `Лок перекрытия клип ${i + 1} (${oTok} ток. видео / ${aOver} аудио)` },
          }
        }
        nodes[`ext_vtrim_${i}`] = {
          inputs: {
            samples: useOld ? [`ext_vcat_${i}`, 0] : [`ext_esep_${i}`, 0],
            dim: 't',
            index: 0,
            amount: tTok,
          },
          class_type: 'LatentCut',
          _meta: { title: `Trim видео ${i + 1} → ${tTok} ток.` },
        }

        // Аудио: тот же паттерн вдоль x (аудио-шаги = кадры × 5/3).
        // ext_aold_i объявлен выше (useOld-блок) — он же вход лока.
        if (useOld) Object.assign(nodes, {
          [`ext_acat_${i}`]: {
            inputs: { samples1: [`ext_aold_${i}`, 0], samples2: [`ext_esep_${i}`, 1], dim: 'x' },
            class_type: 'LatentConcat',
            _meta: { title: `Concat аудио ${i + 1}` },
          },
          // (правка 254) Аудио-маска: канва = ЧЁРНАЯ на полную ширину aTotal,
          // белая (aTotal − aOver) вклеивается со сдвигом x = aOver —
          // MaskComposite не растит канву, при x=0 белая просто затирала
          // чёрную часть и аудио-хвост не сохранялся вовсе.
          [`ext_amb_${i}`]: {
            // (правка 324) Канва снова чёрная: аудио-хвост клипа 0 теперь
            // тоже model-consistent (кодированный хвост), смягчение не нужно.
            inputs: { value: 0, width: aTotal, height: 2 },
            class_type: 'SolidMask',
            _meta: { title: `Аудио-маска: чёрная канва ${aTotal}` },
          },
          [`ext_amw_${i}`]: {
            inputs: { value: 1, width: aTotal - aOver, height: 2 },
            class_type: 'SolidMask',
            _meta: { title: `Аудио-маска: белая ${aTotal - aOver}` },
          },
          [`ext_amask_${i}`]: {
            inputs: {
              destination: [`ext_amb_${i}`, 0],
              source: [`ext_amw_${i}`, 0],
              x: aOver,
              y: 0,
              operation: 'add',
            },
            class_type: 'MaskComposite',
            _meta: { title: `Аудио-маска ${i + 1}: ${aOver} чёрных + ${aTotal - aOver} белых` },
          },
          [`ext_aset_${i}`]: {
            inputs: { samples: [`ext_atrim_${i}`, 0], mask: [`ext_amask_${i}`, 0] },
            class_type: 'SetLatentNoiseMask',
            _meta: { title: `Noise mask аудио ${i + 1}` },
          },
        })
        nodes[`ext_atrim_${i}`] = {
          inputs: {
            samples: useOld ? [`ext_acat_${i}`, 0] : [`ext_esep_${i}`, 1],
            dim: 'x',
            index: 0,
            amount: aTotal,
          },
          class_type: 'LatentCut',
          _meta: { title: `Trim аудио ${i + 1} → ${aTotal}` },
        }

        // AV-латент клипа + сэмплер (полный график — генерация с нуля).
        // Видео без SetLatentNoiseMask (якорь — keyframes
        // в conditioning + жёсткий лок обёрткой ext_lock_i), аудио — со
        // своей маской: LTXVConcatAVLatent соберёт NestedTensor-маску
        // (видео = единицы, аудио = amask) — ровно эта схема.
        nodes[`ext_join_${i}`] = {
          inputs: {
            video_latent: [`ext_vtrim_${i}`, 0],
            audio_latent: useOld ? [`ext_aset_${i}`, 0] : [`ext_atrim_${i}`, 0],
          },
          class_type: 'LTXVConcatAVLatent',
          _meta: { title: `AV-латент клип ${i + 1}` },
        }
        nodes[`ext_sched_${i}`] = {
          inputs: {
            scheduler: p.pass1Scheduler || 'simple',
            // (правка 719) Шаги клипа — отдельное поле (extendClipSteps),
            // НЕ точка сплита генерации: в Extend сплита нет вообще.
            // (правки 890, 892) не ниже пола (4): на 2–3 шагах тряска/сетка.
            steps: Math.max(MIN_FIRST_PASS_STEPS, p.extendClipSteps ?? p.firstSamplerSteps ?? DEFAULT_FIRST_PASS_STEPS),
            // (правка 291) denoise=1 + SetLatentNoiseMask (правка 252) — эталонная
            // схема из V2V Extend Any Video: шум добавляется только в зону маски
            // (белая = новое содержимое), зона маски=0 (чёрная = хвост предыдущего
            // клипа/исходника) восстанавливается из входного латента БЕЗ
            // перешумливания. При denoise<1 зона маски=0 тоже чуть шевелится,
            // но это НЕ решает проблему «задолбленности» начала клипа при 3+
            // клипах — причина там в накоплении ошибок в цепочке ext_ssep_{i-1}
            // (выход сэмплера i-1 → вход сэмплера i) и в том, что хвост i-1
            // уже содержит пересчитанный сэмплером хвост i-2 и т.д.
            // Держим denoise=1 (как в эталоне) — срез preserved-головы
            // (правка 252) убирает дублирование из файла клипа i, а
            // SetLatentNoiseMask гарантирует, что зона маски=0 не трогается.
            denoise: 1,
            model: ['46:30', 0],
          },
          class_type: 'BasicScheduler',
          _meta: { title: `Scheduler клип ${i + 1}` },
        }
        nodes[`ext_g_${i}`] = {
          // модель — через лок-обёртку (ext_lock_i,
          // над KJ-превью extpv), conditioning — через keyframe-якорь
          // (ext_kf_i добавляет minimax_keyframes к ext_cond_i).
          inputs: {
            model: useOld ? [`ext_lock_${i}`, 0] : extPreviewSrc,
            conditioning: useOld ? [`ext_kf_${i}`, 0] : [`ext_cond_${i}`, 0],
          },
          class_type: 'BasicGuider',
          _meta: { title: `Guider клип ${i + 1}` },
        }
        nodes[`ext_samp_${i}`] = {
          inputs: {
            noise: [`ext_noise_${i}`, 0],
            guider: [`ext_g_${i}`, 0],
            sampler: ['46:18a', 0],
            sigmas: [`ext_sched_${i}`, 0],
            latent_image: [`ext_join_${i}`, 0],
          },
          class_type: 'SamplerCustomAdvanced',
          _meta: { title: `Сэмплер клип ${i + 1} (latent masking)` },
        }
        nodes[`ext_noise_${i}`] = {
          inputs: { noise_seed: clipSeed(i) },
          class_type: 'RandomNoise',
          _meta: { title: `Шум клип ${i + 1}` },
        }
        // (правка 1055) Сброс после сэмплера клипа: каждый сегмент продления
        // живёт в одной задаче, без флаша резидентность VBAR накапливается
        // от клипа к клипу (comfy-aimdo #117/#118/#133).
        nodes[`ext_rst_${i}`] = {
          inputs: { flow: [`ext_samp_${i}`, 0], label: `клип ${i + 1}, после сэмплера` },
          class_type: 'MiniMaxStudioVRAMReset',
          _meta: { title: `VRAM Reset клип ${i + 1}` },
        }
        nodes[`ext_ssep_${i}`] = {
          inputs: { av_latent: [`ext_rst_${i}`, 0] },
          class_type: 'LTXVSeparateAVLatent',
          _meta: { title: `Separate выхода ${i + 1}` },
        }

        // ─── (правка 423) PASS 2 клипа: апскейл до final + рефайн ───
        // Апскейлер меняет только пространство — темпоральная геометрия
        // (oTok/tTok/aOver/aTotal, срезы) в обоих проходах идентична.
        // Preserved-голова уже ВНУТРИ латента ext_ssep_i: апскейлится вместе
        // с клипом и защищается пересобранной под final-геометрию маской
        // (LatentCut/Concat pass 2 не нужны — латент уже полной длины).
        // Аудио пространства не имеет — passthrough с той же аудио-маской
        // (ext_amask_i от разрешения не зависит).
        if (twoPass) {
          // (правка 806) 3D-апскейлер выключен — растягивание латента (LatentUpscale).
          // (правка 808) width/height — латентно-пиксельные единицы SD-ноды (÷8),
          // не пиксели кадра; см. h3LatentUpscaleArgs.
          // (правка 811) bislerp — как в основной цепочке (без «перхоти»).
          nodes[`ext_ups_${i}`] = p.latentUpscaler3D === false ? {
            inputs: {
              samples: [`ext_ssep_${i}`, 0],
              upscale_method: 'bislerp',
              width: h3LatentUpscaleArgs(final.genW, final.genH).width,
              height: h3LatentUpscaleArgs(final.genW, final.genH).height,
              crop: 'disabled',
            },
            class_type: 'LatentUpscale',
            _meta: { title: `Растяжка клипа ${i + 1} → ${final.genW}×${final.genH}` },
          } : {
            // (правка 1262) форма узла — из общего конструктора, как в основной
            // цепочке: апскейлер переключается в настройках («Оптимизация»)
            ...latentUpscalerNode({
              backend: p.latentUpscalerBackend,
              sharpness: p.latentUpscalerSharpness,
              latent: [`ext_ssep_${i}`, 0],
              width: final.genW,
              height: final.genH,
              // align 16 достаточно: цель (канва final) кратна 32 (правка
              // 431) — выход апскейлера получает чётный латент
              align: 16,
            }),
            _meta: { title: `Апскейл клип ${i + 1} → ${final.genW}×${final.genH}` },
          }
          if (useOld) Object.assign(nodes, {
            [`ext_mb2_${i}`]: {
              inputs: { width: lw2, height: lh2, batch_size: oTok, color: 0 },
              class_type: 'EmptyImage',
              _meta: { title: `Маска pass 2: чёрная ${oTok}` },
            },
            [`ext_mw2_${i}`]: {
              inputs: { width: lw2, height: lh2, batch_size: tTok - oTok, color: 16777215 },
              class_type: 'EmptyImage',
              _meta: { title: `Маска pass 2: белая ${tTok - oTok}` },
            },
            [`ext_mbat2_${i}`]: {
              inputs: { inputcount: 2, image_1: [`ext_mb2_${i}`, 0], image_2: [`ext_mw2_${i}`, 0] },
              class_type: 'ImageBatchMulti',
              _meta: { title: `Маска видео ${i + 1} (pass 2)` },
            },
            [`ext_vmask2_${i}`]: {
              inputs: { image: [`ext_mbat2_${i}`, 0], channel: 'red' },
              class_type: 'ImageToMask',
              _meta: { title: `ImageToMask ${i + 1} (pass 2)` },
            },
            [`ext_vset2_${i}`]: {
              inputs: { samples: [`ext_ups_${i}`, 0], mask: [`ext_vmask2_${i}`, 0] },
              class_type: 'SetLatentNoiseMask',
              _meta: { title: `Noise mask видео ${i + 1} (pass 2)` },
            },
            [`ext_aset2_${i}`]: {
              inputs: { samples: [`ext_ssep_${i}`, 1], mask: [`ext_amask_${i}`, 0] },
              class_type: 'SetLatentNoiseMask',
              _meta: { title: `Noise mask аудио ${i + 1} (pass 2)` },
            },
          })
          nodes[`ext_join2_${i}`] = {
            inputs: {
              video_latent: useOld ? [`ext_vset2_${i}`, 0] : [`ext_ups_${i}`, 0],
              audio_latent: useOld ? [`ext_aset2_${i}`, 0] : [`ext_ssep_${i}`, 1],
            },
            class_type: 'LTXVConcatAVLatent',
            _meta: { title: `AV-латент клип ${i + 1} (pass 2)` },
          }
          nodes[`ext_sig2_${i}`] = {
            inputs: { sigmas: sigmaVariant },
            class_type: 'ManualSigmas',
            _meta: { title: `Pass 2 Sigmas клип ${i + 1} (${p.sigmaVariant || '3step'}${p.latentUpscaler3D === false ? ', bypass' : ''})` },
          }
          nodes[`ext_g2_${i}`] = {
            inputs: { model: extPreview2Src, conditioning: [`ext_cond_${i}`, 0] },
            class_type: 'BasicGuider',
            _meta: { title: `Guider клип ${i + 1} (pass 2)` },
          }
          nodes[`ext_samp2_${i}`] = {
            inputs: {
              noise: [`ext_noise_${i}`, 0],
              guider: [`ext_g2_${i}`, 0],
              sampler: ['46:18', 0],
              sigmas: [`ext_sig2_${i}`, 0],
              latent_image: [`ext_join2_${i}`, 0],
            },
            class_type: 'SamplerCustomAdvanced',
            _meta: { title: `Сэмплер клип ${i + 1} (pass 2, рефайн)` },
          }
          nodes[`ext_rst2_${i}`] = {
            inputs: { flow: [`ext_samp2_${i}`, 0], label: `клип ${i + 1}, перед декодом` },
            class_type: 'MiniMaxStudioVRAMReset',
            _meta: { title: `VRAM Reset клип ${i + 1} (pass 2)` },
          }
          nodes[`ext_ssep2_${i}`] = {
            inputs: { av_latent: [`ext_rst2_${i}`, 0] },
            class_type: 'LTXVSeparateAVLatent',
            _meta: { title: `Separate выхода ${i + 1} (pass 2)` },
          }
        }
        // (правка 423) Источник даунстрима (декод/пост-сборка): pass 2,
        // если он есть, иначе pass 1.
        const outSep = twoPass ? `ext_ssep2_${i}` : `ext_ssep_${i}`

        // ─── (правка 417) Вывод клипа — КАЖДЫЙ клип в СВОЙ файл ───
        // Откат правки 384: комбинированный латент и единый вывод удалены
        // (латент-пайплайн extend реплел исходник / замораживал конец —
        // см. заголовок buildExtendWorkflow). Каждый клип декодируется
        // отдельно → Minimax_Studio_extclip_<i> → ffmpeg-склейка клиента
        // (/api/comfy/concat). Клип 0 пишется С preserved-головой (хвост
        // исходника): её 17-кадровое дублирование глушится конкатом
        // (sourceTrim 9/24 + seamFade 8/24, правка 251). Клип i>0 —
        // со срезом 22-кадровой головы здесь, стык жёсткий (fade=0).
        // (правка 418) Срез головы клипа 0 до 17 кадров: правка 417
        // пересобрала этот блок и потеряла срез — файл клипа 0 нёс ВЕСЬ
        // хвост исходника, склейка показывала «исходник, ещё раз исходник,
        // потом продолжение». Восстановлено по до-383 коду (ext_sl_0/
        // ext_asl_0 со start = sliceStart = tailFrames − 17).
        {
          // (правки 216/251) sliceStart — за 17 кадров до конца хвоста;
          // хвост на сетке 17n+5 → срез тоже на сетке. Кламп для
          // вырожденно коротких исходников (< 22 кадров).
          const sliceStart = Math.max(0, tailFrames - 17)
          nodes[`ext_decv_${i}`] = {
            inputs: { samples: [outSep, 0], vae: ['46:3', 0] },
            class_type: 'VAEDecode',
            _meta: { title: `Decode Video (клип ${i + 1})` },
          }
          // Клип 0 (с исходником): окно «хвост⊕продолжение», срез за 17
          // кадров до конца хвоста — шов на перекрытии. Клипы i>0: срез
          // ВСЕЙ preserved-головы — файл клипа = чистое новое содержимое.
          if (i === 0 && hasSeed) {
            nodes['ext_sl_0'] = {
              inputs: { images: ['ext_decv_0', 0], start_index: sliceStart, num_frames: 4096 },
              class_type: 'GetImageRangeFromBatch',
              _meta: { title: `Срез окна: от ${sliceStart} (шов 17 кадров)` },
            }
          } else if (i > 0) {
            // (правка 1097) Срез головы — до начала перекрытия БЕЗ последних
            // SEAM_BLEND_FRAMES кадров: они остаются в файле и служат
            // перекрытием для xfade на стыке (см. SEAM_BLEND_FRAMES выше).
            nodes[`ext_sl_${i}`] = {
              inputs: { images: [`ext_decv_${i}`, 0], start_index: overlapFrames - seamKeep, num_frames: 4096 },
              class_type: 'GetImageRangeFromBatch',
              _meta: { title: `Срез preserved-головы (${overlapFrames} кадров, стык ${seamKeep})` },
            }
          }
          let clipFramesSrc = i === 0 && hasSeed ? 'ext_sl_0' : i > 0 ? `ext_sl_${i}` : `ext_decv_${i}`
          if (needsCrop) {
            nodes[`ext_crop_${i}`] = {
              inputs: {
                image: [clipFramesSrc, 0],
                width: final.outW,
                height: final.outH,
                x: final.cropX,
                y: final.cropY,
              },
              class_type: 'ImageCrop',
              _meta: { title: `Точный кроп клип ${i + 1} → ${final.outW}×${final.outH}` },
            }
          }
          const clipToneSrc = needsCrop ? `ext_crop_${i}` : clipFramesSrc

          // Аудио клипа + срез головы тем же моментом
          nodes[`ext_deca_${i}`] = {
            inputs: { samples: [outSep, 1], vae: ['46:4', 0] },
            class_type: 'VAEDecodeAudio',
            _meta: { title: `Decode Audio (клип ${i + 1})` },
          }
          let clipAudioSrc = `ext_deca_${i}`
          // (правка 418) Аудио клипа 0 — срез тем же моментом, что видео:
          // от sliceStart (шов 17 кадров), синхронно с ext_sl_0.
          if (i === 0 && hasSeed) {
            nodes['ext_asl_0'] = {
              inputs: { audio: ['ext_deca_0', 0], start_seconds: Number((sliceStart / 24).toFixed(4)) },
              class_type: 'MiniMaxH3AudioSliceFrom',
              _meta: { title: `Аудио клипа: от ${(sliceStart / 24).toFixed(2)} с (шов)` },
            }
            clipAudioSrc = 'ext_asl_0'
          } else if (i > 0) {
            // (правка 1097) Аудио срезается тем же моментом, что и видео:
            // в файле остаются seamKeep кадров дублированного хвоста под
            // acrossfade на стыке.
            const aStart = (overlapFrames - seamKeep) / 24
            nodes[`ext_asl_${i}`] = {
              inputs: { audio: [`ext_deca_${i}`, 0], start_seconds: Number(aStart.toFixed(4)) },
              class_type: 'MiniMaxH3AudioSliceFrom',
              _meta: { title: `Аудио клипа: от ${aStart.toFixed(2)} с (стык ${seamKeep})` },
            }
            clipAudioSrc = `ext_asl_${i}`
          }

          // Сохранение клипа
          nodes[`ext_out_${i}`] = {
            inputs: {
              frame_rate: 24,
              loop_count: 0,
              filename_prefix: p.outputSubfolder
                ? `${p.outputSubfolder}/Minimax_Studio_extclip_${i}`
                : `Minimax_Studio_extclip_${i}`,
              // (правка 386) формат/качество — из [video] настроек студии
              ...vhsEnc,
              save_metadata: false,
              pingpong: false,
              save_output: true,
              images: [clipToneSrc, 0],
              audio: [clipAudioSrc, 0],
            },
            class_type: 'VHS_VideoCombine',
            _meta: { title: `Video Combine клип ${i + 1}` },
          }
        }
      }
      return nodes
    })(),

    // ═══════════════════════════════════════════════
    //  (правки 383/384/385/414/416 — ОТКАЧЕНЫ правкой 417)
    //  КОМБИНИРОВАННЫЙ ЛАТЕНТ ПРОДЛЕНИЯ УДАЛЁН.
    // ═══════════════════════════════════════════════
    // Здесь был латент-комбайн extend: срезы исходника (extcf_v/extcf_a,
    // в т.ч. из первозданного латента ext_src_lsep), срезы клипов
    // (extcc_*), конкат-цепочка (extcj_*, ext_comb), SaveAVLatent (46:49),
    // сегментный декод (ext_csep/ext_seg_*/ext_sdec_*/ext_strim_*/ext_sbatch)
    // и единый вывод Minimax_Studio_combined (ext_cout). Откат по решению
    // пользователя после серии тестов: с пиксельной головой (409) модель
    // реплела исходник с кадра 0, с латентной головой (416) — заморозка
    // конца; сегментный декод с перекрытием (411) давал стыковые попы.
    // Extend снова на проверенной схеме: клипы декодируются по отдельности
    // в extclip_<i>.mp4 и склеиваются ffmpeg-ом (/api/comfy/concat).
    // Латент-пайплайн остаётся у generate/refine/tile-upscale.
    //
    // ═══════════════════════════════════════════════
    //  (правка 420) ПОСТ-СБОРКА COMBINED-ЛАТЕНТА (без участия модели)
    // ═══════════════════════════════════════════════
    // Отличие от откаченного комбайна 383–416: латент НЕ подаётся в
    // сэмплер — он собирается ПОСЛЕ генерации чистыми срезами/конкатами и
    // пишется файлом для lossless-рефайна/тайлового апскейла итога.
    // Таймлайн ровно как у ffmpeg-склейки (правка 1101):
    //   src[:F] ⊕ клип0[от tailFrames] ⊕ клипы i>0[от 56 кадра]
    // Источник в склейке НЕ подрезается (sourceTrimSeconds = 0), а перекрытие
    // шва (5 подрезки головы + 12 xfade = 17 кадров) съедает дублирующаяся
    // голова клипа 0 — значит в латенте исходник идёт ЦЕЛИКОМ, а клип 0
    // начинается с tailFrames.
    // (правка 1104) Латент пишется ВСЕГДА, даже если таймлайн не на сетке
    // 17k+5: сборка идёт по формуле «в меньшую сторону» — итоговый латент
    // обрезается до ближайшей валидной длины сетки, а клиент так же обрезает
    // конец видео (/api/comfy/concat, extendGridTrim). Потеря — до 16 кадров
    // (0.67 с) хвоста продления, зато Refine получает валидный lossless-латент,
    // а не сдвинутый off-grid (раньше такой латент вообще не писали).
    ...((hasSeed && clips.length >= 1) ? (() => {
      const nodes: Record<string, unknown> = {}
      const srcF = Math.max(5, p.extendSourceFrames ?? tailFrames)
      const snapDownGrid = (n: number) => 5 + 17 * Math.floor((Math.max(5, n) - 5) / 17)
      // Куски клипов: клип 0 — с начала его НОВОГО содержимого (tailFrames),
      // i>0 — с CHAIN_OVERLAP_FRAMES: ровно там, где заканчивается xfade.
      const clipCut = (i: number) => (i === 0 ? tailFrames : CHAIN_OVERLAP_FRAMES)
      const clipCutTok = (i: number) => tok(clipCut(i))
      const clipCutA = (i: number) => Math.round((clipCut(i) * 5) / 3)
      // Полная длина итогового видео по той же формуле, что даёт ffmpeg-склейка
      // (одна длина клипа минус его срез начала на каждый клип).
      let videoTotal = srcF
      for (let i = 0; i < clips.length; i++) videoTotal += clipTotalFrames(i) - clipCut(i)
      const gridTotal = snapDownGrid(videoTotal)
      // Сколько кадров срежет клиент с конца видео (/api/comfy/concat,
      // extendGridTrim) — та же величина, что и обрезка латента ниже.
      const trimTailFrames = Math.max(0, videoTotal - gridTotal)
      if (trimTailFrames > 0) {
        console.log(`[extend] сетка H3: ${videoTotal} → ${gridTotal} кадров (хвост −${trimTailFrames})`)
      }
      const srcCutTok = tok(srcF)
      const srcCutA = Math.round((srcF * 5) / 3)
      if (gridTotal < 22) return {}
      const srcV: [string, number] = p.extendSourceLatentFile
        ? (sourceLatentCrop?.needed ? ['ext_srcfit', 0] : ['ext_srclsep', 0])
        : ['extv_fenc', 0]
      const srcA: [string, number] = p.extendSourceLatentFile ? ['ext_srclsep', 1] : ['extv_aful', 0]

      nodes['ext_ljsrc_v'] = {
        inputs: { samples: srcV, dim: 't', index: 0, amount: srcCutTok },
        class_type: 'LatentCut',
        _meta: { title: `Итог: исходник[:${srcF}] (видео)` },
      }
      nodes['ext_ljsrc_a'] = {
        inputs: { samples: srcA, dim: 'x', index: 0, amount: srcCutA },
        class_type: 'LatentCut',
        _meta: { title: `Итог: исходник[:${srcF}] (аудио)` },
      }
      let vCur = 'ext_ljsrc_v'
      let aCur = 'ext_ljsrc_a'
      for (let i = 0; i < clips.length; i++) {
        const cTok = clipCutTok(i)
        const cA = clipCutA(i)
        nodes[`ext_ljc_v_${i}`] = {
          inputs: { samples: [twoPass ? `ext_ssep2_${i}` : `ext_ssep_${i}`, 0], dim: 't', index: cTok, amount: 4096 },
          class_type: 'LatentCut',
          _meta: { title: `Итог: клип ${i + 1}[от ${clipCut(i)} кадра] (видео)` },
        }
        nodes[`ext_ljc_a_${i}`] = {
          inputs: { samples: [twoPass ? `ext_ssep2_${i}` : `ext_ssep_${i}`, 1], dim: 'x', index: cA, amount: 4096 },
          class_type: 'LatentCut',
          _meta: { title: `Итог: клип ${i + 1} (аудио)` },
        }
        nodes[`ext_lj_v_${i}`] = {
          inputs: { samples1: [vCur, 0], samples2: [`ext_ljc_v_${i}`, 0], dim: 't' },
          class_type: 'LatentConcat',
          _meta: { title: `Итог: конкат видео ← клип ${i + 1}` },
        }
        nodes[`ext_lj_a_${i}`] = {
          inputs: { samples1: [aCur, 0], samples2: [`ext_ljc_a_${i}`, 0], dim: 'x' },
          class_type: 'LatentConcat',
          _meta: { title: `Итог: конкат аудио ← клип ${i + 1}` },
        }
        vCur = `ext_lj_v_${i}`
        aCur = `ext_lj_a_${i}`
      }
      // (правка 1104) Финальная обрезка до сетки 17k+5 «в меньшую сторону».
      // Клиент режет те же trimTail кадров с конца видео — длины совпадают,
      // поэтому Refine видит латент ровно на свой mp4.
      nodes['ext_ljtrim_v'] = {
        inputs: { samples: [vCur, 0], dim: 't', index: 0, amount: tok(gridTotal) },
        class_type: 'LatentCut',
        _meta: { title: `Итог: обрезка до сетки ${gridTotal} кадров (видео)` },
      }
      nodes['ext_ljtrim_a'] = {
        inputs: { samples: [aCur, 0], dim: 'x', index: 0, amount: Math.round((gridTotal * 5) / 3) },
        class_type: 'LatentCut',
        _meta: { title: `Итог: обрезка аудио под ${gridTotal} кадров` },
      }
      nodes['ext_ljoin'] = {
        inputs: { video_latent: ['ext_ljtrim_v', 0], audio_latent: ['ext_ljtrim_a', 0] },
        class_type: 'LTXVConcatAVLatent',
        _meta: { title: 'AV-латент итога продления' },
      }
      nodes['ext_lsave'] = {
        inputs: {
          samples: ['ext_ljoin', 0],
          filename_prefix: p.outputSubfolder
            ? `${p.outputSubfolder}/latents/Minimax_Studio_combined`
            : 'latents/Minimax_Studio_combined',
          vae_name: 'minimax_h3_video_vae_int8_convrot.safetensors',
        },
        class_type: 'MiniMaxStudioSaveAVLatent',
        _meta: { title: 'Save AV Latent (итог продления → lossless-рефайн)' },
      }
      return nodes
    })() : {}),
  }
}
