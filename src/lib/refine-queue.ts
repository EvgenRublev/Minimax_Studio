/**
 * Очередь рефайна — (правка 261).
 *
 * Прежде вкладка «Рефайн» выполняла задачи напрямую: одна задача занимала
 * вкладку до конца, вторую поставить было нельзя, а об общей очереди с
 * генерациями речи не шло. Теперь рефайн «Целый»/«Частями» ставится в
 * ОБЩУЮ очередь (useGenQueue, type 'refine') рядом с генерациями и
 * продлением — задачи выполняются по одной, карточка очереди показывает
 * все, отмена работает.
 *
 * Раннер — синглтон на уровне модуля (как движок ассистента): переживает
 * переключение вкладок; в фоне сабмитит задачу, опрашивает статус/прогресс,
 * для «Частями» сшивает куски и сигналит галерее. Продление и генерация
 * ходят в ту же очередь через use-video-gen (type 'video'); единый FIFO
 * исполнения ComfyUI обеспечивает `comfy-turn.ts`.
 */
import { useGenQueue, type QueueItem } from './gen-queue-store'
import { notifyGenerationDone } from './sound' // (правка 1113)
// (правка 1058) Тип ручек тайлового режима — модуль без импортов.
import type { TesseraTileParams } from './comfy/tessera-params'
import type { AudioRefineOptions } from './comfy/audio-refine'
// (правка 1262) бэкенд латентного апскейлера ('3d'|'2d') — тип из общего модуля
import type { LatentUpscalerBackend } from './comfy/latent-upscaler'
import { acquireComfyTurn, isComfyTurnActive, stallLabel } from './comfy-turn'
import { useGalleryRefresh } from './gallery-refresh-store'
import { useMontageReturn } from './montage-return-store' // (правка 857)

export interface RefineTask {
  mode: 'whole' | 'chunks'
  /** (правка 1034) Оконный forward модели в одном латентном проходе. */
  windowed?: boolean
  /**
   * (правка 1278) Refine КАРТИНКИ: источник — PNG/JPEG из галереи «Изображения».
   * Сервер размножает кадр до 22 (PHOTO_FRAMES) и пишет PNG (SaveImage) вместо
   * mp4 — поэтому финал ищется по *.png, а сшивка/montage-возврат не нужны.
   */
  photo?: boolean
  audio?: AudioRefineOptions
  /** Оригинал из галереи (output), из которого делается рефайн. */
  source: { filename: string; subfolder: string }
  /** (правка 997) Папка сохранения результата ('' = общая). */
  outputSubfolder?: string
  /** (правка 265) Файл с диска, уже в ComfyUI input/ (через /api/comfy/upload).
      При наличии — источник, а не копия из output. */
  inputSource?: string
  /** (правка 494) 'free' — свободное разрешение: сервер считает короткую
   *  сторону из targetMp по реальным размерам источника. */
  target: 'same' | 'x2' | number | 'free'
  /** (правка 494) Цель в мегапикселях для target='free' (до 4K = 8.3 Мп). */
  targetMp?: number
  steps: number
  /** σ_start лестницы (0.1–0.95) — ползунок «сколько шума убирать». */
  sigmaStart?: number
  /** (правка 1153) Сила refiner-LoRA Open-Regenerate 2K («Детализация»). */
  refinerDetail?: number
  seed: number
  prompt: string
  chunkSeconds: number
  /** (правка 1057) «Частями по тайлам» (Tessera) — экономичный тракт для 8 ГБ. */
  tessera?: boolean
  /** (правка 1058) Ручки тайлового режима (шов/контекст/чанки/композит/
   *  референсы/гайд) — из панели «Параметры тайлов». */
  tesseraParams?: TesseraTileParams
  /** (правка 1057) 3D-апскейлер для пластинки в тайловом тракте. */
  latentUpscaler3D?: boolean
  /** (правка 1262) бэкенд латентного апскейлера ('3d'|'2d') и резкость 2D. */
  latentUpscalerBackend?: LatentUpscalerBackend
  latentUpscalerSharpness?: number
  /** (правка 315) Режим размера референсов ('match' | 'max', дефолт 'max'
   *  на сервере) — переключатель вкладки Refine. */
  refImageSize?: 'match' | 'max'
  /** (правка 407) Veda Sparse Attention + настройки ноды (из gen-store). */
  vedaAttention?: boolean
  vedaGeneratedSparsity?: string
  vedaReferenceSparsity?: string
  vedaFullAttentionLayers?: string
  vedaFullAttentionSteps?: string
  vedaVerbose?: boolean
  /** (правка 466) Sol-Attn + настройки ноды (из gen-store). */
  sparseAttention?: boolean
  sparseTau?: number
  sparseStartPercent?: number
  sparseEndPercent?: number
  sparseMinTokens?: number
  sparseExtraTokens?: number
  /** (правка 968) Low VRAM Attention / Chunk FeedForward из настроек. */
  lowVramAttention?: boolean
  chunkFeedForward?: boolean
  /** (правка 968) тюнинг Chunk FF из настроек. */
  chunkFFChunks?: number
  chunkFFThreshold?: number
  /** (правка 1089) Bounded Attention из настроек: 'auto' | 'on' | 'off'. */
  boundedAttentionMode?: 'auto' | 'on' | 'off'
  /** (правка 1313) Общий выключатель дробления: 'off' — LowVRAM/Bounded/ChunkFF
   *  и авто-окна не ставятся вовсе. */
  h3Splitting?: 'auto' | 'off'
  /** (правка 1095) head_chunks LowVRAM Attention и token_chunk bounded attention
   *  (0 = авторазмер по VRAM) — из общих настроек. */
  lowVramHeadChunks?: number
  boundedTokenChunk?: number
  /** (правка 509) Картинки-референсы от пользователя (имена в input/) —
   *  для источников с диска без метаданных. */
  refImages?: string[]
  /**
   * (правка 1175) Ассеты (RefMod) — файлы из models/refmods, которые Refine
   * подмешивает в родную референс-цепочку H3 поверх мета-референсов.
   */
  refMods?: Array<{ id: string; strength: number; copies?: number }>
  /**
   * (правка 1176) Дописывать ли описания ассетов в промпт (подсказка в формате
   * пакового prompt_hint). undefined трактуется как «да».
   */
  refModHint?: boolean
}

