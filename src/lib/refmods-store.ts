/**
 * (правка 1175) Клиентский стор библиотеки «Ассеты» (RefMod).
 *
 * Держит список ассетов (GET /api/refmods) и весь цикл создания: загрузка
 * исходников обычным `/api/comfy/upload`, запуск джоба извлечения
 * (POST /api/refmods/create), отслеживание прогресса штатными
 * `/api/comfy/progress` + `/api/comfy/status` и финальный refresh списка.
 *
 * Стор модульный (не компонентный), потому что вкладка размонтируется при
 * переключении, а «создаётся…» должно доживаться до конца из любой вкладки —
 * ровно как в остальных режимах программы.
 */
import { create } from 'zustand'
import { uploadInputFile } from './upload'
import { t } from '@/lib/i18n'
// (правка 1350) Создание ассета — задача ComfyUI (VAE-энкод): встаёт в общую
// очередь и ждёт хода у FIFO-шлюза, как все остальные режимы.
import { useGenQueue } from './gen-queue-store'
import { acquireComfyTurn } from './comfy-turn'
// (правка 1204) тип рецепта общий с сервером: refmod-recipe.ts — чистый модуль
import type { AssetRecipe } from './refmod-recipe'

export type AssetKind = 'person' | 'location' | 'object'

/**
 * (правка 1204) Рецепт сборки ассета: из каких файлов и какими настройками он
 * собран. Сервер хранит его в своём индексе (data/refmods.json): заголовок
 * .safetensors имён входных файлов не содержит, поэтому без рецепта редактор
 * ассета не может ни показать исходники, ни пересобрать файл. Тип — общий с
 * серверным, из src/lib/refmod-recipe.ts (импорт в начале файла).
 */
export type RefModRecipeView = AssetRecipe

export interface RefModAssetView {
  id: string
  /** (правка 1309) подпапка в models/refmods, «/» внутри; '' — корень библиотеки */
  folder: string
  title: string
  kind: AssetKind
  description: string
  /** Имя файла-источника превью в ComfyUI input/ (пусто — заглушка). */
  preview: string
  /**
   * (правка 1180) Оригинал превью ДО кропа + сама рамка кропа. Превью —
   * отдельная картинка галереи: в графе генерации её нет ни в каком виде.
   */
  previewSource: string
  previewCrop: { x: number; y: number; w: number; h: number } | null
  building: boolean
  tokens: number
  /** (правка 1176) сколько референсов внутри ассета (бандл из N картинок > 1) */
  members: number
  mode: string
  conceptType: string
  size: number
  mtime: number
  createdAt: number
  ok: boolean
  /** (правка 1176) сколько раз повторять референс при подмешивании (1..3). */
  copies: number
  /**
   * (правка 1204) рецепт сборки — см. RefModRecipeView. undefined у ассетов,
   * созданных до правки, и у файлов, brought-in извне: их состав программа не
   * видела, поэтому пересобрать их можно только с новыми исходниками.
   */
  recipe?: RefModRecipeView
  /**
   * (правка 1204) исходники из рецепта, которых уже нет в ComfyUI input/:
   * пересборка соберёт файл без них, и редактор обязан это показать.
   */
  recipeMissing?: string[]
}

export interface RefModCreateRequest {
  /**
   * (правка 1204) id существующего ассета = ПЕРЕСБОРКА: файл пишется по тому же
   * пути, поэтому ссылки на ассет (выбор вкладок, `applied_refmods` в сайдкарах,
   * «Повторить») не рвутся. Пусто — создаём новый.
   */
  id?: string
  title: string
  kind: AssetKind
  description: string
  /** Файлы уже загружены в input/ — здесь только имена. */
  images: string[]
  videos: string[]
  /** 'compressed' — сетка + уточнение (дёшево); 'full' — полный энкод. */
  mode: 'compressed' | 'full'
  /**
   * (правка 1351) Папка, из которой нажали «Создать»: новый ассет рождается
   * внутри неё ('' / отсутствует — корень библиотеки). У пересборки папка не
   * нужна: она уже зашита в `id`.
   */
  folder?: string
  refResolution: number
  pool: number
  refineSteps: number
  latentFrames: number
  /**
   * (правка 1176) Повтор ассета при подмешивании (вход `copies_i` загрузчика).
   * Хранится в индексе ассета: ручка живёт внутри ассета, а не в списке
   * референсов.
   */
  copies: number
  maxTokens: number
  imageRefs: 'stack' | 'separate'
  /** 'compressed' только: одна общая сетка на все референсы вместо стека. */
  merge: boolean
  /**
   * (правка 1180) Превью для галереи — ОТДЕЛЬНАЯ картинка в ComfyUI input/.
   * В извлечении она не участвует: в `images`/`videos` её нет, и ни один узел
   * графа её не видит. `previewCrop` — рамка кропа (0..1 от оригинала),
   * `previewSource` — оригинал до кропа, чтобы повторно кроить с целой картинки.
   */
  preview?: string
  previewSource?: string
  previewCrop?: { x: number; y: number; w: number; h: number } | null
}

