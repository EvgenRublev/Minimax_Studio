/**
 * Video generation configuration (ComfyUI-compatible).
 * The UI component passes VideoGenerateParams to useVideoGen,
 * which maps them to the ComfyUI workflow (MiniMax H3 Ref2VA).
 */
// (правка 1262) тип бэкенда латентного апскейлера — общий с шаблонами и настройками
import type { LatentUpscalerBackend } from './latent-upscaler'

/** One ref2va reference. `path` is the ComfyUI input/ filename. */
export interface VideoReferenceParam {
  kind: 'image' | 'video' | 'audio'
  /** ComfyUI input/ filename (from /api/comfy/upload). */
  path: string
  /** Free text: who/what this reference is. */
  role?: string
  /** Images: identity | scene | style | composition. */
  imageIntent?: 'identity' | 'scene' | 'style' | 'composition'
  /** Videos: include the reference's own audio track. */
  includeAudio?: boolean
  /** (правка 493) Videos: сжать до 480p перед подачей в conditioning. */
  compress?: boolean
  /** (правка 302) Audio: обрезка, секунды. trimEnd null/0/undefined = до конца. */
  trimStart?: number
  trimEnd?: number | null
  /** (правка 694) Audio: громкость 0–1 (default 0.5) — виртуальная (нода AudioGain). */
  audioVolume?: number
}

/**
 * Parameters from the UI — the hook maps them to the ComfyUI workflow.
 */
