/**
 * (правка 1335) Проект фоторедактора — чистая логика подвкладки
 * «Изображения → Редактор» (мини-фотошоп из демо-проекта, см.
 * docs/board-mini-ps-plan.md, раздел 2).
 *
 * Здесь ничего не рисуется и не кликается — только данные:
 *   • типы слоёв и холста;
 *   • пресеты размеров холста и список blend-режимов (значения; подписи
 *     живут в компоненте через i18n);
 *   • глубина истории под размер холста (бюджет памяти вместо жёстких 30
 *     снапшотов: 1920×1080 ImageData ≈ 8 МБ, тридцать таких — 250 МБ,
 *     что в Electron не забывается; см. раздел 3 плана, пункт 4);
 *   • сериализация/разбор проекта и персист в localStorage — чтобы работа
 *     переживала переключение подвкладок и перезапуск студии (раздел 4,
 *     вариант «сериализация»): пиксели слоёв уезжают PNG-строками.
 *
 * Модуль серверно-безопасен (ни DOM, ни хуков) — офлайн-тест
 * scripts/photo-editor-project-test.mjs грузит его swc-загрузчиком.
 */

export type EditorTool =
  | 'move' | 'brush' | 'eraser' | 'fill' | 'rect' | 'ellipse' | 'line' | 'crop' | 'text' | 'eyedropper'

/** Значения совпадают с GlobalCompositeOperation — 16 режимов, как в демо. */
export type BlendMode =
  | 'source-over' | 'multiply' | 'screen' | 'overlay'
  | 'darken' | 'lighten' | 'color-dodge' | 'color-burn'
  | 'hard-light' | 'soft-light' | 'difference' | 'exclusion'
  | 'hue' | 'saturation' | 'color' | 'luminosity'

export const BLEND_MODE_VALUES: readonly BlendMode[] = [
  'source-over', 'multiply', 'screen', 'overlay',
  'darken', 'lighten', 'color-dodge', 'color-burn',
  'hard-light', 'soft-light', 'difference', 'exclusion',
  'hue', 'saturation', 'color', 'luminosity',
]

/** Метаданные слоя — в React-состоянии (пиксели — вне состояния, в ref). */
export interface LayerMeta {
  id: string
  name: string
  visible: boolean
  opacity: number // 0–100
  blendMode: BlendMode
  offsetX: number
  offsetY: number
  scale: number // 1.0 = 100 % (единый масштаб, якорь — левый верх композита)
}

/** Пресеты холста (подписи без кириллицы — i18n их не требует). */
export const CANVAS_PRESETS = [
  { label: '1280 × 720 (16:9)', w: 1280, h: 720 },
  { label: '1024 × 1024 (1:1)', w: 1024, h: 1024 },
  { label: '1024 × 768 (4:3)', w: 1024, h: 768 },
  { label: '768 × 1024 (3:4)', w: 768, h: 1024 },
  { label: '1920 × 1080 (Full HD)', w: 1920, h: 1080 },
] as const

/** Дефолтный холст — тот же, что у демо (белый фон 1024×768). */
export const DEFAULT_CANVAS = { w: 1024, h: 768 } as const

// ─── Глубина истории ─────────────────────────────────────────────────────────

/** Бюджет памяти снапшотов (ImageData ≈ w×h×4 байт на шаг). */
export const HISTORY_BUDGET_BYTES = 64 * 1024 * 1024
export const HISTORY_MIN_STEPS = 10
export const HISTORY_MAX_STEPS = 30

/** Сколько шагов истории держим под данный размер снапшота (в байтах). */
export function historyDepthFor(snapshotBytes: number): number {
  if (!Number.isFinite(snapshotBytes) || snapshotBytes <= 0) return HISTORY_MAX_STEPS
  const byBudget = Math.floor(HISTORY_BUDGET_BYTES / snapshotBytes)
  return Math.max(HISTORY_MIN_STEPS, Math.min(HISTORY_MAX_STEPS, byBudget))
}

// ─── Сериализация проекта ────────────────────────────────────────────────────

export interface SerializedLayer {
  meta: LayerMeta
  /** PNG слоя в data-URL (пиксели — вне React-состояния). */
  png: string
}

export interface EditorProject {
  version: 1
  w: number
  h: number
  layers: SerializedLayer[]
}

const num = (v: unknown, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : fallback

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v))