/** Задачи, ожидающие своей очереди (module-level — переживает вкладки). */
const tasks = new Map<string, RefineTask>()
/**
 * Ход в единой ComfyUI-очереди запрашивается СРАЗУ при постановке, а не
 * когда раннер доберётся до задачи. Иначе refine №2, поставленный раньше
 * видео, не участвовал бы в FIFO и видео могло обогнать его.
 */
const turns = new Map<string, Promise<boolean>>()
let running = false
/**
 * (правка 716) id элемента очереди, который раннер обрабатывает ПРЯМО СЕЙЧАС.
 * Позволяет sweep'у отличить живую задачу от сироты после перезагрузки
 * страницы (module-level Map обнуляется при reload, элементы очереди — нет).
 */
let activeItemId: string | null = null

/** (правка 1278) Префикс метки фото-рефайна в общей очереди. */
export const PHOTO_REFINE_LABEL = 'Refine фото'
export const AUDIO_REFINE_LABEL = 'Refine звук'
export function refineScope(item: QueueItem) {
  if (item.label.startsWith(PHOTO_REFINE_LABEL)) return 'photo'
  if (item.label.startsWith(AUDIO_REFINE_LABEL)) return 'audio'
  return 'video'
}

/** (правка 1454) Звук всегда возвращает свой MP4. Не сшиваем куски и не заменяем шот монтажа. */
function finishAudio(id: string, outputs?: Array<{ type?: string; filename: string }>) {
  const queue = useGenQueue.getState()
  if (!outputs?.some(o => o.type === 'output' && /^Minimax_Studio_refine_audio_.*\.mp4$/i.test(o.filename))) {
    queue.setStatus(id, 'error', 'ComfyUI не вернул видео с новой дорожкой')
    return
  }
  queue.setStatus(id, 'done')
  queue.setProgress(id, 100, 100)
  notifyGenerationDone()
  useGalleryRefresh.getState().bump()
}

/** Поставить рефайн в общую очередь. Возвращает id элемента очереди. */
export function enqueueRefine(task: RefineTask): string {
  // (правка 1278) у фото-рефайна свой префикс метки: QueueIndicator и карточка
  // статуса отличают его от видео-рефайна по этому же префиксу.
  const label = task.photo ? PHOTO_REFINE_LABEL : task.audio ? AUDIO_REFINE_LABEL : 'Refine'
  const id = useGenQueue.getState().enqueue('refine', `${label}: ${task.source.filename}`)
  tasks.set(id, task)
  turns.set(id, acquireComfyTurn(id))
  kick()
  return id
}


/** Все активные элементы очереди типа «рефайн». */
export function activeRefineItems(items: QueueItem[]): QueueItem[] {
  return items.filter(
    (i) => i.type === 'refine' && (i.status === 'submitting' || i.status === 'queued' || i.status === 'running'),
  )
}

/** Отменить все активные рефайны (кнопка «Остановить» на вкладке). */
/**
 * (правка 1278) Отмена активных задач.
 * `scope` — чтобы кнопка «Остановить» на вкладке фото-Refine не снимала
 * видеорефайн (и наоборот): тип очереди у них общий — 'refine'.
 */
export async function cancelActiveRefines(scope?: 'photo' | 'video' | 'audio'): Promise<void> {
  const { setStatus } = useGenQueue.getState()
  const byScope = (item: QueueItem) => !scope || refineScope(item) === scope
  for (const item of activeRefineItems(useGenQueue.getState().items).filter(byScope)) {
    setStatus(item.id, 'cancelled')
    // (правка 334) Ожидающая очереди задача — из Map тоже: иначе запись-
    // сирота оставалась навсегда (раннер её не возьмёт — элемент cancelled).
    tasks.delete(item.id)
    turns.delete(item.id)
    if (item.promptId) {
      try {
        await fetch('/api/comfy/cancel', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt_id: item.promptId }),
        })
      } catch { /* ignore */ }
    }
  }
}

