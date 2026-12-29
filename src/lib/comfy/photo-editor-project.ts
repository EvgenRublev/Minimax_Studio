/**
 * (правка 1335) Проект фоторедактора — чистая логика подвкладки
 * «Изображения → Редактор» (мини-фотошоп из демо-проекта, см.
 * dev-docs/board-mini-ps-plan.md, раздел 2).
 *
 * Здесь ничего не рисуется и не кликается — только данные:
 *   • типы слоёв и холста;
 *   • пресеты размеров холста и список blend-режимов (значения; подписи
 *     живут в компоненте через i18n);
 *   • глубина истории под размер холста (бюджет памяти вместо жёстких 30
 *     снапшотов: 1920×1080 ImageData ≈ 8 МБ, тридцать таких — 250 МБ,
 *     что в Electron не забывается; см. раздел 3 плана, пункт 4);
 *   • сериализация/разбор проекта и персист — чтобы работа переживала
 *     переключение подвкладок и перезапуск студии: пиксели слоёв уезжают
 *     PNG-строками, основной снимок живёт в IndexedDB (правка 1390), а
 *     localStorage остался совместимым источником для миграции.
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
  /** Clockwise quarter turns about the centre of the unrotated layer. */
  turns?: number
  locked?: boolean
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

/**
 * (правка 1391) Бюджет памяти снапшотов (ImageData ≈ w×h×4 байт на шаг).
 * Глубина считается по ФАКТИЧЕСКИМ байтам записи (с учётом всех слоёв
 * document-снимка) и не имеет искусственного пола в 10 шагов: на 4K/8K один
 * такой шаг уже больше бюджета, и десять копий гарантированно роняли вкладку.
 */
export const HISTORY_BUDGET_BYTES = 64 * 1024 * 1024
export const HISTORY_MIN_STEPS = 1
export const HISTORY_MAX_STEPS = 30
/**
 * (правка 1391) Жёсткий потолок ОДНОГО снимка. Даже один 8K-слой — 256 МиБ,
 * а document-снимок умножает это на число слоёв. Такие снимки не создаём
 * вовсе (операция идёт без undo с предупреждением), иначе вкладка падает ещё
 * до того, как сработает бюджет стека.
 */
export const HISTORY_SINGLE_SNAPSHOT_MAX_BYTES = 128 * 1024 * 1024

/** Сколько шагов истории держим под данный размер снапшота (в байтах). */
export function historyDepthFor(snapshotBytes: number): number {
  if (!Number.isFinite(snapshotBytes) || snapshotBytes <= 0) return HISTORY_MAX_STEPS
  const byBudget = Math.floor(HISTORY_BUDGET_BYTES / snapshotBytes)
  return Math.max(HISTORY_MIN_STEPS, Math.min(HISTORY_MAX_STEPS, byBudget))
}

/**
 * (правка 1389) Размер холста для импортированной в пустой редактор картинки.
 * Обычная картинка в пределах 16–8192 px даёт ровно свои пиксели; гигантская
 * пропорционально уменьшается до 8192 по большей стороне, крошечная —
 * увеличивается до 16 по меньшей (иначе проект не пройдёт parseProject).
 */
export const IMAGE_CANVAS_MIN = 16
export const IMAGE_CANVAS_MAX = 8192