/** Разбор одного слоя из записи; битая запись → null (слой отбрасывается). */
export function normalizeLayer(raw: unknown): LayerMeta | null {
  if (!raw || typeof raw !== 'object') return null
  const l = raw as Record<string, unknown>
  const meta = l.meta
  if (!meta || typeof meta !== 'object') return null
  const m = meta as Record<string, unknown>
  const id = typeof m.id === 'string' && m.id ? m.id : null
  if (!id) return null
  const blend = BLEND_MODE_VALUES.includes(m.blendMode as BlendMode)
    ? (m.blendMode as BlendMode)
    : 'source-over'
  const name = typeof m.name === 'string' && m.name.trim()
    ? m.name.trim().slice(0, 60)
    : 'Слой'
  return {
    id,
    name,
    visible: m.visible !== false,
    opacity: clamp(num(m.opacity, 100), 0, 100),
    blendMode: blend,
    offsetX: num(m.offsetX, 0),
    offsetY: num(m.offsetY, 0),
    scale: clamp(num(m.scale, 1), 0.05, 5),
  }
}

/** Разбор строки проекта из localStorage; что не сходится — отбрасывается. */
export function parseProject(json: string | null): EditorProject | null {
  if (!json) return null
  let data: unknown
  try {
    data = JSON.parse(json)
  } catch {
    return null
  }
  if (!data || typeof data !== 'object') return null
  const d = data as Record<string, unknown>
  const w = Math.round(num(d.w, 0))
  const h = Math.round(num(d.h, 0))
  if (w < 8 || h < 8 || w > 8192 || h > 8192) return null
  if (!Array.isArray(d.layers)) return null
  const layers: SerializedLayer[] = []
  for (const entry of d.layers) {
    if (!entry || typeof entry !== 'object') continue
    const e = entry as Record<string, unknown>
    const meta = normalizeLayer(entry)
    if (!meta) continue
    if (typeof e.png !== 'string' || !e.png.startsWith('data:image/')) continue
    layers.push({ meta, png: e.png })
  }
  if (layers.length === 0) return null // все слои битые — начинаем с чистого холста
  return { version: 1, w, h, layers }
}

/** Сборка проекта из живого состояния: метаданные + PNG каждого слоя. */
export function serializeProject(
  w: number,
  h: number,
  layers: LayerMeta[],
  pngFor: (id: string) => string | null,
): EditorProject | null {
  if (!layers.length) return null
  const out: SerializedLayer[] = []
  for (const meta of layers) {
    const png = pngFor(meta.id)
    if (!png) continue
    out.push({ meta, png })
  }
  if (!out.length) return null
  return { version: 1, w, h, layers: out }
}

// ─── Персист в localStorage ──────────────────────────────────────────────────

/** Ключ хранилища — в конвенции студии (`h3-*`, см. prefs-sync). */
export const PROJECT_STORAGE_KEY = 'h3-photo-editor-v1'

export function loadProject(): EditorProject | null {
  if (typeof localStorage === 'undefined') return null
  try {
    return parseProject(localStorage.getItem(PROJECT_STORAGE_KEY))
  } catch {
    return null
  }
}

/** Запись проекта; при переполнении квоты — false (молча пропускаем). */
export function saveProject(project: EditorProject): boolean {
  if (typeof localStorage === 'undefined') return false
  try {
    localStorage.setItem(PROJECT_STORAGE_KEY, JSON.stringify(project))
    return true
  } catch {
    return false // QuotaExceededError и приватный режим — работа не теряется в памяти
  }
}

export function clearProject(): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.removeItem(PROJECT_STORAGE_KEY)
  } catch {
    /* ignore */
  }
}

// ─── (правка 1346) Коррекция и резкость — чистая логика ─────────────────────

/** Значения ползунков диалога «Коррекция» — в единицах CSS-фильтра. */
export interface AdjustmentValues {
  /** Экспозиция (CSS brightness), 0–200; 100 = нейтрально */
  exposure: number
  /** Контраст (CSS contrast), 0–200; 100 = нейтрально */
  contrast: number
  /** Насыщенность (CSS saturate), 0–200; 100 = нейтрально */
  saturation: number
  /** Оттенок (CSS hue-rotate), −180…180 */
  hue: number
}

export const ADJUSTMENT_NEUTRAL: AdjustmentValues = {
  exposure: 100,
  contrast: 100,
  saturation: 100,
  hue: 0,
}

export const ADJUSTMENT_LIMITS: Record<keyof AdjustmentValues, { min: number; max: number }> = {
  exposure: { min: 0, max: 200 },
  contrast: { min: 0, max: 200 },
  saturation: { min: 0, max: 200 },
  hue: { min: -180, max: 180 },
}