/**
 * (правки 329/334) Отмена ОДНОГО рефайна из QueueIndicator: статус cancelled,
 * запись из Map (у ещё не запущенной) и отмена в ComfyUI по prompt_id.
 */
export async function cancelRefineItem(id: string): Promise<void> {
  const { setStatus } = useGenQueue.getState()
  const item = useGenQueue.getState().items.find((i) => i.id === id)
  tasks.delete(id)
  turns.delete(id)
  setStatus(id, 'cancelled')
  if (item?.promptId) {
    try {
      await fetch('/api/comfy/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt_id: item.promptId }),
      })
    } catch { /* ignore */ }
  }
}

function kick() {
  if (running) return
  running = true
  void runLoop().finally(() => {
    running = false
    // За время выполнения могли добавиться новые задачи — крутим дальше.
    if (activeRefineItems(useGenQueue.getState().items).some((i) => tasks.has(i.id))) kick()
  })
}

async function runLoop(): Promise<void> {
  for (;;) {
    const item = useGenQueue
      .getState()
      .items.find(
        (i) =>
          i.type === 'refine' &&
          (i.status === 'submitting' || i.status === 'queued') &&
          tasks.has(i.id),
      )
    if (!item) return
    const task = tasks.get(item.id)!
    tasks.delete(item.id)

    try {
      // (правка 716) Помечаем элемент как «в работе» — sweep не считает его
      // сиротой и не запускает второго финализатора.
      activeItemId = item.id
      await runTask(item.id, task)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (!isCancelled(item.id)) useGenQueue.getState().setStatus(item.id, 'error', msg)
    } finally {
      if (activeItemId === item.id) activeItemId = null
    }
  }
}

const isCancelled = (id: string) =>
  useGenQueue.getState().items.find((i) => i.id === id)?.status === 'cancelled'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * (правка 952) Сторож раннера Refine.
 *
 * Глобальный comfy-turn отпускает ХОД очереди через 3 часа без прогресса,
 * но раннер Refine сериализован собственным флагом `running` + `runTask()`:
 * если ComfyUI залип на задаче (бесконечный сэмплер, дедлок ноды), этот
 * цикл опроса крутился вечно, и ВСЕ следующие рефайны стояли в очереди, хотя
 * шлюз уже был свободен. Теперь 3 часа без изменения процента у running-
 * задачи — честная ошибка, раннер переходит к следующей.
 *
 * (правка 962) 30 минут → 3 часа — вместе с HOLDER_STALL_MS: «Частями» на
 * 4K и длинные montage считают дольше получаса, и сторож обрывал живую
 * задачу, хотя прогресс в ComfyUI шёл.
 */
const REFINE_STALL_MS = 3 * 60 * 60 * 1000

