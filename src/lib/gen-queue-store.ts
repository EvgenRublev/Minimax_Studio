/**
 * Global generation queue store (Zustand, persisted to localStorage).
 *
 * Tracks all active/recent generations across all tabs so that:
 *   - The QueueIndicator can show overall status
 *   - Each item has its own progress tracking
 *   - Auto-cleanup removes finished items after a timeout
 *
 * ComfyUI-режимы (video/refine/controlnet/fps/tile-upscale/face-refine)
 * сериализуются единым FIFO-шлюзом `comfy-turn.ts`; параллельно может идти
 * только отдельный DLSS Upscale (`upscale`).
 *
 * Persisted so the queue (and its ComfyUI prompt_ids) survives a page
 * reload — useVideoGen re-attaches polling for active items on mount.
 * On rehydrate, finished items and anything older than MAX_AGE_MS are
 * dropped (their auto-remove timers don't survive the reload).
 */
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
// (правка 1069) Цвета — из общего источника, того же, что у сайдбара.
import { MODE_COLOR } from './mode-colors'

/* ──────────────────── Types ──────────────────── */

export type QueueItemType =
  | 'music'
  | 'sound'
  | 'video'
  | 'refine'
  | 'upscale'
  | 'controlnet'
  | 'fps'
  | 'tile-upscale'
  | 'face-refine'
  // (правка 1350) Создание/пересборка ассета (VAE-энкод в ComfyUI) — тоже
  // задача ComfyUI и обязана встать в общую очередь, а не лететь напрямую.
  | 'refmod'
export type QueueItemStatus = 'submitting' | 'queued' | 'running' | 'done' | 'error' | 'cancelled'

export interface QueueItem {
  id: string
  type: QueueItemType
  label: string
  promptId: string | null
  status: QueueItemStatus
  progressValue: number
  progressMax: number
  error: string | null
  /** Real-time status message from the backend (e.g. "Downloading model..."). */
  message: string | null
  createdAt: number
  /** (правка 587) Фактическое время старта выполнения (при переходе в running). */
  startedAt?: number | null
  completedAt: number | null
  /** (правка 331) Токен inflight-восстановления: фронт генерит на submit и
   *  шлёт в POST /generate; сервер журналирует token → prompt_id. После
   *  перезагрузки во время POST фронт по токену находит prompt_id. */
  clientToken?: string | null
  /** (правка 1202) Пропорция канвы (w/h) этой задачи, записанная в момент
   *  нажатия «Генерировать». Живая карточка превью обязана держать форму
   *  СВОЕГО прогона: без снимка она начинала менять геометрию, если
   *  соотношение сторон меняли уже во время генерации. */
  previewAspect?: number
  /** (правка 1413) Задача запущена внешним MCP-агентом и добавлена UI-синком. */
  origin?: 'mcp'
  /** (правка 1413) id собираемого ассета — для MCP-задачи типа refmod. */
  assetId?: string
  /** (правка 1422) Сводка настроек, с которыми агент запустил задачу. */
  mcpSettings?: string
  /** (правка 1422) Имя MCP-инструмента, создавшего задачу. */
  mcpTool?: string
}

/* ──────────────────── Accent colors ──────────────────── */

export const TYPE_ACCENT: Record<QueueItemType, string> = {
  // (редизайн MINIMAL, правка UI-M4) тот же спокойный акцент, что у режимов
  music: MODE_COLOR.generate,
  sound: MODE_COLOR.generate,
  // (правка 1069) Дальше — ровно цвета вкладок из MODE_COLOR. До правки
  // очередь жила своей копией палитры и разъехалась с сайдбаром.
  video: MODE_COLOR.generate,
  refine: MODE_COLOR.refine, // (правка 261) рефайн в общей очереди
  upscale: MODE_COLOR.upscale, // (правка 262) upscale в общей очереди
  controlnet: MODE_COLOR.controlnet, // (правка 512) ControlNet в общей очереди
  fps: MODE_COLOR.fps, // (правка 554) FPS (frame interpolation) в общей очереди
  'tile-upscale': MODE_COLOR['tile-upscale'],
  'face-refine': MODE_COLOR['face-refine'],
  // (правка 1350) Цвет вкладки «Ассеты» — тот же янтарный, что у библиотеки.
  refmod: MODE_COLOR.assets,
}