/** Прогресс одного процесса сборки (создания или пересборки) ассета. */
export interface RefModJob {
  id: string
  title: string
  promptId: string
  /** 0..100 или null, пока ComfyUI не начал считать. */
  progress: number | null
  state: 'queued' | 'running' | 'done' | 'error'
  error?: string
  /**
   * (правка 1204) это пересборка существующего ассета (тот же id, файл
   * перезаписывается), а не создание нового — от этого зависят подписи в UI.
   */
  rebuild?: boolean
  /**
   * (правка 1350) id элемента общей очереди, который держит ход ComfyUI на
   * время этой сборки. pollJobs переносит состояние джоба в карточку очереди;
   * по нему же QueueIndicator отменяет задачу.
   */
  queueId?: string | null
}

/**
 * (правка 1350) promptId, отменённые пользователем из карточки очереди.
 * ComfyUI докладывает /interrupt как error (execution_interrupted) — без
 * отметки поллер джоба рисовал «Создание ассета прервалось» вместо чистой
 * отмены (тот же паттерн, что у ControlNet/FPS).
 */
const refmodCancelRequested = new Set<string>()

export function markRefmodCancelRequested(promptId: string): void {
  refmodCancelRequested.add(promptId)
}

interface RefModLibraryState {
  assets: RefModAssetView[]
  /**
   * (правка 1340) Все каталоги models/refmods с диска (рекурсивно, «/»).
   * Плитки вкладки строились из поля folder ассетов — пустая папка после
   * создания была невидимой. Этот список — источник правды для рядов папок.
   */
  folders: string[]
  loading: boolean
  error: string
  /**
   * Список хотя бы раз загружался. Нужен, чтобы компоненты дёргали `load()`
   * один раз на монтировании, а не в эффекте, зависящем от состояния стора:
   * пустая библиотека иначе гоняла бы запрос по кругу.
   */
  loaded: boolean
  /** Ноды пака в текущем ядре: без них создание и применение недоступны. */
  nodesAvailable: boolean
  dir: string
  jobs: RefModJob[]
  load: (silent?: boolean) => Promise<void>
  createAsset: (req: RefModCreateRequest, files: File[]) => Promise<{ ok: boolean; error?: string }>
  patchAsset: (
    id: string,
    patch: Partial<Pick<RefModAssetView, 'title' | 'kind' | 'description' | 'copies' | 'preview' | 'previewSource' | 'previewCrop'>>,
  ) => Promise<void>
  removeAsset: (id: string) => Promise<void>
  /**
   * (правка 1309) Операции над папками и перенос ассета (drag&drop).
   * Ответ сервера несёт свежий список — стор подставляет его сразу.
   */
  folderOp: (
    action: 'create' | 'rename' | 'delete' | 'move',
    arg: { name?: string; folder?: string; from?: string; id?: string; withAssets?: boolean },
  ) => Promise<{ ok: boolean; error?: string; id?: string; folder?: string }>
  pollJobs: () => Promise<void>
  /** (правка 1413) Внешняя (MCP) сборка ассета: добавить в опрос вкладки. */
  adoptExternalJob: (job: { queueId: string; promptId: string; title: string; assetId?: string | null }) => void
}

let loadSeq = 0