async function runTask(id: string, task: RefineTask): Promise<void> {
  const q = () => useGenQueue.getState()

  // Ход уже запрошен в enqueueRefine — ждём его здесь, сохраняя глобальный
  // порядок постановки. Отменённая в ожидании задача просто выходит.
  const turn = turns.get(id)
  const granted = turn ? await turn : true
  turns.delete(id)
  if (!granted || !isComfyTurnActive(id) || isCancelled(id)) return

  q().setStatus(id, 'submitting')

  // (правка 264) Время генерации для сайдкара итогового файла:
  // от отправки в ComfyUI до done (генерация + для «Частями» сшивка).
  const t0 = Date.now()

  const res = await fetch('/api/comfy/refine', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sourceFilename: task.source.filename,
      sourceSubfolder: task.source.subfolder,
      // (правка 1278) фото-Refine — отдельная серверная ветка (PNG на выходе)
      ...(task.photo === true ? { photoMode: true } : {}),
      ...(task.audio && { audio: task.audio }),
      ...(task.outputSubfolder != null ? { outputSubfolder: task.outputSubfolder } : {}),
      ...(task.inputSource ? { inputSource: task.inputSource } : {}),
      // (правка 494) free-режим: сервер конвертирует Мп в короткую сторону
      target: task.target === 'free' ? 'same' : task.target,
      ...(task.target === 'free' && task.targetMp ? { targetMp: task.targetMp } : {}),
      steps: task.steps,
      ...(task.sigmaStart ? { sigmaStart: task.sigmaStart } : {}),
      // (правка 1153) refiner-LoRA — только в рефайне
      ...(task.refinerDetail != null ? { refinerDetail: task.refinerDetail } : {}),
      seed: task.seed,
      prompt: task.prompt.trim() ? task.prompt.trim() : undefined,
      refImageSize: task.refImageSize ?? 'match', // (правка 1117) дефолт Match
      // (правка 407) Veda + настройки ноды — только при включённом тоггле
      ...(task.vedaAttention === true && {
        vedaAttention: true,
        vedaGeneratedSparsity: task.vedaGeneratedSparsity,
        vedaReferenceSparsity: task.vedaReferenceSparsity,
        vedaFullAttentionLayers: task.vedaFullAttentionLayers,
        vedaFullAttentionSteps: task.vedaFullAttentionSteps,
        vedaVerbose: task.vedaVerbose === true,
      }),
      // (правка 466) Sol-Attn + настройки ноды — только при включённом тоггле
      ...(task.sparseAttention === true && {
        sparseAttention: true,
        sparseTau: task.sparseTau,
        sparseStartPercent: task.sparseStartPercent,
        sparseEndPercent: task.sparseEndPercent,
        sparseMinTokens: task.sparseMinTokens,
        sparseExtraTokens: task.sparseExtraTokens,
      }),
      // (правка 1431) «Частями» — это mode:'whole' + windowed:true (один
      // проход с окнами Context Windows), поэтому длину части надо слать и
      // в этом сочетании: раньше chunkSeconds уходил только при
      // mode==='chunks' (старый тракт), и выбор «2/3/5/8 с» из панели терялся —
      // сервер брал дефолт 5 с.
      ...(task.photo === true
        ? {}
        : task.mode === 'chunks'
          ? { mode: 'chunks', chunkSeconds: task.chunkSeconds }
          : task.windowed === true
            ? { chunkSeconds: task.chunkSeconds }
            : {}),
      ...(task.photo !== true && task.windowed === true && { windowed: true }),
      // (правка 1057) «по тайлам» — только вместе с «Частями» (windowed)
      ...(task.windowed === true && task.tessera === true && { tessera: true }),
      // (правка 1058) ручки тайлового режима — только вместе с тайлами
      ...(task.windowed === true && task.tessera === true && task.tesseraParams
        ? { tesseraParams: task.tesseraParams }
        : {}),
      ...(task.latentUpscaler3D !== undefined && { latentUpscaler3D: task.latentUpscaler3D }),
      // (правка 1262) бэкенд апскейлера и резкость — та же прокидка, что у флага
      ...(task.latentUpscalerBackend !== undefined && { latentUpscalerBackend: task.latentUpscalerBackend }),
      ...(task.latentUpscalerSharpness !== undefined && { latentUpscalerSharpness: task.latentUpscalerSharpness }),
      // (правка 1175) ассеты (RefMod) — только когда реально выбраны
      ...(task.refMods && task.refMods.length > 0 ? { refMods: task.refMods } : {}),
      // (правка 1176) флаг подсказки из описаний ассетов
      ...(task.refMods && task.refMods.length > 0 ? { refModHint: task.refModHint !== false } : {}),
      // (правка 968) тогглы оптимизаций из настроек — иначе Refine всегда
      // включал LowVRAM/Chunk FF, даже если пользователь их выключил.
      ...(task.lowVramAttention !== undefined && { lowVramAttention: task.lowVramAttention }),
      ...(task.chunkFeedForward !== undefined && { chunkFeedForward: task.chunkFeedForward }),
      ...(task.chunkFFChunks !== undefined && { chunkFFChunks: task.chunkFFChunks }),
      ...(task.chunkFFThreshold !== undefined && { chunkFFThreshold: task.chunkFFThreshold }),
      // (правка 1089) bounded attention — настройка из «Оптимизация VRAM»
      ...(task.boundedAttentionMode !== undefined && { boundedAttentionMode: task.boundedAttentionMode }),
    // (правка 1313) общий выключатель дробления
    ...(task.h3Splitting !== undefined && { h3Splitting: task.h3Splitting }),
      // (правка 1095) размеры кусков attention-цепочки из общих настроек
      ...(task.lowVramHeadChunks !== undefined && { lowVramHeadChunks: task.lowVramHeadChunks }),
      ...(task.boundedTokenChunk !== undefined && { boundedTokenChunk: task.boundedTokenChunk }),
      // (правка 509) Референсы от пользователя (источник с диска)
      ...(task.refImages && task.refImages.length > 0 && { refImages: task.refImages }),
    }),
  })
  const data = (await res.json()) as {
    prompt_id?: string
    error?: string
    chunks?: number
    /** Промпт, который сервер реально подал в воркфлоу (мета исходника +
     *  её картинки-референсы резолвятся на сервере) — для сайдкара сшивки. */
    promptUsed?: string
  }
  if (!res.ok || data.error) {
    throw new Error(data.error || `HTTP ${res.status}`)
  }
  const promptId = data.prompt_id
  if (!promptId) throw new Error('ComfyUI не вернул prompt_id')

  // Отменили/удалили очередь, пока POST был в полёте: задача уже принята
  // ComfyUI — гасим её и не запускаем поллинг-сироту.
  if (!isComfyTurnActive(id) || isCancelled(id)) {
    try {
      await fetch('/api/comfy/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt_id: promptId }),
      })
    } catch { /* ignore */ }
    return
  }

  q().setPromptId(id, promptId)
  q().setStatus(id, 'queued')

  // ── Опрос статуса + прогресса (как awaitJobDone прежней вкладки) ──
  let unknownStreak = 0
  // (правка 952) последний реальный сдвиг прогресса (running без изменений = залип)
  let lastPct = -1
  let lastAdvance = Date.now()
  for (;;) {
    if (isCancelled(id)) return
    await sleep(1500)
    let s: { status?: string; detail?: string; outputs?: Array<{ filename: string; subfolder?: string; type?: string }> }
    try {
      const r = await fetch(`/api/comfy/status?prompt_id=${encodeURIComponent(promptId)}`)
      if (!r.ok) throw new Error(`status ${r.status}`)
      s = await r.json()
    } catch {
      if (++unknownStreak >= 20) throw new Error('ComfyUI не отвечает (30 с подряд)')
      continue
    }
    // (правка 552) Перепроверка после await: отмена могла прийти, пока запрос
    // был в полёте. ComfyUI помечает прерванный промпт как 'error' — без
    // этой проверки статус «Отменено» перекатывался в «Ошибка».
    if (isCancelled(id)) return
    // (правка 552) Сброс счётчика unknown — ТОЛЬКО при достоверном статусе.
    // Раньше сброс стоял в try-блоке (любой HTTP-200) и обнулял счётчик
    // ПЕРЕД проверкой status:'unknown' — при «отвечает, но задачи нет»
    // (ComfyUI перезапущен / промпт удалён из очереди) счётчик никогда не
    // дорастал до 20, таймаут «Задача не найдена» был мёртв, цикл опроса
    // висел вечно и блокировал всю очередь рефайна (running = true в kick()).
    if (s.status !== 'unknown') unknownStreak = 0
    if (s.status === 'running' && q().items.find((i) => i.id === id)?.status !== 'running') {
      q().setStatus(id, 'running')
      lastAdvance = Date.now()
    }
    if (s.status === 'running' || s.status === 'queued') {
      try {
        const pr = await fetch(`/api/comfy/progress?prompt_id=${encodeURIComponent(promptId)}`)
        if (pr.ok) {
          const pd = await pr.json()
          // Сотни шагов могут укладываться в один округлённый процент.
          if (Number.isFinite(pd.lastEventMs) && pd.lastEventMs >= 0) {
            lastAdvance = Math.max(lastAdvance, Date.now() - pd.lastEventMs)
          }
          if (pd.progress && typeof pd.progress.percent === 'number') {
            q().setProgress(id, pd.progress.percent, 100)
            // (правка 952) процент сдвинулся — задача жива, отсчёт сторожа заново.
            if (pd.progress.percent !== lastPct) {
              lastPct = pd.progress.percent
              lastAdvance = Date.now()
            }
          }
        }
      } catch { /* non-critical */ }
      // (правка 952) ComfyUI отвечает 'running', но прогресса нет 3 часа:
      // не держим очередь рефайна вечно (остальные задачи ждут этот runTask).
      if (s.status === 'running' && Date.now() - lastAdvance > REFINE_STALL_MS) {
        const msg = `Нет прогресса ${stallLabel(REFINE_STALL_MS)} — задача снята с очереди рефайна ` +
          '(подробности в «Консоли»; ComfyUI мог ещё работать)'
        console.warn(`[refine] ${msg} prompt=${promptId.slice(0, 8)}`)
        throw new Error(msg)
      }
      continue
    }
    if (s.status === 'error') throw new Error(s.detail || 'Ошибка выполнения')
    if (s.status === 'unknown') {
      if (++unknownStreak >= 20) throw new Error('Задача не найдена в ComfyUI')
      continue
    }
    if (s.status !== 'done') continue

    // ── done ──
    if (task.audio) return finishAudio(id, s.outputs)
    // (правка 1278) Фото-Refine: результат — PNG из SaveImage. Ни сшивки, ни
    // mp4-поиска, ни возврата в монтажку (там ждут видео) здесь быть не должно.
    if (task.photo === true) {
      const png = (s.outputs || []).find(
        (o) => o.type === 'output' && /Minimax_Studio_refine.*[.]png$/i.test(o.filename),
      )
      if (!png) throw new Error('ComfyUI не вернул картинку рефайна')
      if (isCancelled(id)) return
      q().setStatus(id, 'done')
      q().setProgress(id, 100, 100)
      notifyGenerationDone() // (правка 1113)
      useGalleryRefresh.getState().bump()
      return
    }
    // (правка 857) имя чистовика нужно и для возврата в монтажку
    let finalFile: { filename: string; subfolder: string } | null = null
    if (task.mode === 'chunks') {
      // (правка 311) Новый воркфлоу (правка 314 в refine-template.ts) склеивает
      // окна В ЛАТЕНТЕ и отдаёт ОДИН файл Minimax_Studio_refine_* — ffmpeg-
      // сшивка и повторное кодирование больше не нужны, мета пишется
      // сервером (recordPendingMetaRaw в /api/comfy/refine → финализация в
      // /api/comfy/status на done), как в режиме «Целиком».
      // LEGACY-путь: если в outputs пришли refinepart_* (старый воркфлоу) —
      // сортируем по номеру окна и сшиваем жёсткой конкатенацией, как раньше.
      const parts = (s.outputs || [])
        .filter((o) => o.type === 'output' && /refinepart.*[.]mp4$/i.test(o.filename))
        .sort((a, b) => {
          // (правка 310) Индекс окна явно в префиксе: refinepart_0, refinepart_1, …
          const num = (f: string) => {
            const m = f.match(/refinepart_(\d+)/i)
            return m ? parseInt(m[1], 10) : 0
          }
          return num(a.filename) - num(b.filename)
        })
      if (!parts.length) {
        // Новый путь: один файл результата, ничего сшивать не надо.
        const single = (s.outputs || []).find(
          (o) => o.type === 'output' && /Minimax_Studio_refine(?!part).*[.]mp4$/i.test(o.filename),
        )
        if (!single) throw new Error('ComfyUI не вернул файл рефайна')
        finalFile = { filename: single.filename, subfolder: single.subfolder || '' }
        if (isCancelled(id)) return
      } else {
      if (isCancelled(id)) return
      q().setMessage(id, 'Сшивка кусков…')
      // (правка 272) Латент-цепочка: куски без дублей (голова срезана),
      // стыки непрерывны — жёсткая concat. (правка 311) LEGACY: только для
      // воркфлоу старого образца с покусочными refinepart_*.
      const st = await fetch('/api/comfy/refine/stitch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chunkFiles: parts.map((o) => ({ filename: o.filename, subfolder: o.subfolder || '' })),
          audioSource: { filename: task.source.filename, subfolder: task.source.subfolder },
          outSubfolder: task.outputSubfolder ?? task.source.subfolder ?? '',
          hard: true,
          meta: {
            // Сервер уже резолвил промпт (мета исходника + картинки) —
            // в сайдкар итога пишем его, а не сырое поле задачи.
            prompt: data.promptUsed || task.prompt,
            model_type: 'minimax_h3_ref2va',
            workflow: 'refine-chunks-latent-chain',
            generation_mode: 'refine',
            refine_mode: 'chunks',
            source_video: { filename: task.source.filename, subfolder: task.source.subfolder },
            steps: task.steps,
            sigma_start: task.sigmaStart,
    refiner_detail: task.refinerDetail, // (правка 1153)
            seed: task.seed,
            chunks: parts.length,
            // (правка 407) veda-настройки — «Повторить» восстанавливает
            ...(task.vedaAttention === true && {
              veda_attention: true,
              veda_generated_sparsity: task.vedaGeneratedSparsity ?? '90%',
              veda_reference_sparsity: task.vedaReferenceSparsity ?? '90%',
              veda_full_attention_layers: task.vedaFullAttentionLayers ?? '',
              veda_full_attention_steps: task.vedaFullAttentionSteps ?? '',
              veda_verbose: task.vedaVerbose === true,
            }),
            // (правка 264) Время генерации: submit → done (+ сшивка кусков).
            generation_time: Math.max(1, Math.round((Date.now() - t0) / 1000)),
          },
        }),
      })
      const sd = (await st.json()) as { error?: string; filename?: string; subfolder?: string }
      if (!st.ok || sd.error) throw new Error(sd.error || `HTTP ${st.status}`)
      if (sd.filename) finalFile = { filename: sd.filename, subfolder: sd.subfolder || '' }
      }
    }
    // (правка 857) режим «Целый»: чистовик — единственный файл результата
    if (!finalFile) {
      const whole = (s.outputs || []).find(
        (o) => o.type === 'output' && /Minimax_Studio_refine(?!part).*[.]mp4$/i.test(o.filename),
      )
      if (whole) finalFile = { filename: whole.filename, subfolder: whole.subfolder || '' }
    }
    // (правка 857) монтажка ждёт этот файл — кладём в «прибывшие», MontageView
    // подменит им шот, с которого клип отправляли в Refine
    if (finalFile) {
      useMontageReturn.getState().noteArrival({
        ...finalFile,
        sourceFilename: task.source.filename,
        sourceSubfolder: task.source.subfolder || '',
      })
    }
    q().setStatus(id, 'done')
    q().setProgress(id, 100, 100)
    notifyGenerationDone() // (правка 1113)
    useGalleryRefresh.getState().bump()
    return
  }
}