export interface VideoGenerateParams {
  /** Model type (kept for UI compatibility; ComfyUI uses the workflow template). */
  modelType: string
  /** (правка 146) Режим генерации: 'ref' (default) | 't2v' | 'flf' | 'extend' (правка 161). */
  mode?: 'ref' | 't2v' | 'flf' | 'extend'
  /**
   * (правка 1181) Вкладка «Изображения»: тот же тракт, что и «Генерация», но
   * результат — PNG (один кадр 22-кадрового клипа). Папку вывода задаёт
   * outputSubfolder (правка 1257), как у роликов.
   */
  photoMode?: boolean
  /**
   * (правки 1273/1274) Пресеты-добавки вкладок «Изображения» и «Генерация»:
   * id из PROMPT_PRESETS (style/grade/film/camera/motion — motion только для
   * видео). Сервер доклеивает английские фрагменты к промпту НАПРЯМУЮ (без
   * ассистента). Unknown/'none' игнорируются; в режиме extend не применяются.
   */
  promptPresets?: Partial<Record<'style' | 'grade' | 'film' | 'camera' | 'motion', string>>
  /**
   * (правка 1332) Свои пресеты пользователя: id → их фрагмент (клиентский
   * справочник из localStorage). Сервер доклеивает их так же, как фрагменты
   * встроенного справочника — только для выбранных id.
   */
  promptPresetsCustom?: Record<string, string>
  /**
   * (правка 1338) Правки встроенных пресетов: id → правленый фрагмент
   * (override-стор клиента). Сервер ставит их выше своего справочника.
   */
  promptPresetsOverrides?: Record<string, string>
  /**
   * (правка 1262) Чем апскейлить латент между проходами: '2d' (default,
   * правка 1263) или '3d' + резкость 2D 1–6. Приходят из настроек
   * («Оптимизация»), на вкладках генерации переключателя нет.
   */
  latentUpscalerBackend?: LatentUpscalerBackend
  latentUpscalerSharpness?: number
  /** (правка 1202) Пропорция канвы (w/h), снятая В МОМЕНТ НАЖАТИЯ
   *  «Генерировать». Нужна только живой карточке превью: она обязана держать
   *  форму того прогона, который сейчас идёт, а не форму текущего выбора в
   *  панели параметров. В воркфлоу не уходит. */
  previewAspect?: number
  /** Пайплайн: 'draft' — один проход на low-res канве (черновик для отбора,
   *  апгрейд вкладкой Refine); 'full' (default) — два прохода, как раньше. */
  pipeline?: 'draft' | 'full'
  /** Шаги единственного прохода в пайплайне 'draft' (default 4, min 2). */
  draftSteps?: number
  /** (правка 719) extend: шаги клипа продления. undefined = «авто» —
   *  шаги первого прохода исходника (из его меты), без меты — firstSamplerSteps. */
  extendClipSteps?: number
  /** (правка 161) extend: клипы для продления. */
  extendClips?: Array<{ prompt: string; duration: number; seed: number }>
  /** (правка 161) extend: картинки-рефы для продления (до 9). */
  extendRefs?: string[]
  /** (правка 164) extend: имя исходного видео в ComfyUI input/ (для LoadVideo → ref_video_1). */
  extendSourceVideo?: string
  /** (правка 385) extend: имя файла-ОРИГИНАЛА в output/ (копия в input/ имеет
   *  случайное имя) — вместе с extendSourceSubfolder адрес сайдкара исходника:
   *  роут по нему резолвит латент исходника (lossless-сид продления). */
  extendSourceName?: string
  /** (правка 385) extend: подпапка output, из которой взят источник-галерея. */
  extendSourceSubfolder?: string
  /** (правка 190) extend: число overlap-кадров между клипами (24 fps).
   *  Default 48 (2 sec). Эти кадры из конца предыдущего клипа
   *  подаются как latent-контекст для бесшовного продолжения. */
  extendOverlapFrames?: number
  /** (правка 423) extend: двухпроходный режим (low-res pass 1 → апскейл →
   *  pass 2 рефайн до размера исходника). Default false = один проход. */
  extendTwoPass?: boolean
  /** (правка 146) flf: ComfyUI input/ filename первого кадра. */
  firstFrame?: string
  /** (правка 146) flf: ComfyUI input/ filename последнего кадра. */
  lastFrame?: string
  /** (правка 152) flf: ширина первого кадра в пикселях (для aspect ratio). */
  firstFrameWidth?: number
  /** (правка 152) flf: высота первого кадра в пикселях. */
  firstFrameHeight?: number
  /** Positive prompt (supports <Picture 1>/<Picture 2> tags for refs). */
  prompt: string
  /** Random seed (-1 = random, default: -1). */
  seed?: number
  /**
   * (правка 1236) Свой inflight-токен: его принимает useVideoGen вместо
   * генерации нового. Нужен «Перегенерации» с Доски, чтобы найти элемент
   * очереди СРАЗУ (enqueue внутри generate() синхронный, а сам resolve()
   * ждёт хода в шлюзе).
   */
  clientToken?: string
  /**
   * (правка 1236) Снимок ассетов (RefMod) из сайдкара перегенерируемой работы.
   * Без него generate() берёт текущий выбор из UI-полосы ассетов — для повтора
   * с доски это чужой набор, если выбор успели сменить.
   */
  refMods?: Array<{ id: string; strength: number }>
  /** (правка 1236) «дописывать описания ассетов в промпт» тем же снимком. */
  refModHint?: boolean
  /** Sampling steps (default 20). */
  steps?: number
  /** Resolution string — ТОЧНЫЙ номинал (правка 124), e.g. "1280x720", "1920x1080". */
  resolution?: string
  /** Total output frames (H3: 17n+5, min 124). */
  videoLength?: number
  /** LoRA filename. */
  loraName?: string
  /** (правка 91) Подпапка вывода — папка проекта галереи ('' = общая). */
  outputSubfolder?: string

  /* ── FL2VA: first/last frame ── */
  imagePromptType?: '' | 'S' | 'E' | 'SE'
  startFramePath?: string
  endFramePath?: string

  /* ── ref2va: reference manifest ── */
  references?: VideoReferenceParam[]
  referenceDetail?: 'match' | 'max'
  /** ref + аудио-реф: подать аудио как Audio Guide (а не только ref_audio)
   *  и сохранить оригинальную дорожку в результате. */
  audioGuide?: boolean
  /** Серверная замена итоговой дорожки оригиналом (ставится вместе с audioGuide). */
  keepOriginalAudio?: boolean