export function canvasSizeForImage(w: number, h: number): { w: number; h: number } | null {
  if (!Number.isFinite(w) || !Number.isFinite(h) || w < 1 || h < 1) return null
  let scale = 1
  const maxSide = Math.max(w, h)
  if (maxSide > IMAGE_CANVAS_MAX) scale = IMAGE_CANVAS_MAX / maxSide
  const scaledMin = Math.min(w, h) * scale
  if (scaledMin < IMAGE_CANVAS_MIN) {
    const up = IMAGE_CANVAS_MIN / scaledMin
    // Экстремальные пропорции (например 1×100000) невозможно уместить и в
    // минимум, и в максимум: не раздуваем вторую сторону за 8192.
    if (maxSide * scale * up <= IMAGE_CANVAS_MAX) scale *= up
  }
  return {
    w: Math.max(IMAGE_CANVAS_MIN, Math.min(IMAGE_CANVAS_MAX, Math.round(w * scale))),
    h: Math.max(IMAGE_CANVAS_MIN, Math.min(IMAGE_CANVAS_MAX, Math.round(h * scale))),
  }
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

export function layerTransform(meta: LayerMeta, w: number, h: number) {
  const q = meta.turns ?? 0
  const s = meta.scale
  const a = [1,0,-1,0][q] * s
  const b = [0,1,0,-1][q] * s
  const cx = meta.offsetX + w*s/2, cy = meta.offsetY + h*s/2
  const e = cx - a*w/2 + b*h/2, f = cy - b*w/2 - a*h/2
  const width = (q%2 ? h : w)*s, height = (q%2 ? w : h)*s
  return {
    matrix: [a,b,-b,a,e,f] as const,
    bounds: {left:cx-width/2, top:cy-height/2, right:cx+width/2, bottom:cy+height/2, width,height},
    project: (x:number,y:number) => ({x:a*x-b*y+e, y:b*x+a*y+f}),
    inverse: (x:number,y:number) => ({x:(a*(x-e)+b*(y-f))/(s*s), y:(a*(y-f)-b*(x-e))/(s*s)}),
  }
}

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
    ...(m.locked === true ? { locked: true } : {}),
    turns: ((Math.trunc(num(m.turns, 0)) % 4) + 4) % 4,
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
  // (правка 1395) Неизвестную версию формата не пытаемся читать как v1:
  // лучше начать с чистого холста, чем показать слои с неверными смыслами.
  if (d.version !== undefined && d.version !== 1) return null
  const w = Math.round(num(d.w, 0))
  const h = Math.round(num(d.h, 0))
  if (w < 8 || h < 8 || w > 8192 || h > 8192) return null
  if (!Array.isArray(d.layers)) return null
  const layers: SerializedLayer[] = []
  const usedIds = new Set<string>()
  for (const entry of d.layers) {
    if (!entry || typeof entry !== 'object') continue
    const e = entry as Record<string, unknown>
    const meta = normalizeLayer(entry)
    if (!meta) continue
    if (typeof e.png !== 'string' || !e.png.startsWith('data:image/')) continue
    // (правка 1395) Дубли id из повреждённой записи дали бы один canvas на два
    // слоя и React-коллизии. Второй и далее получают стабильный суффикс.
    if (usedIds.has(meta.id)) {
      let n = 2
      let nextId = `${meta.id}#${n}`
      while (usedIds.has(nextId)) nextId = `${meta.id}#${++n}`
      meta.id = nextId
    }
    usedIds.add(meta.id)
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

// ─── (правка 1390) Основное хранилище проекта — IndexedDB ────────────────────
//
// localStorage режет origin примерно 5–10 МБ. Проект фоторедактора — это PNG
// каждого слоя в base64: одна фотография 1920×1080 уже даёт ~8–10 МБ JSON,
// поэтому прежняя запись молча падала по QuotaExceededError, а после
// перезагрузки пользователь получал старый холст. IndexedDB хранит тот же
// JSON-снимок, но с дисковым запасом; чтение старого ключа сохранено для
// миграции существующих проектов.

export const PROJECT_DB_NAME = 'h3-photo-editor'
export const PROJECT_DB_STORE = 'projects'
export const PROJECT_DB_KEY = 'current'

let projectDbPromise: Promise<IDBDatabase | null> | null = null
let projectWriteChain: Promise<unknown> = Promise.resolve()

function openProjectDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  if (projectDbPromise) return projectDbPromise
  projectDbPromise = new Promise((resolve) => {
    let request: IDBOpenDBRequest
    try {
      request = indexedDB.open(PROJECT_DB_NAME, 1)
    } catch {
      resolve(null)
      return
    }
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(PROJECT_DB_STORE)) db.createObjectStore(PROJECT_DB_STORE)
    }
    request.onsuccess = () => {
      const db = request.result
      db.onversionchange = () => db.close()
      resolve(db)
    }
    request.onerror = () => resolve(null)
    request.onblocked = () => resolve(null)
  })
  return projectDbPromise
}