/**
 * Чистка после перезагрузки страницы: задачи очереди пережили reload
 * (persist), а их Runtime (Map задач / раннер) — нет. Отмечаем честной
 * ошибкой: файлы могли успеть сгенерироваться на сервере.
 * Вызывается с монтирования вкладки «Рефайн».
 */
/**
 * Чистка после перезагрузки страницы: задачи очереди пережили reload
 * (persist), а их Runtime (Map задач / раннер) — нет. Отмечаем честной
 * ошибкой: файлы могли успеть сгенерироваться на сервере.
 * Вызывается с монтирования вкладки «Рефайн».
 */
export function sweepOrphanRefineItems(): void {
  const { items, setStatus } = useGenQueue.getState()
  for (const it of items) {
    if (it.type !== 'refine') continue
    // (правка 1420) MCP-Refine ведёт глобальный поллер очереди: раннер
    // refine-queue его не создавал, поэтому не считаем задачу сиротой.
    if (it.origin === 'mcp') continue
    if (it.status !== 'submitting' && it.status !== 'queued' && it.status !== 'running') continue
    // (правка 716) Живая задача — та, что в очереди (tasks) или которую
    // раннер обрабатывает прямо сейчас (activeItemId). Раньше sweep
    // запускал recoverOrphanRefineItem для ЛЮБОГО элемента с prompt_id, в
    // том числе для идущей прямо сейчас задачи: получались ДВА поллера на
    // одном промпте, оба вызывали /api/comfy/refine/stitch → чанки
    // склеивались дважды, а два выхода писались параллельно.
    if (tasks.has(it.id) || it.id === activeItemId) continue
    // У активной задачи с prompt_id статус доведёт глобальный поллер
    // очереди (queue-indicator): файлы могли сохраниться. А вот ещё не
    // отправленные (без prompt_id) — потеряны вместе с задачей.
    if (!it.promptId) {
      setStatus(it.id, 'error', 'Страница перезагружена — задача не была отправлена. Запустите заново.')
    } else {
      // (правка 332) Задача с prompt_id: доводим до конца сами. Раньше её
      // done ставил глобальный поллер queue-indicator — БЕЗ legacy-stitch
      // покусочных refinepart_* и без bump галереи («Готово» без сшитого
      // файла). Теперь финализация refine-элементов — только здесь/в раннере.
      void recoverOrphanRefineItem(it).catch((err) => {
        console.warn('[refine-queue] recoverOrphanRefineItem failed:', err instanceof Error ? err.message : String(err))
      })
    }
  }
}