  /* ── Two-pass latent upscaler ── */
  /** (правка 124) Точные номинальные (финальные) размеры видео — приоритет
   *  над finalResolution: gen = ceil32(nominal), кроп → ровно номинал. */
  targetDimensions?: { width: number; height: number }
  /** Target resolution in MP for the latent upscaler (default 0.7 ≈ 720p;
   *  (правка 124) используется в режиме свободного разрешения). */
  finalResolution?: number
  /** Low-res pass 1 resolution in MP (default 0.2). */
  lowResMP?: number
  /** (правка 802) Шаги pass 1 — единственный счётчик, сплита сигм нет (default 6, max 30). */
  firstSamplerSteps?: number
  /** @deprecated (правка 802) Сплит убран — параметр игнорируется. */
  firstSamplerTotalSteps?: number
  /** Pass 2 sigma variant: '3step' | '4step' | '5step' | '6step' | '7step'. */
  sigmaVariant?: string
  /** (правка 69) Pass 2 sampler (default 'euler'). */
  pass2Sampler?: string
  /** (правка 70) Pass 1 sampler (default 'euler'). */
  pass1Sampler?: string
  /** (правка 70) Pass 1 scheduler (default 'simple'). */
  pass1Scheduler?: string
  /** (правка 168) Разреженное внимание (Sol-Attn) — ускоряет длинные последовательности. Default true. */
  sparseAttention?: boolean
  /** (правка 466) Sol-Attn: порог tau (default 1.3). */
  sparseTau?: number
  /** (правка 466) Sol-Attn: start_percent (default 0.2). */
  sparseStartPercent?: number
  /** (правка 466) Sol-Attn: end_percent (default 1.0). */
  sparseEndPercent?: number
  /** (правка 466) Sol-Attn: min_tokens (default 12288). */
  sparseMinTokens?: number
  /** (правка 466) Sol-Attn: extra_tokens (default 256). */
  sparseExtraTokens?: number
  /** (правка 301) Veda Sparse Attention — обученный предиктор. Default false. */
  vedaAttention?: boolean
  /** (правка 401) Veda: спарсити генерации, 'N%' (default '90%'). */
  vedaGeneratedSparsity?: string
  /** (правка 401) Veda: спарсити референсов, 'N%' (default '90%'; 0% = полное внимание). */
  vedaReferenceSparsity?: string
  /** (правка 401) Veda: блоки DiT с полным вниманием («0, 1, 47-49»; '' = все sparse). */
  vedaFullAttentionLayers?: string
  /** (правка 401) Veda: шаги сэмплера с полным вниманием («0, 1»; '' = нет). */
  vedaFullAttentionSteps?: string
  /** (правка 401) Veda: подробный лог (default false). */
  vedaVerbose?: boolean
  /** Enable MiniMaxLowVRAMAttention (head-chunked attention, saves VRAM). */
  lowVramAttention?: boolean
  /** Enable MiniMaxChunkFeedForward (chunked FFN for long sequences). */
  chunkFeedForward?: boolean
  /** ChunkFF: number of feed-forward chunks (default 2). */
  chunkFFChunks?: number
  /** ChunkFF: sequence length threshold above which chunking kicks in (default 4096). */
  chunkFFThreshold?: number
  /** (правка 1089) Bounded attention: 'auto' (авторешение по VRAM) | 'on' | 'off'. */
  boundedAttention?: 'auto' | 'on' | 'off'
  /** (правка 1095) MiniMaxLowVRAMAttention: число групп голов (1–56, дефолт 4). */
  lowVramHeadChunks?: number
  /** (правка 1095) MiniMaxStudioBoundedAttention: token_chunk; 0 — авторазмер по VRAM. */
  boundedTokenChunk?: number
  /** (правка 1095) Полная VRAM карты в ГБ (сервер подставляет сам, если не передана). */
  vramTotalGb?: number | null
  /** (правка 1131) Авто-временные окна в «Генерации» (default true): если клип
   *  не влезает в бюджет VRAM, сервер режет его на окна 17n+5 кадров. */
  autoContextWindows?: boolean

  /* ── (правка 829) «Зациклено» ── */
  /** Бесшовный цикл (конец переходит в начало). Модель патчится
   *  MiniMaxStudioLoop, декод идёт через MiniMaxStudioLoopDecode и отдаёт
   *  ровно videoLength−5 кадров. В режиме 'extend' не поддерживается. */
  loop?: boolean
  /** Клипов по 17 кадров обёрнутого контекста с каждой стороны (default 1). */
  loopPadClips?: number
  /** 2 (default) — второй вид со сдвигом на полцикла для звука; 1 — один вид. */
  loopViews?: number

  /* ── misc ── */
  textEncoder?: string
  negativePrompt?: string
  guidance?: number
  audioGuidance?: number
  [key: string]: unknown
}
