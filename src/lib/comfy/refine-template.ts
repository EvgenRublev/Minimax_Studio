import { vhsEncodeInputs, type VideoFormatSettings } from '../video-format' // (правка 386)
import { DEFAULT_DIFFUSION_MODEL } from './model-defaults'
import { chainLatentCut } from './latent-cut' // (правка 392)
import { refinePhotoFrames, trimPhotoAV } from './photo-quality'
// (правка 1262) форма узла латентного апскейлера (3D/2D) — общая с «Генерацией»
import { latentUpscalerLabel, latentUpscalerNode, type LatentUpscalerBackend } from './latent-upscaler'
import {
  autoChunkFFChunks,
  autoHeadChunks,
  boundedTokenChunk,
  h3PreviewParams,
  h3TransientGB,
  h3WindowGeometry,
  PHOTO_FRAMES,
  PHOTO_FRAME_INDEX,
  PHOTO_PREVIEW_FRAMES,
} from './minimax-h3-template' // (правка 1095: авторазмеры head_chunks / token_chunk / FFN-чанков; 1121 — общая геометрия окон; 1132 — превью; 1278 — фото-кадр 22)
import { clampVedaSparsity, sanitizeVedaIndexList, buildCustomLoraNodes, getLastLoraOutput } from './minimax-h3-template' // (правка 399; хелперы LoRA — правка 483)
// (правка 723) Лестница сигм/пресет Pass 2 вынесены в отдельный модуль без импортов,
// чтобы вкладка Refine могла их импортировать, не таща в клиентский бандл весь шаблон.
import { refineSigmaLadder } from './refine-sigmas'
// (правка 1175) Ассеты (RefMod) в Refine — те же узлы, что в генерации.
import { insertRefMods, type RefModSelection } from './refmod-graph'
import { clampPreviewFrames } from './preview-limit'
// (правка 1058) Ручки тайлового режима: типы/дефолты/климпы — в отдельном
// модуле без импортов (его же использует клиентская вкладка Refine).
import { resolveTesseraTiles, type TesseraTileParams } from './tessera-params'
import { resolveSeed } from './seed'
/**
 * Refine — генеративный v2v-апскейл готового видео (латентная схема Pass 2).
 *
 * Вместо тяжёлого LMS-рецепта (guide на весь клип → denoise 1.0 на 8 шагов,
 * ~27k токенов внимания и ~1.5 ч на 3.9 с в 1080p) исходник кодируется
 * video-VAE в СВОЁМ разрешении и становится затравкой сэмплера — той же
 * ролью, что выход Pass 1 во вкладке «Генерация»:
 *
 *   VHS_LoadVideo (24 fps) ─IMAGE→ align 17k+5 → Resize(/32) → VAEEncode
 *                           └AUDIO→ VHS_VideoCombine (звук без re-encode)
 *   Encoded latent ──→ MinimaxH3LatentUpscaler3D (target genW×genH, узел
 *                      '46:26' вкладки «Генерация»)
 *   Empty AV latent ─→ Separate → audio-латент нужной длины
 *   Concat(upscaled video, empty audio) ──→ SamplerCustomAdvanced
 *   (RandomNoise, euler, ManualSigmas = лестницы Pass 2: 0.9035…) →
 *   Separate → VAEDecode (только видео) → [ImageCrop до номинала] → VHS
 *
 * (правка 376) Lossless-ветка: если у исходника есть сохранённый латент
 * генерации (.latent-файл, поле latent_file в мете; см. правку 375),
 * затравка строится из НЕГО (MiniMaxStudioLoadAVLatent) — h264-декод,
 * Resize и VAEEncode всего клипа пропускаются, аудио-часть тоже родная.
 * mp4 грузится только первым кадром (якорь conditioning). Дальше конвейер
 * тот же: апскейлер → лестница Pass 2 → decode. Fallback на mp4-путь —
 * автоматический (latent-файл отсутствует/изменён/VAE не совпал).
 *
 * Почему так:
 *  • Sequence = только целевое разрешение (~15k токенов на 3.9 с в 1080p
 *    против ~27k у guide-схемы) — цена шага = цене шага Pass 2 генерации.
 *  • 3–5 шагов по лестницам Pass 2 вместо 8 полных.
 *  • Первый кадр исходника — референс ВСЕГДА, но (правка 315) слот зависит
 *    от наличия картинок-референсов из меты исходника: с ними МЕТА-РЕФЫ
 *    занимают <Picture 1..k> (исходный порядок оригинальной генерации —
 *    как режим 'ref' вкладки «Генерация», чтобы сохранённые в промпте
 *    теги <Picture N> указывали на те же изображения), а первый кадр
 *    идёт ПОСЛЕДНИМ (<Picture k+1>); без мета-рефов первый кадр =
 *    <Picture 1>, как раньше. Якорит палитру/идентичность/материалы при
 *    ре-рендере; 'match' не апскейлит — ~900 токенов.
 *  • Временная сетка: VAEEncode и EmptyMiniMaxH3LatentAV дают ОДИНАКОВЫЙ
 *    latent_t только на сетке 17k+5 (клипы < 5 кадров → 1 кадр) — поэтому
 *    кадры обрезаются in-graph до n ≡ 5 (mod 17) (паттерн кропа AddGuide),
 *    и та же величина идёт в length Empty-латента.
 *  • (правка 313) Звук перегенерируется как во 2-м проходе генерации:
 *    дорожка исходника → VAEEncodeAudio → в AV-латент → сэмплер →
 *    VAEDecodeAudio → выход. У беззвучного исходника
 *    MiniMaxH3AudioOrSilent подставляет тихую дорожку (иначе VHS_LoadVideo
 *    роняет VAEEncodeAudio). В режиме «Частями» аудио куска цепляется
 *    как видео (хвост куска k−1 ⊕ новое окно, noise mask чёрная на хвосте),
 *    а при сшивке склеивается по кускам.
 *  • Сигма-лестницы — эталон Pass 2 (SIGMA_VARIANTS вкладки «Генерация»);
 *    мягкий вход (σ_start 0.63, правка 199) пересглаживал — не используем.
 *
 * Модельная цепочка = цепочка вкладки «Генерация»:
 *   UNET → [LowVRAM] → [ChunkFF] → [custom LoRAs] → SigmaShift
 *   → [SparseAttn] → AttentionBackend (+ KJ live preview)
 */
import { computeFinalDimensions, type FinalDimensions } from './minimax-h3-template'

/** Caption по умолчанию (из докa LMS-рецепта; нейтральный enhance). */
export const DEFAULT_REFINE_PROMPT =
  'Enhance this video with sharp, crisp details while preserving a natural photorealistic appearance.'

/** (правка 316) Подпись слота мета-рефа: с ролью imageIntent из меты —
 *  осмысленная, без роли — generic (как правка 305/309). */
function metaRefCaption(slot: number, role: string): string {
  const r = role.trim()
  return r
    ? `<Picture ${slot}> is the reference image of ${r}. Keep this subject's appearance exactly.`
    : `<Picture ${slot}> is a reference image for style, subjects and appearance consistency.`
}

/** (правка 315) Текст-якорь первого кадра: палитра/свет/стиль исходника. */
function firstFrameCaption(slot: number): string {
  return `<Picture ${slot}> is the first frame of this same video. Reproduce its subjects, colors, materials, lighting and style exactly; keep the original appearance unchanged, only refine fine detail.`
}

// (правка 723) SIGMA_LADDERS и refineSigmaLadder переехали в ./refine-sigmas
// (клиентская вкладка Refine импортирует их оттуда же).

export interface RefineParams {
  /** Имя файла исходника в ComfyUI input/ (уже скопирован роутом /api/comfy/refine). */
  sourceVideo: string
  /**
   * (правка 1278) Refine КАРТИНКИ: источник — PNG в ComfyUI input/ (имя файла),
   * а не mp4. Кадр повторяется 22 раза (PHOTO_FRAMES) для сетки VAE, дальше граф идёт
   * ТЕМ ЖЕ трактом, что видео-Refine: VAEEncode → латентный апскейлер →
   * сигма-лестница Pass 2 → декод. На выходе — SaveImage первого кадра, а не
   * VHS_VideoCombine (в сайдкар попадёт PNG, как у «Изображений»).
   */
  photoMode?: boolean
  /** (правка 1417) Независимый режим качества Refine изображения. */
  photoRefineQuality?: string
  /** (правка 1278) Имя картинки в input/ (photoMode; sourceVideo при этом не задают). */
  sourceImage?: string
  /** (правка 1076) Малая VRAM (<16 ГБ): живая подсказка строится tiny-VAE'ем до
   *  1024 px, и на 12 ГБ этот декод не помещается (OOM в логе юзера). На таких
   *  картах превью рисуется в 256 px — оно дешёвое и всё равно показывает прогресс. */
  lowVram?: boolean
  /** (правка 376) Путь к сохранённому AV-латенту исходника, относительно
   *  output/ ComfyUI (поле latent_file в .meta.json, файл ноды
   *  MiniMaxStudioSaveAVLatent правки 372). Задан (роут уже проверил
   *  валидность: существование, шапку safetensors, совпадение VAE/кадров/
   *  разрешения с mp4) → затравка сэмплера строится из латента напрямую,
   *  без h264-декода + Resize + VAEEncode всего клипа (lossless-путь).
   *  mp4 остаётся источником только ПЕРВОГО КАДРА для conditioning. */
  sourceLatent?: string
  /** (правка 1428) В mp4 исходника звук заменён после генерации
   *  (`audio_replaced_from`): аудио-половина .latent устарела. Выходной звук
   *  берём из mp4 через VHS_LoadAudio; видео остаётся из lossless-латента. */
  sourceAudioReplaced?: boolean
  /** (правка 376) Кадры исходника (ffprobe, 24 fps). В latent-ветке длина
   *  conditioning/превью считается на сервере по этой величине — mp4
   *  целиком в граф не грузится. Обязателен при заданном sourceLatent. */
  sourceFrames?: number
  /** Размеры исходника в пикселях (ffprobe на сервере) — для расчёта цели. */
  sourceWidth: number
  sourceHeight: number
  /** Целевая короткая сторона: 'same' = разрешение исходника (только шарп),
   *  'x2' = удвоение разрешения (латентный ×2-рецепт), либо 720 / 1080. */
  targetShortSide: 'same' | 'x2' | number
  /** Caption (default: enhance-промпт). */
  prompt?: string
  /**
   * (правка 1175) Ассеты (RefMod) — те же файлы из models/refmods, что и в
   * генерации: дописываются в родную референс-цепочку H3 и держат
   * внешность/стиль исходника сильнее, чем только текстовые мета-референсы.
   * Пусто → узлов RefMod в графе нет вообще.
   */
  refMods?: RefModSelection[]
  /**
   * (правка 1176) Готовая подсказка из описаний ассетов (формат пакового
   * prompt_hint: «identity: …; background: …»). Дописывается в промпт
   * conditioning'а и ТОЛЬКО в граф: в мету промпт уходит без неё, иначе
   * повторный рефайн накапливал бы подсказку слоями.
   */
  refModHintText?: string
  /** Seed (-1 = random). */
  seed?: number
  /** Сигма-лестница Pass 2: 3 (default) | 4 | 5 | 6 | 7 шагов. */
  steps?: number
  /** σ_start лестницы (0.1–0.95): «сколько шума убирать». undefined = эталон. */
  sigmaStart?: number
  /** (режим «Частями») Пропустить первые N кадров исходника — старт куска. */
  skipFrames?: number
  /** (режим «Частями») Загрузить не более N кадров — длина куска. 0 = всё. */
  frameCap?: number
  /** (режим «Частями») Джоб одного куска: без аудио в выходе (звук кладёт
   *  сшивка из целого исходника) и с префиксом Minimax_Studio_refinepart. */
  chunkJob?: boolean
  /** Diffusion model filename (default — как во вкладке «Генерация»). */
  diffusionModel?: string
  /** Подпапка вывода (папка проекта галереи; '' = общая). */
  outputSubfolder?: string
  /** (правка 1034) Оконный forward модели: один общий латентный проход,
   *  внутри forward — перекрывающиеся временные окна. */
  windowed?: boolean
  /** (правка 1056) Выбранная длина части для «Частями» (сек). Окно и нахлёст
   *  приводят к сетке H3 17n+5 кадров: 2→56, 3→73, 5→124, 8→192. */
  chunkSeconds?: number
  /** (правка 1057) «Частями по тайлам» (Tessera): вместо оконного прогона —
   *  пространственные тайлы + временные чанки со стриминговым энкодом/декодом.
   *  Режим для слабых ГПУ (8 ГБ); окно-геометрия chunkSeconds задаёт
   *  temporal_tile (<=3 c → low_vram 73 к, иначе high_vram 124 к). */
  tessera?: boolean
  /** (правка 1058) Ручки тайлового режима (шов/контекст/чанки/композит/
   *  референсы/гайд) — из панели «Параметры тайлов» вкладки Refine.
   *  undefined/частично = дефолты правки 1057 (resolveTesseraTiles). */
  tesseraParams?: Partial<TesseraTileParams>
  /** (правка 1057) 3D-апскейлер латента для пластинки в тайловом режиме
   *  (и общий выключатель настройки «Latent Upscaler 3D»). undefined = вкл. */
  latentUpscaler3D?: boolean
  /** (правка 1262) чем апскейлить латент: '2d' (default, правка 1263) или '3d' —
   *  приходит из настроек («Оптимизация»), плюс резкость 2D 1–6. */
  latentUpscalerBackend?: LatentUpscalerBackend
  latentUpscalerSharpness?: number
  /** MiniMaxLowVRAMAttention (default true). */
  lowVramAttention?: boolean
  /** (правка 1088) Bounded attention: QKV/attention/out_proj блоками по токенам.
   *  Включается роутом на картах <12 ГБ — Refine «Целым» без тайловых швов. */
  boundedAttention?: boolean
  /** MiniMaxChunkFeedForward (default true). */
  chunkFeedForward?: boolean
  /** (правка 968) тюнинг Chunk FF — из настроек, как в Generate. */
  chunkFFChunks?: number
  chunkFFThreshold?: number
  /** (правка 1095) head_chunks MiniMaxLowVRAMAttention и token_chunk bounded
   *  attention (0 = авторазмер); vramTotalGb — для авторазмера token_chunk. */
  lowVramHeadChunks?: number
  boundedTokenChunk?: number
  vramTotalGb?: number | null
  /** (правка 1312) задача влезает без поблочного attention — см. MiniMaxH3Params. */
  vramFitsFull?: boolean
  /** (правка 1313) 'off' — не дробить ничего: обвязка модели не ставится. */
  h3Splitting?: 'auto' | 'off'
  /** (правка 1133) Живое превью шагов (false — узла превью в графе нет). */
  previewEnabled?: boolean
  /** MiniMaxSparseAttention / Sol-Attn (default true). */
  sparseAttention?: boolean
  /** (правка 466) Sol-Attn: настройки ноды (см. MiniMaxH3Params). */
  sparseTau?: number
  sparseStartPercent?: number
  sparseEndPercent?: number
  sparseMinTokens?: number
  sparseExtraTokens?: number
  /** (правка 301) Veda Sparse Attention (default false). */
  vedaAttention?: boolean
  /** (правка 399) Veda: настройки ноды (см. MiniMaxH3Params). */
  vedaGeneratedSparsity?: string
  vedaReferenceSparsity?: string
  vedaFullAttentionLayers?: string
  vedaFullAttentionSteps?: string
  vedaVerbose?: boolean
  /** (правка 309, тип — правка 311) Картинки-референсы из меты исходника
   *  (ComfyUI input/ filenames + роль imageIntent, может быть '').
   *  (правка 315) Подаются как <Picture 1..k> в исходном порядке оригинальной
   *  генерации, первый кадр видео — последним (<Picture k+1>). */
  refImages?: Array<{ path: string; role: string }>
  /** (правка 323) Режим размера референсов (ref_image_size ноды
   *  MiniMaxH3ReferenceToVideo): 'match' — не апскейлит референс
   *  (дешевле), 'max' — полное разрешение (точнее идентичность).
   *  Дефолт 'max' (требование пользователя). */
  refImageSize?: 'match' | 'max'
  /** (правка 386) Формат/качество видео-выхода ([video] config.ini). */
  videoFormat?: VideoFormatSettings
  /** (правка 483) Пользовательские LoRA из настроек — цепочкой customLoras,
   *  как во вкладке «Генерация» (правка 44). */
  customLoras?: Array<{ name: string; strength: number }>
  /** (правка 483) Суффикс промпта (триггерные слова включённых LoRA) —
   *  дописывается в самый конец conditioning-промпта, после подписей
   *  референсов. В мету не попадает (роут хранит чистый промпт). */
  promptSuffix?: string
  /** (правка 829) Зацикленный источник: пересобрать бесшовный цикл в латенте. */
  loop?: boolean
  loopPadClips?: number
  loopViews?: number
}

/**
 * Целевая геометрия: масштаб исходника до короткой стороны target,
 * gen = ceil32(номинала) под латент, финал — центрированный кроп до
 * номинала (паттерн правки 124 вкладки «Генерация»).
 */
export function refineDimensions(
  srcW: number,
  srcH: number,
  targetShortSide: 'same' | 'x2' | number,
): FinalDimensions & { nominalW: number; nominalH: number } {
  const even = (n: number) => 2 * Math.round(n / 2)
  let nominalW: number
  let nominalH: number
  if (targetShortSide === 'same') {
    nominalW = even(srcW)
    nominalH = even(srcH)
  } else if (targetShortSide === 'x2') {
    nominalW = even(srcW * 2)
    nominalH = even(srcH * 2)
  } else {
    const short = Math.min(srcW, srcH)
    const scale = targetShortSide / short
    nominalW = even(srcW * scale)
    nominalH = even(srcH * scale)
  }
  const final = computeFinalDimensions(nominalW, nominalH)
  return { ...final, nominalW, nominalH }
}

/**
 * (правка 1056) Геометрия окон режима «Частями». MiniMaxH3ContextWindows
 * принимает длину и нахлёст только вида 17n+5 кадров (клип 17 к + хвост 5 к —
 * родная сетка H3, на ней синхронизировано аудио). Выбранные секунды
 * приклеиваются к ближайшему узлу сетки.
 * (правка 1195) Для Refine нахлёст берётся «плотным» (≥ половины окна в
 * латент-токенах): шаг окна не должен превышать нахлёст, иначе в середине шага
 * остаются токены, которые делает ОДНО окно, а границы таких зон идут чередой
 * ~16–18 кадров — «картинка меняется каждые 17 кадров». Плотный нахлёст даёт
 *   2 с → 56/39, 3 с → 73/39, 4 с → 90/56, 5 с → 124/73, 8 с → 192/107.
 * Шаг окна (длина − нахлёст) в латент-токенах кратен 5 — фазовый график
 * правки 1052 остаётся корректным для любой из этих пар.
 * (правка 1131) Формула переехала в minimax-h3-template — её использует и
 * «Генерация»; здесь плотный режим включён явно, генерация остаётся на лёгком.
 */
export function windowedH3Geometry(chunkSeconds?: number): {
  context_length: number
  context_overlap: number
} {
  return h3WindowGeometry(chunkSeconds, true)
}