export const TYPE_LABEL: Record<QueueItemType, string> = {
  music: 'Музыка',
  sound: 'Звук',
  video: 'Видео',
  refine: 'Рефайн',
  upscale: 'Апскейл',
  controlnet: 'ControlNet', // (правка 512)
  fps: 'FPS', // (правка 554)
  'tile-upscale': 'Tile Upscale',
  'face-refine': 'Face Refine',
  refmod: 'Ассет', // (правка 1350)
}

/* ──────────────────── Auto-cleanup ──────────────────── */

const AUTO_REMOVE_DONE_MS = 30000
// (фикс Phase 4) 10 с → 30 с: ошибка исчезала мгновенно, пользователь не
// успевал прочитать сообщение. 30 с — достаточно, чтобы увидеть причину.
const AUTO_REMOVE_ERROR_MS = 30000
/** Rehydrated items older than this are dropped (stale across sessions). */
const MAX_AGE_MS = 24 * 60 * 60 * 1000

/** (правка 932) «Отправка» без prompt_id и без clientToken — это карточка,
 *  чей submit-контекст умер (перезагрузка/старый баг шлюза). В ComfyUI такой
 *  задачи нет: держать её в очереди вечно смысла нет. */
const SUBMIT_GHOST_MS = 2 * 60 * 1000

/** (правка 951) Все известные типы очереди: старые записи удалённого режима
 *  «Изображение» (type 'image') не должны попадать в UI после обновления —
 *  иначе TYPE_ICON/TYPE_LABEL дадут undefined и карточка упадёт. */
const KNOWN_TYPES: ReadonlySet<QueueItemType> = new Set<QueueItemType>([
  'music', 'sound', 'video', 'refine', 'upscale', 'controlnet', 'fps', 'tile-upscale', 'face-refine',
  'refmod', // (правка 1350) иначе rehydrate выбросит карточку создания ассета
])

/** Drop finished + stale items when rehydrating from localStorage. */
function rehydrateItems(persisted: unknown): QueueItem[] {
  const items = (persisted as { items?: QueueItem[] } | null)?.items
  if (!Array.isArray(items)) return []
  const now = Date.now()
  return items.filter(
    (i) =>
      KNOWN_TYPES.has(i.type) &&
      (i as { type?: string }).type !== 'inpaint' &&
      now - i.createdAt < MAX_AGE_MS &&
      i.status !== 'done' &&
      i.status !== 'error' &&
      i.status !== 'cancelled' &&
      !(
        (i.status === 'submitting' || i.status === 'queued') &&
        !i.promptId &&
        !i.clientToken &&
        now - i.createdAt > SUBMIT_GHOST_MS
      ),
  )
}

/* ──────────────────── ID generator ──────────────────── */

let nextId = 1
function genId(): string {
  return `q_${nextId++}_${Date.now().toString(36)}`
}

/* ──────────────────── Store ──────────────────── */

interface GenQueueState {
  items: QueueItem[]

  /** Add a new item to the queue, returns the queue item ID.
   *  (правка 1202) `previewAspect` — пропорция канвы задачи, снимаемая в момент
   *  постановки в очередь; нужна живой карточке превью. */
  enqueue: (type: QueueItemType, label: string, previewAspect?: number) => string

  /** (правка 1413) Добавить в общую очередь задачу, запущенную MCP-агентом.
   *  Возвращает id созданного элемента; null — такой promptId уже в очереди. */
  adoptExternalJob: (job: {
    promptId: string
    type: QueueItemType
    label: string
    createdAt?: number
    previewAspect?: number
    origin?: 'mcp'
    assetId?: string
    mcpSettings?: string
    mcpTool?: string
  }) => string | null