async function idbGetProject(key = PROJECT_DB_KEY): Promise<string | null> {
  const db = await openProjectDb()
  if (!db) return null
  return new Promise((resolve) => {
    try {
      const req = db.transaction(PROJECT_DB_STORE, 'readonly').objectStore(PROJECT_DB_STORE).get(key)
      req.onsuccess = () => resolve(typeof req.result === 'string' ? req.result : null)
      req.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

export interface RecentProject { key: string; name: string; thumb: string; time: number }
const recentKey = 'recent-index'

export async function recentProjects(): Promise<RecentProject[]> {
  try {
    const list = JSON.parse(await idbGetProject(recentKey) || '[]')
    return Array.isArray(list) ? list.filter(r => typeof r?.key === 'string' && r.key.startsWith('recent:')).slice(0,3) : []
  } catch { return [] }
}

export async function openRecent(key: string) {
  return key.startsWith('recent:') ? parseProject(await idbGetProject(key)) : null
}

/** Keep the index and its bounded set of snapshots in the same transaction. */
export function updateRecent(entry: RecentProject, project?: EditorProject) {
  return enqueueProjectWrite(async () => {
    const db = await openProjectDb()
    if (!db || !entry.key.startsWith('recent:')) return false
    const prev = await recentProjects()
    const rest = prev.filter(r => r.key !== entry.key)
    const next = project ? [entry,...rest].slice(0,3) : rest
    const json = project && JSON.stringify(project)
    return new Promise<boolean>((resolve) => {
      const tx = db.transaction(PROJECT_DB_STORE, 'readwrite')
      const store = tx.objectStore(PROJECT_DB_STORE)
      tx.oncomplete = () => resolve(true)
      tx.onabort = () => resolve(false)
      try {
        for (const r of prev) if (!next.some(n => n.key===r.key)) store.delete(r.key)
        if (json) store.put(json, entry.key)
        store.put(JSON.stringify(next), recentKey)
      } catch { tx.abort() }
    })
  }).catch(() => false)
}

async function idbPutProject(json: string): Promise<boolean> {
  const db = await openProjectDb()
  if (!db) return false
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(PROJECT_DB_STORE, 'readwrite')
      tx.objectStore(PROJECT_DB_STORE).put(json, PROJECT_DB_KEY)
      tx.oncomplete = () => resolve(true)
      tx.onerror = () => resolve(false)
      tx.onabort = () => resolve(false)
    } catch {
      resolve(false)
    }
  })
}

async function idbDeleteProject(): Promise<void> {
  const db = await openProjectDb()
  if (!db) return
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(PROJECT_DB_STORE, 'readwrite')
      tx.objectStore(PROJECT_DB_STORE).delete(PROJECT_DB_KEY)
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    } catch {
      resolve()
    }
  })
}

function enqueueProjectWrite(task: () => Promise<boolean>): Promise<boolean> {
  const run = projectWriteChain.then(task, task)
  projectWriteChain = run.then(() => undefined, () => undefined)
  return run
}

/** Загрузка проекта: сначала IndexedDB, затем миграция старого localStorage. */
export async function loadStoredProject(): Promise<EditorProject | null> {
  await projectWriteChain
  const stored = await idbGetProject()
  if (stored) {
    const project = parseProject(stored)
    if (project) return project
  }
  const legacy = loadProject()
  if (legacy) void saveStoredProject(legacy)
  return legacy
}

/**
 * Сохранение проекта: IndexedDB, при отказе — localStorage. true — снимок
 * реально записан; false — оба хранилища недоступны/переполнены (UI обязан
 * показать предупреждение, а не молчать, как раньше).
 */
export function saveStoredProject(project: EditorProject): Promise<boolean> {
  const json = JSON.stringify(project)
  return enqueueProjectWrite(async () => {
    if (await idbPutProject(json)) {
      clearProject()
      return true
    }
    return saveProject(project)
  })
}

/** Очистка обоих хранилищ (команда «Новый холст»). */
export async function clearStoredProject(): Promise<void> {
  await enqueueProjectWrite(async () => {
    await idbDeleteProject()
    clearProject()
    return true
  })
}

// ─── (правка 1396) Вид редактора (zoom/pan) между заходами ───────────────────
//
// Компонент размонтируется при переключении подвкладок, поэтому zoom/pan
// храним отдельно от пикселей проекта — это маленькая запись (~100 байт).
// Основное хранилище — localStorage: вид нужен синхронно при монтировании,
// чтобы не показывать кадр с чужим масштабом. Размер холста в записи нужен,
// чтобы после смены/подгрузки другого документа не применять старый вид.

export interface EditorViewState {
  zoom: number
  panX: number
  panY: number
  canvasW: number
  canvasH: number
}

export const EDITOR_VIEW_STORAGE_KEY = 'h3-photo-editor-view-v1'
export const EDITOR_VIEW_ZOOM_MIN = 0.05
export const EDITOR_VIEW_ZOOM_MAX = 8

export function parseEditorView(raw: string | null): EditorViewState | null {
  if (!raw) return null
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    return null
  }
  if (!data || typeof data !== 'object') return null
  const d = data as Record<string, unknown>
  if (typeof d.zoom !== 'number' || !Number.isFinite(d.zoom)) return null
  if (typeof d.panX !== 'number' || !Number.isFinite(d.panX)) return null
  if (typeof d.panY !== 'number' || !Number.isFinite(d.panY)) return null
  const canvasW = Math.round(num(d.canvasW, 0))
  const canvasH = Math.round(num(d.canvasH, 0))
  if (canvasW < 1 || canvasH < 1 || canvasW > 8192 || canvasH > 8192) return null
  return {
    zoom: clamp(d.zoom, EDITOR_VIEW_ZOOM_MIN, EDITOR_VIEW_ZOOM_MAX),
    panX: d.panX,
    panY: d.panY,
    canvasW,
    canvasH,
  }
}