/* (правка 1057) Канвас тайлового режима «Частями (Tessera)». Ноды Tessera
 * требуют кратность 32 по ОБЕИМ осям (латент-ячейка 16 × DiT-patch 2), а
 * сами вычисляют канвас как round(src*upscale_by) — для произвольных осей
 * это никогда не сойдётся точно. Поэтому канвас подбираем перебором пар /32
 * (минимальная площадь ≥ номинала, пропорция источника ±2.5%), исходные
 * кадры пред-ресейлим до него на CPU (как 'r_res' в обычном пути), а
 * TesseraEncode идёт с upscale_by = 1.0; обратный кроп возвращает номинал. */
function tesseraCanvas(sourceWidth: number, sourceHeight: number, outW: number, outH: number) {
  let best: { Wt: number, Ht: number } | null = null
  for (let Wt = Math.ceil(outW / 32) * 32; Wt <= outW + 64; Wt += 32) {
    for (let Ht = Math.ceil(outH / 32) * 32; Ht <= outH + 64; Ht += 32) {
      const r = (Wt / Ht) / (sourceWidth / sourceHeight)
      if (r < 0.975 || r > 1.025) continue
      if (!best || Wt * Ht < best.Wt * best.Ht) best = { Wt, Ht }
    }
  }
  // безысходность (нестандартная пропорция): просто ceil к /32 — лёгкий stretch
  if (!best) best = { Wt: Math.ceil(outW / 32) * 32, Ht: Math.ceil(outH / 32) * 32 }
  return { Wt: best.Wt, Ht: best.Ht, cropX: Math.floor((best.Wt - outW) / 2), cropY: Math.floor((best.Ht - outH) / 2) }
}

/**
 * Собрать ComfyUI API-format workflow для Refine (v2v латентная схема).
 */