export function isAdjustmentNeutral(a: AdjustmentValues): boolean {
  return (
    a.exposure === ADJUSTMENT_NEUTRAL.exposure &&
    a.contrast === ADJUSTMENT_NEUTRAL.contrast &&
    a.saturation === ADJUSTMENT_NEUTRAL.saturation &&
    a.hue === ADJUSTMENT_NEUTRAL.hue
  )
}

/** CSS-строка фильтра по значениям ползунков (для превью и рисующего ctx.filter). */
export function adjustmentFilterString(a: AdjustmentValues): string {
  return `brightness(${a.exposure}%) contrast(${a.contrast}%) saturate(${a.saturation}%) hue-rotate(${a.hue}deg)`
}

/**
 * Unsharp-маска: out = src + amount·(src − boxblur(src)). Каждый канал
 * сглаживается отдельно (3 прохода box-размытия ≈ гаусс, краевой кламп),
 * альфа не трогается. Чистая функция над пикселями ImageData.
 */
export function unsharpPixels(
  src: Uint8ClampedArray,
  w: number,
  h: number,
  amount: number,
  radius: number,
): Uint8ClampedArray {
  const n = w * h
  if (n === 0 || amount <= 0) return src
  const r = Math.max(1, Math.min(8, Math.round(radius) || 1))
  const win = 2 * r + 1
  const clampX = (x: number) => (x < 0 ? 0 : x >= w ? w - 1 : x)
  const clampY = (y: number) => (y < 0 ? 0 : y >= h ? h - 1 : y)

  /** 3 прохода box-размытия со скользящим окном (горизонт → вертикаль). */
  const blur3 = (data: Float32Array): Float32Array => {
    let cur = data
    for (let pass = 0; pass < 3; pass++) {
      const horiz = new Float32Array(n)
      for (let y = 0; y < h; y++) {
        const row = y * w
        let sum = 0
        for (let x = -r; x <= r; x++) sum += cur[row + clampX(x)]
        for (let x = 0; x < w; x++) {
          horiz[row + x] = sum / win
          sum += cur[row + clampX(x + r + 1)] - cur[row + clampX(x - r)]
        }
      }
      const vert = new Float32Array(n)
      for (let x = 0; x < w; x++) {
        let sum = 0
        for (let y = -r; y <= r; y++) sum += horiz[clampY(y) * w + x]
        for (let y = 0; y < h; y++) {
          vert[y * w + x] = sum / win
          sum += horiz[clampY(y + r + 1) * w + x] - horiz[clampY(y - r) * w + x]
        }
      }
      cur = vert
    }
    return cur
  }

  const chans: Float32Array[] = []
  for (let c = 0; c < 3; c++) {
    const f = new Float32Array(n)
    for (let i = 0; i < n; i++) f[i] = src[i * 4 + c]
    chans.push(blur3(f))
  }
  const out = new Uint8ClampedArray(src.length)
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 3; c++) out[i * 4 + c] = src[i * 4 + c] + amount * (src[i * 4 + c] - chans[c][i])
    out[i * 4 + 3] = src[i * 4 + 3]
  }
  return out
}

// ─── (правка 1349) Свободный зум — чистая арифметика вьюпорта ───────────────

/**
 * Зум с привязкой к точке: мировая точка `point` (экранные CSS-пиксели
 * вьюпорта) остаётся под курсором после смены масштаба.
 *
 * Вьюпорт — трансформ: содержимое = translate(pan) ∘ scale(zoom), начало
 * координат в 0,0. Мировая координата точки: w = (point − pan) / zoom;
 * после нового зума z′ пан обязан удовлетворять point = w·z′ + pan′,
 * откуда pan′ = point − w·z′. Арифметика точна на ЛЮБОМ зуме и не зависит
 * от скролла и flex-центрирования — именно там старая версия теряла
 * привязку (контент меньше окна → scrollLeft прижат к нулю; края — кламп).
 */
export function zoomAroundPoint(
  pan: { x: number; y: number },
  zoom: number,
  nextZoom: number,
  point: { x: number; y: number },
): { pan: { x: number; y: number }; zoom: number } {
  const wx = (point.x - pan.x) / zoom
  const wy = (point.y - pan.y) / zoom
  return {
    zoom: nextZoom,
    pan: { x: point.x - wx * nextZoom, y: point.y - wy * nextZoom },
  }
}