  /** Set the ComfyUI prompt_id for a queue item. */
  setPromptId: (id: string, promptId: string) => void

  /** (правка 331) Запомнить clientToken для inflight-восстановления. */
  setClientToken: (id: string, clientToken: string) => void

  /** Update the status of a queue item. Triggers auto-cleanup for done/error. */
  setStatus: (id: string, status: QueueItemStatus, error?: string) => void

  /** Update the progress of a queue item. */
  setProgress: (id: string, value: number, max: number) => void

  /** Update the real-time status message for a queue item. */
  setMessage: (id: string, message: string | null) => void

  /** Remove a specific item from the queue. */
  remove: (id: string) => void

  /** Remove all done/error/cancelled items. */
  clearFinished: () => void
}

export const useGenQueue = create<GenQueueState>()(
  persist(
    (set, get) => ({
      items: [],

      enqueue: (type, label, previewAspect) => {
        const id = genId()
        const item: QueueItem = {
          id,
          type,
          label: label.length > 40 ? label.slice(0, 37) + '…' : label,
          promptId: null,
          status: 'submitting',
          progressValue: 0,
          progressMax: 0,
          error: null,
          message: null,
          createdAt: Date.now(),
          startedAt: null,
          completedAt: null,
          clientToken: null,
          // (правка 1202) пропорция фиксируется здесь, а не в момент отрисовки
          ...(previewAspect && Number.isFinite(previewAspect) && previewAspect > 0
            ? { previewAspect }
            : {}),
        }
        set((s) => ({ items: [...s.items, item] }))
        return id
      },

      adoptExternalJob: (job) => {
        if (get().items.some((item) => item.promptId === job.promptId)) return null
        const id = genId()
        const item: QueueItem = {
          id,
          type: job.type,
          label: job.label.length > 80 ? job.label.slice(0, 77) + '…' : job.label,
          promptId: job.promptId,
          status: 'queued',
          progressValue: 0,
          progressMax: 0,
          error: null,
          message: null,
          createdAt: job.createdAt ?? Date.now(),
          startedAt: null,
          completedAt: null,
          clientToken: null,
          origin: job.origin ?? 'mcp',
          ...(job.assetId ? { assetId: job.assetId } : {}),
          ...(job.mcpSettings ? { mcpSettings: job.mcpSettings } : {}),
          ...(job.mcpTool ? { mcpTool: job.mcpTool } : {}),
          ...(job.previewAspect && Number.isFinite(job.previewAspect) && job.previewAspect > 0
            ? { previewAspect: job.previewAspect }
            : {}),
        }
        set((s) => ({ items: [...s.items, item] }))
        return id
      },

      setPromptId: (id, promptId) => {
        set((s) => ({
          items: s.items.map((item) =>
            item.id === id ? { ...item, promptId } : item
          ),
        }))
      },

      setClientToken: (id, clientToken) => {
        set((s) => ({
          items: s.items.map((item) =>
            item.id === id ? { ...item, clientToken } : item
          ),
        }))
      },

      setStatus: (id, status, error) => {
        const finished = status === 'done' || status === 'error' || status === 'cancelled'
        const completedAt = finished ? Date.now() : null

        // (фикс) Диагностика: логируем все переходы состояний для отладки
        const currentItem = useGenQueue.getState().items.find((i) => i.id === id)
        const previousStatus = currentItem?.status

        // (правка 716) startedAt фиксируется ТОЛЬКО на переходе в running.
        // Раньше он перезаписывался на каждом тике поллера (setStatus(id,
        // 'running') зовётся раз в секунду), из-за чего «время старта» всегда
        // было ≈ «сейчас» и любая оценка elapsed по нему была бессмысленной.
        const startedAt =
          status === 'running' && previousStatus !== 'running' ? Date.now() : undefined

        if (currentItem) {
          console.log(`[queue-store] ${id}: ${previousStatus} → ${status}`, error || '')
        }
        
        // (фикс) BLOCK terminal → non-terminal transitions (resurrection).
        // Это последний рубеж защиты: если предыдущие guards не сработали
        // (race condition), store сам откажет в переводе error/done/cancelled
        // обратно в submitting/queued/running.
        const TERMINAL: QueueItemStatus[] = ['done', 'error', 'cancelled']
        const NON_TERMINAL: QueueItemStatus[] = ['submitting', 'queued', 'running']
        if (currentItem && TERMINAL.includes(currentItem.status) && NON_TERMINAL.includes(status)) {
          console.warn(`[queue-store] BLOCKED resurrection: ${id} (${currentItem.status}) → ${status}`)
          return
        }

        // (фикс) «Отменено» — терминальное решение пользователя: ничто не
        // может перезаписать его. ComfyUI помечает прерванный промпт как
        // 'error', и статус-поллеры после await успевали перекатить
        // cancelled → error — вкладка показывала «Ошибка / Попробовать
        // снова» после отмены.
        if (currentItem && currentItem.status === 'cancelled' && status !== 'cancelled') {
          console.warn(`[queue-store] BLOCKED overwrite of cancelled: ${id} → ${status}`)
          return
        }
        
        // (фикс) Запускаем таймер удаления ТОЛЬКО если статус изменился с предыдущего.
        // Это предотвращает race condition: если элемент уже был 'done',
        // повторный setStatus('done') не запустит новый таймер.
        const shouldStartTimer = previousStatus !== status && finished

        // (правка 716) Поле error больше не «залипает».
        // Раньше: error ?? item.error — и любая последующая смена статуса без
        // явного error сохраняла старую ошибку. В итоге УСПЕШНО завершённая
        // задача (done) показывала красную строку «Ожидание освобождения
        // GPU…» / «Страница перезагружена…». Теперь ошибка привязана к
        // статусу 'error'; на любом другом переходе она очищается.
        const nextError = error ?? (status === 'error' ? currentItem?.error ?? 'Ошибка' : null)

        set((s) => ({
          items: s.items.map((item) =>
            item.id === id
              ? { ...item, status, error: nextError, completedAt, ...(startedAt !== undefined && { startedAt }) }
              : item
          ),
        }))

        // (фикс) Auto-remove finished items after a delay
        if (shouldStartTimer) {
          if (status === 'done' || status === 'cancelled') {
            setTimeout(() => {
              console.log(`[queue-store] auto-removing ${id}`)
              set((s) => ({ items: s.items.filter((i) => i.id !== id) }))
            }, AUTO_REMOVE_DONE_MS)
          } else if (status === 'error') {
            setTimeout(() => {
              console.log(`[queue-store] auto-removing ${id} (error)`)
              set((s) => ({ items: s.items.filter((i) => i.id !== id) }))
            }, AUTO_REMOVE_ERROR_MS)
          }
        }
      },

      setProgress: (id, value, max) => {
        set((s) => ({
          items: s.items.map((item) =>
            item.id === id ? { ...item, progressValue: value, progressMax: max } : item
          ),
        }))
      },

      setMessage: (id, message) => {
        set((s) => ({
          items: s.items.map((item) =>
            item.id === id ? { ...item, message } : item
          ),
        }))
      },

      remove: (id) => {
        set((s) => ({ items: s.items.filter((i) => i.id !== id) }))
      },

      clearFinished: () => {
        set((s) => ({
          items: s.items.filter(
            (i) => i.status !== 'done' && i.status !== 'error' && i.status !== 'cancelled'
          ),
        }))
      },
    }),
    {
      name: 'h3-gen-queue',
      version: 1,
      partialize: (state) => ({ items: state.items }),
      merge: (persisted, current) => ({
        ...current,
        items: rehydrateItems(persisted),
      }),
    }
  )
)