export function buildRefineWorkflow(p: RefineParams): Record<string, unknown> {
  // (правка 1278) Фото-Refine: PNG вместо mp4, 22 копии кадра, PNG на выходе.
  const photoMode = p.photoMode === true
  const seed = resolveSeed(p.seed) // (правка 1385)
  const vhsEnc = vhsEncodeInputs(p.videoFormat) // (правка 386)
  // (рецепт «лёгкий ×2», по мотивам MMH3UltimateUpscale): steps=2 → вместо
  // лестницы ManualSigmas берём BasicScheduler(2 шага, denoise 0.2) — шум
  // стартует с ~20% расписания, модель только дорисовывает детали; сэмплер
  // res_multistep. Полный ×2-рецепт: цель 'x2' + steps=2.
  const light = p.steps === 2
  const ladder = refineSigmaLadder(p.steps ?? 3, p.sigmaStart)
  const basePrompt = (p.prompt ?? '').trim() || DEFAULT_REFINE_PROMPT
  // (правка 315) Слоты сохраняют нумерацию оригинальной генерации: мета-рефы
  // идут ПЕРВЫМИ — ref_image_0..k-1 → <Picture 1..k> (порядок массива =
  // порядок references в use-video-gen.ts metaReferences, где refImages[i]
  // мапился на ref_image_i → <Picture i+1>; фильтр type==='image' в
  // readMetaImageRefs сохраняет относительный порядок). Первый кадр видео —
  // ПОСЛЕДНИЙ слот ref_image_k → <Picture k+1>. Так теги <Picture N>,
  // сохранённые sanitizeDraftPrompt (правка 310), указывают на те же
  // изображения, что в оригинале. Без мета-рефов: первый кадр = <Picture 1>.
  const metaRefs = (p.refImages ?? []).slice(0, 8) // max 8 внешних + 1 первый кадр = 9 всего
  let prompt = basePrompt
  if (metaRefs.length > 0) {
    prompt += `\n\n` + metaRefs.map((r, i) => metaRefCaption(i + 1, r.role)).join(' ')
    prompt += `\n\n` + firstFrameCaption(metaRefs.length + 1)
  } else {
    prompt += `\n\n` + firstFrameCaption(1)
  }
  // (правка 483) Триггерные слова пользовательских LoRA — в конец промпта
  const pSuffix = p.promptSuffix?.trim()
  if (pSuffix) prompt += ` ${pSuffix}`
  // (правка 1176) Подсказка из описаний ассетов — отдельной строкой, после
  // подписей <Picture N> и триггеров LoRA: текст промпта остаётся читаемым, а
  // модель получает ту же формулировку, что дал бы её prompt_hint-выход ноды.
  const modHint = p.refModHintText?.trim()
  if (modHint) prompt += `\n\n${modHint}`
  const condNodeId = '46:11r'
  // (правка 1175) Ассеты (RefMod): conditioning узла «46:11r» прогоняется через
  // MiniMaxH3RefModApply, и все, кто берёт conditioning (аудио-гайд r_ag,
  // TesseraEncode, guider'ы), берут уже хвост этой цепочки. Если ассетов нет —
  // condTail остаётся ['46:11r', 0], а в графе не появляется ни одного узла.
  const refModChain = insertRefMods(p.refMods, [condNodeId, 0])
  const condTail: [string, number] = refModChain.condSrc
  // (правка 1175) Где граф берёт готовый conditioning для сброса VRAM, гайдеров
  // и сэмплера: в обычном тракте — после аудио-гайда r_ag, в legacy chunkJob —
  // напрямую от cond-узла. В обоих случаях внутри уже может быть цепочка
  // ассетов (rm_apply), поэтому ссылки идут через condTail, а не через
  // голый condNodeId.
  // (правка 1384) фото-Refine идёт без Audio Guide: conditioning — сразу condTail.
  const condConsumer: [string, number] = p.chunkJob || photoMode
    ? condTail
    : (['r_ag', 0] as [string, number])
  const final = refineDimensions(p.sourceWidth, p.sourceHeight, p.targetShortSide)
  const needsCrop = final.genW !== final.outW || final.genH !== final.outH
  const sub = p.outputSubfolder ? `${p.outputSubfolder}/` : ''

  // (правка 829) Зацикленный источник: рефайн идёт циклической цепочкой —
  // патч MiniMaxStudioLoop последним в цепочке модели (сэмплер/гайдер/превью
  // получают обёрнутый контекст), а декод отдаёт ровно один цикл через
  // MiniMaxStudioLoopDecode. В латент 17k+5 (ролик цикла + 5 кадров хвоста).
  // При `chunkJob` цикл не собирается (частичный латент, стык не восстановим) —
  // как и r_savelat.
  const loopOn = p.loop === true && !p.chunkJob
  const loopPad = Math.max(1, Math.min(8, Math.round(p.loopPadClips ?? 1)))
  const loopViews = p.loopViews === 1 ? 1 : 2

  // Кодируем исходник в СВОЁМ разрешении (дёшево), до /32-сетки — латент
  // без апскейлера должен напрямую ложиться в сетку DiT (patch 2×2).
  const ceil32 = (n: number) => Math.max(32, Math.ceil(n / 32) * 32)
  // Латентный 3D-апскейлер поддерживает только УВЕЛИЧЕНИЕ (scale >= 1.0):
  // при цели меньше исходника (напр. 1080p → 720p) кодируем исходник сразу
  // в сетке цели — пиксельный ресайз до VAEEncode ('r_res' уже в цепочке),
  // апскейлер не подключается.
  const downscale = final.genW < ceil32(p.sourceWidth) || final.genH < ceil32(p.sourceHeight)
  const encW = downscale ? final.genW : ceil32(p.sourceWidth)
  const encH = downscale ? final.genH : ceil32(p.sourceHeight)
  // Апскейлер не нужен, когда ген уже равен кодируемому размеру ('same').
  const needsUpscale = final.genW !== encW || final.genH !== encH

  // (правка 1415) Оставляем RepeatImageBatch и кодирование тишины на сетке
  // 17k+5. Укорачиваем затравку после VAE и апскейлера, перед сэмплером.
  const photoFrames = photoMode ? refinePhotoFrames(p.photoRefineQuality) : null
  const photoNodes: Record<string, unknown> = {}
  const photoAV = photoFrames !== null && photoFrames < PHOTO_FRAMES
    ? trimPhotoAV(photoNodes, 'photo_refine', photoFrames, [needsUpscale ? 'r_up' : 'r_enc', 0], ['r_aenc', 0])
    : null

  // (правка 1057) Тайловый режим: только для «Частями», не для цикла и legacy
  // кусков; lossless-латент в нём не используется (источник всегда mp4 —
  // стриминговый энкодер сам делает затравку окнами).
  const tesseraOn = p.windowed === true && p.tessera === true && !p.chunkJob && p.loop !== true
  const tess = tesseraOn ? tesseraCanvas(p.sourceWidth, p.sourceHeight, final.outW, final.outH) : null
  // (правка 1058) Ручки тайлового режима (шов/контекст/чанки/композит/рефы/
  // гайд) — из UI; дефолты повторяют рецепт 1057. Климпы живут в
  // tessera-params.ts (общий модуль с клиентским стором).
  const tiles = resolveTesseraTiles(p.tesseraParams, p.chunkSeconds)
  // (правка 1057, след) пластинка через 3D-латентный апскейлер: когда цель
  // заметно больше источника, ланчоз-затравка мылит результат — латент
  // кодируется в сетке источника и поднимается обученным MinimaxH3-апскейлером
  // (та же настройка latentUpscaler3D, что в обычном рефайне/генерации).
  const plateUp = tesseraOn && p.latentUpscaler3D !== false
    && (tess!.Wt / p.sourceWidth > 1.05 || tess!.Ht / p.sourceHeight > 1.05)
  const srcGridW = tesseraOn ? Math.max(32, Math.round(p.sourceWidth / 32) * 32) : 0
  const srcGridH = tesseraOn ? Math.max(32, Math.round(p.sourceHeight / 32) * 32) : 0
  // кроп нужен и в тайловом режиме: их канвас — наш /16-растр вокруг номинала
  const cropNode = tesseraOn ? (tess!.Wt !== final.outW || tess!.Ht !== final.outH) : needsCrop
  // (правка 376) Lossless-ветка: затравка из сохранённого AV-латента.
  // (правка 1278) у картинки латента нет — фото-режим всегда идёт пиксельным путём.
  // (правка 1386) Зацикленный источник идёт только пиксельным путём: в
  // сохранённом латенте 17k+5 кадров, а в mp4 — 17k; комбинация loop +
  // sourceLatent давала ссылки на r_len/r_apad, которых в latent-ветке нет.
  const latentMode = !photoMode && !!p.sourceLatent && !tesseraOn && p.loop !== true
  // Сетка 17k+5 от фактических кадров исходника (эквивалент 'r_cap'), но
  // на сервере: в latent-ветке mp4 целиком в граф не грузится. Формула та
  // же, что у ComfyMathExpression 'r_cap': max(5, a - ((a - 5) % 17)).
  const srcFrames = Math.max(0, Math.round(p.sourceFrames ?? (photoMode ? PHOTO_FRAMES : 0)))
  const framesGrid = Math.max(5, srcFrames - ((srcFrames - 5) % 17))
  /**
   * (правка 1280) Потеря хвоста в обычном («Целиком») рефайне видео.
   *
   * Сетка модели 17k+5 раньше округлялась ВНИЗ: исходник 25 fps / 2.8 с после
   * `force_rate: 24` даёт 67 кадров, a - ((a-5) % 17) = 56, и на выходе 56/24 =
   * 2.33 с — юзер видел «пропало ~10 кадров». Теперь mp4-ветка округляет ВВЕРХ
   * и добирает недостающие кадры копией последних кадров хвоста (не повтором
   * последнего кадра: заморозка говорит модели «сцена встала» и дёргает
   * последние настоящие кадры), а ПЕРЕД записью результат обрезается обратно до
   * фактического числа кадров исходника. Доборка живёт только внутри графа.
   *
   * Ветка включается лишь там, где длина считается по исходным пикселям:
   * латент (lossless) и тайлы приходят на сетке сами, цикл имеет свой хвост
   * ('r_pad', правка 829), картинка — ровно PHOTO_FRAMES, у куска legacy-пути
   * свои frameCap/skipFrames.
   */
  const padOn = !photoMode && !latentMode && !tesseraOn && !loopOn && !p.chunkJob
    // (правка 1280, перепроверка) Два края, где доборка невозможна:
    //  • верх: `length` у MiniMaxH3ReferenceToVideo/EmptyMiniMaxH3LatentAV
    //    ограничен 3600 (comfy_extras/nodes_minimax_h3.py), а доборка добавляет
    //    до 17 кадров — при исходнике ближе ~149 с conditioning вылез бы за
    //    предел и ComfyUI отклонил бы воркфлоу (link out of range). Ниже
    //    3576 кадров capUp всегда ≤ 3592.
    //  • низ: доборку берём из хвоста, т.е. нужно `a >= pad` кадров; на клипах
    //    короче ~1.7 с ImageFromBatch тихо урезал бы срезку и длина разошлась
    //    бы с conditioning. Для таких коротких исходников остаётся прежнее
    //    округление вниз.
    && srcFrames >= 40 && srcFrames <= 3575

  // (правка 736, 737) Audio Guide (как в Generate-ref): дорожка исходника
  // якорится на кадр 0 conditioning-а — работает ВСЕГДА, без галочки.
  // Источник звука: mp4-ветка — готовый AUDIO 'r_asafe'; latent-ветка —
  // waveform из аудио-половины латента ('r_aorig'; декод нужен и для выхода).
  // Латент ноде нужен только для геометрии/длины — берём затравку сэмплера,
  // чтобы длины A/V-потоков совпали с ним.
  const samplerSeedLatent: [string, number] = tesseraOn
    ? ['t_cat', 0]
    : latentMode
    ? (needsUpscale ? ['r_cat', 0] : ['r_lat', 0])
    : ['r_cat', 0]
  // (правка 829) в цикле гайд ведёт дорожка с хвостом (17k+5), чтобы
  // аудио-поток модели покрывал весь латент; на выход муксим ОРИГИНАЛЬНУЮ
  // дорожку (без хвоста) — она ровно по длине mp4 (17k кадров).
  const guideAudioSrc: [string, number] = latentMode
    ? ['r_aorig', 0]
    : loopOn ? ['r_apad', 0] : padOn ? ['r_apadcat', 0] : ['r_asafe', 0]

  const outputAudioSrc: [string, number] = latentMode
    ? (p.sourceAudioReplaced ? ['r_mp4audio', 0] : ['r_aorig', 0])
    : ['r_asafe', 0]
  // (правка 829) картинка декода: при цикле — Loop Decode (ровно 17k кадров);
  // (правка 1057) в тайловом режиме — IMAGE-выход TesseraRefine (pixel_out).
  const decodedImage: [string, number] = tesseraOn
    ? (['t_ref', 2] as [string, number])
    : loopOn
    ? (['46:60:decr', 0] as [string, number])
    : (['46:25', 0] as [string, number])
  // (правка 829) хвост цепочки моделей для прогона — после Loop ('46:60r');
  // когда цикл не собирается, это Attention Backend (эквивалент прежней wiring).
  const modelTail: [string, number] = loopOn
    ? ['46:60r', 0]
    : p.windowed && !tesseraOn
      ? ['46:70', 0]
      : ['46:37', 0]
  // (правка 1133) Живое превью можно выключить совсем: узла превью нет,
  // гайдеры и Tessera берут modelTail напрямую.
  const previewOn = p.previewEnabled !== false

  // (правка 1045) Превью не должно ломать длинную генерацию: KJ-нода
  // принимает preview_frames только 1..1024. Числовое значение клампим,
  // для linked-значений добавляем MathExpression min(a, 1024).
  const previewFramesSrc: number | [string, number] = loopOn
    ? ['r_len', 1]
    : latentMode
      ? framesGrid
      : ['r_cap', 1]
  // (правка 1132) Превью — 8 кадров/с времени клипа и реальная скорость
  // воспроизведения. Раньше bounded-режим отдавал 8 кадров на 6 fps (ускорение
  // в 5–7 раз), а без bounded — все кадры на 6 fps (slow-motion).
  // (правка 1136) В «Частями» превью видит ОКНО, а не весь клип: длительность
  // для fps берём из геометрии окна, иначе 2-секундное окно играло бы 5 секунд.
  const windowedSeconds = p.windowed === true && !tesseraOn && !loopOn
    ? windowedH3Geometry(p.chunkSeconds).context_length / 24
    : null
  const previewSeconds = windowedSeconds ??
    (typeof previewFramesSrc === 'number' ? Math.max(1, previewFramesSrc / 24) : 5)
  const preview = photoMode
    // (правка 1278) как в «Изображениях»: один статичный кадр вместо 8 —
    // tiny-VAE на 22 кадрах картинки всё равно бессмыслен.
    ? { frames: PHOTO_PREVIEW_FRAMES, fps: 1 }
    : h3PreviewParams(
        typeof p.vramTotalGb === 'number' ? p.vramTotalGb : null,
        previewSeconds,
        final.genW,
        final.genH,
      )
  const previewCap = preview.frames
  const previewFrames: number | [string, number] =
    typeof previewFramesSrc === 'number'
      ? Math.min(previewCap, clampPreviewFrames(previewFramesSrc))
      : ['prev_clamp', 1]
  const needsPreviewClampNode = typeof previewFramesSrc !== 'number'

  // ─── Model optimization chain: UNET → [LowVRAM] → [Bounded] → [ChunkFF] ───
  // (правка 1313) «не дробить ничего» — обвязка модели не ставится целиком
  const noSplit = p.h3Splitting === 'off'
  const lowVram = !noSplit && p.lowVramAttention !== false
  // (правка 1088) Bounded attention — Refine «Целым» без тайловых швов:
  // на 8 ГБ QKV-буфер pass 2 не влезал, теперь режется по токенам.
  const boundedAttn = !noSplit && p.boundedAttention === true
  // (правка 1095) head_chunks и FFN-чанки — бесплатные по качеству рычаги, их
  // поднимаем автоматически по канве. token_chunk авто-только в режиме «Целый»:
  // в «Частями»/Tessera последовательность короче канвы, и крупный кусок просто
  // выключил бы узел (он отдаёт управление, когда S ≤ chunk).
  const chainVramGb = typeof p.vramTotalGb === 'number' ? p.vramTotalGb : null
  const transients = h3TransientGB(final.genW, final.genH, photoFrames ?? framesGrid)
  const headChunks = p.lowVramHeadChunks && p.lowVramHeadChunks > 0
    ? Math.max(1, Math.min(56, Math.round(p.lowVramHeadChunks)))
    : autoHeadChunks(chainVramGb, transients.seq, p.vramFitsFull)
  const wholeGrid = p.windowed !== true
  const tokenChunk = Math.max(512, Math.min(32768, Math.round(p.boundedTokenChunk ?? 0)
    || (wholeGrid ? boundedTokenChunk(chainVramGb, transients.seq, undefined) : 4096)))
  const chunkFF = !noSplit && (p.chunkFeedForward !== false || boundedAttn)
  const ffChunks = autoChunkFFChunks(transients.ffnGb, p.chunkFFChunks, chainVramGb,
    p.vramFitsFull === true ? 1.4 : undefined) // (правка 1312)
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

  return {
    // ═══════════════════════════════════════════════
    //  MODEL LOADING + CHAIN (как вкладка «Генерация»)
    // ═══════════════════════════════════════════════
    '46:30': {
      inputs: {
        unet_name:
          p.diffusionModel || DEFAULT_DIFFUSION_MODEL, // (правка 293)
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

    ...modelNodes,

    // (правка 1162) встроенных лор нет — в цепочке только пользовательские LoRA;
    // порядок задаёт loras.json.
    ...buildCustomLoraNodes(p.customLoras, modelSrc),
    '46:38': {
      inputs: { shift_video: 12, shift_audio: 3, model: getLastLoraOutput(p.customLoras, modelSrc) },
      class_type: 'MiniMaxH3SigmaShift',
      _meta: { title: 'Sigma Shift' },
    },
    // (правка 301) Veda или Sol-Attn
    ...(p.vedaAttention ? {
      '46:44': {
        inputs: {
          model: ['46:38', 0],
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
          model: ['46:38', 0],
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
        model: (p.vedaAttention || p.sparseAttention === true) ? ['46:44', 0] : ['46:38', 0],
      },
      class_type: 'ModelAttentionBackend',
      _meta: { title: 'Attention Backend' },
    },
    // (правка 1040) Встроенные Context Windows ComfyUI для H3: окна
    // режутся на 17-кадровой сетке, аудио и видео синхронизированы,
    // слияние — pyramid + FreeNoise. Это официальный путь для видео
    // длиннее одного окна модели, а не самодельный forward-wrapper.
    ...(p.windowed && !loopOn && !tesseraOn ? {
      '46:70': {
        inputs: {
          model: ['46:37', 0],
          // (правка 1056) размер окна — из выбора «длина части» (сек → сетка 17n+5)
          ...windowedH3Geometry(p.chunkSeconds),
          fuse_method: 'pyramid',
          freenoise: true,
          split_conds_to_windows: false,
        },
        class_type: 'MiniMaxH3ContextWindows',
        _meta: { title: 'MiniMax H3 Context Windows (pyramid, FreeNoise)' },
      },
    } : {}),
    // (правка 829) «Зациклено»: патч кругового латент-паддинга — последним
    // в цепочке, чтобы сэмплер, гайдер и превью получили обёрнутую модель.
    ...(loopOn ? {
      '46:60r': {
        inputs: {
          model: ['46:37', 0],
          pad_clips: loopPad,
          views: loopViews,
        },
        class_type: 'MiniMaxStudioLoop',
        _meta: { title: `Loop: бесшовный цикл (pad ${loopPad}, views ${loopViews})` },
      },
    } : {}),

    // ═══════════════════════════════════════════════
    //  SOURCE → ЗАТРАВКА ЛАТЕНТА (роль Pass 1)
    //  (правка 376) Два пути:
    //   • latentMode — lossless: первозданный AV-латент генерации из
    //     .latent-файла (MiniMaxStudioLoadAVLatent). Полный h264-декод +
    //     Resize + VAEEncode всего клипа пропускаются; аудио-часть затравки
    //     = аудио-латент той же генерации (тоже без потерь). Апскейлер и
    //     дальше по конвейеру — без изменений (маски/швы не в этом режиме).
    //   • обычный путь (латента нет / mp4 изменён / чужое видео) — как было.
    // ═══════════════════════════════════════════════
    ...(latentMode ? {
      'r_lat': {
        inputs: { latent: p.sourceLatent },
        class_type: 'MiniMaxStudioLoadAVLatent',
        _meta: { title: 'AV-латент исходника (lossless)' },
      },
      // Первый кадр mp4 — единственное, что берём из пиксельного пути:
      // conditioning-якорь палитры/идентичности (правка 315). Загрузка
      // ОДНОГО кадра (frame_load_cap: 1); копия исходника в input/ уже
      // сделана роутом. Без апскейлера ('same') затравка = сам 'r_lat'.
      'r_f0src': {
        inputs: {
          video: p.sourceVideo,
          force_rate: 24,
          custom_width: 0,
          custom_height: 0,
          frame_load_cap: 1,
          skip_first_frames: 0,
          select_every_nth: 1,
        },
        class_type: 'VHS_LoadVideo',
        _meta: { title: 'Исходник: первый кадр (якорь conditioning)' },
      },
      // (правка 492) r_lsep нужен и БЕЗ апскейлера (цель 'same'): из
      // аудио-половины латента берётся оригинальный звук для выхода и гайда.
      // (правка 736) …Audio Guide теперь всегда в графе.
      'r_lsep': {
        inputs: { av_latent: ['r_lat', 0] },
        class_type: 'LTXVSeparateAVLatent',
        _meta: { title: 'Separate AV Latent (загруженный)' },
      },
      ...(needsUpscale && {
        // Тот же узел/параметры, что Pass 1→2 вкладки «Генерация» ('46:26').
        'r_up': {
          // (правка 1262) форма узла — из общего конструктора: апскейлер
          // переключается в настройках («Оптимизация»), по умолчанию 3D
          ...latentUpscalerNode({
            backend: p.latentUpscalerBackend,
            sharpness: p.latentUpscalerSharpness,
            latent: ['r_lsep', 0],
            width: final.genW,
            height: final.genH,
            align: 32,
          }),
          _meta: { title: `Latent Upscaler (${latentUpscalerLabel(p.latentUpscalerBackend)}) → ${final.genW}×${final.genH}` },
        },
        'r_cat': {
          inputs: {
            video_latent: ['r_up', 0],
            // аудио-латент генерации из того же .latent-файла
            audio_latent: ['r_lsep', 1],
          },
          class_type: 'LTXVConcatAVLatent',
          _meta: { title: 'AV-латент (апскейл загруженного латента)' },
        },
      }),
      // (правка 492, 737) Оригинальный звук из .latent исходника
      // (первозданный, без aac-потерь mp4) — он же идёт в Audio Guide:
      // на выход ВСЕГДА муксится он, поэтому декод нужен всегда.
      'r_aorig': {
        inputs: { samples: ['r_lsep', 1], vae: ['46:4', 0] },
        class_type: 'VAEDecodeAudio',
        _meta: { title: 'Оригинальный звук (аудио-латент исходника)' },
      },
      // (правка 1428) Звук в mp4 заменён ПОСЛЕ генерации (audio_replaced_from):
      // аудио-половина .latent — старая дорожка. Видео по-прежнему из латента,
      // но на выход (и только на выход) берём актуальный звук из mp4.
      ...(p.sourceAudioReplaced ? {
        'r_mp4audio': {
          inputs: { audio_file: `input/${p.sourceVideo}` },
          class_type: 'VHS_LoadAudio',
          _meta: { title: 'Звук исходника (заменён в mp4)' },
        },
      } : {}),
    } : {
      // force_rate 24: таймбаза модели; исходники H3 и так 24 fps —
      // нормализация для импортных 25/30 fps (паттерн правки 211).
      // (правка 322) VHS force_rate дропает/дублирует кадры СОХРАНЯЯ
      // длительность, а его аудио-выход — оригинальная дорожка целиком:
      // VAEEncodeAudio кодирует звук той же длительности, что и видео →
      // A/V sync сохраняется, trim_to_audio на выходе не нужен.
      // (режим «Частями») skipFrames/frameCap вырезают окно куска.
      // (правка 1415) Фото: кодируем полную заготовку, а длину для
      // сэмплера задаём на входе r_cat по настройке качества изображений.
      ...(photoMode ? {
        'r_imgsrc': {
          inputs: { image: p.sourceImage ?? '' },
          class_type: 'LoadImage',
          _meta: { title: 'Исходник: картинка' },
        },
      } : {}),
      'r_src': photoMode ? {
        inputs: { image: ['r_imgsrc', 0], amount: PHOTO_FRAMES },
        class_type: 'RepeatImageBatch',
        _meta: { title: `Исходник: кадр × ${PHOTO_FRAMES}` },
      } : {
        inputs: {
          video: p.sourceVideo,
          force_rate: 24,
          custom_width: 0,
          custom_height: 0,
          frame_load_cap: p.frameCap ?? 0,
          skip_first_frames: p.skipFrames ?? 0,
          select_every_nth: 1,
        },
        class_type: 'VHS_LoadVideo',
        _meta: { title: `Исходник (24 fps${p.skipFrames ? `, с ${p.skipFrames} кадра` : ''})` },
      },
      'r_cnt': {
        inputs: { image: ['r_src', 0] },
        class_type: 'GetImageSizeAndCount',
        _meta: { title: 'Кадров в исходнике' },
      },
      // Выравнивание ВНИЗ до сетки модели 17k+5 (паттерн кропа AddGuide):
      // только на ней VAEEncode и EmptyMiniMaxH3LatentAV дают одинаковый
      // latent_t — иначе конкат видео+аудио латентов рассогласуется.
      'r_cap': {
        inputs: {
          // (правка 829) Цикл: ролик = ровно 17k кадров (один цикл), сетка
          // 17k+5 получается добавлением 5 кадров хвоста ниже ('r_pad').
          expression: loopOn
            ? 'min(3592, max(17, a - (a % 17)))'
            : padOn
              // ВВЕРХ до ближайшей точки 17k+5, СТРОГО больше a (1..17 кадров
              // доборки): a + (1 + ((4 + a*16) % 17)). Для a=67 → 73, a=73 → 90,
              // a=5 → 22. Модуль через a*16 (≡ -a mod 17), чтобы выражение не
              // давало отрицательных остатков.
              ? 'max(5, a + (1 + ((4 + (a * 16)) % 17)))'
              : // (правка 1280, перепроверка) min(3592, …): у нод с параметром
                // `length` потолок 3600 (comfy_extras/nodes_minimax_h3.py), а
                // округлённый ВНИЗ очень длинный исходник всё равно мог дать
                // 3711 — ComfyUI отклонял задачу (link out of range). 3592 —
                // крупнейшая точка сетки 17k+5 внутри потолка.
                'min(3592, max(5, a - ((a - 5) % 17)))',
          'values.a': ['r_cnt', 3],
        },
        class_type: 'ComfyMathExpression',
        _meta: { title: loopOn ? 'Кадры цикла (17k)' : padOn ? 'Кадры до сетки 17k+5 (вверх)' : 'Кадры до сетки 17k+5' },
      },
      'r_img': {
        inputs: { image: ['r_src', 0], batch_index: 0, length: ['r_cap', 1] },
        class_type: 'ImageFromBatch',
        _meta: { title: 'Кадры по сетке' },
      },
      // (правка 1280) Доборка до сетки: берём ПОСЛЕДНИЕ `pad` кадров исходника
      // (в прямом порядке — движение продолжается, а не замирает) и доклеиваем
      // их к клипу. `r_cap` теперь всегда > числа загруженных кадров, поэтому
      // 'r_img' = все кадры исходника (срезка ImageFromBatch клампит длину),
      // а 'r_imgpad' = ровно r_cap кадров, как ждёт conditioning.
      ...(padOn ? {
        'r_padn': {
          inputs: {
            expression: 'a - b',
            'values.a': ['r_cap', 1],
            'values.b': ['r_cnt', 3],
          },
          class_type: 'ComfyMathExpression',
          _meta: { title: 'Кадров доборкой' },
        },
        'r_pidx': {
          inputs: {
            expression: 'max(0, b - a)',
            'values.a': ['r_padn', 1],
            'values.b': ['r_cnt', 3],
          },
          class_type: 'ComfyMathExpression',
          _meta: { title: 'Откуда брать доборку' },
        },
        'r_padtake': {
          inputs: { image: ['r_src', 0], batch_index: ['r_pidx', 1], length: ['r_padn', 1] },
          class_type: 'ImageFromBatch',
          _meta: { title: 'Хвост для доборки' },
        },
        'r_imgpad': {
          inputs: { image1: ['r_img', 0], image2: ['r_padtake', 0] },
          class_type: 'ImageBatch',
          _meta: { title: 'Кадры + доборка (17k+5)' },
        },
        // Аудио-латент обязан покрыть те же r_cap кадров, иначе геометрия
        // AV-латента разъедется (тот же смысл, что у 'r_apad' для цикла).
        // Содержимое доборки не важно: на выход идёт ОРИГИНАЛЬНАЯ дорожка.
        'r_apdur': {
          inputs: { expression: 'a / 24', 'values.a': ['r_padn', 1] },
          class_type: 'ComfyMathExpression',
          _meta: { title: 'Доборка звука (сек)' },
        },
        'r_aptake': {
          // сокет 0 = FLOAT (у ComfyMathExpression выходы FLOAT/INT/BOOL по
          // порядкам 0/1/2): duration у TrimAudioDuration — FLOAT, поэтому
          // именно 0, а не 1 (INT), как в ссылках на длину кадров.
          inputs: { audio: ['r_asafe', 0], start_index: 0, duration: ['r_apdur', 0] },
          class_type: 'TrimAudioDuration',
          _meta: { title: 'Звук: кусок для доборки' },
        },
        'r_apadcat': {
          inputs: { audio1: ['r_asafe', 0], audio2: ['r_aptake', 0], direction: 'after' },
          class_type: 'AudioConcat',
          _meta: { title: 'Звук + доборка' },
        },
      } : {}),
      // (правка 829) Хвост модели для цикла: последние 5 кадров латента у
      // зацикленного ролика — это первые 5 кадров цикла (обёртка), поэтому
      // дописываем их к клипу. Получается 17k+5 кадров = 5k+2 латента —
      // та же геометрия, что у генерации с циклом.
      ...(loopOn ? {
        'r_head': {
          inputs: { image: ['r_src', 0], batch_index: 0, length: 5 },
          class_type: 'ImageFromBatch',
          _meta: { title: 'Первые 5 кадров (хвост цикла)' },
        },
        'r_pad': {
          inputs: { image1: ['r_img', 0], image2: ['r_head', 0] },
          class_type: 'ImageBatch',
          _meta: { title: 'Цикл + хвост 5 кадров (17k+5)' },
        },
        // Длина латента/превью/conditioning в цикле — 17k+5 (а не 17k).
        'r_len': {
          inputs: { expression: 'a + 5', 'values.a': ['r_cap', 1] },
          class_type: 'ComfyMathExpression',
          _meta: { title: 'Кадры цикла + хвост' },
        },
      } : {}),
      // (правка 1057) В тайловом режиме пиксельную цепочку ресайз→VAEEncode→
      // апскейлер заменяет TesseraEncode: он режет окно на временные сегменты,
      // сам апскейлит до канваса `tess` и стримингом кодирует — полный
      // пиксельный клип в памяти не живёт никогда.
      ...(tesseraOn ? {} : {
      // Ресайз до /32-сетки кодирования (паттерн 'extv_tres' вкладки Extend).
      'r_res': {
        inputs: {
          // (правка 829) цикл — кадры с хвостом (17k+5).
          // (правка 1280) обычная mp4-ветка — кадры с доборкой ('r_imgpad').
          image: loopOn ? ['r_pad', 0] : padOn ? ['r_imgpad', 0] : ['r_img', 0],
          width: encW,
          height: encH,
          upscale_method: 'lanczos',
          keep_proportion: 'stretch',
          pad_color: '0, 0, 0',
          crop_position: 'center',
          divisible_by: 16,
          device: 'cpu',
        },
        class_type: 'ImageResizeKJv2',
        _meta: { title: `Исходник → ${encW}×${encH} (кодирование)` },
      },
      'r_enc': {
        inputs: { pixels: ['r_res', 0], vae: ['46:3', 0] },
        class_type: 'VAEEncode',
        _meta: { title: 'VAE-кодирование исходника' },
      },
      }),
      // (правка 313) Аудио перегенерируется: дорожка исходника защищена
      // MiniMaxH3AudioOrSilent (у беззвучного видео обращение к waveform из
      // VHS_LoadVideo бросает исключение и роняло бы VAEEncodeAudio — раньше
      // VHS_VideoCombine просто пропускал mux, теперь подставляем тишину)
      // → VAEEncodeAudio → в AV-латент ниже.
      // (правка 1278) у картинки дорожки нет. (правка 1288) раньше вход
      // `audio` просто не подключали — это работало ТОЛЬКО с текущим патчем
      // ядра, у которого сигнатура execute(..., audio=None). На машинах, где
      // ComfyUI остался на патче поколения правки 916 (execute(audio, ...) —
      // audio обязателен позиционно), прогон падал в runtime:
      // «MiniMaxH3AudioOrSilent.execute() missing 1 required positional
      // arguments: 'audio'» — валидация-то пропускает (вход optional). Теперь
      // тишина подаётся ЯВНО штатным узлом ядра EmptyAudio. Его схема в 0.33 и
      // 0.44 одинаковая: duration + sample_rate + channels — ВСЕ обязательные
      // (дефолты схемы живут только в UI; через API их надо прислать — иначе
      // HTTP 400 required_input_missing). Отдельный трим не нужен: EmptyAudio
      // умеет дать ровно нужную длину — кадр картинки (22 кадра, правка 916).
      ...(photoMode ? {
        'r_sil': {
          inputs: {
            duration: Number((PHOTO_FRAMES / 24).toFixed(4)),
            sample_rate: 44100,
            channels: 2,
          },
          class_type: 'EmptyAudio',
          _meta: { title: `Тишина — ${PHOTO_FRAMES} кадров` },
        },
      } : {}),
      'r_asafe': {
        // (правка 916) тишина-заглушка должна быть длиной с исходник, а не
        // 5 с: у беззвучного видео аудио-латент иначе не совпадает по
        // времени с видео-латентом (A/V-геометрия AV-латента).
        // (правка 1288) фото-режим: audio ← явная тишина (r_sil), см. выше.
        inputs: {
          audio: photoMode ? ['r_sil', 0] : ['r_src', 2],
          fallback_seconds: photoMode
            ? Number((PHOTO_FRAMES / 24).toFixed(2))
            : Number((Math.max(1, p.sourceFrames ?? 120) / 24).toFixed(2)),
        },
        class_type: 'MiniMaxH3AudioOrSilent',
        _meta: { title: 'Аудио исходника (или тишина)' },
      },
      // (правка 829) Цикл: у видео-латента 17k+5 кадров, значит и звук
      // должен покрывать 17k+5 — дописываем к дорожке её первые 5 кадров
      // (0.208 с). Иначе A/V-потоки модели разъезжаются на 5 кадров к концу.
      ...(loopOn ? {
        'r_ahead': {
          inputs: { audio: ['r_asafe', 0], start_index: 0, duration: 0.2083 },
          class_type: 'TrimAudioDuration',
          _meta: { title: 'Первые 5 кадров звука (хвост цикла)' },
        },
        'r_apad': {
          inputs: { audio1: ['r_asafe', 0], audio2: ['r_ahead', 0], direction: 'after' },
          class_type: 'AudioConcat',
          _meta: { title: 'Звук цикла + хвост' },
        },
      } : {}),
      'r_aenc': {
        // (правка 1280) в mp4-ветке с доборкой аудио латента покрывает r_cap
        // кадров, а не исходные — берём дорожку с доклеенным куском.
        inputs: { audio: loopOn ? ['r_apad', 0] : padOn ? ['r_apadcat', 0] : ['r_asafe', 0], vae: ['46:4', 0] },
        class_type: 'VAEEncodeAudio',
        _meta: { title: 'Аудио → латент' },
      },
      // (правка 313: узлы r_len/r_spl удалены — аудио-латент больше не пустой)
      ...(needsUpscale && !tesseraOn && {
        // Тот же узел/параметры, что Pass 1→2 вкладки «Генерация» ('46:26').
        'r_up': {
          // (правка 1262) форма узла — из общего конструктора: апскейлер
          // переключается в настройках («Оптимизация»), по умолчанию 3D
          ...latentUpscalerNode({
            backend: p.latentUpscalerBackend,
            sharpness: p.latentUpscalerSharpness,
            latent: ['r_enc', 0],
            width: final.genW,
            height: final.genH,
            align: 32,
          }),
          _meta: { title: `Latent Upscaler (${latentUpscalerLabel(p.latentUpscalerBackend)}) → ${final.genW}×${final.genH}` },
        },
      }),
      ...(tesseraOn ? {
        // (правка 1057) Стриминговый энкодер: кадры по сетке 17k+5 ('r_img')
        // сначала пред-ресейл на CPU в точный /16-канвас (иначе Tessera
        // ругается геометрией), затем Encode с upscale_by = 1.0: он режет
        // окно на временные сегменты и кодирует стримингом — полный пиксельный
        // клип в памяти не живёт никогда.
        't_res': {
          inputs: {
            image: ['r_img', 0],
            width: tess!.Wt,
            height: tess!.Ht,
            upscale_method: 'lanczos',
            keep_proportion: 'stretch',
            pad_color: '0, 0, 0',
            crop_position: 'center',
            divisible_by: 32,
            device: 'cpu',
          },
          class_type: 'ImageResizeKJv2',
          _meta: { title: `Исходник → ${tess!.Wt}×${tess!.Ht} (/32-канвас)` },
        },
        't_enc': {
          inputs: {
            images: ['t_res', 0],
            vae: ['46:3', 0],
            // (правка 1175) conditioning может нести узлы ассетов — берём хвост
            // цепочки, а не голый узло cond.
            positive: condTail,
            upscale_by: 1.0,
            upscale_method: 'lanczos',
            segment_frames: 56,
          },
          class_type: 'TesseraEncode',
          _meta: { title: `Streamed Encode → ${tess!.Wt}×${tess!.Ht}` },
        },
        ...(plateUp ? {
          // (правка 1057) Пластинка через 3D-апскейлер: код в сетке источника
          // (дешёвый энкод), обученный MinimaxH3LatentUpscaler3D поднимает
          // латент до канваса — вместо мыльного ланчоза в пикселях.
          's_res': {
            inputs: {
              image: ['r_img', 0],
              width: srcGridW,
              height: srcGridH,
              upscale_method: 'lanczos',
              keep_proportion: 'stretch',
              pad_color: '0, 0, 0',
              crop_position: 'center',
              divisible_by: 32,
              device: 'cpu',
            },
            class_type: 'ImageResizeKJv2',
            _meta: { title: `Исходник → ${srcGridW}×${srcGridH} (код для апскейлера)` },
          },
          's_enc': {
            inputs: { pixels: ['s_res', 0], vae: ['46:3', 0] },
            class_type: 'VAEEncode',
            _meta: { title: 'VAE-кодирование (сетка источника)' },
          },
          's_up': {
            // (правка 1262) форма узла — из общего конструктора: апскейлер
            // переключается в настройках («Оптимизация»), по умолчанию 3D
            ...latentUpscalerNode({
              backend: p.latentUpscalerBackend,
              sharpness: p.latentUpscalerSharpness,
              latent: ['s_enc', 0],
              width: tess!.Wt,
              height: tess!.Ht,
              align: 32,
            }),
            _meta: { title: `Latent Upscaler (${latentUpscalerLabel(p.latentUpscalerBackend)}) → ${tess!.Wt}×${tess!.Ht} (пластинка)` },
          },
        } : {}),
        't_cat': {
          inputs: {
            video_latent: plateUp ? ['s_up', 0] : ['t_enc', 1],
            // (правка 313) реальное аудио исходника, закодированное audio-VAE
            audio_latent: ['r_aenc', 0],
          },
          class_type: 'LTXVConcatAVLatent',
          _meta: { title: 'AV-латент (затравка тайлового прогона)' },
        },
        // (правка 1057) отключаем flat_skip: плоские тайлы НЕ сохраняем с
        // пластинки как есть — всё пересэмплируется (иначе ланчоз-мягкие
        // небо/дым остаются мылом); композит в латенте — один декод вместо
        // покадровых тайловых (быстрее и стабильнее на слабых ГПУ).
        't_args': {
          inputs: {
            // (правка 1058) рефы/гайд/композит — из панели «Параметры тайлов»
            video_ref_crop: tiles.videoRefCrop,
            image_ref_crop: tiles.imageRefCrop,
            guide_noise: 0.0,
            guide_noise_band: 'full',
            guide_noise_t: 'per_frame',
            guide_release: tiles.guideRelease,
            guide_inherit: tiles.guideInherit,
            hero_guide_noise: -1.0,
            motion_adapt: tiles.motionAdapt,
            motion_release_floor: tiles.motionReleaseFloor,
            fine_below_sigma: 0.75,
            tile_select: '',
            tile_limit: 0,
            flat_skip: tiles.flatSkip,
            composite: tiles.composite,
          },
          class_type: 'TesseraArgs',
          _meta: { title: 'Tessera Args (рефы/гайд/композит)' },
        },
      } : {
      ...photoNodes,
      'r_cat': {
        inputs: photoAV ?? {
          video_latent: [needsUpscale ? 'r_up' : 'r_enc', 0],
          // (правка 313) реальное аудио исходника, закодированное audio-VAE
          audio_latent: ['r_aenc', 0],
        },
        class_type: 'LTXVConcatAVLatent',
        _meta: { title: 'AV-латент (затравка сэмплера)' },
      },
      }),
    }),
    // ─── Conditioning: мета-рефы (<Picture 1..k>) + ПЕРВЫЙ КАДР видео
    // ПОСЛЕДНИМ слотом (<Picture k+1>; без мета-рефов — <Picture 1>) —
    // якорь внешнего вида (правка 315). Нода та же, что в режиме 'ref'
    // вкладки «Генерация» ('46:11'): латент-выход не используется, только
    // conditioning. (правка 323) Режим размера референсов — параметр
    // refImageSize ('match' НЕ апскейлит референс — дефолт с правки 1117). ───
    '46:4': {
      inputs: { vae_name: 'minimax_h3_audio_vae_fp32.safetensors' },
      class_type: 'VAELoader',
      _meta: { title: 'VAE (audio)' },
    },
    'r_f0': {
      inputs: {
        // (правка 376) latent-ветка: кадр берём из однокадровой загрузки
        // 'r_f0src' (mp4 целиком не грузится); mp4-ветка — из 'r_img'.
        image: latentMode ? ['r_f0src', 0] : ['r_img', 0],
        batch_index: 0,
        length: 1,
      },
      class_type: 'ImageFromBatch',
      _meta: { title: `Первый кадр → <Picture ${metaRefs.length + 1}>` },
    },
    // (правка 309, слоты — правка 315) LoadImage ноды для рефов из меты:
    // <Picture 1..k> — исходная нумерация оригинальной генерации
    ...Object.fromEntries(
      metaRefs.map((r, i) => [`r_ref_${i}`, {
        inputs: { image: r.path },
        class_type: 'LoadImage',
        _meta: { title: `Reference ${i + 1} (из меты)` },
      }]),
    ),
    '46:11r': {
      inputs: {
        prompt,
        // (правка 1057) в тайловом режиме геометрия conditioning — по канвасу
        // Tessera (он же сетка латента затравки), иначе обычный gen-канвас.
        width: tesseraOn ? tess!.Wt : final.genW,
        height: tesseraOn ? tess!.Ht : final.genH,
        // (правка 376) latent-ветка: длина от сервера (кадры mp4 уже на
        // сетке 17k+5 — совпадает с T загруженного латента); mp4-ветка —
        // из графа ('r_cap'). (правка 829) в цикле — 17k+5 ('r_len').
        length: loopOn ? ['r_len', 1] : latentMode ? framesGrid : ['r_cap', 1],
        ref_image_size: p.refImageSize ?? 'match', // (правка 1117, было 'max')
        clip: ['46:15', 0],
        vae: ['46:3', 0],
        audio_vae: ['46:4', 0],
        // (правка 315) Мета-рефы первыми (ref_image_0..k-1 = <Picture 1..k>),
        // первый кадр — последним (ref_image_k = <Picture k+1>).
        // (правка 587) В латент-цепи якорь первого кадра НЕ включается
        // (тест: убрать влияние на мягкость/резкость refine-результата).
        ...Object.fromEntries(
          metaRefs.map((_, i) => [`ref_images.ref_image_${i}`, [`r_ref_${i}`, 0]]),
        ),
        ...(!latentMode && { [`ref_images.ref_image_${metaRefs.length}`]: ['r_f0', 0] }),
      },
      class_type: 'MiniMaxH3ReferenceToVideo',
      _meta: { title: latentMode
        ? `Conditioning (${metaRefs.length} мета-рефов, без якоря кадра)`
        : `Conditioning (${1 + metaRefs.length} рефов: меты + кадр)` },
    },
    // (правка 1175) узлы ассетов (RefMod) — только когда ассеты выбраны
    ...refModChain.nodes,
    // (правка 736, 737) Audio Guide: тот же MiniMaxH3AddGuide, что в
    // Generate-ref — conditioning якорит дорожку исходника на кадр 0, и
    // модель ведёт губы по реальному звуку. Всегда в графе (кроме legacy
    // chunkJob: у куска нет своего среза аудио — гайд от начала дорожки
    // разъехался бы с кадрами куска); сэмплер берёт хвост цепочки.
    // (правка 1384) у картинки нет звука: r_ag (даже с тишиной) не строим.
    ...(!p.chunkJob && !photoMode && {
      'r_ag': {
        inputs: {
          // (правка 1057) в тайловом тракте conditioning идёт ОТ TesseraEncode:
          // он вшивает гайд пластинки ключевым кадром кадра 0 (заменяет собой
          // видео-AddGuide), поверх него навешиваем аудио-гайд.
          // (правка 1059) В НЕтайловом тракте — ОБЯЗАТЕЛЬНО ССЫЛКА [id, 0], а не
          // голый id: ComfyUI принимал строку '46:11r' как литерал, и
          // MiniMaxH3AddGuide падал на positive[0][1] с «string index out of
          // range» (0.44 читает minimax_keyframes из positive[0][1]).
          positive: tesseraOn ? (['t_enc', 0] as [string, number]) : condTail,
          latent: samplerSeedLatent,
          frame_idx: 0,
          // (правка 829) цикл — подровненная по длине латента дорожка.
          audio: loopOn ? ['r_apad', 0] : guideAudioSrc,
          audio_vae: ['46:4', 0],
        },
        class_type: 'MiniMaxH3AddGuide',
        _meta: { title: 'Audio Guide (дорожка исходника)' },
      },
    }),

    // ═══════════════════════════════════════════════
    //  SAMPLER (RandomNoise, euler, ManualSigmas = Pass 2)
    // ═══════════════════════════════════════════════
    // (правка 1061) Сброс ПЕРЕД тяжёлым сэмплом. Refine почти всегда идёт
    // сразу за генерацией: H3 остаётся VBAR-резидентным с дренажнутым
    // watermark, и первый же re-fault увеличенного латента вешает прогон на
    // 0/.. «Model Initializing» (апстрим comfy-aimdo#117/#118, ComfyUI#16084:
    // свежая последовательность fault'ов проходит всегда). Нода чистит
    // prefetch-очереди/cast-буферы/watermark и выгружает модели, а загрузчик
    // сэмплера поднимает watermark заново через prioritize при загрузке.
    // Латент проходит насквозь без изменений.
    'r_rst_pre': {
      inputs: {
        flow: samplerSeedLatent,
        // (правка 1142) Барьер: сброс выполняется ПОСЛЕ загрузки текстового
        // энкодера (conditioning) и ПЕРЕД первым fault'ом модели. Без него
        // сброс шёл раньше cond, TE загружался уже после и висел в VRAM всё
        // сэмплирование — окна «Частями» упирались в 97% и ползли минутами.
        gate: condConsumer,
        label: 'рефайн, перед сэмплом',
      },
      class_type: 'MiniMaxStudioVRAMReset',
      _meta: { title: 'VRAM Reset (перед Refine-сэмплом)' },
    },
    '46:31': {
      inputs: { noise_seed: seed },
      class_type: 'RandomNoise',
      _meta: { title: 'Случайный шум' },
    },
    '46:18': {
      inputs: { sampler_name: light ? 'res_multistep' : 'euler' },
      class_type: 'KSamplerSelect',
      _meta: { title: `KSampler (${light ? 'res_multistep' : 'euler'})` },
    },
    '46:33': light
      ? {
          inputs: { scheduler: 'simple', steps: 2, denoise: 0.2, model: modelTail },
          class_type: 'BasicScheduler',
          _meta: { title: 'Лёгкий проход: 2 шага, denoise 0.2' },
        }
      : {
          inputs: { sigmas: ladder },
          class_type: 'ManualSigmas',
          _meta: { title: `Pass 2 Sigmas (${ladder.split(',').length - 1} шагов)` },
        },
    ...(previewOn && needsPreviewClampNode ? {
      'prev_clamp': {
        inputs: { expression: `min(a, ${previewCap})`, 'values.a': previewFramesSrc },
        class_type: 'ComfyMathExpression',
        _meta: { title: `Превью: не больше ${previewCap} кадров` },
      },
    } : {}),
    ...(previewOn ? {
    '12': {
      inputs: {
        model: modelTail,
        vae: ['46:3', 0],
        tiny_vae: 'taeh3.safetensors',
        max_resolution: p.lowVram ? 256 : 1024, // (правка 1076) на малой VRAM крошечный декод превью не влезает в 1024 px
        jpeg_quality: 80,
        suppress_default_preview: true,
        // Как на вкладке «Генерация» ('46:19'): превью покрывает всё видео
        // (кадры по сетке 17k+5; (правка 376) в latent-ветке — от сервера;
        // (правка 829) в цикле — 17k+5 ('r_len')), скорость — реальная (1132).
        preview_frames: previewFrames,
        preview_fps: preview.fps,
      },
      class_type: 'ModelPreviewOverrideKJ',
      _meta: { title: 'Model Preview Override' },
    },
    } : {}),
    ...(tesseraOn ? {
      // (правка 1057) Тайловый тракт: negative через ZeroOut, геометрия — из
      // TesseraPlan (его `settings` в 't_ref.plan'), весь прогон внутри
      // TesseraRefine (чанки по времени + тайлы по пространству, pixel_out
      // сразу отдаёт картинку, декод стриминговый внутри ноды).
      't_neg': {
        // (правка 1057) в ядре 0.44 у ConditioningZeroOut вход называется
        // `conditioning` (не `positive`) — валидатор прямо на это указал.
        inputs: { conditioning: ['t_enc', 0] },
        class_type: 'ConditioningZeroOut',
        _meta: { title: 'Negative (cfg=1)' },
      },
      't_plan': {
        inputs: {
          width: ['t_enc', 2],
          height: ['t_enc', 3],
          frames: ['t_enc', 4],
          spatial_tile: tiles.spatialTile,
          tile_width: tiles.tileWidth,
          tile_height: tiles.tileHeight,
          context_border: tiles.contextBorder,
          hero_min: 896,
          hero_fit: 'median',
          temporal_tile: tiles.nodeTemporalTile,
          temporal_size: tiles.nodeTemporalSize,
          temporal_overlap: tiles.temporalOverlap,
          diagram_width: 512,
          ref_tile: -1,
          positive: ['t_enc', 0],
          vae: ['46:3', 0],
        },
        class_type: 'TesseraPlan',
        _meta: { title: 'Tessera Tile Plan' },
      },
      't_ref': {
        inputs: {
          model: previewOn ? ['12', 0] : modelTail,
          // (правка 1058) геометрия — из панели «Параметры тайлов»; при
          // подключённом plan эти же значения всё равно перекрывает план.
          spatial_tile: tiles.spatialTile,
          tile_width: tiles.tileWidth,
          tile_height: tiles.tileHeight,
          temporal_tile: tiles.nodeTemporalTile,
          temporal_size: tiles.nodeTemporalSize,
          temporal_overlap: tiles.temporalOverlap,
          context_border: tiles.contextBorder,
          seam_overlap: tiles.seamOverlap,
          hero_min: 896,
          hero_fit: 'median',
          cfg: 1.0,
          seed,
          seed_mode: 'global',
          pixel_out: true,
          console_progress: 'overall',
          prompt,
          positive: condConsumer,
          negative: ['t_neg', 0],
          // (правка 1061) сброс резидентности перед первым fault'ом Tessera
          latent: ['r_rst_pre', 0],
          vae: ['46:3', 0],
          clip: ['46:15', 0],
          sampler: ['46:18', 0],
          sigmas: ['46:33', 0],
          plan: ['t_plan', 3],
          args: ['t_args', 0],
        },
        class_type: 'TesseraRefine',
        _meta: { title: 'Tessera Refine (тайлы + чанки, стриминг)' },
      },
    } : {
    '46:29': {
      inputs: {
        model: previewOn ? ['12', 0] : modelTail,
        // (правка 736, 737) Audio Guide — conditioning с якорем дорожки
        // исходника (в legacy chunkJob гайда нет — см. блок 'r_ag').
        conditioning: condConsumer,
      },
      class_type: 'BasicGuider',
      _meta: { title: 'Guider' },
    },
    '46:21': {
      inputs: {
        noise: ['46:31', 0],
        guider: ['46:29', 0],
        sampler: ['46:18', 0],
        sigmas: ['46:33', 0],
        // (правка 376) Затравка: latent-ветка без апскейлера ('same') — сам
        // загруженный AV-латент ('r_lat'); с апскейлером — 'r_cat' (апскейл
        // видео-части + родное аудио). mp4-ветка — 'r_cat', как раньше.
        // (правка 1061) через 'r_rst_pre': сброс резидентности перед первым
        // fault'ом — иначе Refine после генерации виснет на 0%.
        latent_image: ['r_rst_pre', 0],
      },
      class_type: 'SamplerCustomAdvanced',
      _meta: { title: 'Refine Sampler (Pass 2)' },
    },

    // (правка 1055) Сброс после рефайн-сэмплера: DiT/TE больше не нужны,
    // освободить всплеск VAE-декода и NVENC; все потребители латента идут
    // через сброс, чтобы флаш гарантированно был раньше декода
    // (comfy-aimdo #117/#118/#133).
    'r_rst': {
      inputs: { flow: ['46:21', 0], label: 'рефайн, перед декодом' },
      class_type: 'MiniMaxStudioVRAMReset',
      _meta: { title: 'VRAM Reset (Refine → Decode)' },
    },
    }),

    // (правка 471) Сохраняем AV-латент результата — повторный рефайн и
    // тайловый апскейл этого видео стартует с первозданного латента
    // (lossless), как у обычной генерации ('46:49'). Финализация меты
    // подхватит .latent из outputs и запишет latent_file в сайдкар.
    // В legacy chunkJob (покусочные refinepart) латент — лишь окно,
    // не сохраняем.
    // (правка 829) При цикле латент прогона — лишь половина гребня,
    // lossless-повтор по нему невозможен, не сохраняем.
    // (правка 1278) У картинки продолжения нет: её латент (22 кадра) ни для
    // повторного refine, ни для апскейла не нужен — галерея живёт на PNG.
    ...(!p.chunkJob && !loopOn && !photoMode && {
      'r_savelat': {
        inputs: {
          // (правка 1057) в тайловом режиме латент результата — выход TesseraRefine
          samples: tesseraOn ? (['t_ref', 0] as [string, number]) : (['r_rst', 0] as [string, number]),
          filename_prefix: `${sub}latents/Minimax_Studio_refine`,
          vae_name: 'minimax_h3_video_vae_int8_convrot.safetensors',
        },
        class_type: 'MiniMaxStudioSaveAVLatent',
        _meta: { title: 'Save AV Latent (для lossless-рефайна)' },
      },
    }),

    // ═══════════════════════════════════════════════
    //  DECODE (только видео) + ТОЧНЫЙ КРОП
    // ═══════════════════════════════════════════════
    // (правка 829) Цикл: один узел вместо Separate + VAEDecode. VAE получает
    // латент с обёрнутым контекстом с двух сторон и отдаёт ровно 17k кадров
    // (хвостовые 5 кадров в mp4 не попадают).
    ...(loopOn ? {
      '46:60:decr': {
        inputs: {
          samples: ['r_rst', 0],
          vae: ['46:3', 0],
          audio_vae: ['46:4', 0],
          pad_clips: loopPad,
        },
        class_type: 'MiniMaxStudioLoopDecode',
        _meta: { title: `Loop Decode (pad ${loopPad})` },
      },
    // (правка 1057) в тайловом режиме отдельного декода нет: картинку отдаёт
    // сам TesseraRefine (pixel_out), латент — тоже он же (выход 0).
    } : tesseraOn ? {} : {
      '46:35': {
        inputs: { av_latent: ['r_rst', 0] },
        class_type: 'LTXVSeparateAVLatent',
        _meta: { title: 'Separate AV Latent' },
      },
      '46:25': {
        inputs: { samples: ['46:35', 0], vae: ['46:3', 0] },
        class_type: 'VAEDecode',
        _meta: { title: 'Decode Video' },
      },
    }),
    // (правка 313) Декод аудио-латента сэмплера — как '46:14' во 2-м
    // проходе генерации (minimax-h3-template.ts).
    // (правка 737) На выход ВСЕГДА муксится оригинальная дорожка, поэтому
    // декод перегенерированного аудио больше не нужен — узел убран.
    ...(cropNode && {
      '46:48': {
        inputs: {
          // (правка 829) при цикле — картинка с LoopDecode.
          // (правка 1057) в тайловом режиме — картинка с TesseraRefine.
          image: decodedImage,
          width: final.outW,
          height: final.outH,
          // (правка 1057) координаты кропа — от канваса Tessera (/16-растр)
          x: tesseraOn ? tess!.cropX : final.cropX,
          y: tesseraOn ? tess!.cropY : final.cropY,
        },
        class_type: 'ImageCrop',
        _meta: { title: `Точный кроп → ${final.outW}×${final.outH}` },
      },
    }),

    // (правка 1280) Обрезка доборки: модель прогнала `r_cap` кадров, а отдать
    // надо ровно столько, сколько было в исходнике. 'r_cnt' (3-й выход
    // GetImageSizeAndCount) — фактическое число загруженных кадров, поэтому
    // длина выхода совпадает с исходником даже если проба разошлась на кадр.
    ...(padOn ? {
      'r_outtrim': {
        inputs: { image: cropNode ? ['46:48', 0] : decodedImage, batch_index: 0, length: ['r_cnt', 3] },
        class_type: 'ImageFromBatch',
        _meta: { title: 'Обрезка доборки → кадры исходника' },
      },
    } : {}),

    // ═══════════════════════════════════════════════
    //  OUTPUT: видео + звук. (правка 737) Звук — ВСЕГДА оригинальная
    //  дорожка исходника: mp4-путь 'r_asafe' (VHS_LoadVideo грузит исходник
    //  целиком, frame_load_cap=0 — дорожка не режется; у беззвучного —
    //  тишина), latent-путь — декод родного аудио-латента ('r_aorig').
    //  В legacy-пути chunkJob звук и так кладёт сшивка из оригинала.
    //  (правка 1278) Фото-Refine: вместо mp4 — PNG одного кадра. Кадр берём
    //  после точного кропа (тот же путь, что у видео), звук в PNG не пишется.
    // ═══════════════════════════════════════════════
    ...(photoMode ? {
      '45:pick': {
        inputs: {
          image: cropNode ? ['46:48', 0] : decodedImage,
          batch_index: PHOTO_FRAME_INDEX,
          length: 1,
        },
        class_type: 'ImageFromBatch',
        _meta: { title: PHOTO_FRAME_INDEX < 0 ? 'Последний кадр' : 'Первый кадр' },
      },
      '45': {
        inputs: {
          images: ['45:pick', 0],
          filename_prefix: `${sub}Minimax_Studio_refine`,
        },
        class_type: 'SaveImage',
        _meta: { title: 'Save Image (refine)' },
      },
    } : {
    '45': {
      inputs: {
        frame_rate: 24,
        loop_count: 0,
        filename_prefix: `${sub}${p.chunkJob ? 'Minimax_Studio_refinepart' : 'Minimax_Studio_refine'}`,
        // (правка 386) формат/качество — из [video] настроек студии
        ...vhsEnc,
        save_metadata: false,
        pingpong: false,
        save_output: true,
        // (правка 829) при цикле — картинка с LoopDecode, аудио — r_apad.
        // (правка 1280) в mp4-ветке с доборкой — картинка после 'r_outtrim':
        // длина ровно как у исходника, звук — оригинальная дорожка той же длины.
        images: padOn ? ['r_outtrim', 0] : (cropNode ? ['46:48', 0] : decodedImage),
        ...(p.chunkJob ? {} : { audio: outputAudioSrc }),
      },
      class_type: 'VHS_VideoCombine',
      _meta: { title: p.chunkJob ? 'Video Combine (кусок)' : 'Video Combine (refine)' },
    },
    }),
  }
}

/* ═══════════════════════════════════════════════════════════
 *  Режим «Частями» v2 (правка 253) — латент-маскирующая цепочка.
 *
 *  Один воркфлоу на всё видео (как продление правки 252): кусок 0 —
 *  обычный v2v-рефайн окна [0, T); кусок k>0 = [preserved-хвост выхода
 *  сэмплера k−1 (O кадров, маска 0)] ⊕ [кодированное окно исходника
 *  без первых O кадров (маска 1)]. Стык живёт ВНУТРИ одного латента —
 *  пиксельной склейки между кусками нет, файлы кусков соединяются
 *  жёсткой конкатенацией; звук — из целого оригинала (сшивка).
 *
 *  Геометрия: O = 39 (сетка 17k+5, 12 токенов) — полный preserved-контекст
 *  головы. (правка 1028) Перехлёст больше не перерисовывается вторым окном:
 *  preserved-голова целиком берётся из уже перегенерированного прошлого
 *  куска, новый рендер начинается после неё. Окно T = сетка около
 *  chunkSeconds×24; новое содержимое куска = T − 39 кадров (у куска 0 — T).
 *  Токены: tok(F) = ((F−5)/17)·5+2; аудио-шаги = round(F·5/3).
 *
 *  (правка 314) Латентная склейка + сегментный декод — ОДИН файл на выходе.
 *  Раньше каждое окно декодировалось в свой refinepart_<k> (h264), а клиент
 *  склеивал их ffmpeg'ом с ПОВТОРНЫМ кодированием — двойной lossy-проход.
 *  Теперь: выходы сэмплеров css_k склеиваются LatentConcat'ом по времени,
 *  полный латент режется на сегменты по SEG_DECODE_TOK токенов (экономия
 *  VRAM), каждый декодируется своим VAEDecode, кадры склеиваются
 *  ImageBatchMulti, и ОДИН VHS_VideoCombine кодирует h264 один раз.
 *  (правка 1028) В обычной геометрии дублей и пиксельного кроссфейда нет:
 *  новый рендер начинается ровно после полного preserved-перехлёста.
 *  Кроссфейд остаётся только для нештатных окон с фактическим перехлёстом
 *  больше 39 кадров. Чистая цепочка без дублей остаётся для сохранения
 *  AV-латента. Аудио: склейка аудио-латентов → один VAEDecodeAudio → звук
 *  в тот же combine; в финал всегда идёт ОРИГИНАЛЬНАЯ дорожка исходника
 *  (см. ниже).
 *  ffmpeg-стейдж (/api/comfy/refine/stitch) новым воркфлоу не вызывается.
 */
export interface ChunkedRefineParams {
  sourceVideo: string
  /** (правка 1262) бэкенд латентного апскейлера ('2d' default по правке 1263 |
   *  '3d') и резкость 2D 1–6 — из настроек программы. */
  latentUpscalerBackend?: LatentUpscalerBackend
  latentUpscalerSharpness?: number
  /** (правка 1076) см. RefineParams.lowVram — превью в 256 px вместо 1024. */
  lowVram?: boolean
  /** (правка 382) Путь к сохранённому AV-латенту исходника (относительно
   *  output/, поле latent_file меты; роут валидировал и передал
   *  sourceWidth/sourceHeight = канву ЛАТЕНТА). Окна режутся ТОКЕНАМИ из
   *  загруженного латента (LatentCut) вместо пиксельных срезов + VAEEncode:
   *  без h264-декода и повторного кодирования. Аудио окна — срезы
   *  аудио-латента генерации (dim 'x'). mp4 грузится одним кадром
   *  (якорь conditioning). Токен-границы латента считаются ТОЧНО по
   *  позиционному паттерну VAE (правка 468); off-grid skip (back-ветка
   *  плана) округляется вниз на ≤17 кадров — срезы аудио и стыковочная
   *  арифметика считаются от тех же эффективных границ. */
  sourceLatent?: string
  /** (правка 1428) см. RefineParams.sourceAudioReplaced. */
  sourceAudioReplaced?: boolean
  sourceWidth: number
  sourceHeight: number
  /** Всего кадров исходника (ffprobe, 24 fps) — план окон; в latent-ветке
   *  (правка 382) ещё и число токенов полного латента. */
  sourceFrames: number
  targetShortSide: 'same' | 'x2' | number
  /** Желаемая длина окна куска в секундах (3 | 5 | 8, default 5). */
  chunkSeconds?: number
  /** Caption — подаётся ТОЛЬКО окну 0 (первый промпт цепочки, описывает
   *  начало видео); окна 1+ получают лишь якорные подписи референсов,
   *  без сюжетного текста — чтобы описания поздних сцен не путали модель.
   *  Теги <Picture N> из меты сохраняются
   *  sanitizeDraftPrompt (правка 310) и валидны благодаря правке 315:
   *  <Picture 1..k> = рефы из меты (исходный порядок), <Picture k+1> =
   *  первый кадр видео. */
  prompt?: string
  seed?: number
  steps?: number
  /** σ_start лестницы (0.1–0.95): «сколько шума убирать». undefined = эталон. */
  sigmaStart?: number
  diffusionModel?: string
  outputSubfolder?: string
  lowVramAttention?: boolean
  /** (правка 1088) Bounded attention — см. RefineParams. */
  boundedAttention?: boolean
  chunkFeedForward?: boolean
  /** (правка 968) тюнинг Chunk FF — из настроек. */
  chunkFFChunks?: number
  chunkFFThreshold?: number
  /** (правка 1095) head_chunks LowVRAM Attention и token_chunk bounded attention
   *  (0 = 4096 в «Частях»: последовательность окна короче канвы). */
  lowVramHeadChunks?: number
  boundedTokenChunk?: number
  /** (правка 1312) задача влезает без поблочного attention — см. RefineParams. */
  vramFitsFull?: boolean
  /** (правка 1313) 'off' — не дробить ничего. */
  h3Splitting?: 'auto' | 'off'
  /** (правка 1095) VRAM карты (для авторазмера token_chunk в «Целом»). */
  vramTotalGb?: number | null
  /** (правка 1133) Живое превью шагов (false — узла превью в графе нет). */
  previewEnabled?: boolean
  sparseAttention?: boolean
  // (правка 466) Sol-Attn: настройки ноды (см. MiniMaxH3Params)
  sparseTau?: number
  sparseStartPercent?: number
  sparseEndPercent?: number
  sparseMinTokens?: number
  sparseExtraTokens?: number
  vedaAttention?: boolean // (правка 301)
  // (правка 399) Veda: настройки ноды (см. MiniMaxH3Params)
  vedaGeneratedSparsity?: string
  vedaReferenceSparsity?: string
  vedaFullAttentionLayers?: string
  vedaFullAttentionSteps?: string
  vedaVerbose?: boolean
  /** (правка 305, тип — правка 311) Картинки-референсы из меты исходника
   *  (ComfyUI input/ filenames + роль imageIntent, может быть '').
   *  (правка 315) Подаются как <Picture 1..k> (исходный порядок оригинальной
   *  генерации) на всех окнах, первый кадр — <Picture k+1>. */
  refImages?: Array<{ path: string; role: string }>
  /** (правка 323) Режим размера референсов (ref_image_size), как в
   *  RefineParams: 'match' (дешевле) | 'max' (точнее). Дефолт 'max'. */
  refImageSize?: 'match' | 'max'
  /** (правка 386) Формат/качество видео-выхода ([video] config.ini). */
  videoFormat?: VideoFormatSettings
  /** (правка 483) LoRA из настроек — цепочкой customLoras, как в buildRefineWorkflow. */
  customLoras?: Array<{ name: string; strength: number }>
  /** (правка 483) Суффикс промпта (триггеры LoRA) — дописывается в промпт
   *  КАЖДОГО окна цепочки (и сюжетный окна 0, и якорные окон 1+), иначе
   *  поздние окна рефинились бы без стиля LoRA. В мету не попадает. */
  promptSuffix?: string
}

/** Перекрытие цепочки (сетка 17k+5): preserved-голова куска k>0. */
export const CHAIN_OVERLAP = 39

/**
 * (правка 255) Сэмплер-узлы по стадиям для прогресс-трекера:
 * «Частями» → cs_0…cs_{n−1} по окнам плана (те же planChunkWindows-
 * параметры, что у билдера; окно всегда одноимённое, даже если оно одно).
 */
export function refineChunkStages(sourceFrames: number, chunkSeconds?: number): string[][] {
  const windows = planChunkWindows(sourceFrames, chunkSeconds ?? 5)
  return windows.map((_, k) => [`cs_${k}`])
}

const alignDownG = (n: number) => (n < 5 ? Math.max(1, n) : 5 + 17 * Math.floor((n - 5) / 17))
/**
 * (правка 1284) То же округление, но ВВЕРХ до сетки 17k+5. Модуль `a*16`
 * (≡ −a mod 17) даёт целое без отрицательных остатков. Нужно потому, что
 * «Частями» раньше округляло ПОСЛЕДНЕЕ окно ВНИЗ и теряло хвост: 67 кадров →
 * окно 56, 300 кадров → покрыто 294.
 */
const alignUpG = (n: number) => (n <= 5 ? Math.max(1, n) : 5 + 17 * Math.ceil((n - 5) / 17))
/**
 * (правка 1284) Потолок длины одного окна: у узлов H3 `length` ≤ 3600,
 * ближайшая точка сетки 17k+5 внутри — 3592.
 */
const MAX_CHUNK_LEN = 3592
const tokOf = (frames: number) => Math.round(((frames - 5) / 17) * 5 + 2)

/**
 * План окон «частями». (правка 1195) Длина окна и нахлёст берутся из той же
 * `windowedH3Geometry`, что и узел MiniMaxH3ContextWindows в режимах «Целый
 * (окна)» и «Частями», — раньше план жил своими числами (`snapUpGrid` +
 * CHAIN_OVERLAP = 39) и для 2–4 с разминулся с фактическими окнами: прогресс
 * обещал 3 стадии там, где модель крутит 5 окон, и наоборот.
 */
export function planChunkWindows(
  totalFrames: number,
  chunkSeconds: number,
  alignUp = false,
): Array<{ skip: number; cap: number; overlap: number; want: number; pad: number }> {
  const geo = windowedH3Geometry(chunkSeconds)
  const T = geo.context_length
  const ov = geo.context_overlap
  /**
   * (правка 1285) Округление последнего окна — ПО ВЕТКЕ билдера, параметр
   * `alignUp` (его передаёт buildChunkedRefineWorkflow как !tokenGeom).
   *
   * Пиксельная ветка (mp4 без апскейла и без .latent) — ВВЕРХ, как задумано
   * в 1284: окно = пиксельный срез, хвост добирается повторными кадрами
   * (cwpad/cwbd), conditioning и латент окна равны `cap` и стоят на сетке.
   *
   * Токен-ветка (lossless из .latent и mp4 С апскейлом — почти любой рефайн
   * своей генерации) — ВНИЗ, как в 7.4.2. Там длина окна считается токенами
   * полного латента: `tTok = min(tokOf(cap), totalTok − sTok)`. При округлении
   * вверх `cap` оказывался больше остатка латента, срабатывал кламп, и
   * `effCap = framesForTok(tTok)` уезжал с сетки 17k+5 (68, 81, 98, 115 вместо
   * 73/90/107/124). Узел conditioning (MiniMaxH3ReferenceToVideo.length)
   * несеточную длину молча округляет ВВЕРХ (align_frame_count), а латент окна
   * остаётся короче — conditioning и латент расходятся, прогон падает.
   * Симптом у пользователей: «с последним обновлением сломался рефайн,
   * не запускается» (регресс правки 1284 в 7.4.3).
   *
   * Потерю хвоста (до 16 кадров последнего окна) в токен-ветке правка 1284
   * не лечила корректно: для этого нужно добирать латент и согласовывать
   * аудио — отдельная работа с проверкой на живом ComfyUI. Обрезки
   * (`couttrim`, `cfvt`, `cfat`) оставлены: при этой геометрии они no-op,
   * но страхуют длину на будущее.
   */
  const align = alignUp ? alignUpG : alignDownG
  const mk = (skip: number, cap: number, overlap: number) => {
    const want = Math.max(1, Math.min(cap, totalFrames - skip))
    return { skip, cap, overlap, want, pad: Math.max(0, cap - want) }
  }
  if (totalFrames <= T + ov) return [mk(0, Math.min(MAX_CHUNK_LEN, align(totalFrames)), 0)]
  const windows: Array<{ skip: number; cap: number; overlap: number; want: number; pad: number }> = []
  let s = 0
  while (true) {
    const remaining = totalFrames - s
    if (remaining <= T + ov) {
      const cap = Math.min(MAX_CHUNK_LEN, align(remaining))
      if (alignDownG(remaining) < 22) {
        const back = Math.max(0, totalFrames - T)
        windows.push(mk(back, Math.min(T, align(totalFrames - back)), ov))
      } else {
        windows.push(mk(s, cap, Math.min(ov, cap)))
      }
      break
    }
    windows.push(mk(s, T, ov))
    s += T - ov
  }
  return windows
}

export function buildChunkedRefineWorkflow(p: ChunkedRefineParams): Record<string, unknown> {
  const seed = resolveSeed(p.seed) // (правка 1385)
  const vhsEnc = vhsEncodeInputs(p.videoFormat) // (правка 386)
  // (правка 272) SIGMA_LADDERS (σ_start 0.9035) — как в D-версии (рабочая).
  // Latent-цепочка + хвост предыдущего рендера обеспечивает непрерывность;
  // высокий σ даёт модели свободу для детализации.
  const light = p.steps === 2
  const ladder = refineSigmaLadder(p.steps ?? 3, p.sigmaStart)
  const basePrompt = (p.prompt ?? '').trim() || DEFAULT_REFINE_PROMPT
  // (правка 315, заменяет раскладку правки 305) Якорь идентичности на ВСЕХ
  // окнах: слоты сохраняют нумерацию оригинальной генерации — мета-рефы
  // ПЕРВЫМИ (ref_image_0..k-1 → <Picture 1..k>, порядок массива = порядок
  // references оригинальной генерации, см. комментарий в buildRefineWorkflow),
  // ПЕРВЫЙ КАДР видео — последним (<Picture k+1>; без мета-рефов —
  // <Picture 1>). Conditioning каждого окна строит MiniMaxH3ReferenceToVideo
  // (та же нода, что режим 'ref' вкладки «Генерация» и refine «Целиком»).
  // Без якоря модель при σ_start 0.9035 вспоминала персонажа только по тексту
  // и «переигрывала» его от куска к куску. Теги <Picture N> из промпта меты
  // сохранены sanitizeDraftPrompt (правка 310) и указывают на те же
  // изображения, что в оригинале; подписи слотов добавляем здесь (правка 316).
  const metaRefs = (p.refImages ?? []).slice(0, 8) // max 8 внешних + 1 первый кадр = 9 всего
  const captions =
    (metaRefs.length > 0
      ? metaRefs.map((r, i) => metaRefCaption(i + 1, r.role)).join(' ') + '\n\n'
      : '') + firstFrameCaption(metaRefs.length + 1)
  // (правка 483) Триггерные слова пользовательских LoRA — суффикс промптов окон
  const pSuffix = p.promptSuffix?.trim() ? ` ${p.promptSuffix!.trim()}` : ''
  const promptFirst = basePrompt + `\n\n` + captions + pSuffix
  // Сюжетный промпт — только окну 0 (оно покрывает начало видео, которое
  // первый промпт цепочки и описывает). Окна 1+ получают ТОЛЬКО якорные
  // подписи референсов: промпт цепочки описывает сцены, которых в этих
  // окнах нет, и путал модель несоответствиями. Латент-затравка + якорь
  // первого кадра удерживают контент без текстового гида.
  // (правка 483) Триггеры LoRA (pSuffix) — на ВСЕХ окнах, иначе окна 1+
  // рефинились бы без стиля активной LoRA.
  // (правка 923) Для ОДНОПЛАНОВого текста это правило вредит: замеры
  // refine_00005 (3 с, 5 окон) показали, что отличие результата от
  // исходника шагообразно растёт ровно на швах окон (кадр 107: 5.77 → 6.38
  // MAE; у соседних кадров шаги 0.2), а сразу после шва картинка «дышит»
  // (межкадровая разница 2.96 там, где у исходника 0.87) — окно без
  // текстового гида даёт другой рисунок деталей, чем окно 0. Поэтому
  // промпт теперь уходит ВСЕМ окнам, если текст описывает один план.
  // Многосценные промпты («[Shot 1] … [Shot 2] …», блоки «—») прежние:
  // там описание чужих планов окно путает.
  // (правка 1026) Считать многосценным только текст с РАЗНЫМИ номерами
  // шотов. Раньше считались все вхождения: один и тот же план, продублированный
  // в промпте (частый случай после «Улучшить» — два одинаковых [Shot 1]), давал
  // multiScene=true, и окна 1+ оставались вообще без сюжетного промпта — только
  // с подписями референсов. На стыках это выглядело как деформация сцены.
  const shotIds = [...basePrompt.matchAll(/\[\s*(?:shot|scene|сцена|кадр)\s*(\d+)/gi)]
    .map((m) => Number.parseInt(m[1], 10))
    .filter((n) => Number.isFinite(n))
  const multiScenePrompt = new Set(shotIds).size >= 2
  const promptRest = multiScenePrompt ? captions + pSuffix : promptFirst
  const sub = p.outputSubfolder ? `${p.outputSubfolder}/` : ''

  const final = refineDimensions(p.sourceWidth, p.sourceHeight, p.targetShortSide)
  const needsCrop = final.genW !== final.outW || final.genH !== final.outH
  const ceil32 = (n: number) => Math.max(32, Math.ceil(n / 32) * 32)
  // Апскейлер только увеличивает (scale >= 1.0): при цели меньше исходника
  // кодируем окна сразу в сетке цели, апскейлер не подключается.
  const downscale = final.genW < ceil32(p.sourceWidth) || final.genH < ceil32(p.sourceHeight)
  const encW = downscale ? final.genW : ceil32(p.sourceWidth)
  const encH = downscale ? final.genH : ceil32(p.sourceHeight)
  const needsUpscale = final.genW !== encW || final.genH !== encH
  const lw = Math.max(1, Math.round(final.genW / 16))
  const lh = Math.max(1, Math.round(final.genH / 16))

  // ─── (правка 382) Lossless-ветка: окна из сохранённого латента ───
  // (правка 1285) эти развилки объявлены ДО плана окон: округление «Частями»
  // зависит от ветки (токен — вниз, пиксель — вверх).
  const latentMode = !!p.sourceLatent
  /**
   * (правка 1108) mp4-путь С апскейлом: кодируем и апскейлим ИСТОЧНИК ЦЕЛИКОМ
   * один раз (та же схема, что lossless-ветка), а окна режем токенами.
   *
   * Раньше апскейлер шёл на КАЖДОЕ окно отдельно: временной 3D-апскейлер
   * получал разный контекст на границах, соседние окна выходили с чуть разным
   * масштабом/геометрией — на стыке это читалось как деформация сцены (та же
   * болезнь, которую правка 1031 вылечила в lossless-ветке). Плюс у ноды
   * force_unload: true — это была ещё и N-кратная загрузка модели апскейлера.
   * Память не растёт: VAE-энкод и 3D-апскейлер H3 сами режут время на чанки
   * (encode_temporal / enable_temporal_chunking), а кадры исходника и так
   * лежат в памяти одним батчем.
   */
  const wholeSeed = !latentMode && needsUpscale
  /** Окна режем токенами (точные границы сетки) и в mp4-пути с апскейлом. */
  const tokenGeom = latentMode || wholeSeed

  /**
   * (правка 1285) Округление вверх — ТОЛЬКО пиксельной ветке (!tokenGeom).
   * В токен-ветке оно уводит effCap с сетки 17k+5 (кламп по токенам), и
   * conditioning расходится с латентом окна — прогон падает (регресс 1284,
   * жалоба «с последним обновлением сломался рефайн»). См. planChunkWindows.
   */
  const windows = planChunkWindows(p.sourceFrames, p.chunkSeconds ?? 5, !tokenGeom)
  /**
   * (правка 263) Длина сохранённой ГОЛОВЫ окна в токенах.
   *
   * До 263: oTok = tokOf(CHAIN_OVERLAP) = 12 токенов — фиксированное число,
   * а срез декодированного выхода делался по CHAIN_OVERLAP = 39 КАДРОВ.
   * Эти величины не связаны: 12 токенов ≈ 39 кадров (по framesFromTok), но
   * т.к. sTok = tokOf(40) = 12 и tTok − sTok = 24−12 = 12, новый контент
   * = 12 токенов = 39 кадров, а не ожидаемые 40. При T=124: sTok = 26,
   * новый = 37−26 = 11 токенов = 36 кадров, а не 85.
   *
   * Теперь: oTok = tokOf(CHAIN_OVERLAP) (голова = CHAIN_OVERLAP кадров),
   * новый контент = tTok − oTok токенов (весь остальной window), срез декода
   * = framesFromTok(oTok) кадров. Кодированное окно НЕ режется — маска
   * чёрная на голове, белая на новом. Сэмплер рефинит всё окно, голова
   * остаётся как есть (контекст), новый контент — рефинится.
   * Никаких дублей на стыке.
   */
  // (правка 1195) голова = фактический нахлёст плана окон, а не фиксированные
  // 39 кадров: с новой геометрией нахлёст 39…73, и при 56–73 часть перехлёста
  // не сохранялась — следующее окно перерисовывало её заново (дубли на стыке).
  const chainOverlap = windows.length > 1
    ? Math.max(CHAIN_OVERLAP, ...windows.map((w) => w.overlap))
    : CHAIN_OVERLAP
  const oTok = Math.max(1, tokOf(chainOverlap))

  /**
   * (правка 314) Позиционный паттерн кадров H3 video-VAE:
   * FRAME_PER_TOKEN = (1, 4, 4, 4, 4) (comfy.ldm.minimax.model, см.
   * MMH3_Split_Upscale в Comfyui_Minimax_h3_latent_Upscaler): токен k
   * покрывает FPT[k%5] кадров, 5 токенов = 17 кадров. Все границы срезов/
   * сегментов ниже кратны 5 токенам от начала латента → кадры сегментов
   * суммируются ТОЧНО (без дрейфа длительности).
   */
  const FPT = [1, 4, 4, 4, 4]
  const framesForTok = (t: number) => {
    let s = 0
    for (let i = 0; i < t; i++) s += FPT[i % 5]
    return s
  }
  /** (правка 468) Наименьшее число токенов, покрывающее f кадров. */
  const tokCover = (f: number) => {
    let t = 0
    while (framesForTok(t) < f) t++
    return t
  }
  /** Наибольшее число токенов головы, покрывающее НЕ БОЛЕЕ f кадров
   *  (консервативно: лучше ≤3 дублирующих кадра preserved-головы — это
   *  бит-в-бит контент хвоста предыдущего рендера, — чем дыра в новых). */
  const tokHeadAtMost = (f: number) => {
    let t = 0
    while (framesForTok(t + 1) <= f) t++
    return Math.max(1, t)
  }
  /** (правка 314) Размер сегмента декода, токенов (кратно 5):
   *  внутренний temporal-VAE H3 всё равно работает блоками по 5 токенов,
   *  поэтому границы сегментов выровнены по этой сетке. */
  const SEG_DECODE_TOK = 25
  /**
   * (правка 1028) Перехлёст больше НЕ перерисовывается вторым окном.
   *
   * Почему: preserved-голова теперь корректно берёт начало перехлёста, но
   * оставшиеся 17 кадров всё равно генерировались новым окном без доступа
   * к уже перегенерированному хвосту предыдущего. Два независимых рендера
   * одного и того же участка неизбежно расходятся по геометрии, а alpha-
   * blend лишь маскирует это. Поэтому сохраняем ВЕСЬ перехлёст из прошлого
   * рендера и генерируем только новый контент после него. Стык становится
   * границей «preserved → новое», но она опирается на полный 39-кадровый
   * контекст, а не на смесь двух разных рендеров.
   *
   * Если понадобится вернуть перерисовку — здесь задаётся число токенов,
   * которые второе окно генерирует заново (было 5 = 17 кадров).
   */
  const SEAM_RERENDER_TOK = 0
  const SEAM_BLEND_TOK = SEAM_RERENDER_TOK
  const headTok = Math.max(1, oTok - SEAM_BLEND_TOK) // 12 ток. = 39 кадров
  const headFrames = framesForTok(headTok) // 39
  /** Аудио-эквивалент сохранённой головы (5/3 шага на кадр). */
  const aHead = Math.round((headFrames * 5) / 3) // 65

  // (правка 1285) latentMode / wholeSeed / tokenGeom объявлены выше — до плана окон.
  // (правка 468) Токены полного латента — точно по FPT: tokOf — линейная
  // аппроксимация, на несеточных длинах ошибается на ±1 токен.
  const totalTok = Math.max(1, tokCover(Math.max(5, p.sourceFrames ?? 0)))
  /** Токен-индекс начала окна — ТОЧНЫЙ перебор по FPT (правка 468).
   *  tokOf(skip) — аппроксимация: плановые skip 85/170/… (шаг T−39) не на
   *  сетке 17k+5, и tokOf(85) давал 26 вместо точных 25 — окно стартовало
   *  на кадр позже, а его токены вставали в финальный латент со сдвигом
   *  фазы позиционного паттерна VAE (1,4,4,4,4) → мерцание окон 1+ в
   *  latent-ветке (в mp4-ветке срезы пиксельные, сдвига фазы нет — потому
   *  там чисто). Берём наибольший t с framesForTok(t) ≤ skip (off-grid skip
   *  округляется ВНИЗ — overlap только растёт, дыр не бывает). */
  const tokOfSkip = (skip: number) =>
    skip <= 0 ? 0 : Math.min(tokHeadAtMost(skip), Math.max(0, totalTok - 1))
  /** Геометрия окна k: эффективные (фактические) кадры старта/длины, число
   *  токенов и аудио-шагов. mp4-путь: effSkip/effCap = план (точные кадры);
   *  latent-путь: выравнивание по токен-границам полного латента. */
  const winGeo = windows.map((w) => {
    if (!tokenGeom) {
      return {
        effSkip: w.skip,
        effCap: w.cap,
        tTok: tokOf(w.cap),
        aTotal: Math.round((w.cap * 5) / 3),
        sTok: 0,
        aStart: 0,
      }
    }
    const sTok = tokOfSkip(w.skip)
    const tTok = Math.max(1, Math.min(tokOf(w.cap), totalTok - sTok))
    const effSkip = framesForTok(sTok)
    const effCap = framesForTok(tTok)
    return {
      effSkip,
      effCap,
      tTok,
      aTotal: Math.round((effCap * 5) / 3),
      sTok,
      aStart: Math.round((effSkip * 5) / 3),
    }
  })

  // (правка 1313) «не дробить ничего» — см. режим «Целый»
  const noSplit = p.h3Splitting === 'off'
  const lowVram = !noSplit && p.lowVramAttention !== false
  // (правка 1088) Bounded attention — и в «Частями»: окна 3–5 с на 1080p всё
  // ещё дают 22–37 латент-кадров, QKV-буфер которых не влезает в 8 ГБ.
  const boundedAttn = !noSplit && p.boundedAttention === true
  // (правка 1095) head_chunks и FFN-чанки поднимаем автоматически (математика не
  // меняется), token_chunk — из настроек, по умолчанию 4096: последовательность
  // окна короче канвы, крупный кусок выключил бы узел.
  const windowFrames = windowedH3Geometry(p.chunkSeconds).context_length
  const windowTransients = h3TransientGB(final.genW, final.genH, windowFrames)
  const vramGb = typeof p.vramTotalGb === 'number' ? p.vramTotalGb : null
  // (правка 1132) Превью окна — с реальной скоростью (кадров в бюджет).
  const preview = h3PreviewParams(vramGb, windowFrames / 24, final.genW, final.genH)
  // (правка 1133) Живое превью выключено — узла '12' нет, гайдеры берут backend.
  const previewOn = p.previewEnabled !== false
  const headChunks = p.lowVramHeadChunks && p.lowVramHeadChunks > 0
    ? Math.max(1, Math.min(56, Math.round(p.lowVramHeadChunks)))
    : autoHeadChunks(vramGb, windowTransients.seq, p.vramFitsFull)
  const ffChunks = autoChunkFFChunks(windowTransients.ffnGb, p.chunkFFChunks, vramGb,
    p.vramFitsFull === true ? 1.4 : undefined) // (правка 1312)
  const tokenChunk = Math.max(512, Math.min(32768, Math.round(p.boundedTokenChunk ?? 0) || 4096))
  const chunkFF = !noSplit && (p.chunkFeedForward !== false || boundedAttn)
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

  return {
    '46:30': {
      inputs: {
        unet_name:
          p.diffusionModel || DEFAULT_DIFFUSION_MODEL, // (правка 293)
        weight_dtype: 'default',
      },
      class_type: 'UNETLoader',
      _meta: { title: 'Загрузить модель диффузии' },
    },
    '46:15': {
      inputs: { clip_name: 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors', type: 'minimax', device: 'default' },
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
    ...modelNodes,
    // (правка 1162) встроенных лор нет — в цепочке только пользовательские LoRA;
    // порядок задаёт loras.json.
    ...buildCustomLoraNodes(p.customLoras, modelSrc),
    '46:38': {
      inputs: { shift_video: 12, shift_audio: 3, model: getLastLoraOutput(p.customLoras, modelSrc) },
      class_type: 'MiniMaxH3SigmaShift',
      _meta: { title: 'Sigma Shift' },
    },
    // (правка 301) Veda или Sol-Attn — pass 2
    ...(p.vedaAttention ? {
      '46:44': {
        inputs: { model: ['46:38', 0], predictor: 'minimax_h3_t2va_veda_8nfe_600step_preview_fp8.safetensors', generated_sparsity: clampVedaSparsity(p.vedaGeneratedSparsity, 90), reference_sparsity: clampVedaSparsity(p.vedaReferenceSparsity, 90), full_attention_layers: sanitizeVedaIndexList(p.vedaFullAttentionLayers), full_attention_steps: sanitizeVedaIndexList(p.vedaFullAttentionSteps), verbose: p.vedaVerbose === true }, // (правка 399) параметры из настроек
        class_type: 'VedaSparseAttention',
        _meta: { title: 'Veda Sparse Attention' },
      },
    } : p.sparseAttention === true ? { // (правка 387) Sol-Attn по умолчанию OFF
      '46:44': {
        inputs: { model: ['46:38', 0], tau: p.sparseTau ?? 1.3, start_percent: p.sparseStartPercent ?? 0.2, end_percent: p.sparseEndPercent ?? 1.0, min_tokens: p.sparseMinTokens ?? 12288, extra_tokens: p.sparseExtraTokens ?? 256 }, // (правка 466) параметры из настроек
        class_type: 'MiniMaxSparseAttention',
        _meta: { title: 'Sparse Attention (Sol-Attn)' },
      },
    } : {}),
    '46:37': {
      inputs: { attention: 'comfy kitchen attention', model: (p.vedaAttention || p.sparseAttention === true) ? ['46:44', 0] : ['46:38', 0] },
      class_type: 'ModelAttentionBackend',
      _meta: { title: 'Attention Backend' },
    },
    '46:18': {
      inputs: { sampler_name: light ? 'res_multistep' : 'euler' },
      class_type: 'KSamplerSelect',
      _meta: { title: `KSampler (${light ? 'res_multistep' : 'euler'})` },
    },
    '46:33': light
      ? {
          inputs: { scheduler: 'simple', steps: 2, denoise: 0.2, model: ['46:37', 0] },
          class_type: 'BasicScheduler',
          _meta: { title: 'Лёгкий проход: 2 шага, denoise 0.2' },
        }
      : {
          inputs: { sigmas: ladder },
          class_type: 'ManualSigmas',
          _meta: { title: `Pass 2 Sigmas (${ladder.split(',').length - 1} шагов)` },
        },
    ...(previewOn ? {
    '12': {
      inputs: {
        model: ['46:37', 0],
        vae: ['46:3', 0],
        tiny_vae: 'taeh3.safetensors',
        max_resolution: p.lowVram ? 256 : 1024, // (правка 1076) на малой VRAM крошечный декод превью не влезает в 1024 px
        jpeg_quality: 80,
        suppress_default_preview: true,
        // Как на вкладке «Генерация»: превью покрывает весь кусок (у более
        // коротких окон лишний лимит безвреден — сабсэмплинга нет), скорость
        // реальная (1132). (правка 382) latent-ветка: от эффективных длин окон.
        preview_frames: Math.min(
          preview.frames,
          clampPreviewFrames(Math.max(...winGeo.map((g) => g.effCap)))),
        preview_fps: preview.fps,
      },
      class_type: 'ModelPreviewOverrideKJ',
      _meta: { title: 'Model Preview Override' },
    },
    } : {}),
    // ─── (правка 315, заменяет раскладку правки 305) Якорь идентичности:
    // мета-рефы (<Picture 1..k>, исходная нумерация оригинальной генерации) +
    // первый кадр ПОСЛЕДНИМ (<Picture k+1>; без меты — <Picture 1>) —
    // общие на все окна. Conditioning строится per-window нодой
    // MiniMaxH3ReferenceToVideo (в цикле ниже): length у окон различается
    // (последнее окно короче). ───
    'r_f0c': {
      inputs: { image: [latentMode ? 'r_f0src' : 'r_src', 0], batch_index: 0, length: 1 },
      class_type: 'ImageFromBatch',
      _meta: { title: `Первый кадр → <Picture ${metaRefs.length + 1}>` },
    },
    ...Object.fromEntries(
      metaRefs.map((r, i) => [`c_ref_${i}`, {
        inputs: { image: r.path },
        class_type: 'LoadImage',
        _meta: { title: `Reference ${i + 1} (из меты)` },
      }]),
    ),

    // ─── Источник (один загрузчик на все окна) ───
    // (правка 382) latent-ветка: первозданный AV-латент + разделение на
    // видео/аудио потоки; mp4 грузится ОДНИМ кадром для якоря conditioning.
    // Окна режутся в цикле ниже (LatentCut по токенам/аудио-шагам).
    ...(latentMode ? {
      'r_lat': {
        inputs: { latent: p.sourceLatent },
        class_type: 'MiniMaxStudioLoadAVLatent',
        _meta: { title: 'AV-латент исходника (lossless)' },
      },
      'r_lsep': {
        inputs: { av_latent: ['r_lat', 0] },
        class_type: 'LTXVSeparateAVLatent',
        _meta: { title: 'Separate AV Latent (загруженный)' },
      },
      // (правка 1031) Один общий 3D-апскейл исходного латента на весь ролик.
      // Окна ниже режутся уже из r_up, а не апскейлятся по отдельности.
      ...(needsUpscale ? {
        'r_up': {
          // (правка 1262) форма узла — из общего конструктора: апскейлер
          // переключается в настройках («Оптимизация»), по умолчанию 3D
          ...latentUpscalerNode({
            backend: p.latentUpscalerBackend,
            sharpness: p.latentUpscalerSharpness,
            latent: ['r_lsep', 0],
            width: final.genW,
            height: final.genH,
            align: 32,
          }),
          _meta: { title: `Latent Upscaler (${latentUpscalerLabel(p.latentUpscalerBackend)}) → ${final.genW}×${final.genH}` },
        },
      } : {}),
      'r_f0src': {
        inputs: {
          video: p.sourceVideo,
          force_rate: 24,
          custom_width: 0,
          custom_height: 0,
          frame_load_cap: 1,
          skip_first_frames: 0,
          select_every_nth: 1,
        },
        class_type: 'VHS_LoadVideo',
        _meta: { title: 'Исходник: первый кадр (якорь conditioning)' },
      },
      // (правка 1428) см. whole-ветку: заменённый в mp4 звук вместо старого
      // аудио-латента; видео-окна по-прежнему режутся из lossless-латента.
      ...(p.sourceAudioReplaced ? {
        'r_mp4audio': {
          inputs: { audio_file: `input/${p.sourceVideo}` },
          class_type: 'VHS_LoadAudio',
          _meta: { title: 'Звук исходника (заменён в mp4)' },
        },
      } : {}),
    } : {
      'r_src': {
        inputs: {
          video: p.sourceVideo,
          force_rate: 24,
          custom_width: 0,
          custom_height: 0,
          frame_load_cap: 0,
          skip_first_frames: 0,
          select_every_nth: 1,
        },
        class_type: 'VHS_LoadVideo',
        _meta: { title: 'Исходник (24 fps)' },
      },
      // (правка 1108) mp4 + апскейл: один общий энкод и ОДИН апскейл на всё
      // видео (как в lossless-ветке). Окна ниже режутся из r_wup токенами.
      ...(wholeSeed ? {
        'r_wres': {
          inputs: {
            image: ['r_src', 0],
            width: encW,
            height: encH,
            upscale_method: 'lanczos',
            keep_proportion: 'stretch',
            pad_color: '0, 0, 0',
            crop_position: 'center',
            divisible_by: 16,
            device: 'cpu',
          },
          class_type: 'ImageResizeKJv2',
          _meta: { title: `Исходник целиком → ${encW}×${encH}` },
        },
        'r_wenc': {
          inputs: { pixels: ['r_wres', 0], vae: ['46:3', 0] },
          class_type: 'VAEEncode',
          _meta: { title: 'VAE-кодирование исходника целиком (один раз)' },
        },
        'r_wup': {
          // (правка 1262) форма узла — из общего конструктора: апскейлер
          // переключается в настройках («Оптимизация»), по умолчанию 3D
          ...latentUpscalerNode({
            backend: p.latentUpscalerBackend,
            sharpness: p.latentUpscalerSharpness,
            latent: ['r_wenc', 0],
            width: final.genW,
            height: final.genH,
            align: 32,
          }),
          _meta: { title: `Latent Upscaler (${latentUpscalerLabel(p.latentUpscalerBackend)}) целиком → ${final.genW}×${final.genH}` },
        },
      } : {}),
    }),

    // ─── Цепочка кусков ───
    ...(() => {
      const nodes: Record<string, unknown> = {}
      windows.forEach((w, k) => {
        const chained = k > 0
        const geo = winGeo[k]
        const { tTok, aTotal, effSkip, effCap } = geo
        // (правка 313) Аудио-эквивалент перекрытия в латентном времени аудио:
        // аудио-латент идёт с шагом 5/3 от видео-кадров (та же формула,
        // что в EmptyMiniMaxH3LatentAV). (правка 953) для окна — укороченная
        // голова aHead (37 шагов), чтобы новый контент перехлёстывался так же,
        // как видео; чистая сборка ниже по-прежнему режет 65 шагов.
        const aOver = chained ? aHead : 0
        // (правка 1027) Фактический перехлёст этого окна с предыдущим — в
        // кадрах и в аудио-шагах. Нужен, чтобы preserved-голова бралась из
        // НАЧАЛА перехлёста, а не из его конца (см. ниже).
        const prevG = chained ? winGeo[k - 1] : null
        const overlapFrames = prevG
          ? Math.max(CHAIN_OVERLAP, prevG.effSkip + prevG.effCap - geo.effSkip)
          : 0
        const prevOverlapTok = prevG ? tokHeadAtMost(overlapFrames) : 0
        const prevAudioOverlap = prevG ? Math.round((overlapFrames * 5) / 3) : 0

        // Видео-латент окна (правка 382 — два пути):
        //  • mp4: пиксельный срез [skip, skip+cap) → resize → VAEEncode;
        //  • latent: срез полного латента ГЕНЕРАЦИИ по токенам
        //    [sTok, sTok+tTok) — без h264-декода и кодирований.
        // Дальше оба пути едины: [апскейл до gen-канвы] → латент окна.
        let encLatent: [string, number]
        if (tokenGeom) {
          // (правка 1031) Lossless-ветка: апскейлим ИСХОДНЫЙ латент ОДИН раз
          // (r_up, уже построен выше) и режем окна уже из него. Раньше каждое
          // окно апскейлилось отдельно (cu_k): временной 3D-апскейлер получал
          // разный контекст на границах, и соседние окна выходили с чуть
          // разным масштабом/геометрией — это читалось как деформация сцены
          // на стыке. Один общий апскейл гарантирует одну шкалу на всё видео.
          const latentSrc: [string, number] = wholeSeed
            ? ['r_wup', 0]
            : (needsUpscale ? ['r_up', 0] : ['r_lsep', 0])
          encLatent = chainLatentCut(
            nodes, `cl_${k}`,
            latentSrc,
            't', geo.sTok, tTok,
            `Окно ${k + 1}: токены [${geo.sTok}, ${geo.sTok + tTok}) ≈ кадры [${effSkip}, ${effSkip + effCap})`,
          )
        } else {
          nodes[`cw_${k}`] = {
            inputs: { image: ['r_src', 0], batch_index: w.skip, length: w.cap },
            class_type: 'ImageFromBatch',
            _meta: { title: `Окно ${k + 1}: [${w.skip}, ${w.skip + w.cap})` },
          }
          // (правка 1284) Последний кусок плана теперь округлён ВВЕРХ до сетки
          // 17k+5, а настоящих кадров в нём меньше. `ImageFromBatch` клампится
          // к доступному.batch и молча укоротил бы окно — латент окна разошёлся
          // бы с длиной conditioning и масками (тот же класс поломки, что
          // правка 1280 лечила в режиме «Целиком»). Поэтому хвост добирается
          // ПОВТОРНЫМИ последними кадрами окна, а лишнее срезается на выходе.
          let windowPixels: [string, number] = [`cw_${k}`, 0]
          if (w.pad > 0) {
            nodes[`cwpad_${k}`] = {
              inputs: {
                image: ['r_src', 0],
                batch_index: Math.max(0, w.skip + w.want - w.pad),
                length: w.pad,
              },
              class_type: 'ImageFromBatch',
              _meta: { title: `Окно ${k + 1}: хвост для доборки (${w.pad})` },
            }
            nodes[`cwbd_${k}`] = {
              inputs: { image1: [`cw_${k}`, 0], image2: [`cwpad_${k}`, 0] },
              class_type: 'ImageBatch',
              _meta: { title: `Окно ${k + 1}: кадры + доборка (${w.cap})` },
            }
            windowPixels = [`cwbd_${k}`, 0]
          }
          nodes[`cr_${k}`] = {
            inputs: {
              image: windowPixels,
              width: encW,
              height: encH,
              upscale_method: 'lanczos',
              keep_proportion: 'stretch',
              pad_color: '0, 0, 0',
              crop_position: 'center',
              divisible_by: 16,
              device: 'cpu',
            },
            class_type: 'ImageResizeKJv2',
            _meta: { title: `Окно ${k + 1} → ${encW}×${encH}` },
          }
          nodes[`ce_${k}`] = {
            inputs: { pixels: [`cr_${k}`, 0], vae: ['46:3', 0] },
            class_type: 'VAEEncode',
            _meta: { title: `VAE-кодирование окна ${k + 1}` },
          }
          encLatent = [`ce_${k}`, 0]
        }
        // (правка 1031) В latent-ветке апскейл уже сделан один раз над всем
        // исходником (r_up). Повторный cu_k на каждом окне только сбивал
        // масштаб на стыках. В mp4-ветке по-прежнему апскейлим окно.
        const genLatent: [string, number] = (needsUpscale && !tokenGeom)
          ? (() => {
              nodes[`cu_${k}`] = {
                // (правка 1262) форма узла — из общего конструктора: апскейлер
                // переключается в настройках («Оптимизация»), по умолчанию 3D
                ...latentUpscalerNode({
                  backend: p.latentUpscalerBackend,
                  sharpness: p.latentUpscalerSharpness,
                  latent: encLatent,
                  width: final.genW,
                  height: final.genH,
                  align: 32,
                }),
                _meta: { title: `Latent Upscaler окна ${k + 1}` },
              }
              return [`cu_${k}`, 0]
            })()
          : encLatent

        // Аудио-латент окна:
        //  • mp4 (правка 313): дорожка исходника (MiniMaxH3AudioOrSilent — у
        //    беззвучного видео VHS_LoadVideo роняет VAEEncodeAudio) → срез
        //    окна в секундах → VAEEncodeAudio;
        //  • latent (правка 382): срез АУДИО-латента генерации по шагам
        //    [aStart, aStart+aTotal) — родной звук без повторного кодирования.
        let audioEnc: [string, number]
        if (latentMode) {
          // (правка 395) aStart = effSkip·5/3 при источнике >~6,8 мин
          // превышает MAX_RESOLUTION=16384 → 400 на submit; дробим.
          audioEnc = chainLatentCut(
            nodes, `cla_${k}`,
            ['r_lsep', 1],
            'x', geo.aStart, aTotal,
            `Аудио окна ${k + 1}: шаги [${geo.aStart}, ${geo.aStart + aTotal})`,
          )
        } else {
          nodes[`cask_${k}`] = {
            inputs: { audio: ['r_src', 2], fallback_seconds: Number(((effCap / 24) + 0.5).toFixed(2)) },
            class_type: 'MiniMaxH3AudioOrSilent',
            _meta: { title: `Аудио окна ${k + 1} (или тишина)` },
          }
          nodes[`caw_${k}`] = {
            inputs: {
              audio: [`cask_${k}`, 0],
              // (правка 1108) effSkip, а не плановый skip: в токен-геометрии
              // окно начинается на пару кадров раньше — звук должен совпадать
              // с картинкой.
              start_seconds: Number((effSkip / 24).toFixed(4)),
            },
            class_type: 'MiniMaxH3AudioSliceFrom',
            _meta: { title: `Окно аудио ${k + 1} от ${effSkip} кадра` },
          }
          nodes[`caenc_${k}`] = {
            inputs: { audio: [`caw_${k}`, 0], vae: ['46:4', 0] },
            class_type: 'VAEEncodeAudio',
            _meta: { title: `Аудио → латент (окно ${k + 1})` },
          }
          audioEnc = [`caenc_${k}`, 0]
        }

        // (правка 736, 737) Audio Guide окна — всегда: нода принимает AUDIO,
        // поэтому mp4-ветка берёт готовый срез 'caw_${k}', latent-ветка
        // декодирует срез аудио-латента окна (VAEDecodeAudio).
        let guideAudio: [string, number] = [`caw_${k}`, 0]
        if (latentMode) {
          nodes[`cadec_${k}`] = {
            inputs: { samples: audioEnc, vae: ['46:4', 0] },
            class_type: 'VAEDecodeAudio',
            _meta: { title: `Аудио окна ${k + 1} → waveform (Audio Guide)` },
          }
          guideAudio = [`cadec_${k}`, 0]
        }

        // Видео-латент куска (правка 272, схема D-версии — рабочая):
        // k=0: окно целиком (маска не нужна).
        // k>0: LatentCut + LatentConcat — срез головы окна + первые
        // headTok токенов фактического перехлёста из css_{k-1}. Т.е.
        // латентная цепочка: выход куска k-1 → preserved-голова → concat с
        // новым контентом куска k. Noise mask: чёрная на голове (не
        // рефинится), белая на новом (рефинится). Стыки непрерывны по
        // таймлайну: preserved-голова = начало перехлёста текущего окна.
        let videoForJoin: [string, number]
        if (!chained) {
          videoForJoin = genLatent
        } else {
          // Срез головы: убрать первые headTok токенов (они = preserved-
          // перехлёст из предыдущего рендера; правка 1028 — без перерисовки)
          nodes[`cvc_${k}`] = {
            inputs: { samples: genLatent, dim: 't', index: headTok, amount: tTok - headTok },
            class_type: 'LatentCut',
            _meta: { title: `Окно без головы (${headTok} ток.)` },
          }
          // (правка 1027) Голова предыдущего рендера — первые headTok токенов
          // ФАКТИЧЕСКОГО перехлёста. Раньше здесь брались последние headTok:
          // при укороченной голове (7 вместо 12 ток.) это сдвигало контекст
          // на 17 кадров и выбрасывало начало текущего окна.
          nodes[`cpt_${k}`] = {
            inputs: {
              samples: [`css_${k - 1}`, 0],
              dim: 't',
              index: -prevOverlapTok,
              amount: headTok,
            },
            class_type: 'LatentCut',
            _meta: { title: `Preserved-голова куска ${k} (${headTok} ток.)` },
          }
          // Concat: хвост + новый контент = полное окно
          nodes[`ccc_${k}`] = {
            inputs: { samples1: [`cpt_${k}`, 0], samples2: [`cvc_${k}`, 0], dim: 't' },
            class_type: 'LatentConcat',
            _meta: { title: `Concat окна ${k + 1} (${tTok} ток.)` },
          }
          // Noise mask: чёрная на голове (headTok), белая на новом
          nodes[`cmb_${k}`] = {
            inputs: { width: lw, height: lh, batch_size: headTok, color: 0 },
            class_type: 'EmptyImage',
            _meta: { title: `Маска: чёрная ${headTok}` },
          }
          nodes[`cmw_${k}`] = {
            inputs: { width: lw, height: lh, batch_size: tTok - headTok, color: 16777215 },
            class_type: 'EmptyImage',
            _meta: { title: `Маска: белая ${tTok - headTok}` },
          }
          nodes[`cmba_${k}`] = {
            inputs: { inputcount: 2, image_1: [`cmb_${k}`, 0], image_2: [`cmw_${k}`, 0] },
            class_type: 'ImageBatchMulti',
            _meta: { title: `Маска видео ${k + 1}` },
          }
          nodes[`cmk_${k}`] = {
            inputs: { image: [`cmba_${k}`, 0], channel: 'red' },
            class_type: 'ImageToMask',
            _meta: { title: `ImageToMask ${k + 1}` },
          }
          nodes[`cms_${k}`] = {
            inputs: { samples: [`ccc_${k}`, 0], mask: [`cmk_${k}`, 0] },
            class_type: 'SetLatentNoiseMask',
            _meta: { title: `Noise mask окна ${k + 1}` },
          }
          videoForJoin = [`cms_${k}`, 0]
        }
        // (правка 313) Аудио-латент окна: новое содержимое или цепочка
        // (хвост куска k−1 ⊕ новое окно − голова), зеркало видео-цепочки.
        // (правка 382) источник — аудио окна (mp4: caenc / latent: cla).
        let audioForJoin: [string, number]
        // Обрезка до длины окна (LatentCut clamp'ится, если аудио короче;
        // срез окна идёт до конца дорожки/латента, а окно k короче — см. aTotal).
        nodes[`cane_${k}`] = {
          inputs: { samples: audioEnc, dim: 'x', index: chained ? aOver : 0, amount: chained ? aTotal - aOver : aTotal },
          class_type: 'LatentCut',
          _meta: { title: chained ? `Аудио окна без головы (${aOver})` : `Аудио окна → ${aTotal}` },
        }
        if (!chained) {
          audioForJoin = [`cane_${k}`, 0]
        } else {
          // (правка 1027) Symmetric to video: first aOver audio steps of the
          // actual overlap, not the last aOver. Otherwise the audio guide is
          // shifted relative to the preserved video head.
          nodes[`caold_${k}`] = {
            inputs: {
              samples: [`css_${k - 1}`, 1],
              dim: 'x',
              index: -prevAudioOverlap,
              amount: aOver,
            },
            class_type: 'LatentCut',
            _meta: { title: `Аудио-голова куска ${k}` },
          }
          // Concat: хвост + новое = полное окно
          nodes[`cacc_${k}`] = {
            inputs: { samples1: [`caold_${k}`, 0], samples2: [`cane_${k}`, 0], dim: 'x' },
            class_type: 'LatentConcat',
            _meta: { title: `Аудио-цепочка окна ${k + 1}` },
          }
          // Noise mask: чёрная на хвосте (aOver), белая на новом (aTotal−aOver)
          nodes[`camb_${k}`] = {
            inputs: { value: 0, width: aTotal, height: 2 },
            class_type: 'SolidMask',
            _meta: { title: `Аудио-маска: чёрная ${aOver}` },
          }
          nodes[`camw_${k}`] = {
            inputs: { value: 1, width: aTotal - aOver, height: 2 },
            class_type: 'SolidMask',
            _meta: { title: `Аудио-маска: белая ${aTotal - aOver}` },
          }
          nodes[`camas_${k}`] = {
            inputs: { destination: [`camb_${k}`, 0], source: [`camw_${k}`, 0], x: aOver, y: 0, operation: 'add' },
            class_type: 'MaskComposite',
            _meta: { title: `Аудио-маска окна ${k + 1}` },
          }
          nodes[`caaset_${k}`] = {
            inputs: { samples: [`cacc_${k}`, 0], mask: [`camas_${k}`, 0] },
            class_type: 'SetLatentNoiseMask',
            _meta: { title: `Аудио noise mask окна ${k + 1}` },
          }
          audioForJoin = [`caaset_${k}`, 0]
        }
        nodes[`cj_${k}`] = {
          inputs: { video_latent: videoForJoin, audio_latent: audioForJoin },
          class_type: 'LTXVConcatAVLatent',
          _meta: { title: `AV-латент окна ${k + 1}` },
        }
        // Conditioning окна (правка 315): MiniMaxH3ReferenceToVideo с
        // якорем идентичности — мета-рефы (<Picture 1..k>) + первый кадр
        // ПОСЛЕДНИМ (<Picture k+1>; без меты — <Picture 1>). length = длина
        // именно этого окна (последнее короче). Латент-выход ноды не
        // используется — только conditioning.
        // (правка 1032) Якорь текущего окна из исходника. Раньше в latent-
        // ветке conditioning вообще не получал картинку-якорь: только текст и
        // мета-рефы. На высоком sigma модель могла «переиграть» геометрию
        // сцены от окна к окну. Берём кадр исходника в начале НОВОГО контента
        // этого окна (для окна 0 — кадр 0) и подаём как <Picture N>.
        const anchorFrame = Math.max(0, Math.round(effSkip + (chained ? headFrames : 0)))
        nodes[`c_anchor_${k}`] = {
          inputs: {
            video: p.sourceVideo,
            force_rate: 24,
            custom_width: 0,
            custom_height: 0,
            frame_load_cap: 1,
            skip_first_frames: anchorFrame,
            select_every_nth: 1,
          },
          class_type: 'VHS_LoadVideo',
          _meta: { title: `Окно ${k + 1}: source-якорь @${anchorFrame}` },
        }
        nodes[`ccond_${k}`] = {
          inputs: {
            // (правка 923) Сюжетный промпт уходит всем окнам, если текст
            // описывает один план; для многосценных промптов — как раньше,
            // только окно 0 (см. multiScenePrompt выше).
            prompt: k === 0 ? promptFirst : promptRest,
            width: final.genW,
            height: final.genH,
            // (правка 382) длина окна: mp4 — план; latent — фактические кадры
            // токен-среза (последнее окно может быть короче из-за клампа)
            length: effCap,
            ref_image_size: p.refImageSize ?? 'match', // (правка 1117) режим размера рефов, как в whole
            clip: ['46:15', 0],
            vae: ['46:3', 0],
            audio_vae: ['46:4', 0],
            ...Object.fromEntries(
              metaRefs.map((_, i) => [`ref_images.ref_image_${i}`, [`c_ref_${i}`, 0]]),
            ),
            // источник-якорь текущего окна — последним слотом
            [`ref_images.ref_image_${metaRefs.length}`]: [`c_anchor_${k}`, 0],
          },
          class_type: 'MiniMaxH3ReferenceToVideo',
          _meta: { title: `Conditioning окна ${k + 1} (${1 + metaRefs.length} рефов)` },
        }
        nodes[`cg_${k}`] = {
          inputs: {
            model: previewOn ? ['12', 0] : ['46:37', 0],
            // (правка 736, 737) Audio Guide окна — хвост цепочки conditioning-а.
            conditioning: [`cag_${k}`, 0],
          },
          class_type: 'BasicGuider',
          _meta: { title: `Guider окна ${k + 1}` },
        }
        // (правка 736, 737) Audio Guide: дорожка окна якорится на кадр 0 его
        // conditioning-а; латент — AV-затравка окна (нужна только геометрия).
        nodes[`cag_${k}`] = {
          inputs: {
            positive: [`ccond_${k}`, 0],
            latent: [`cj_${k}`, 0],
            frame_idx: 0,
            audio: guideAudio,
            audio_vae: ['46:4', 0],
          },
          class_type: 'MiniMaxH3AddGuide',
          _meta: { title: `Audio Guide окна ${k + 1}` },
        }
        // (правка 305) Один и тот же шум на всех окнах: детали регенерируются
        // согласованно, на стыках нет смены «характера» текстуры.
        nodes[`cn_${k}`] = {
          inputs: { noise_seed: seed },
          class_type: 'RandomNoise',
          _meta: { title: `Шум окна ${k + 1}` },
        }
        nodes[`cs_${k}`] = {
          inputs: {
            noise: [`cn_${k}`, 0],
            guider: [`cg_${k}`, 0],
            sampler: ['46:18', 0],
            sigmas: ['46:33', 0],
            latent_image: [`cj_${k}`, 0],
          },
          class_type: 'SamplerCustomAdvanced',
          _meta: { title: `Сэмплер окна ${k + 1}${chained ? ' (latent masking)' : ''}` },
        }
        nodes[`css_${k}`] = {
          inputs: { av_latent: [`cs_${k}`, 0] },
          class_type: 'LTXVSeparateAVLatent',
          _meta: { title: `Separate выхода ${k + 1}` },
        }
      })

      // ─── (правка 314) Латентная склейка окон + сегментный декод ───
      // Полный видео-латент: css_0 ⊕ для k>0 LatentCut(css_k, голова =
      // cutTok_k токенов). cutTok_k — по ФАКТИЧЕСКОМУ перекрытию окна с уже
      // покрытым таймлайном: overlap_k = (effSkip_{k−1}+effCap_{k−1}) − effSkip_k.
      // Для обычных окон overlap_k = CHAIN_OVERLAP = 39 → cutTok_k = 12
      // (= oTok, ноль дублей). Для «отскока» последнего окна
      // (planChunkWindows back-ветка) и latent-сдвигов окон (правка 382:
      // off-grid skip выравнивается по токенам) перекрытие считается от
      // ЭФФЕКТИВСКИХ границ — режется оно, а не фиксированные 39 кадров.
      let fullVideo: [string, number] = [`css_0`, 0]
      let fullAudio: [string, number] = [`css_0`, 1]
      // (правка 1033) Чистая непрерывная цепочка без дублей. tTokTotal —
      // число токенов fullVideo; seamToks — позиции стыков окон в этой
      // цепочке (их нежелательно попадать в кроссфейд сегментного декода).
      let tTokTotal = winGeo[0].tTok
      const seamToks: number[] = []
      for (let k = 1; k < windows.length; k++) {
        const g = winGeo[k]
        const prevG = winGeo[k - 1]
        const overlap = Math.max(CHAIN_OVERLAP, prevG.effSkip + prevG.effCap - g.effSkip)
        const cutTok = tokHeadAtMost(overlap)
        const tTok = g.tTok
        const aTotal = g.aTotal
        // Аудио-эквивалент перекрытия (та же формула, что aOver правки 313)
        const aCut = Math.round((overlap * 5) / 3)
        nodes[`cfj_${k}`] = {
          inputs: { samples: [`css_${k}`, 0], dim: 't', index: cutTok, amount: tTok - cutTok },
          class_type: 'LatentCut',
          _meta: { title: `Выход окна ${k + 1} без головы (${cutTok} ток. ≈ ${overlap} кадр.)` },
        }
        nodes[`cfull_${k}`] = {
          inputs: { samples1: fullVideo, samples2: [`cfj_${k}`, 0], dim: 't' },
          class_type: 'LatentConcat',
          _meta: { title: `Полный латент после окна ${k + 1}` },
        }
        fullVideo = [`cfull_${k}`, 0]
        // Стык окна в чистой цепочке — по текущей длине до добавления
        // нового контента.
        seamToks.push(tTokTotal)
        tTokTotal += tTok - cutTok
        nodes[`caf_${k}`] = {
          inputs: { samples: [`css_${k}`, 1], dim: 'x', index: aCut, amount: aTotal - aCut },
          class_type: 'LatentCut',
          _meta: { title: `Аудио окна ${k + 1} без головы (${aCut} шаг.)` },
        }
        nodes[`cafl_${k}`] = {
          inputs: { samples1: fullAudio, samples2: [`caf_${k}`, 0], dim: 'x' },
          class_type: 'LatentConcat',
          _meta: { title: `Полный аудио-латент после окна ${k + 1}` },
        }
        fullAudio = [`cafl_${k}`, 0]
      }

      // (правка 1284) Сшитая цепочка не должна быть длиннее исходника. В
      // mp4-ветке последние `pad` кадров последнего окна — намеренные дубли
      // (доборка до сетки 17k+5), в токен-ветке перекрытие может дать +1…3
      // кадра из-за границы паттерна (1,4,4,4,4). Без среза дубли уезжали бы и
      // в сохранённый .latent (следующий lossless-рефайн), и в готовый mp4.
      const sourceFrames = Math.max(5, Math.round(p.sourceFrames ?? 0))
      const stitchedTok = Math.max(1, Math.min(tTokTotal, totalTok))
      const stitchedAudioTok = Math.max(1, Math.round((sourceFrames * 5) / 3))
      nodes['cfvt'] = {
        inputs: { samples: fullVideo, dim: 't', index: 0, amount: stitchedTok },
        class_type: 'LatentCut',
        _meta: { title: `Полный латент — не длиннее исходника (${stitchedTok} ток.)` },
      }
      nodes['cfat'] = {
        inputs: { samples: fullAudio, dim: 'x', index: 0, amount: stitchedAudioTok },
        class_type: 'LatentCut',
        _meta: { title: `Полный аудио-латент — ${stitchedAudioTok} шаг.` },
      }
      fullVideo = ['cfvt', 0]
      fullAudio = ['cfat', 0]

      // (правка 471) Сохраняем полный сшитый AV-латент результата —
      // повторный рефайн/апскейл стартует с него lossless (как '46:49'
      // генерации). Финализация меты подхватит .latent из outputs.
      nodes['cfullav'] = {
        inputs: { video_latent: fullVideo, audio_latent: fullAudio },
        class_type: 'LTXVConcatAVLatent',
        _meta: { title: 'Полный AV-латент (для сохранения)' },
      }
      nodes['csavelat'] = {
        inputs: {
          samples: ['cfullav', 0],
          filename_prefix: `${sub}latents/Minimax_Studio_refine`,
          vae_name: 'minimax_h3_video_vae_int8_convrot.safetensors',
        },
        class_type: 'MiniMaxStudioSaveAVLatent',
        _meta: { title: 'Save AV Latent (для lossless-рефайна)' },
      }

      // (правка 1033) Декодируем ОДНУ чистую непрерывную латентную цепочку
      // fullVideo (без дублей и без pyxel-crossfade между окнами).
      // Соседние кадры на стыке окон приходят из одного и того же латента,
      // поэтому перехода между двумя рендерами там нет по определению.
      // Единственный легитимный фейд остаётся на стыках сегментов декода:
      // temporal-VAE нелокален на краях, и каждый VAEDecode даёт небольшой
      // сдвиг деталей. Перекрытие 5 токенов (17 кадров) смешивает почти
      // одинаковые кадры из непрерывного латента.
      const OVL_TOK = 5
      const OVL_FRAMES = framesForTok(OVL_TOK) // 17
      const segEnds: number[] = []
      {
        let start = 0
        // (правка 1284) декодируем ровно сшитую и укороченную до исходника
        // цепочку (stitchedTok), а не «сырую» сумму токенов окон
        while (start < stitchedTok) {
          const nominal = Math.min(stitchedTok, start + SEG_DECODE_TOK)
          let end = nominal
          if (nominal < stitchedTok) {
            const ok = (e: number) =>
              e > start + OVL_TOK &&
              stitchedTok - e > OVL_TOK &&
              !seamToks.some((s) => s >= e - OVL_TOK && s < e)
            for (const d of [0, 5, 10, 15, 20, 25, 30]) {
              const hit = (d === 0 ? [nominal] : [nominal - d, nominal + d]).find(ok)
              if (hit !== undefined) {
                end = hit
                break
              }
            }
          }
          segEnds.push(end)
          start = end
        }
      }
      while (segEnds.length > 1 && stitchedTok - segEnds[segEnds.length - 2] <= OVL_TOK) {
        segEnds.pop()
        segEnds[segEnds.length - 1] = stitchedTok
      }
      const segCount = segEnds.length
      const segFrames: number[] = []
      let segStart = 0
      for (let i = 0; i < segCount; i++) {
        const end = segEnds[i]
        const index = i > 0 ? segStart - OVL_TOK : 0
        const amount = end - segStart + (i > 0 ? OVL_TOK : 0)
        segFrames.push(framesForTok(amount))
        const segRef = chainLatentCut(
          nodes, `cds_${i}`,
          fullVideo,
          't', index, amount,
          `Сегмент декода ${i + 1}/${segCount} (${amount} ток.)`,
        )
        nodes[`cdd_${i}`] = {
          inputs: { samples: segRef, vae: ['46:3', 0] },
          class_type: 'VAEDecode',
          _meta: { title: `Decode сегмента ${i + 1}/${segCount}` },
        }
        segStart = end
      }
      let framesAll: [string, number] = ['cdd_0', 0]
      if (segCount > 1) {
        const parts: string[] = []
        for (let i = 0; i < segCount; i++) {
          const len = segFrames[i]
          const lead = i > 0 ? OVL_FRAMES : 0
          const trail = i < segCount - 1 ? OVL_FRAMES : 0
          nodes[`cbody_${i}`] = {
            inputs: { image: [`cdd_${i}`, 0], batch_index: lead, length: len - lead - trail },
            class_type: 'ImageFromBatch',
            _meta: { title: `Сегмент ${i + 1}: тело без перекрытий` },
          }
          parts.push(`cbody_${i}`)
          if (i < segCount - 1) {
            nodes[`ctail_${i}`] = {
              inputs: { image: [`cdd_${i}`, 0], batch_index: len - OVL_FRAMES, length: OVL_FRAMES },
              class_type: 'ImageFromBatch',
              _meta: { title: `Сегмент ${i + 1}: хвост перекрытия` },
            }
            nodes[`chead_${i}`] = {
              inputs: { image: [`cdd_${i + 1}`, 0], batch_index: 0, length: OVL_FRAMES },
              class_type: 'ImageFromBatch',
              _meta: { title: `Сегмент ${i + 2}: голова перекрытия` },
            }
            nodes[`cmask_${i}`] = {
              inputs: {
                points_string: `0:(0.0),\n${OVL_FRAMES - 1}:(1.0)`,
                invert: false,
                frames: OVL_FRAMES,
                width: 16,
                height: 16,
                interpolation: 'linear',
              },
              class_type: 'CreateFadeMaskAdvanced',
              _meta: { title: `Кроссфейд сегментов ${i + 1}→${i + 2}` },
            }
            nodes[`cblend_${i}`] = {
              inputs: {
                destination: [`ctail_${i}`, 0],
                source: [`chead_${i}`, 0],
                x: 0,
                y: 0,
                resize_source: false,
                mask: [`cmask_${i}`, 0],
              },
              class_type: 'ImageCompositeMasked',
              _meta: { title: `Кроссфейд стыка сегментов ${i + 1}→${i + 2}` },
            }
            parts.push(`cblend_${i}`)
          }
        }
        nodes['cbatch'] = {
          inputs: {
            inputcount: parts.length,
            ...Object.fromEntries(parts.map((id, i) => [`image_${i + 1}`, [id, 0]])),
          },
          class_type: 'ImageBatchMulti',
          _meta: { title: `Склейка декодированных сегментов (${segCount})` },
        }
        framesAll = ['cbatch', 0]
      }
      // Кроп до номинала — ОДИН раз на полном батче (раньше ccrop_k покусочно)
      if (needsCrop) {
        nodes[`ccrop`] = {
          inputs: { image: framesAll, width: final.outW, height: final.outH, x: final.cropX, y: final.cropY },
          class_type: 'ImageCrop',
          _meta: { title: `Кроп → ${final.outW}×${final.outH}` },
        }
        framesAll = [`ccrop`, 0]
      }
      // (правка 1284) Страховка по длине: сколько бы токено ни сшилось
      // (доборка хвоста в mp4-ветке, границы паттерна (1,4,4,4,4) в токен-ветке),
      // на выход идёт ровно столько кадров, сколько в исходнике. Звук на mux —
      // оригинальная дорожка той же длины, поэтому рассинхрона нет.
      nodes['couttrim'] = {
        inputs: { image: framesAll, batch_index: 0, length: sourceFrames },
        class_type: 'ImageFromBatch',
        _meta: { title: `Выход — кадры исходника (${sourceFrames})` },
      }
      framesAll = ['couttrim', 0]

      // (правка 492, 737) На выход ВСЕГДА муксится ОРИГИНАЛЬНАЯ дорожка
      // исходника: mp4-путь — 'r_src' pin 2 (загрузка целиком, дорожка не
      // режется; беззвучный → тишина длиной ролика), latent-путь — декод
      // родного аудио-латента из .latent. Декод перегенерированного аудио
      // (бывший 'cadec') больше не нужен — узел убран.
      let outAudio: [string, number]
      if (latentMode && p.sourceAudioReplaced) {
        outAudio = ['r_mp4audio', 0]
      } else if (latentMode) {
        nodes['corigdec'] = {
          inputs: { samples: ['r_lsep', 1], vae: ['46:4', 0] },
          class_type: 'VAEDecodeAudio',
          _meta: { title: 'Оригинальный звук (аудио-латент исходника)' },
        }
        outAudio = ['corigdec', 0]
      } else {
        nodes['corigs'] = {
          inputs: {
            audio: ['r_src', 2],
            fallback_seconds: Number((p.sourceFrames / 24).toFixed(2)),
          },
          class_type: 'MiniMaxH3AudioOrSilent',
          _meta: { title: 'Оригинальный звук исходника (или тишина)' },
        }
        outAudio = ['corigs', 0]
      }
      // ОДИН VHS_VideoCombine: единственное h264-кодирование (было: encode
      // каждого refinepart + повторный encode при ffmpeg-сшивке).
      nodes[`co`] = {
        inputs: {
          frame_rate: 24,
          loop_count: 0,
          filename_prefix: `${sub}Minimax_Studio_refine`,
          // (правка 386) формат/качество — из [video] настроек студии
          ...vhsEnc,
          save_metadata: false,
          pingpong: false,
          save_output: true,
          images: framesAll,
          audio: outAudio,
        },
        class_type: 'VHS_VideoCombine',
        _meta: { title: 'Video Combine (refine, частями)' },
      }
      return nodes
    })(),
  }
}