export const useRefModLibrary = create<RefModLibraryState>()((set, get) => ({
  assets: [],
  folders: [],
  loading: false,
  error: '',
  loaded: false,
  nodesAvailable: false,
  dir: '',
  jobs: [],

  async load(silent = false) {
    const seq = ++loadSeq
    if (!silent) set({ loading: true })
    try {
      const res = await fetch('/api/refmods', { cache: 'no-store' })
      const data = await res.json().catch(() => null)
      if (seq !== loadSeq) return
      if (!res.ok || !data) {
        set({ loading: false, error: data?.error || t('Не удалось загрузить список ассетов') })
        return
      }
      set({
        assets: Array.isArray(data.assets) ? data.assets : [],
        folders: Array.isArray(data.folders) ? data.folders : [],
        loaded: true,
        nodesAvailable: Boolean(data.nodesAvailable),
        dir: data.dir || '',
        loading: false,
        error: '',
      })
    } catch (e) {
      if (seq === loadSeq) set({ loading: false, error: e instanceof Error ? e.message : String(e) })
    }
  },

  async createAsset(req, files) {
    // (правка 1204) Исходники могут УЖЕ лежать в input/ — редактор ассета
    // показывает те, что остались с прошлой сборки, и при пересборке новых
    // файлов может быть ноль. Прежний барьер «без файлов не пускать» ломал
    // именно пересборку, поэтому проверяем суммарный список.
    const uniq = (list: string[]): string[] => Array.from(new Set(list.filter((x) => typeof x === 'string' && !!x)))
    const images = uniq(req.images ?? [])
    const videos = uniq(req.videos ?? [])

    // 1. Грузим новые исходники в ComfyUI input/ (тот же путь, что у референсов).
    for (const f of files) {
      try {
        const up = await uploadInputFile(f)
        const isVideo = /\.(mp4|mov|webm|mkv|avi|m4v)$/i.test(f.name) || up.durationSec !== undefined
        if (isVideo) videos.push(up.path)
        else images.push(up.path)
      } catch (e) {
        return { ok: false, error: `${f.name}: ${e instanceof Error ? e.message : String(e)}` }
      }
    }
    if (images.length === 0 && videos.length === 0) {
      return { ok: false, error: t('Для ассета нужен хотя бы один файл: картинка или видео') }
    }

    // 2. (правка 1350) Общая очередь + FIFO-ход ComfyUI: сборка ассета — VAE-
    // энкод, параллельно с генерацией не идёт. Пока генерация занимает ход,
    // карточка «Ассет» стоит в очереди и ждёт — в порядке постановки, как
    // остальные режимы. Загрузка файлов выше — обычный upload, GPU не трогает.
    const qid = useGenQueue.getState().enqueue('refmod', req.title)
    const gotTurn = await acquireComfyTurn(qid)
    if (!gotTurn) {
      // Пользователь отменил/убрал карточку, пока задача ждала хода.
      useGenQueue.getState().setStatus(qid, 'cancelled')
      return { ok: false, error: t('Создание ассета отменено') }
    }

    // 3. Запускаем извлечение.
    try {
      const res = await fetch('/api/refmods/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...req, images, videos }),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok || !data?.promptId) {
        const msg = data?.error || t('ComfyUI не принял создание ассета')
        useGenQueue.getState().setStatus(qid, 'error', msg)
        return { ok: false, error: msg }
      }
      useGenQueue.getState().setPromptId(qid, data.promptId)
      set((s) => ({
        jobs: [...s.jobs, {
          id: data.id,
          title: req.title,
          promptId: data.promptId,
          progress: null,
          state: 'queued',
          // (правка 1204) пересборка живёт в том же id — подписи в UI разные
          rebuild: Boolean(req.id),
          // (правка 1350) карточка очереди, которая держит ход на время сборки
          queueId: qid,
        }],
      }))
      // Карточка «создаётся…» появляется в списке сразу.
      void get().load(true)
      return { ok: true }
    } catch (e) {
      // (правка 1350) Ход держит элемент очереди до терминального статуса —
      // без этой отметки «Ассет» залип бы в очереди навсегда.
      const msg = e instanceof Error ? e.message : String(e)
      useGenQueue.getState().setStatus(qid, 'error', msg)
      return { ok: false, error: msg }
    }
  },

  async patchAsset(id, patch) {
    try {
      const res = await fetch('/api/refmods', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, ...patch }),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => null)
        set({ error: data?.error || t('Не удалось сохранить изменения ассета') })
      } else {
        set({ error: '' })
      }
    } catch (e) {
      set({ error: e instanceof Error ? e.message : String(e) })
    }
    await get().load(true)
  },

  async removeAsset(id) {
    try {
      const res = await fetch('/api/refmods', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok) {
        set({ error: data?.error || t('Не удалось удалить ассет') })
        return
      }
      if (Array.isArray(data?.assets)) set({ assets: data.assets })
    } catch (e) {
      set({ error: e instanceof Error ? e.message : String(e) })
    }
    await get().load(true)
  },

  async folderOp(action, arg) {
    try {
      const res = await fetch('/api/refmods', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, ...arg }),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok || !data?.ok) {
        const msg = data?.error || t('Операция с папкой не удалась')
        set({ error: msg })
        return { ok: false, error: msg }
      }
      if (Array.isArray(data.assets)) set({ assets: data.assets, error: '' })
      // (правка 1340) ответ операций несёт свежий список каталогов —
      // пустая папка появляется в интерфейсе сразу
      if (Array.isArray(data.folders)) set({ folders: data.folders })
      else void get().load(true)
      return { ok: true, id: data.id, folder: data.folder }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      set({ error: msg })
      return { ok: false, error: msg }
    }
  },

  adoptExternalJob(job) {
    if (get().jobs.some((j) => j.promptId === job.promptId)) return
    set((s) => ({
      jobs: [
        ...s.jobs,
        {
          id: job.assetId || job.promptId,
          title: job.title,
          promptId: job.promptId,
          progress: null,
          state: 'queued',
          queueId: job.queueId,
        },
      ],
    }))
  },

  async pollJobs() {
    const jobs = get().jobs
    if (jobs.length === 0) return
    const next: RefModJob[] = []
    let finished = false
    for (const job of jobs) {
      let cur = job
      try {
        const [prog, stat] = await Promise.all([
          fetch(`/api/comfy/progress?prompt_id=${encodeURIComponent(job.promptId)}`, { cache: 'no-store' })
            .then((r) => (r.ok ? r.json() : null)).catch(() => null),
          fetch(`/api/comfy/status?prompt_id=${encodeURIComponent(job.promptId)}`, { cache: 'no-store' })
            .then((r) => r.json()).catch(() => null),
        ])
        const pct = typeof prog?.progress === 'number' ? Math.round(prog.progress * 100) : null
        const state = stat?.status as string | undefined
        // (правка 1350) Отмена из карточки очереди: ComfyUI докладывает
        // interrupt как error — без отметки джоб рисовал «прервалось».
        const cancelMarked = refmodCancelRequested.has(job.promptId)
        if (cancelMarked) refmodCancelRequested.delete(job.promptId)
        cur = {
          ...job,
          progress: pct,
          state: state === 'done' ? 'done' : state === 'error' ? 'error' : state === 'running' ? 'running' : job.state,
          // (правка 1204) у пересборки своя подпись: «создание» пугает людей,
          // которые просто правили состав
          error: state === 'error' && !cancelMarked
            ? (stat?.error || (job.rebuild ? t('Пересборка ассета прервалась') : t('Создание ассета прервалось')))
            : job.error,
        }
        if (cur.state === 'done' || cur.state === 'error') finished = true

        // (правка 1350) Состояние джоба → карточка общей очереди: именно она
        // держит ход ComfyUI, пока сборка не терминальна. done/error отпускают
        // ход (шлюз снимает его по статусу элемента).
        if (job.queueId) {
          const q = useGenQueue.getState()
          const item = q.items.find((i) => i.id === job.queueId)
          if (item && item.status !== 'done' && item.status !== 'error' && item.status !== 'cancelled') {
            if (cur.state === 'done') q.setStatus(job.queueId, 'done')
            else if (cur.state === 'error') {
              // Отменённый из очереди — «cancelled», иначе чистая отмена не
              // превращается в ошибку (комментарий у cancelMarked выше).
              if (cancelMarked) q.setStatus(job.queueId, 'cancelled')
              else q.setStatus(job.queueId, 'error', cur.error ?? undefined)
            } else if (cur.state === 'running') q.setStatus(job.queueId, 'running')
          }
        }
      } catch {
        /* ComfyUI ещё не поднялся — оставляем как было */
      }
      next.push(cur)
    }
    // Готовые джобы убираем из «в работе» после обновлённого списка.
    set({ jobs: next.filter((j) => j.state !== 'done' && j.state !== 'error') })
    if (finished) await get().load(true)
  },
}))

/** Читаемое представление типа ассета. */
export function assetKindLabel(kind: AssetKind): string {
  if (kind === 'person') return t('Персонаж')
  if (kind === 'location') return t('Локация')
  return t('Объект')
}

/** URL превью ассета (тот же серверный конвейер миниатюр, что у галереи). */
export function assetPreviewUrl(asset: RefModAssetView, width = 480): string {
  if (!asset.preview) return ''
  return `/api/comfy/file?filename=${encodeURIComponent(asset.preview)}&type=input&width=${width}`
}

// (правка 1176) Подпись «N токенов» отсюда убрана: цену показываем только
// внутри ассета (карточка галереи), в списке референсов она только шумела.