/** Вид пригоден только для того же размера холста; иначе нужен новый fit. */
export function viewForCanvas(
  view: EditorViewState | null,
  canvasW: number,
  canvasH: number,
): EditorViewState | null {
  return view && view.canvasW === canvasW && view.canvasH === canvasH ? view : null
}

export function loadEditorView(): EditorViewState | null {
  if (typeof localStorage === 'undefined') return null
  try {
    return parseEditorView(localStorage.getItem(EDITOR_VIEW_STORAGE_KEY))
  } catch {
    return null
  }
}

export function saveEditorView(view: EditorViewState): boolean {
  if (typeof localStorage === 'undefined') return false
  if (!Number.isFinite(view.zoom) || !Number.isFinite(view.panX) || !Number.isFinite(view.panY)) return false
  const canvasW = Math.round(view.canvasW)
  const canvasH = Math.round(view.canvasH)
  if (canvasW < 1 || canvasH < 1 || canvasW > 8192 || canvasH > 8192) return false
  const payload: EditorViewState = {
    zoom: clamp(view.zoom, EDITOR_VIEW_ZOOM_MIN, EDITOR_VIEW_ZOOM_MAX),
    panX: view.panX,
    panY: view.panY,
    canvasW,
    canvasH,
  }
  try {
    localStorage.setItem(EDITOR_VIEW_STORAGE_KEY, JSON.stringify(payload))
    return true
  } catch {
    return false // квота/приватный режим: вид просто не переживёт перезапуск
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

// ─── (правка 1395) Заливка — чистая функция над ImageData ────────────────────

/** #RRGGBB → RGBA (альфа всегда 255). Невалидный цвет — чёрный. */
export function hexToRgba(hex: string): [number, number, number, number] {
  const m = hex.match(/^#?([0-9a-f]{6})$/i)
  if (!m) return [0, 0, 0, 255]
  const v = parseInt(m[1], 16)
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255, 255]
}

/**
 * Scanline-заливка (правка 1395): раньше наивный стек клал соседей каждой
 * залитой точки и на большом однотонном поле раздувал очередь в миллионы
 * элементов. Теперь заполняется horizontal span, а `visited` не даёт
 * повторно обрабатывать пиксели (важно и при tolerance > 0, когда цвет
 * заливки может сам подходить под исходный).
 */
export function floodFill(
  imageData: ImageData,
  startX: number,
  startY: number,
  hex: string,
  tolerance = 0,
): void {
  const { width, height, data } = imageData
  startX = Math.floor(startX)
  startY = Math.floor(startY)
  if (startX < 0 || startX >= width || startY < 0 || startY >= height) return
  const startIdx = (startY * width + startX) * 4
  const sR = data[startIdx]
  const sG = data[startIdx + 1]
  const sB = data[startIdx + 2]
  const sA = data[startIdx + 3]
  const [fR, fG, fB, fA] = hexToRgba(hex)
  if (sR === fR && sG === fG && sB === fB && sA === fA) return
  const matches = (idx: number): boolean =>
    Math.abs(data[idx] - sR) <= tolerance &&
    Math.abs(data[idx + 1] - sG) <= tolerance &&
    Math.abs(data[idx + 2] - sB) <= tolerance &&
    Math.abs(data[idx + 3] - sA) <= tolerance

  const visited = new Uint8Array(width * height)
  const stack: number[] = [startY * width + startX]
  while (stack.length > 0) {
    const seed = stack.pop()!
    if (visited[seed] || !matches(seed * 4)) continue
    const y = Math.floor(seed / width)
    let left = seed
    let right = seed
    while (left % width > 0 && !visited[left - 1] && matches((left - 1) * 4)) left--
    while (right % width < width - 1 && !visited[right + 1] && matches((right + 1) * 4)) right++
    const leftX = left % width
    const rightX = right % width
    for (let p = left; p <= right; p++) {
      visited[p] = 1
      const idx = p * 4
      data[idx] = fR
      data[idx + 1] = fG
      data[idx + 2] = fB
      data[idx + 3] = fA
    }
    for (const ny of [y - 1, y + 1]) {
      if (ny < 0 || ny >= height) continue
      let x = leftX
      while (x <= rightX) {
        let p = ny * width + x
        while (x <= rightX && (visited[p] || !matches(p * 4))) {
          x++
          p++
        }
        if (x > rightX) break
        stack.push(p)
        while (x <= rightX && !visited[p] && matches(p * 4)) {
          x++
          p++
        }
      }
    }
  }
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