/* (правка 332) Восстановление refine-задачи после перезагрузки страницы.
 * Раннер (tasks Map) пережить reload не может, но задача в ComfyUI жива.
 * Опрашиваем статус; на done:
 *  • один файл Minimax_Studio_refine_* (новый воркфлоу) — просто done + bump;
 *  • refinepart_* (legacy) — сшиваем через /api/comfy/refine/stitch, как
 *    делал раннер: исходник и мета берём из сайдкара куска (его пишет
 *    pending-meta статусного роута на 'done' — recordPendingMetaRaw в
 *    /api/comfy/refine содержит source_video). Нет сайдкара — честная
 *    ошибка с понятным текстом, а не молчаливое «Готово». */
const orphanRecovery = new Set<string>()

/**
 * (правка 857) Возврат в монтажку после перезагрузки страницы: у задачи нет
 * живой RefineTask, поэтому исходник берём из сайдкара результата
 * (source_video пишет финализация pending-meta).
 */
async function noteArrivalFromMeta(file: { filename: string; subfolder: string }): Promise<void> {
  try {
    const p = `${file.subfolder ? file.subfolder + '/' : ''}${file.filename}`
    const r = await fetch(`/api/comfy/meta?path=${encodeURIComponent(p)}`)
    if (!r.ok) return
    const m = (await r.json()) as { source_video?: { filename?: string; subfolder?: string } }
    if (!m?.source_video?.filename) return
    useMontageReturn.getState().noteArrival({
      filename: file.filename,
      subfolder: file.subfolder || '',
      sourceFilename: m.source_video.filename,
      sourceSubfolder: m.source_video.subfolder || '',
    })
  } catch { /* не критично: замена просто не произойдёт */ }
}

