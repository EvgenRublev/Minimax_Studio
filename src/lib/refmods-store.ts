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

export type AssetKind = 'person' | 'location' | 'object'

export interface RefModAssetView {
  id: string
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
}

export interface RefModCreateRequest {
  title: string
  kind: AssetKind
  description: string
  /** Файлы уже загружены в input/ — здесь только имена. */
  images: string[]
  videos: string[]
  /** 'compressed' — сетка + уточнение (дёшево); 'full' — полный энкод. */
  mode: 'compressed' | 'full'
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

/** Прогресс одного процесса создания. */
export interface RefModJob {
  id: string
  title: string
  promptId: string
  /** 0..100 или null, пока ComfyUI не начал считать. */
  progress: number | null
  state: 'queued' | 'running' | 'done' | 'error'
  error?: string
}

interface RefModLibraryState {
  assets: RefModAssetView[]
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
  pollJobs: () => Promise<void>
}

let loadSeq = 0

export const useRefModLibrary = create<RefModLibraryState>()((set, get) => ({
  assets: [],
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
    if (!files.length) return { ok: false, error: t('Для ассета нужен хотя бы один файл: картинка или видео') }

    // 1. Грузим исходники в ComfyUI input/ (тот же путь, что у референсов).
    const images: string[] = []
    const videos: string[] = []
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

    // 2. Запускаем извлечение.
    try {
      const res = await fetch('/api/refmods/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...req, images: req.images.length ? req.images : images, videos: req.videos.length ? req.videos : videos }),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok || !data?.promptId) {
        return { ok: false, error: data?.error || t('ComfyUI не принял создание ассета') }
      }
      set((s) => ({ jobs: [...s.jobs, { id: data.id, title: req.title, promptId: data.promptId, progress: null, state: 'queued' }] }))
      // Карточка «создаётся…» появляется в списке сразу.
      void get().load(true)
      return { ok: true }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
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
        cur = {
          ...job,
          progress: pct,
          state: state === 'done' ? 'done' : state === 'error' ? 'error' : state === 'running' ? 'running' : job.state,
          error: state === 'error' ? (stat?.error || t('Создание ассета прервалось')) : job.error,
        }
        if (cur.state === 'done' || cur.state === 'error') finished = true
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
