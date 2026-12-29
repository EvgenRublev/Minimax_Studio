'use client'

/**
 * TileUpscaleTargetStore — мост «галерея → вкладка Tile Upscale» + её UI-состояние.
 *
 * Аналогичен RefineTargetStore: кнопка в галерее кладёт цель сюда и шлёт
 * событие 'h3:goto-tile-upscale'. TileUpscaleView забирает цель.
 */
import { create } from 'zustand'
import { REFINER_LORA_STRENGTH_TILE_DEFAULT } from '@/lib/comfy/refiner-lora' // (правки 1158, 1170)

export interface TileUpscaleTarget {
  filename: string
  subfolder: string
}

export interface TileUpscaleSource {
  url: string
  filename: string
  subfolder: string
  /** Файл с диска, уже загруженный в ComfyUI input/. */
  inputSource?: string
}

/** Параметры вкладки Tile Upscale — переживают переключение вкладок. */
export interface TileUpscaleUiParams {
  /** Короткая сторона целевого разрешения: 720|1080|1440|2160. Default 1080. (правка 265) */
  targetResolution: number
  /** Уровень денойза 0–1. Default 0.1. */
  denoise: number
  /** Количество шагов. Default 2. */
  steps: number
  /** Размер тайла в пикселях (multiple of 32). Количество тайлов — авто. */
  tileSize: number
  /** Пространственное перекрытие, px. */
  overlap: number
  /** Ширина фейда, px. */
  fade: number
  /** Длина временного куска, кадры. */
  chunkFrames: number
  /** Временное перекрытие, кадры. */
  temporalOverlap: number
  /** Anchor strength 0–1. */
  anchorStrength: number
  /** (правка 1272) Tiled Diffusion: per-step смешивание предсказаний тайлов
   *  (швы без мерцания). Отдельный режим, а не надстройка: при ВКЛ пространственный
   *  сплит из графа убирается (так требует пак). Дефолт — выключено: он медленнее
   *  и помечен автором пака как экспериментальный. */
  tiledDiffusion: boolean
  /** Смешивание в нахлёсте: 'gaussian' | 'uniform'. */
  tiledDiffusionMethod: 'gaussian' | 'uniform'
  /** (правка 1158) Сила refiner-LoRA Open-Regenerate 2K — ползунок
   *  «Детализация» (0..2, default 0.5). Отдельное значение: Refine и Pass 2
   *  держат свою силу в своих сторах. 0 — узла LoRA в графе нет. */
  detail: number
}

const DEFAULT_PARAMS: TileUpscaleUiParams = {
  targetResolution: 1080,
  denoise: 0.1,
  steps: 2,
  tileSize: 768,
  overlap: 128,
  fade: 64,
  chunkFrames: 136,
  temporalOverlap: 34,
  anchorStrength: 0.999,
  tiledDiffusion: false,
  tiledDiffusionMethod: 'gaussian',
  detail: REFINER_LORA_STRENGTH_TILE_DEFAULT, // (правки 1158, 1170) «Детализация» — 50% только здесь
}

interface TileUpscaleState {
  target: TileUpscaleTarget | null
  setTarget: (t: TileUpscaleTarget) => void
  clear: () => void
  source: TileUpscaleSource | null
  setSource: (s: TileUpscaleSource | null) => void
  params: TileUpscaleUiParams
  patchParams: (p: Partial<TileUpscaleUiParams>) => void
  /** (правка 1436) Вернуть параметры панели к заводским (источник не трогаем). */
  resetParams: () => void
}

export const useTileUpscaleTarget = create<TileUpscaleState>((set, get) => ({
  target: null,
  setTarget: (target) => set({ target }),
  clear: () => set({ target: null }),
  source: null,
  // (правка 558) blob:URL предыдущего файла с диска ревокаем — каждый
  // перевыбор источника оставлял блоб в памяти до конца сессии.
  setSource: (source) => {
    const prev = get().source
    if (prev?.url.startsWith('blob:') && prev.url !== source?.url) {
      try { URL.revokeObjectURL(prev.url) } catch { /* noop */ }
    }
    set({ source })
  },
  params: DEFAULT_PARAMS,
  patchParams: (p) => set((s) => ({ params: { ...s.params, ...p } })),
  resetParams: () => set(() => ({ params: { ...DEFAULT_PARAMS } })),
}))