async function recoverOrphanRefineItem(item: QueueItem): Promise<void> {
  const promptId = item.promptId
  if (!promptId || orphanRecovery.has(promptId)) return
  orphanRecovery.add(promptId)
  const q = () => useGenQueue.getState()
  try {
    let unknownStreak = 0
    // (правка 952) та же защита, что у живого раннера: восстановление после
    // перезагрузки не должно опрашивать зависшую задачу вечно.
    let lastPct = -1
    let lastAdvance = Date.now()
    for (;;) {
      const cur = q().items.find((i) => i.id === item.id)
      if (!cur || cur.status === 'cancelled') return
      await sleep(2000)
      if (isCancelled(item.id)) return
      let s: {
        status?: string
        detail?: string
        outputs?: Array<{ filename: string; subfolder?: string; type?: string }>
      }
      try {
        const r = await fetch(`/api/comfy/status?prompt_id=${encodeURIComponent(promptId)}`)
        if (!r.ok) throw new Error(`status ${r.status}`)
        s = await r.json()
      } catch {
        if (isCancelled(item.id)) return
        if (++unknownStreak >= 20) {
          q().setStatus(item.id, 'error', 'ComfyUI не отвечает после перезагрузки страницы')
          return
        }
        continue
      }
      if (isCancelled(item.id)) return
      if (s.status === 'running' || s.status === 'queued') {
        unknownStreak = 0
        if (s.status === 'queued') lastAdvance = Date.now()
        try {
          const pr = await fetch(`/api/comfy/progress?prompt_id=${encodeURIComponent(promptId)}`)
          if (pr.ok) {
            const pd = await pr.json()
            if (Number.isFinite(pd.lastEventMs) && pd.lastEventMs >= 0) {
              lastAdvance = Math.max(lastAdvance, Date.now() - pd.lastEventMs)
            }
            if (pd.progress && typeof pd.progress.percent === 'number') {
              q().setProgress(item.id, pd.progress.percent, 100)
              if (pd.progress.percent !== lastPct) {
                lastPct = pd.progress.percent
                lastAdvance = Date.now()
              }
            }
          }
        } catch { /* non-critical */ }
        if (s.status === 'running' && Date.now() - lastAdvance > REFINE_STALL_MS) {
          q().setStatus(item.id, 'error', `Нет прогресса ${stallLabel(REFINE_STALL_MS)} после перезагрузки — отслеживание остановлено`)
          return
        }
        continue
      }
      if (s.status === 'unknown') {
        if (++unknownStreak >= 20) {
          q().setStatus(item.id, 'error', 'Задача не найдена в ComfyUI (сервер был перезапущен)')
          return
        }
        continue
      }
      if (s.status === 'error') {
        q().setStatus(item.id, 'error', s.detail || 'Ошибка выполнения')
        return
      }
      if (s.status !== 'done') continue

      // ── done ──
      if (refineScope(item) === 'audio') return finishAudio(item.id, s.outputs)
      const parts = (s.outputs || [])
        .filter((o) => o.type === 'output' && /refinepart.*[.]mp4$/i.test(o.filename))
        .sort((a, b) => {
          const num = (f: string) => {
            const m = f.match(/refinepart_(\d+)/i)
            return m ? parseInt(m[1], 10) : 0
          }
          return num(a.filename) - num(b.filename)
        })
      if (!parts.length) {
        // Новый воркфлоу: один файл, сшивать нечего.
        // (правка 857) монтажка: чистовик прибыл — исходник берём из меты
        const single = (s.outputs || []).find(
          (o) => o.type === 'output' && /Minimax_Studio_refine(?!part).*[.]mp4$/i.test(o.filename),
        )
        if (single) await noteArrivalFromMeta({ filename: single.filename, subfolder: single.subfolder || '' })
        q().setStatus(item.id, 'done')
        q().setProgress(item.id, 100, 100)
        notifyGenerationDone() // (правка 1113)
        useGalleryRefresh.getState().bump()
        return
      }

      // LEGACY: куски refinepart_* — сшиваем.
      q().setMessage(item.id, 'Сшивка кусков…')
      // Исходник и промпт — из сайдкара первого куска (pending-meta пишет
      // их на 'done' даже без живого браузера).
      let source: { filename: string; subfolder: string } | null = null
      let promptUsed = ''
      try {
        const metaPath = `${parts[0].subfolder ? parts[0].subfolder + '/' : ''}${parts[0].filename}`
        const mr = await fetch(`/api/comfy/meta?path=${encodeURIComponent(metaPath)}`)
        if (mr.ok) {
          const m = (await mr.json()) as {
            source_video?: { filename?: string; subfolder?: string }
            prompt?: string
          }
          if (m?.source_video?.filename) {
            source = {
              filename: m.source_video.filename,
              subfolder: m.source_video.subfolder ?? '',
            }
          }
          if (typeof m?.prompt === 'string') promptUsed = m.prompt
        }
      } catch { /* ниже — честная ошибка */ }
      if (!source) {
        q().setStatus(
          item.id,
          'error',
          'Рефайн «Частями» завершён, но страница была перезагружена: куски refinepart_* остались несшитыми (исходник не найден в метаданных кусков). Запустите рефайн заново.',
        )
        return
      }
      // stitch резолвит audioSource только в output/: у рефайна с диска
      // (inputSource) исходник лежит в input/ — тогда якорем существования
      // файла служит первый кусок (hard-склейка берёт звук из самих кусков).
      const audioSource =
        source.subfolder === 'input'
          ? { filename: parts[0].filename, subfolder: parts[0].subfolder || '' }
          : source
      const st = await fetch('/api/comfy/refine/stitch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chunkFiles: parts.map((o) => ({ filename: o.filename, subfolder: o.subfolder || '' })),
          audioSource,
          outSubfolder: source.subfolder === 'input' ? '' : source.subfolder,
          hard: true,
          meta: {
            prompt: promptUsed,
            model_type: 'minimax_h3_ref2va',
            workflow: 'refine-chunks-latent-chain',
            generation_mode: 'refine',
            refine_mode: 'chunks',
            source_video: source,
            chunks: parts.length,
            recovered_after_reload: true,
          },
        }),
      })
      const sd = (await st.json().catch(() => ({}))) as { error?: string; filename?: string; subfolder?: string }
      if (!st.ok || sd.error) {
        q().setStatus(
          item.id,
          'error',
          `Сшивка кусков после перезагрузки не удалась: ${sd.error || `HTTP ${st.status}`}. Куски refinepart_* остались в галерее.`,
        )
        return
      }
      // (правка 857) монтажка: сшитый чистовик прибыл
      if (sd.filename) {
        useMontageReturn.getState().noteArrival({
          filename: sd.filename,
          subfolder: sd.subfolder || '',
          sourceFilename: source.filename,
          sourceSubfolder: source.subfolder || '',
        })
      }
      q().setStatus(item.id, 'done')
      q().setProgress(item.id, 100, 100)
      notifyGenerationDone() // (правка 1113)
      useGalleryRefresh.getState().bump()
      return
    }
  } finally {
    orphanRecovery.delete(promptId)
  }
}
