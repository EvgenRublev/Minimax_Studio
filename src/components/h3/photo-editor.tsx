'use client'

/**
 * (правка 1335) Фоторедактор — подвкладка «Изображения → Редактор».
 *
 * Перенос мини-фотошопа из демо-проекта (dev-docs/board-mini-ps-plan.md, раздел 2;
 * источник — image-editor.tsx, 1661 строка) 1-в-по коду, с адаптацией под
 * студию:
 *
 *   • Архитектура — КАК В ДЕМЕ, «переносить как есть»: метаданные слоёв
 *     (LayerMeta) в React-state, пиксели ВНЕ состояния — offscreen-canvas'ы
 *     в layerCanvasesRef (useRef Map) + useReducer-тик для принудительного
 *     пересчёта. Рендер композитит все видимые слои на главный canvas,
 *     второй оверлей-canvas — предпросмотр кисти/фигуры и рамки трансформации.
 *   • Возможности: слои (видимость/прозрачность/16 blend-режимов/порядок/
 *     дублирование/масштаб/смещение), 10 инструментов (V/B/E/G/R/O/L/C/T/I),
 *     undo/redo, импорт изображения как слоя, экспорт PNG, «В галерею»,
 *     зум 5–800 % к курсору, пан средней кнопкой, сетка, хоткеи, превью слоёв.
 *   • Адаптация под студию: цвета — токены темы (правка 1197: hex в классах
 *     запрещён; hex живёт только там, где цвет уходит в canvas-2D); все
 *     подписи — через i18n; экранные координаты — беззум-инвариантные
 *     (правка 1200: масштаб UI не ломает арифметику — всё считается через
 *     отношения rect.width/холст, а не через голый zoom); история — по
 *     бюджету памяти (historyDepthFor), а не 30 снапшотов на большой холст.
 *   • Живучесть (план, вариант «сериализация»): проект уходит в IndexedDB
 *     (правка 1390), старый localStorage-ключ h3-photo-editor-v1 мигрирует;
 *     при монтировании восстанавливается, при размонтировании — пишется.
 */

import {
  useCallback,
  useEffect,
  useReducer,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import {
  BrushIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CircleIcon,
  CopyIcon,
  CropIcon,
  DownloadIcon,
  EraserIcon,
  EyeIcon,
  EyeOffIcon,
  FileIcon,
  FlipHorizontal2Icon,
  FocusIcon,
  GalleryHorizontalIcon,
  Grid3x3Icon,
  ImagesIcon,
  LayersIcon,
  MaximizeIcon,
  MinusIcon,
  MousePointer2Icon,
  PaintBucketIcon,
  PaletteIcon,
  PipetteIcon,
  PlusIcon,
  Redo2Icon,
  RotateCwIcon,
  ScalingIcon,
  SlidersHorizontalIcon,
  SquareIcon,
  Trash2Icon,
  TypeIcon,
  Undo2Icon,
  UploadIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Separator } from '@/components/ui/separator'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { MODE_COLOR } from '@/lib/mode-colors' // (правка 1197) единая кодировка цветов
import { useGalleryRefresh } from '@/lib/gallery-refresh-store' // (правка 134)
import { SettingSlider } from './setting-slider'
import {
  ADJUSTMENT_LIMITS,
  ADJUSTMENT_NEUTRAL,
  CANVAS_PRESETS,
  DEFAULT_CANVAS,
  EDITOR_VIEW_ZOOM_MAX,
  EDITOR_VIEW_ZOOM_MIN,
  adjustmentFilterString,
  canvasSizeForImage,
  clearStoredProject,
  floodFill,
  HISTORY_SINGLE_SNAPSHOT_MAX_BYTES,
  historyDepthFor,
  isAdjustmentNeutral,
  loadEditorView,
  loadStoredProject,
  saveEditorView,
  saveStoredProject,
  serializeProject,
  unsharpPixels,
  viewForCanvas,
  zoomAroundPoint,
  type AdjustmentValues,
  type BlendMode,
  type EditorProject,
  type EditorTool,
  type EditorViewState,
  type LayerMeta,
} from '@/lib/comfy/photo-editor-project'

// ─── Таблицы (подписи — ключи перевода) ─────────────────────────────────────

const TOOLS: { id: EditorTool; label: string; icon: typeof BrushIcon; key: string }[] = [
  { id: 'move', label: 'Перемещение / Трансформация', icon: MousePointer2Icon, key: 'V' },
  { id: 'brush', label: 'Кисть', icon: BrushIcon, key: 'B' },
  { id: 'eraser', label: 'Ластик', icon: EraserIcon, key: 'E' },
  { id: 'fill', label: 'Заливка', icon: PaintBucketIcon, key: 'G' },
  { id: 'rect', label: 'Прямоугольник', icon: SquareIcon, key: 'R' },
  { id: 'ellipse', label: 'Эллипс', icon: CircleIcon, key: 'O' },
  { id: 'line', label: 'Линия', icon: MinusIcon, key: 'L' },
  { id: 'crop', label: 'Кроп', icon: CropIcon, key: 'C' },
  { id: 'text', label: 'Текст', icon: TypeIcon, key: 'T' },
  { id: 'eyedropper', label: 'Пипетка', icon: PipetteIcon, key: 'I' },
]

// (правка 1346) Резкость — «средняя» сила: amount/radius для unsharp-маски.
const SHARPEN_AMOUNT = 0.6
const SHARPEN_RADIUS = 2

// (правка 1346) Ползунки диалога «Коррекция» (подписи — ключи перевода).
const ADJ_SLIDERS: { key: keyof AdjustmentValues; label: string }[] = [
  { key: 'exposure', label: 'Экспозиция' },
  { key: 'contrast', label: 'Контраст' },
  { key: 'saturation', label: 'Насыщенность' },
  { key: 'hue', label: 'Оттенок' },
]

/** (правка 1346) Превью кропа: затемнение снаружи выделения + пунктирная рамка. */
function paintCropOverlay(
  octx: CanvasRenderingContext2D,
  w: number,
  h: number,
  zoom: number,
  rect: { x: number; y: number; w: number; h: number } | null,
) {
  octx.clearRect(0, 0, w, h)
  if (!rect) return
  octx.fillStyle = 'rgba(0,0,0,0.45)'
  octx.fillRect(0, 0, w, rect.y)
  octx.fillRect(0, rect.y + rect.h, w, h - rect.y - rect.h)
  octx.fillRect(0, rect.y, rect.x, rect.h)
  octx.fillRect(rect.x + rect.w, rect.y, w - rect.x - rect.w, rect.h)
  octx.strokeStyle = '#ffffff'
  octx.lineWidth = 2 / zoom
  octx.setLineDash([6 / zoom, 4 / zoom])
  octx.strokeRect(rect.x, rect.y, rect.w, rect.h)
  octx.setLineDash([])
}

/** 16 blend-режимов в порядке GlobalCompositeOperation; подписи — через i18n. */
const BLEND_MODES: { value: BlendMode; label: string }[] = [
  { value: 'source-over', label: 'Нормальный' },
  { value: 'multiply', label: 'Умножение' },
  { value: 'screen', label: 'Экран' },
  { value: 'overlay', label: 'Перекрытие' },
  { value: 'darken', label: 'Затемнение' },
  { value: 'lighten', label: 'Осветление' },
  { value: 'color-dodge', label: 'Осветление основы' },
  { value: 'color-burn', label: 'Затемнение основы' },
  { value: 'hard-light', label: 'Жёсткий свет' },
  { value: 'soft-light', label: 'Мягкий свет' },
  { value: 'difference', label: 'Разница' },
  { value: 'exclusion', label: 'Исключение' },
  { value: 'hue', label: 'Оттенок' },
  { value: 'saturation', label: 'Насыщенность' },
  { value: 'color', label: 'Цвет' },
  { value: 'luminosity', label: 'Яркость' },
]

const FONTS = ['Arial', 'Helvetica', 'Times New Roman', 'Courier New', 'Georgia', 'Verdana', 'Impact']

/**
 * (правка 1396) Последний вид редактора на время жизни SPA. Компонент
 * размонтируется при смене подвкладки, а localStorage может быть переполнен
 * или недоступен — этот кэш всё равно вернёт масштаб/пан при возврате.
 */
let editorViewCache: EditorViewState | null = null

/** Canvas + ctx слоя — в ref Map, НЕ в state (ядро архитектуры, план 2.1). */
interface LayerCanvas {
  canvas: HTMLCanvasElement
  ctx: CanvasRenderingContext2D
}

/**
 * (правка 1349) История — два вида записей:
 *  • 'layer' — снапшот пикселей одного слоя (штрих, заливка, коррекция,
 *    резкость: undo возвращает пиксели этого слоя);
 *  • 'document' — ВЕСЬ документ (размер + пиксели всех слоёв) перед
 *    глобальными операциями: поворот, зеркало, кроп, ресайз. Раньше они
 *    стирали стеки и Ctrl+Z после них «мертвел» — теперь откатываются
 *    вместе с размером холста.
 *  • (правка 1391) 'meta' — только метаданные слоёв и активный слой: для
 *    перемещения/масштаба, прозрачности, blend, видимости и порядка. Пиксели
 *    не копируем — такие операции не должны стоить десятков мегабайт.
 */
type HistoryEntry =
  | { kind: 'layer'; layerId: string; imageData: ImageData }
  | {
      kind: 'document'
      canvasW: number
      canvasH: number
      layers: Array<{ meta: LayerMeta; imageData: ImageData }>
      activeLayerId: string | null
    }
  | { kind: 'meta'; layers: LayerMeta[]; activeLayerId: string | null }

/** Байты пиксельных снимков — по ним (а не по одному размеру холста) режем историю. */
function historyEntryBytes(entry: HistoryEntry): number {
  if (entry.kind === 'layer') return entry.imageData.data.byteLength
  if (entry.kind === 'document') {
    return entry.layers.reduce((n, layer) => n + layer.imageData.data.byteLength, 0)
  }
  return 0 // meta-снимок: только маленькие объекты, ограничен числом шагов
}

/** Одна картинка пикера «Из галереи» (форма /api/comfy/files?type=image). */
interface GalleryItem {
  url: string
  filename: string
}

// ─── Хелперы (перенос демо без изменений) ────────────────────────────────────

function createLayer(
  canvasesRef: React.RefObject<Map<string, LayerCanvas>>,
  w: number,
  h: number,
  name: string,
  fill?: string,
): LayerMeta {
  const id = crypto.randomUUID()
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')!
  if (fill) {
    ctx.fillStyle = fill
    ctx.fillRect(0, 0, w, h)
  }
  canvasesRef.current!.set(id, { canvas, ctx })
  return { id, name, visible: true, opacity: 100, blendMode: 'source-over', offsetX: 0, offsetY: 0, scale: 1 }
}

/** Композит всех видимых слоёв на главный canvas. */
function compositeLayers(
  mainCtx: CanvasRenderingContext2D,
  metas: LayerMeta[],
  canvases: Map<string, LayerCanvas>,
  w: number,
  h: number,
) {
  mainCtx.clearRect(0, 0, w, h)
  for (const meta of metas) {
    if (!meta.visible) continue
    const c = canvases.get(meta.id)
    if (!c) continue
    mainCtx.globalAlpha = meta.opacity / 100
    mainCtx.globalCompositeOperation = meta.blendMode
    const dw = w * meta.scale
    const dh = h * meta.scale
    mainCtx.drawImage(c.canvas, meta.offsetX, meta.offsetY, dw, dh)
  }
  mainCtx.globalAlpha = 1
  mainCtx.globalCompositeOperation = 'source-over'
}

/** Координаты холста → координаты внутри слоя (обратный ход compositeLayers). */
function mainToLayerCoords(mainX: number, mainY: number, meta: LayerMeta): { x: number; y: number } {
  const s = meta.scale || 1
  return { x: (mainX - meta.offsetX) / s, y: (mainY - meta.offsetY) / s }
}

function getLayerBounds(meta: LayerMeta, w: number, h: number) {
  const dw = w * (meta.scale || 1)
  const dh = h * (meta.scale || 1)
  return {
    left: meta.offsetX,
    top: meta.offsetY,
    right: meta.offsetX + dw,
    bottom: meta.offsetY + dh,
    width: dw,
    height: dh,
  }
}

/** Хит-тест точек рамок и тела слоя: 'tl' | 'tr' | 'bl' | 'br' | 'body' | null. */
function hitTestLayer(
  mainX: number,
  mainY: number,
  meta: LayerMeta,
  w: number,
  h: number,
  handleSize: number,
): 'tl' | 'tr' | 'bl' | 'br' | 'body' | null {
  const b = getLayerBounds(meta, w, h)
  const half = handleSize / 2
  if (Math.abs(mainX - b.left) <= half && Math.abs(mainY - b.top) <= half) return 'tl'
  if (Math.abs(mainX - b.right) <= half && Math.abs(mainY - b.top) <= half) return 'tr'
  if (Math.abs(mainX - b.left) <= half && Math.abs(mainY - b.bottom) <= half) return 'bl'
  if (Math.abs(mainX - b.right) <= half && Math.abs(mainY - b.bottom) <= half) return 'br'
  if (mainX >= b.left && mainX <= b.right && mainY >= b.top && mainY <= b.bottom) return 'body'
  return null
}

/**
 * (правка 1388) Рисует слой в координатах документа С УЧЁТОМ его offset/scale.
 * Глобальные операции (поворот, зеркало, кроп, ресайз) раньше копировали
 * только raw-canvas, а метаданные слоя оставляли прежними — картинка после
 * операции визуально «прыгала». Теперь трансформ слоя запекается в пиксели,
 * а метаданные положения/масштаба сбрасываются в единицу.
 */
function drawLayerAtDocument(
  cx: CanvasRenderingContext2D,
  source: HTMLCanvasElement,
  meta: LayerMeta,
  w: number,
  h: number,
): void {
  cx.save()
  cx.imageSmoothingEnabled = true
  cx.imageSmoothingQuality = 'high'
  cx.translate(meta.offsetX, meta.offsetY)
  cx.scale(meta.scale || 1, meta.scale || 1)
  cx.drawImage(source, 0, 0, w, h)
  cx.restore()
}

/**
 * (правка 1393) Превью «Коррекции»/«Резкости» по тем же слоям и с тем же
 * порядком/прозрачностью/blend, что и итоговый композит. Фильтр (или уже
 * обработанные пиксели активного слоя) применяется ТОЛЬКО к активному слою —
 * раньше превью показывало изменённым весь холст, а применялось изменение к
 * одному слою, что вводило в заблуждение при нескольких слоях.
 */
function renderPreviewLayers(
  ctx: CanvasRenderingContext2D,
  metas: LayerMeta[],
  canvases: Map<string, LayerCanvas>,
  docW: number,
  docH: number,
  targetW: number,
  targetH: number,
  opts: {
    activeLayerId?: string | null
    activeFilter?: string | null
    activePixels?: HTMLCanvasElement | null
  } = {},
): void {
  ctx.clearRect(0, 0, targetW, targetH)
  if (docW < 1 || docH < 1) return
  const sx = targetW / docW
  const sy = targetH / docH
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'medium'
  for (const meta of metas) {
    if (!meta.visible) continue
    const lc = canvases.get(meta.id)
    if (!lc) continue
    ctx.globalAlpha = meta.opacity / 100
    ctx.globalCompositeOperation = meta.blendMode
    if (meta.id === opts.activeLayerId) {
      if (opts.activePixels) {
        ctx.drawImage(opts.activePixels, 0, 0, targetW, targetH)
      } else {
        ctx.filter = opts.activeFilter || 'none'
        ctx.drawImage(
          lc.canvas,
          meta.offsetX * sx,
          meta.offsetY * sy,
          docW * meta.scale * sx,
          docH * meta.scale * sy,
        )
        ctx.filter = 'none'
      }
    } else {
      ctx.drawImage(
        lc.canvas,
        meta.offsetX * sx,
        meta.offsetY * sy,
        docW * meta.scale * sx,
        docH * meta.scale * sy,
      )
    }
  }
  ctx.globalAlpha = 1
  ctx.globalCompositeOperation = 'source-over'
  ctx.filter = 'none'
}

/**
 * (правка 1389) Пустой холст — один слой, без истории, трансформ identity,
 * полностью белый или полностью прозрачный. Сканируем полосами, чтобы не
 * держать в памяти ImageData всего 8K-полотна. Смесь белого и прозрачного
 * (следы ластика) уже не «чистый лист» — импорт не должен менять размер.
 */
function layerIsBlank(canvas: HTMLCanvasElement): boolean {
  const ctx = canvas.getContext('2d')
  if (!ctx || canvas.width < 1 || canvas.height < 1) return false
  const w = canvas.width
  const h = canvas.height
  const rows = Math.max(1, Math.min(h, Math.floor(4_000_000 / Math.max(4, w * 4))))
  let sawOpaque = false
  let sawTransparent = false
  for (let y = 0; y < h; y += rows) {
    let block: Uint8ClampedArray
    try {
      block = ctx.getImageData(0, y, w, Math.min(rows, h - y)).data
    } catch {
      return false // tainted/недоступный canvas — не считаем пустым
    }
    for (let i = 0; i < block.length; i += 4) {
      const a = block[i + 3]
      if (a === 0) sawTransparent = true
      else if (a === 255 && block[i] === 255 && block[i + 1] === 255 && block[i + 2] === 255) sawOpaque = true
      else return false
      if (sawOpaque && sawTransparent) return false
    }
  }
  return true
}

/** (правка 1395) Превью-URL для пикера галереи: полный файл грузится только при импорте. */
function galleryPreviewUrl(url: string): string {
  return `${url}${url.includes('?') ? '&' : '?'}width=320`
}

function getThumbnail(canvas: HTMLCanvasElement, size = 40): string {
  if (typeof document === 'undefined') return ''
  const thumb = document.createElement('canvas')
  thumb.width = size
  thumb.height = size
  const tctx = thumb.getContext('2d')!
  // Превью-подложка: нейтральные тёмные тона — это содержимое миниатюры
  // (canvas-2D), а не тема интерфейса; hex здесь легален (правление 1197).
  tctx.fillStyle = '#1a1a26'
  tctx.fillRect(0, 0, size, size)
  tctx.fillStyle = '#0c0c12'
  for (let y = 0; y < size; y += 8) {
    for (let x = 0; x < size; x += 8) {
      if (((x + y) / 8) % 2 === 0) tctx.fillRect(x, y, 8, 8)
    }
  }
  const scale = Math.min(size / canvas.width, size / canvas.height)
  const dw = canvas.width * scale
  const dh = canvas.height * scale
  tctx.drawImage(canvas, (size - dw) / 2, (size - dh) / 2, dw, dh)
  return thumb.toDataURL()
}

/** Восстановление canvas слоя из PNG-строки проекта (персист, правка 1335). */
function restoreLayerCanvas(png: string): Promise<{ canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null> {
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => {
      const canvas = document.createElement('canvas')
      canvas.width = img.naturalWidth || img.width
      canvas.height = img.naturalHeight || img.height
      const ctx = canvas.getContext('2d')!
      ctx.drawImage(img, 0, 0)
      resolve({ canvas, ctx })
    }
    img.onerror = () => resolve(null) // битый PNG — слой молча отбрасывается
    img.src = png
  })
}

// ─── Компонент ──────────────────────────────────────────────────────────────

export function PhotoEditorView() {
  const { t: tt } = useTranslation()

  // Метаданные слоёв — в state; пиксели — в ref (ядро архитектуры).
  const [layers, setLayers] = useState<LayerMeta[]>([])
  const [activeLayerId, setActiveLayerId] = useState<string | null>(null)
  const [canvasW, setCanvasW] = useState<number>(DEFAULT_CANVAS.w)
  const [canvasH, setCanvasH] = useState<number>(DEFAULT_CANVAS.h)
  const [tool, setTool] = useState<EditorTool>('brush')
  // (правка 1335) цвет кисти по умолчанию — цвет режима «Изображения» из единой
  // кодировки (правка 1197), а не розовый хардкод демо.
  const [brushColor, setBrushColor] = useState<string>(MODE_COLOR.photo)
  const [brushSize, setBrushSize] = useState(20)
  const [brushOpacity, setBrushOpacity] = useState(100)
  const [shapeFill, setShapeFill] = useState(false)
  const [fontSize, setFontSize] = useState(48)
  const [fontFamily, setFontFamily] = useState('Arial')
  const [zoom, setZoom] = useState(1)
  const [showGrid, setShowGrid] = useState(false)
  const [newDialogOpen, setNewDialogOpen] = useState(false)
  // (правка 1394) подтверждение «Новый холст» при непустом документе
  const [newConfirmOpen, setNewConfirmOpen] = useState(false)
  // (правка 1345) разрешение холста и экспортной картинки
  const [sizeDialogOpen, setSizeDialogOpen] = useState(false)
  const [sizeW, setSizeW] = useState('')
  const [sizeH, setSizeH] = useState('')
  const [exportScale, setExportScale] = useState(1)
  // (правка 1346) кроп: выделение на оверлей-канвасе + кнопки Применить/Отмена
  const [cropRect, setCropRect] = useState<{ x: number; y: number; w: number; h: number } | null>(null)
  const cropDragRef = useRef<{ x: number; y: number } | null>(null)
  // (правка 1346) диалог «Коррекция» (живое превью на canvas-фильтрах)
  const [adjOpen, setAdjOpen] = useState(false)
  const [adj, setAdj] = useState<AdjustmentValues>({ ...ADJUSTMENT_NEUTRAL })
  const adjPreviewRef = useRef<HTMLCanvasElement>(null)
  // (правка 1349) Диалог «Резкость»: сила + живое превью (тот же паттерн,
  // что у «Коррекции»). Ползунок 0–200 %, 60 % = прежняя фиксированная сила.
  const [sharpOpen, setSharpOpen] = useState(false)
  const [sharpAmount, setSharpAmount] = useState(Math.round(SHARPEN_AMOUNT * 100))
  const sharpPreviewRef = useRef<HTMLCanvasElement>(null)
  const [newPreset, setNewPreset] = useState(0)
  // (правка 1336) пикер «Из галереи»: картинки из output ComfyUI.
  const [galleryPickerOpen, setGalleryPickerOpen] = useState(false)
  const [galleryItems, setGalleryItems] = useState<GalleryItem[]>([])
  const [galleryLoading, setGalleryLoading] = useState(false)
  // Принудительный пересчёт после мутаций ctx (план 2.1).
  const [tick, forceTick] = useReducer((x: number) => x + 1, 0)
  const [textOverlay, setTextOverlay] = useState<{ x: number; y: number; value: string } | null>(null)
  const [mounted, setMounted] = useState(false)
  const [thumbnails, setThumbnails] = useState<Record<string, string>>({})
  const [cursor, setCursor] = useState('crosshair')
  const [saving, setSaving] = useState(false)
  // (правка 1390) если и IndexedDB, и localStorage не смогли записать проект
  const [persistFailed, setPersistFailed] = useState(false)

  const layerCanvasesRef = useRef<Map<string, LayerCanvas>>(new Map())
  const mainCanvasRef = useRef<HTMLCanvasElement>(null)
  const overlayCanvasRef = useRef<HTMLCanvasElement>(null)
  const undoStackRef = useRef<HistoryEntry[]>([])
  const redoStackRef = useRef<HistoryEntry[]>([])
  // (правка 1391) один meta-снимок на непрерывное движение ползунка/слоя
  const lastMetaHistoryRef = useRef<{ key: string; at: number } | null>(null)
  const transformHistorySavedRef = useRef(false)
  const activeLayerIdRef = useRef<string | null>(null)
  const aliveRef = useRef(true)
  const persistWarnedRef = useRef(false)
  const historyWarnedRef = useRef(false)
  const lastSnapshotSkippedRef = useRef(false)
  const drawingRef = useRef(false)
  const lastPointRef = useRef<{ x: number; y: number } | null>(null)
  const shapeStartRef = useRef<{ x: number; y: number } | null>(null)
  const transformRef = useRef<{
    mode: 'move' | 'tl' | 'tr' | 'bl' | 'br'
    startMainX: number
    startMainY: number
    startOffsetX: number
    startOffsetY: number
    startScale: number
    anchorX: number
    anchorY: number
  } | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  // (правка 1349) Вьюпорт: пан/зум (колесо + средняя кнопка). Холст живёт
  // трансформом translate(pan) scale(zoom) (начало координат 0,0), контейнер
  // НЕ скроллится — скролл и flex-центрирование и были местом, где старая
  // версия теряла привязку зума к курсору («когда к нему, когда не к нему»).
  const viewportRef = useRef<HTMLDivElement>(null)
  const panningRef = useRef<{
    startX: number
    startY: number
    startOffsetX: number
    startOffsetY: number
  } | null>(null)
  // (правка 1336) когда холст меньше окна, скроллить некуда — пан сдвигает
  // холст трансформом (то же ощущение, без мёртвой зоны на обычном зуме).
  const [panOffset, setPanOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const panOffsetRef = useRef({ x: 0, y: 0 })
  useEffect(() => { panOffsetRef.current = panOffset }, [panOffset])
  const [isPanning, setIsPanning] = useState(false)
  const zoomRef = useRef(zoom)
  useEffect(() => { zoomRef.current = zoom }, [zoom])
  const canvasSizeRef = useRef({ w: canvasW, h: canvasH })
  useEffect(() => { canvasSizeRef.current = { w: canvasW, h: canvasH } }, [canvasW, canvasH])

  // (правка 1396) Вид (zoom/pan) переживает размонтирование редактора:
  // savedViewRef — прочитанный при входе вид, lastViewSizeRef — для какого
  // размера холста он уже применён, viewReadyRef — можно ли писать новый.
  const savedViewRef = useRef<EditorViewState | null>(null)
  const lastViewSizeRef = useRef<{ w: number; h: number } | null>(null)
  const viewReadyRef = useRef(false)
  const persistViewNowRef = useRef<() => void>(() => {})

  const persistViewNow = useCallback(() => {
    if (!viewReadyRef.current) return
    const { w, h } = canvasSizeRef.current
    if (w < 1 || h < 1) return
    const view: EditorViewState = {
      zoom: zoomRef.current,
      panX: panOffsetRef.current.x,
      panY: panOffsetRef.current.y,
      canvasW: w,
      canvasH: h,
    }
    editorViewCache = view
    saveEditorView(view)
  }, [])
  useEffect(() => { persistViewNowRef.current = persistViewNow }, [persistViewNow])

  // (правка 1335) персист: свежие данные для отложенной записи
  const layersRef = useRef<LayerMeta[]>([])
  useEffect(() => { layersRef.current = layers }, [layers])
  // (правка 1391) активный слой нужен и снимкам истории, и отложенному персисту
  useEffect(() => { activeLayerIdRef.current = activeLayerId }, [activeLayerId])

  const activeLayerMeta = layers.find((l) => l.id === activeLayerId) ?? null

  const getActiveCtx = useCallback((): CanvasRenderingContext2D | null => {
    if (!activeLayerId) return null
    return layerCanvasesRef.current.get(activeLayerId)?.ctx ?? null
  }, [activeLayerId])

  // ─── Монтирование: восстановить проект или создать чистый холст ──────────

  useEffect(() => {
    let cancelled = false
    layerCanvasesRef.current.clear()
    // (правка 1396) сначала вид из памяти SPA, затем из localStorage; применяем
    // его после загрузки проекта, если размер холста совпал.
    savedViewRef.current = editorViewCache ?? loadEditorView()
    const makeDefault = () => {
      const bg = createLayer(layerCanvasesRef, DEFAULT_CANVAS.w, DEFAULT_CANVAS.h, tt('Фон'), '#ffffff')
      setLayers([bg])
      setActiveLayerId(bg.id)
      setCanvasW(DEFAULT_CANVAS.w)
      setCanvasH(DEFAULT_CANVAS.h)
      setMounted(true)
    }
    const boot = async () => {
      // (правка 1390) Основное хранилище — IndexedDB; loadStoredProject сам
      // подхватывает старый localStorage-ключ и переносит его.
      let project: EditorProject | null = null
      try {
        project = await loadStoredProject()
      } catch {
        project = null
      }
      if (cancelled) return
      if (!project) {
        makeDefault()
        return
      }
      try {
        const results = await Promise.all(project.layers.map((l) => restoreLayerCanvas(l.png)))
        if (cancelled) return
        const metas: LayerMeta[] = []
        results.forEach((r, i) => {
          if (!r) return
          // (правка 1336) canvas регистрируется ПОД id мета-данных, а не под
          // новым uuid: иначе compositeLayers, превью и рисование ищут canvas
          // по meta.id и не находят ничего — пустой лист после восстановления.
          const meta = project.layers[i].meta
          layerCanvasesRef.current.set(meta.id, { canvas: r.canvas, ctx: r.ctx })
          metas.push(meta)
        })
        if (!metas.length) {
          makeDefault()
          return
        }
        setCanvasW(project.w)
        setCanvasH(project.h)
        setLayers(metas)
        setActiveLayerId(metas[metas.length - 1].id) // активен верхний слой
        setMounted(true)
      } catch {
        if (!cancelled) makeDefault()
      }
    }
    void boot()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // ─── Композит и превью слоёв ─────────────────────────────────────────────

  const doComposite = useCallback(() => {
    const main = mainCanvasRef.current
    if (!main) return
    compositeLayers(main.getContext('2d')!, layers, layerCanvasesRef.current, canvasW, canvasH)
  }, [layers, canvasW, canvasH])

  useEffect(() => {
    doComposite()
  }, [doComposite])

  useEffect(() => {
    const next: Record<string, string> = {}
    for (const layer of layers) {
      const lc = layerCanvasesRef.current.get(layer.id)
      if (lc) next[layer.id] = getThumbnail(lc.canvas)
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setThumbnails(next)
  }, [layers, tick])

  // ─── Персист проекта (правка 1335) ───────────────────────────────────────
  // Запись — с задержкой (чтобы штрих за штрихом не переснимал холсты PNG
  // тысячи раз), но при размонтировании (переключение подвкладок) — сразу:
  // cleanup-эффект вычитывает последнюю версию через ref.

  const persistNow = useCallback(async (): Promise<boolean> => {
    const metas = layersRef.current
    if (!metas.length) return true
    try {
      const project = serializeProject(canvasW, canvasH, metas, (id) => {
        const lc = layerCanvasesRef.current.get(id)
        return lc ? lc.canvas.toDataURL('image/png') : null
      })
      if (!project) return true
      const ok = await saveStoredProject(project)
      if (!ok) {
        if (!persistWarnedRef.current) {
          persistWarnedRef.current = true
          // Предупреждаем и при записи в момент размонтирования: иначе
          // последний штрих мог бы пропасть молча.
          toast.error(tt('Не удалось сохранить проект — работа может пропасть после перезагрузки'))
        }
      } else {
        persistWarnedRef.current = false
      }
      if (aliveRef.current) {
        setPersistFailed(!ok)
      }
      return ok
    } catch {
      if (!persistWarnedRef.current) {
        persistWarnedRef.current = true
        toast.error(tt('Не удалось сохранить проект — работа может пропасть после перезагрузки'))
      }
      if (aliveRef.current) setPersistFailed(true)
      return false
    }
  }, [canvasW, canvasH, tt])

  const persistNowRef = useRef<() => Promise<boolean>>(async () => true)
  useEffect(() => { persistNowRef.current = persistNow }, [persistNow])

  useEffect(() => {
    if (!mounted || layers.length === 0) return
    const id = setTimeout(() => { void persistNowRef.current() }, 600)
    return () => clearTimeout(id)
  }, [layers, tick, mounted, persistNow])

  // Размонтирование: запись без задержки — работа переживает уход с подвкладки.
  useEffect(() => {
    aliveRef.current = true
    return () => {
      // (правка 1396) вид пишем синхронно до размонтирования — именно он
      // сейчас терялся при переходе на другую вкладку и возврате.
      persistViewNowRef.current()
      aliveRef.current = false
      void persistNowRef.current()
    }
  }, [])

  // ─── Undo / Redo (глубина — по бюджету памяти) ───────────────────────────

  // (правка 1391) Глубина — по фактическим байтам записи: document-снимок
  // содержит пиксели ВСЕХ слоёв, поэтому именно его байты решают, сколько
  // шагов останется. Meta-снимки почти бесплатны и ограничены 30 шагами.
  const pushStack = useCallback((stack: HistoryEntry[], entry: HistoryEntry) => {
    stack.push(entry)
    const maxHistory = historyDepthFor(historyEntryBytes(entry))
    while (stack.length > maxHistory) stack.shift()
  }, [])

  const pushUndo = useCallback((entry: HistoryEntry) => {
    pushStack(undoStackRef.current, entry)
    redoStackRef.current = []
  }, [pushStack])

  const warnHistoryTooBig = useCallback(() => {
    if (historyWarnedRef.current) return
    historyWarnedRef.current = true
    toast.warning(tt('Холст слишком большой для отмены — история для этой операции не сохранена'))
  }, [tt])

  const clearHistory = useCallback(() => {
    undoStackRef.current = []
    redoStackRef.current = []
    lastMetaHistoryRef.current = null
  }, [])

  const saveUndo = useCallback(() => {
    const ctx = getActiveCtx()
    if (!ctx || !activeLayerId) return
    if (canvasW * canvasH * 4 > HISTORY_SINGLE_SNAPSHOT_MAX_BYTES) {
      warnHistoryTooBig()
      // Операция не будет записана — старые снимки уже нельзя безопасно
      // применять к новому состоянию, поэтому историю очищаем.
      clearHistory()
      return
    }
    const snapshot = ctx.getImageData(0, 0, canvasW, canvasH)
    pushUndo({ kind: 'layer', layerId: activeLayerId, imageData: snapshot })
    lastMetaHistoryRef.current = null
  }, [getActiveCtx, activeLayerId, canvasW, canvasH, clearHistory, pushUndo, warnHistoryTooBig])

  const snapshotMeta = useCallback((): HistoryEntry | null => {
    if (!layersRef.current.length) return null
    return {
      kind: 'meta',
      layers: layersRef.current.map((l) => ({ ...l })),
      activeLayerId: activeLayerIdRef.current,
    }
  }, [])

  // (правка 1349) Снапшот ВСЕГО документа (размер + пиксели всех слоёв) —
  // перед глобальными операциями (поворот, зеркало, кроп, ресайз): Ctrl+Z
  // обязан откатывать и их, раньше стеки просто стирались.
  const snapshotDocument = useCallback((): HistoryEntry | null => {
    lastSnapshotSkippedRef.current = false
    const { w, h } = canvasSizeRef.current
    const map = layerCanvasesRef.current
    const count = layersRef.current.reduce((n, m) => n + (map.has(m.id) ? 1 : 0), 0)
    if (count > 0 && w * h * 4 * count > HISTORY_SINGLE_SNAPSHOT_MAX_BYTES) {
      warnHistoryTooBig()
      lastSnapshotSkippedRef.current = true
      return null
    }
    const snapLayers: Array<{ meta: LayerMeta; imageData: ImageData }> = []
    for (const m of layersRef.current) {
      const lc = map.get(m.id)
      if (!lc) continue
      snapLayers.push({ meta: { ...m }, imageData: lc.ctx.getImageData(0, 0, w, h) })
    }
    if (!snapLayers.length) return null
    return {
      kind: 'document',
      canvasW: w,
      canvasH: h,
      layers: snapLayers,
      activeLayerId: activeLayerIdRef.current,
    }
  }, [warnHistoryTooBig])

  const saveDocumentUndo = useCallback(() => {
    const entry = snapshotDocument()
    if (entry) {
      pushUndo(entry)
      lastMetaHistoryRef.current = null
    } else if (lastSnapshotSkippedRef.current) {
      // (правка 1391) см. clearHistory: устаревшие записи не должны откатывать
      // уже изменённый документ, если текущий снимок не поместился.
      clearHistory()
    }
  }, [clearHistory, snapshotDocument, pushUndo])

  const saveMetaUndo = useCallback(() => {
    const entry = snapshotMeta()
    if (entry) pushUndo(entry)
    lastMetaHistoryRef.current = null
  }, [pushUndo, snapshotMeta])

  /** (правка 1391) Один meta-снимок на непрерывное изменение одного свойства. */
  const pushMetaUndo = useCallback((coalesceKey?: string) => {
    const now = Date.now()
    const last = lastMetaHistoryRef.current
    if (coalesceKey && last && last.key === coalesceKey && now - last.at < 700) {
      last.at = now
      return
    }
    const entry = snapshotMeta()
    if (!entry) return
    pushUndo(entry)
    lastMetaHistoryRef.current = coalesceKey ? { key: coalesceKey, at: now } : null
  }, [pushUndo, snapshotMeta])

  // Восстановление документа из снапшота: канвасы слоёв перестраиваются в
  // размере снапшота. Композит и превью обновятся через эффекты [layers, w/h].
  const restoreDocument = useCallback((entry: Extract<HistoryEntry, { kind: 'document' }>) => {
    const map = layerCanvasesRef.current
    const next: Array<[string, LayerCanvas]> = []
    for (const s of entry.layers) {
      const c = document.createElement('canvas')
      c.width = entry.canvasW
      c.height = entry.canvasH
      const cx = c.getContext('2d')!
      cx.putImageData(s.imageData, 0, 0)
      next.push([s.meta.id, { canvas: c, ctx: cx }])
    }
    map.clear()
    for (const [id, lc] of next) map.set(id, lc)
    setCanvasW(entry.canvasW)
    setCanvasH(entry.canvasH)
    const restoredLayers = entry.layers.map((s) => ({ ...s.meta }))
    setLayers(restoredLayers)
    // (правка 1391) Активный слой снимка мог быть добавлен уже после него —
    // выбираем существующий, иначе после undo инструменты молча не работают.
    const wanted = entry.activeLayerId && restoredLayers.some((l) => l.id === entry.activeLayerId)
      ? entry.activeLayerId
      : restoredLayers[restoredLayers.length - 1]?.id ?? null
    setActiveLayerId(wanted)
    activeLayerIdRef.current = wanted
    panOffsetRef.current = { x: 0, y: 0 }
    setPanOffset({ x: 0, y: 0 })
    setCropRect(null)
  }, [])

  const restoreMeta = useCallback((entry: Extract<HistoryEntry, { kind: 'meta' }>) => {
    const restoredLayers = entry.layers.map((l) => ({ ...l }))
    setLayers(restoredLayers)
    const wanted = entry.activeLayerId && restoredLayers.some((l) => l.id === entry.activeLayerId)
      ? entry.activeLayerId
      : restoredLayers[restoredLayers.length - 1]?.id ?? null
    setActiveLayerId(wanted)
    activeLayerIdRef.current = wanted
    setCropRect(null)
  }, [])

  const undo = useCallback(() => {
    let entry = undoStackRef.current.pop()
    // (правка 1391) Не тратим шаг undo впустую, если в стеках остался снимок
    // слоя, которого уже нет (например, старые записи до этой правки).
    while (entry?.kind === 'layer' && !layerCanvasesRef.current.has(entry.layerId)) {
      entry = undoStackRef.current.pop()
    }
    if (!entry) {
      toast.info(tt('Нет действий для отмены'))
      return
    }
    lastMetaHistoryRef.current = null
    if (entry.kind === 'document') {
      // (правка 1349) Откат глобальной операции: текущий документ кладётся
      // в redo, затем восстанавливается снапшот (размер + все слои).
      const cur = snapshotDocument()
      if (cur) pushStack(redoStackRef.current, cur)
      restoreDocument(entry)
      forceTick()
      return
    }
    if (entry.kind === 'meta') {
      const cur = snapshotMeta()
      if (cur) pushStack(redoStackRef.current, cur)
      restoreMeta(entry)
      forceTick()
      return
    }
    const lc = layerCanvasesRef.current.get(entry.layerId)
    if (!lc) return
    pushStack(redoStackRef.current, {
      kind: 'layer',
      layerId: entry.layerId,
      imageData: lc.ctx.getImageData(0, 0, canvasW, canvasH),
    })
    lc.ctx.putImageData(entry.imageData, 0, 0)
    doComposite()
    forceTick()
  }, [canvasW, canvasH, doComposite, forceTick, pushStack, restoreDocument, restoreMeta, snapshotDocument, snapshotMeta, tt])

  const redo = useCallback(() => {
    let entry = redoStackRef.current.pop()
    while (entry?.kind === 'layer' && !layerCanvasesRef.current.has(entry.layerId)) {
      entry = redoStackRef.current.pop()
    }
    if (!entry) {
      toast.info(tt('Нет действий для повтора'))
      return
    }
    lastMetaHistoryRef.current = null
    if (entry.kind === 'document') {
      const cur = snapshotDocument()
      if (cur) pushStack(undoStackRef.current, cur)
      restoreDocument(entry)
      forceTick()
      return
    }
    if (entry.kind === 'meta') {
      const cur = snapshotMeta()
      if (cur) pushStack(undoStackRef.current, cur)
      restoreMeta(entry)
      forceTick()
      return
    }
    const lc = layerCanvasesRef.current.get(entry.layerId)
    if (!lc) return
    pushStack(undoStackRef.current, {
      kind: 'layer',
      layerId: entry.layerId,
      imageData: lc.ctx.getImageData(0, 0, canvasW, canvasH),
    })
    lc.ctx.putImageData(entry.imageData, 0, 0)
    doComposite()
    forceTick()
  }, [canvasW, canvasH, doComposite, forceTick, pushStack, restoreDocument, restoreMeta, snapshotDocument, snapshotMeta, tt])

  // ─── Операции со слоями ──────────────────────────────────────────────────

  /**
   * (правка 1389) «Пустой» холст для импорта первой картинки и подтверждения
   * «Новый»: один слой, без истории, identity-трансформ, полностью белый или
   * прозрачный. Проверка пикселей важна после перезагрузки — история не
   * переживает рестарт, и пустой «Фон» с рисунком иначе считался бы чистым.
   */
  const isCanvasEmpty = useCallback((): boolean => {
    if (undoStackRef.current.length || redoStackRef.current.length) return false
    if (layersRef.current.length !== 1 || layerCanvasesRef.current.size !== 1) return false
    const meta = layersRef.current[0]
    const lc = layerCanvasesRef.current.get(meta.id)
    if (!lc) return false
    if (!meta.visible || meta.opacity !== 100 || meta.blendMode !== 'source-over') return false
    if (meta.offsetX !== 0 || meta.offsetY !== 0 || meta.scale !== 1) return false
    const { w, h } = canvasSizeRef.current
    if (lc.canvas.width !== w || lc.canvas.height !== h) return false
    return layerIsBlank(lc.canvas)
  }, [])

  const handleNew = useCallback((w: number, h: number) => {
    layerCanvasesRef.current.clear()
    void clearStoredProject() // (правка 1390) оба хранилища — с чистого листа
    const bg = createLayer(layerCanvasesRef, w, h, tt('Фон'), '#ffffff')
    setLayers([bg])
    setActiveLayerId(bg.id)
    activeLayerIdRef.current = bg.id
    setCanvasW(w)
    setCanvasH(h)
    panOffsetRef.current = { x: 0, y: 0 }
    zoomRef.current = 1
    setPanOffset({ x: 0, y: 0 })
    clearHistory()
    historyWarnedRef.current = false
    setCropRect(null)
    setTextOverlay(null)
    setNewConfirmOpen(false)
    setZoom(1)
  }, [clearHistory, tt])

  // ─── (правка 1346) Поворот / зеркало / кроп / коррекция / резкость ────────

  // Перестройка ВСЕХ слоёв в новый холст: перед ней снапшот документа — Ctrl+Z
  // откатывает поворот/зеркало/кроп/ресайз вместе с размером. (правка 1388)
  // Трансформ слоя (offset/scale) запекается в пиксели; метаданные положения
  // сбрасываются, иначе после операции к уже перестроенным пикселям повторно
  // применялись бы старые offset/scale.
  const rebuildAllLayers = useCallback(
    (
      nw: number,
      nh: number,
      draw: (
        cx: CanvasRenderingContext2D,
        old: HTMLCanvasElement,
        meta: LayerMeta,
        oldW: number,
        oldH: number,
      ) => void,
    ) => {
      saveDocumentUndo()
      const { w: oldW, h: oldH } = canvasSizeRef.current
      const map = layerCanvasesRef.current
      const next: Array<[string, LayerCanvas]> = []
      for (const meta of layersRef.current) {
        const lc = map.get(meta.id)
        if (!lc) continue
        const c = document.createElement('canvas')
        c.width = nw
        c.height = nh
        const cx = c.getContext('2d')!
        cx.imageSmoothingEnabled = true
        cx.imageSmoothingQuality = 'high'
        draw(cx, lc.canvas, meta, oldW, oldH)
        next.push([meta.id, { canvas: c, ctx: cx }])
      }
      map.clear()
      for (const [id, lc] of next) map.set(id, lc)
      setLayers((prev) => prev.map((l) => ({ ...l, offsetX: 0, offsetY: 0, scale: 1 })))
      setCanvasW(nw)
      setCanvasH(nh)
      panOffsetRef.current = { x: 0, y: 0 }
      setPanOffset({ x: 0, y: 0 })
      setCropRect(null)
      forceTick()
    }, [forceTick, saveDocumentUndo])

  // (правка 1345) Размер холста: все слои перерисовываются в новый размер
  // (resample), как Image Size в фотошопе. (правка 1349) Перед ресайзом
  // снапшотит документ — Ctrl+Z откатывает и размер вместе со слоями.
  const resizeCanvas = useCallback((w: number, h: number) => {
    const nw = Math.max(16, Math.min(8192, Math.round(w) || canvasW))
    const nh = Math.max(16, Math.min(8192, Math.round(h) || canvasH))
    if (nw === canvasW && nh === canvasH) {
      setSizeDialogOpen(false)
      return
    }
    rebuildAllLayers(nw, nh, (cx, old, meta, oldW, oldH) => {
      cx.scale(nw / oldW, nh / oldH)
      drawLayerAtDocument(cx, old, meta, oldW, oldH)
    })
    setSizeDialogOpen(false)
    toast.success(tt('Размер холста: {{p1}} × {{p2}}', { p1: nw, p2: nh }))
  }, [canvasW, canvasH, rebuildAllLayers, tt])

  const rotateCanvas = useCallback(() => {
    const { w, h } = canvasSizeRef.current
    // По часовой: новый холст h×w (translate до rotate — порядок важён).
    rebuildAllLayers(h, w, (cx, old, meta, oldW, oldH) => {
      cx.translate(h, 0)
      cx.rotate(Math.PI / 2)
      drawLayerAtDocument(cx, old, meta, oldW, oldH)
    })
    toast.success(tt('Холст повёрнут на 90°'))
  }, [rebuildAllLayers, tt])

  const mirrorCanvas = useCallback(() => {
    const { w, h } = canvasSizeRef.current
    rebuildAllLayers(w, h, (cx, old, meta, oldW, oldH) => {
      cx.translate(w, 0)
      cx.scale(-1, 1)
      drawLayerAtDocument(cx, old, meta, oldW, oldH)
    })
    toast.success(tt('Отражение применено'))
  }, [rebuildAllLayers, tt])

  // Кроп: выделенная область режет холст и все слои — пиксели 1:1, без
  // ресемпла (как Image > Crop в фотошопе).
  const applyCrop = useCallback(() => {
    if (!cropRect) return
    const x = Math.round(cropRect.x)
    const y = Math.round(cropRect.y)
    const w = Math.max(1, Math.round(cropRect.w))
    const h = Math.max(1, Math.round(cropRect.h))
    // (правка 1388) Кроп режет видимый документ: сначала запекаем трансформ
    // каждого слоя, затем сдвигаем на -x/-y. Прямой drawImage(raw, -x, -y)
    // резал не то место, если слой был перемещён или масштабирован.
    rebuildAllLayers(w, h, (cx, old, meta, oldW, oldH) => {
      cx.translate(-x, -y)
      drawLayerAtDocument(cx, old, meta, oldW, oldH)
    })
    setTool('move')
    toast.success(tt('Кроп применён'))
  }, [cropRect, rebuildAllLayers, tt])

  // Коррекция: CSS-фильтр ложится в пиксели АКТИВНОГО слоя (undo — до).
  const adjFilter = useMemo(() => adjustmentFilterString(adj), [adj])

  const applyAdjustments = useCallback(() => {
    const lc = activeLayerId ? layerCanvasesRef.current.get(activeLayerId) : undefined
    if (!lc) return
    if (isAdjustmentNeutral(adj)) {
      setAdjOpen(false)
      return
    }
    saveUndo()
    const tmp = document.createElement('canvas')
    tmp.width = canvasW
    tmp.height = canvasH
    tmp.getContext('2d')!.drawImage(lc.canvas, 0, 0)
    const ctx = lc.ctx
    ctx.clearRect(0, 0, canvasW, canvasH)
    ctx.filter = adjFilter
    ctx.drawImage(tmp, 0, 0)
    ctx.filter = 'none'
    doComposite()
    forceTick()
    setAdjOpen(false)
    toast.success(tt('Коррекция применена'))
  }, [activeLayerId, adj, adjFilter, canvasW, canvasH, saveUndo, doComposite, forceTick, tt])

  // Живое превью коррекции: композит с фильтром, пока диалог открыт.
  useEffect(() => {
    if (!adjOpen) return
    const pv = adjPreviewRef.current
    if (!pv || canvasW < 1 || canvasH < 1) return
    const pw = 320
    const ph = Math.max(1, Math.round((pw * canvasH) / canvasW))
    if (pv.width !== pw || pv.height !== ph) {
      pv.width = pw
      pv.height = ph
    }
    const pctx = pv.getContext('2d')!
    // (правка 1393) Только активный слой получает CSS-фильтр — как и при
    // «Применить»; раньше превью фильтровало весь композит.
    renderPreviewLayers(pctx, layers, layerCanvasesRef.current, canvasW, canvasH, pw, ph, {
      activeLayerId,
      activeFilter: isAdjustmentNeutral(adj) ? 'none' : adjFilter,
    })
  }, [adjOpen, adj, adjFilter, canvasW, canvasH, tick, layers, activeLayerId])

  // (правка 1349) Резкость (unsharp) с СИЛОЙ из ползунка диалога: активный
  // слой, undo — до. 100 % = amount 1.0; 60 % — прежняя фиксированная сила.
  const sharpenActive = useCallback(() => {
    const lc = activeLayerId ? layerCanvasesRef.current.get(activeLayerId) : undefined
    if (!lc) return
    saveUndo()
    const img = lc.ctx.getImageData(0, 0, canvasW, canvasH)
    const out = unsharpPixels(img.data, canvasW, canvasH, sharpAmount / 100, SHARPEN_RADIUS)
    // Копия в новый ArrayBuffer: ImageData в типах требует
    // Uint8ClampedArray<ArrayBuffer>, а не ArrayBufferLike.
    lc.ctx.putImageData(new ImageData(new Uint8ClampedArray(out), canvasW, canvasH), 0, 0)
    doComposite()
    forceTick()
    setSharpOpen(false)
    toast.success(tt('Резкость применена'))
  }, [activeLayerId, canvasW, canvasH, sharpAmount, saveUndo, doComposite, forceTick, tt])

  // Живое превью резкости: композит уменьшается до 320 px, unsharp считается
  // по маленькому снимку — ползунок силы остаётся отзывчивым (тот же паттерн,
  // что у превью «Коррекции»).
  useEffect(() => {
    if (!sharpOpen) return
    const pv = sharpPreviewRef.current
    if (!pv || canvasW < 1 || canvasH < 1) return
    const pw = 320
    const ph = Math.max(1, Math.round((pw * canvasH) / canvasW))
    if (pv.width !== pw || pv.height !== ph) {
      pv.width = pw
      pv.height = ph
    }
    const pctx = pv.getContext('2d')!
    const activeMeta = layers.find((l) => l.id === activeLayerId)
    const activeLc = activeLayerId ? layerCanvasesRef.current.get(activeLayerId) : undefined
    let activePixels: HTMLCanvasElement | null = null
    if (activeMeta && activeLc) {
      // (правка 1393) unsharp только над активным слоем (в масштабе превью),
      // затем обычный композит — превью совпадает с «Применить».
      const tmp = document.createElement('canvas')
      tmp.width = pw
      tmp.height = ph
      const tctx = tmp.getContext('2d')!
      const sx = pw / canvasW
      const sy = ph / canvasH
      tctx.imageSmoothingEnabled = true
      tctx.imageSmoothingQuality = 'medium'
      tctx.drawImage(
        activeLc.canvas,
        activeMeta.offsetX * sx,
        activeMeta.offsetY * sy,
        canvasW * activeMeta.scale * sx,
        canvasH * activeMeta.scale * sy,
      )
      const img = tctx.getImageData(0, 0, pw, ph)
      const out = unsharpPixels(img.data, pw, ph, sharpAmount / 100, SHARPEN_RADIUS)
      tctx.putImageData(new ImageData(new Uint8ClampedArray(out), pw, ph), 0, 0)
      activePixels = tmp
    }
    renderPreviewLayers(pctx, layers, layerCanvasesRef.current, canvasW, canvasH, pw, ph, {
      activeLayerId,
      activePixels,
    })
  }, [sharpOpen, sharpAmount, canvasW, canvasH, tick, layers, activeLayerId])

  const addLayer = useCallback(() => {
    // (правка 1391) Добавление слоя откатывается снимком документа (нужны и
    // пиксели, и состав стека), в отличие от свойств слоя — там хватает meta.
    saveDocumentUndo()
    const meta = createLayer(layerCanvasesRef, canvasW, canvasH, `${tt('Слой')} ${layersRef.current.length + 1}`)
    setLayers((prev) => [...prev, meta])
    setActiveLayerId(meta.id)
    activeLayerIdRef.current = meta.id
  }, [canvasW, canvasH, saveDocumentUndo, tt])

  const deleteLayer = useCallback((id: string) => {
    const prev = layersRef.current
    if (prev.length <= 1) {
      toast.warning(tt('Нельзя удалить единственный слой'))
      return
    }
    if (!prev.some((l) => l.id === id)) return
    saveDocumentUndo()
    const next = prev.filter((l) => l.id !== id)
    layerCanvasesRef.current.delete(id)
    setLayers(next)
    if (activeLayerIdRef.current === id) {
      const nextActive = next[next.length - 1].id
      setActiveLayerId(nextActive)
      activeLayerIdRef.current = nextActive
    }
  }, [saveDocumentUndo, tt])

  const duplicateLayer = useCallback((id: string) => {
    const prev = layersRef.current
    const idx = prev.findIndex((l) => l.id === id)
    if (idx < 0) return
    const src = prev[idx]
    saveDocumentUndo()
    const copy = createLayer(layerCanvasesRef, canvasW, canvasH, `${src.name} ${tt('копия')}`)
    const srcCanvas = layerCanvasesRef.current.get(id)
    const copyCanvas = layerCanvasesRef.current.get(copy.id)
    if (srcCanvas && copyCanvas) copyCanvas.ctx.drawImage(srcCanvas.canvas, 0, 0)
    const copyMeta: LayerMeta = {
      ...copy,
      opacity: src.opacity,
      blendMode: src.blendMode,
      visible: src.visible,
      offsetX: src.offsetX,
      offsetY: src.offsetY,
      scale: src.scale,
    }
    const next = [...prev]
    next.splice(idx + 1, 0, copyMeta)
    setLayers(next)
    setActiveLayerId(copyMeta.id)
    activeLayerIdRef.current = copyMeta.id
  }, [canvasW, canvasH, saveDocumentUndo, tt])

  const moveLayer = useCallback((id: string, dir: 'up' | 'down') => {
    const prev = layersRef.current
    const idx = prev.findIndex((l) => l.id === id)
    if (idx < 0) return
    const target = dir === 'up' ? idx + 1 : idx - 1
    if (target < 0 || target >= prev.length) return
    pushMetaUndo()
    const next = [...prev]
    const tmp = next[idx]
    next[idx] = next[target]
    next[target] = tmp
    setLayers(next)
  }, [pushMetaUndo])

  const updateLayer = useCallback((id: string, updates: Partial<LayerMeta>) => {
    setLayers((prev) => prev.map((l) => (l.id === id ? { ...l, ...updates } : l)))
  }, [])

  /** (правка 1391) Изменение свойств/трансформа слоя с откатом. Непрерывный
   *  ползунок передаёт coalesceKey, чтобы один жест дал один шаг undo. */
  const updateLayerWithHistory = useCallback((
    id: string,
    updates: Partial<LayerMeta>,
    coalesceKey?: string,
  ) => {
    const cur = layersRef.current.find((l) => l.id === id)
    if (!cur) return
    if (Object.entries(updates).every(([k, v]) => (cur as unknown as Record<string, unknown>)[k] === v)) return
    pushMetaUndo(coalesceKey)
    updateLayer(id, updates)
  }, [pushMetaUndo, updateLayer])

  const clearLayer = useCallback(() => {
    const ctx = getActiveCtx()
    if (!ctx) return
    saveUndo()
    ctx.clearRect(0, 0, canvasW, canvasH)
    doComposite()
    forceTick()
  }, [getActiveCtx, canvasW, canvasH, doComposite, saveUndo])

  // ─── Импорт / Экспорт / В галерею ────────────────────────────────────────

  // (правка 1336) один путь для обоих источников: файл с диска и картинка из
  // галереи — любое изображение становится новым слоем, вписанным по центру.
  const addImageAsLayer = useCallback((src: string, name: string) => {
    const img = new Image()
    img.onload = () => {
      // (правка 1389) картинка могла декодироваться уже после ухода со
      // вкладки — не трогаем refs/state исчезнувшего редактора.
      if (!aliveRef.current) return
      const imgW = img.naturalWidth || img.width
      const imgH = img.naturalHeight || img.height
      if (!imgW || !imgH) {
        toast.error(tt('Не удалось загрузить изображение'))
        return
      }
      // (правка 1389) Первая картинка в пустом холсте задаёт размер документа:
      // обычная — пиксель-в-пиксель, гигантская/крошечная — в пределах 16–8192.
      const empty = isCanvasEmpty()
      const { w: oldW, h: oldH } = canvasSizeRef.current
      const target = empty ? canvasSizeForImage(imgW, imgH) : null
      const targetW = target?.w ?? oldW
      const targetH = target?.h ?? oldH
      // (правка 1391) Импорт как обычная операция со слоем — откатывается.
      saveDocumentUndo()
      // (правка 1389) незавершённое выделение кропа относилось к старому
      // размеру холста — после подстройки под картинку его надо снять.
      if (empty) setCropRect(null)
      if (empty && (targetW !== oldW || targetH !== oldH)) {
        const map = layerCanvasesRef.current
        for (const [id, lc] of map) {
          const c = document.createElement('canvas')
          c.width = targetW
          c.height = targetH
          const cx = c.getContext('2d')!
          cx.imageSmoothingEnabled = true
          cx.imageSmoothingQuality = 'high'
          cx.drawImage(lc.canvas, 0, 0, targetW, targetH)
          map.set(id, { canvas: c, ctx: cx })
        }
        setCanvasW(targetW)
        setCanvasH(targetH)
        canvasSizeRef.current = { w: targetW, h: targetH }
      }
      const meta = createLayer(layerCanvasesRef, targetW, targetH, name)
      const lc = layerCanvasesRef.current.get(meta.id)!
      // В пустом холсте картинка должна заполнить новый документ (включая
      // апскейл крошечной), в остальных случаях — прежнее «вписать, не увеличивая».
      const scale = Math.min(targetW / imgW, targetH / imgH, empty ? Number.POSITIVE_INFINITY : 1)
      const dw = imgW * scale
      const dh = imgH * scale
      lc.ctx.imageSmoothingEnabled = true
      lc.ctx.imageSmoothingQuality = 'high'
      lc.ctx.drawImage(img, (targetW - dw) / 2, (targetH - dh) / 2, dw, dh)
      // (правка 1389) Два img.onload могут прийти до перерисовки: обновляем
      // layersRef сразу, иначе второй импорт сделает снимок документа без
      // только что добавленного слоя.
      const nextLayers = [...layersRef.current, meta]
      layersRef.current = nextLayers
      setLayers(nextLayers)
      setActiveLayerId(meta.id)
      activeLayerIdRef.current = meta.id
      if (empty && (targetW !== oldW || targetH !== oldH)) {
        toast.success(tt('Холст подстроен под картинку: {{p1}} × {{p2}}', { p1: targetW, p2: targetH }))
      } else {
        toast.success(`${tt('Импортировано')}: ${name}`)
      }
    }
    img.onerror = () => {
      if (aliveRef.current) toast.error(tt('Не удалось загрузить изображение'))
    }
    img.src = src
  }, [isCanvasEmpty, saveDocumentUndo, tt])

  const handleImport = useCallback((file: File) => {
    const reader = new FileReader()
    reader.onload = () => addImageAsLayer(reader.result as string, file.name.replace(/\.[^.]+$/, ''))
    reader.onerror = () => toast.error(tt('Не удалось загрузить изображение'))
    reader.readAsDataURL(file)
  }, [addImageAsLayer, tt])

  // (правка 1336) «Из галереи»: картинки из output ComfyUI — тот же листинг,
  // что у вкладки «Галерея» (/api/comfy/files?type=image).
  const loadGallery = useCallback(async () => {
    setGalleryLoading(true)
    try {
      // (правка 1395) include_hot: только что сохранённая редактором картинка
      // видна сразу, не дожидаясь 4-секундного «остывания» листинга.
      const res = await fetch(`/api/comfy/files?type=image&include_hot=1&_t=${Date.now()}`, { cache: 'no-store' })
      if (!res.ok) throw new Error(String(res.status))
      const data = await res.json()
      const items: GalleryItem[] = Array.isArray(data.files)
        ? data.files
            .map((f: { url?: string; filename?: string }) => ({ url: f.url ?? '', filename: f.filename ?? '' }))
            .filter((i: GalleryItem) => i.url)
        : []
      setGalleryItems(items)
    } catch {
      setGalleryItems([])
    } finally {
      setGalleryLoading(false)
    }
  }, [])

  const openGalleryPicker = useCallback(() => {
    setGalleryPickerOpen(true)
    void loadGallery()
  }, [loadGallery])

  // (правка 1345) Экспортный холст в выбранном разрешении: композит в
  // нативном размере, затем upscale в экспортный (сглаживание high).
  const buildExportCanvas = useCallback((scale: number) => {
    const ew = Math.max(1, Math.round(canvasW * scale))
    const eh = Math.max(1, Math.round(canvasH * scale))
    const native = document.createElement('canvas')
    native.width = canvasW
    native.height = canvasH
    compositeLayers(native.getContext('2d')!, layers, layerCanvasesRef.current, canvasW, canvasH)
    const out = document.createElement('canvas')
    out.width = ew
    out.height = eh
    const octx = out.getContext('2d')!
    octx.imageSmoothingEnabled = true
    octx.imageSmoothingQuality = 'high'
    octx.drawImage(native, 0, 0, ew, eh)
    return { canvas: out, w: ew, h: eh }
  }, [canvasW, canvasH, layers])

  const handleExport = useCallback(() => {
    try {
      const { canvas: exportCanvas, w, h } = buildExportCanvas(exportScale)
      exportCanvas.toBlob((blob) => {
        // (правка 1393) RangeError/нехватка памяти на гигантском ×4-холсте
        // или null от toBlob не должны молча оставлять пользователя без файла.
        if (!blob) {
          toast.error(tt('Не удалось экспортировать PNG'))
          return
        }
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = exportScale > 1 ? `image-${w}x${h}.png` : `image-${Date.now()}.png`
        document.body.appendChild(a)
        a.click()
        document.body.removeChild(a)
        setTimeout(() => URL.revokeObjectURL(url), 1000)
        toast.success(tt('Экспортировано в PNG'))
      })
    } catch {
      toast.error(tt('Не удалось экспортировать PNG'))
    }
  }, [buildExportCanvas, exportScale, tt])

  // «В галерею»: PNG-композит всех видимых слоёв → POST в output ComfyUI,
  // затем — сигнал обновления галерей студии (правление 134, bump()).
  const handleSaveToGallery = useCallback(async () => {
    if (saving) return
    setSaving(true)
    try {
      // (правка 1392) Долгое кодирование PNG — внутри try и под saving, иначе
      // двойной клик успевал отправить два запроса до блокировки кнопки.
      const { canvas: exportCanvas } = buildExportCanvas(exportScale)
      const dataUrl = exportCanvas.toDataURL('image/png')
      const res = await fetch('/api/comfy/save-to-gallery', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dataUrl, filename: `editor_${Date.now()}.png` }),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        throw new Error(data.error || `HTTP ${res.status}`)
      }
      const data = await res.json()
      useGalleryRefresh.getState().bump()
      setTimeout(() => useGalleryRefresh.getState().bump(), 3000) // как у job-сторов: вторая перезарядка по дороге
      toast.success(`${tt('Сохранено в галерею')}: ${data.filename}`)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      toast.error(`${tt('Не удалось сохранить в галерею')}: ${msg}`)
    } finally {
      setSaving(false)
    }
  }, [buildExportCanvas, exportScale, saving, tt])

  // ─── Вьюпорт: «уместить», зум к курсору, пан (правка 1349) ───────────────
  // Холст живёт трансформом translate(pan) scale(zoom) (начало 0,0), поэтому
  // привязка зума — точная арифметика (zoomAroundPoint), а не докрутка
  // скролла после рендера: скролл и flex-центрирование и теряли привязку
  // (контент меньше окна → scrollLeft прижат к нулю; края → кламп).

  // Один путь на все источники зума: колесо — точка под курсором, кнопки —
  // центр вьюпорта. Рефы пан/зум пишутся синхронно: быстрые события колеса
  // не читают устаревшее значение.
  const applyZoomAt = useCallback((nextZoomRaw: number, point?: { x: number; y: number }) => {
    const vp = viewportRef.current
    const cur = zoomRef.current
    const next = Math.max(EDITOR_VIEW_ZOOM_MIN, Math.min(EDITOR_VIEW_ZOOM_MAX, nextZoomRaw))
    if (next === cur) return
    const rect = vp?.getBoundingClientRect()
    const anchor = point ?? (rect ? { x: rect.width / 2, y: rect.height / 2 } : { x: 0, y: 0 })
    const res = zoomAroundPoint(panOffsetRef.current, cur, next, anchor)
    zoomRef.current = next
    panOffsetRef.current = res.pan
    setZoom(next)
    setPanOffset(res.pan)
  }, [])

  const fitToView = useCallback(() => {
    const vp = viewportRef.current
    const { w, h } = canvasSizeRef.current
    if (!vp || w <= 0 || h <= 0) return
    const rect = vp.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return // вьюпорт ещё не показан
    const z = Math.max(
      EDITOR_VIEW_ZOOM_MIN,
      Math.min(EDITOR_VIEW_ZOOM_MAX, Math.min(rect.width / w, rect.height / h)),
    )
    const pan = { x: (rect.width - w * z) / 2, y: (rect.height - h * z) / 2 }
    zoomRef.current = z
    panOffsetRef.current = pan
    setZoom(z)
    setPanOffset(pan)
  }, [])

  useEffect(() => {
    const container = viewportRef.current
    if (!container) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const rect = container.getBoundingClientRect()
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12
      applyZoomAt(zoomRef.current * factor, { x: e.clientX - rect.left, y: e.clientY - rect.top })
    }
    container.addEventListener('wheel', onWheel, { passive: false })
    return () => container.removeEventListener('wheel', onWheel)
  }, [applyZoomAt])

  // (правка 1349) Размер документа сменился (загрузка, ресайз, кроп, поворот)
  // → «уместить»: трансформ-вьюпорт не скроллится, без авто-fit большой холст
  // уехал бы за видимую область. Раньше это делали flex-центрирование + скролл.
  // (правка 1396) При ПОВТОРНОМ входе редактор не делает fit: если для этого
  // размера холста сохранён вид (zoom/pan), он восстанавливается как есть.
  // Fit остаётся для первого входа и для явного изменения размера документа.
  useEffect(() => {
    if (!mounted) return
    const dims = { w: canvasW, h: canvasH }
    const prev = lastViewSizeRef.current
    if (!prev) {
      const saved = viewForCanvas(savedViewRef.current, dims.w, dims.h)
      if (saved) {
        zoomRef.current = saved.zoom
        panOffsetRef.current = { x: saved.panX, y: saved.panY }
        setZoom(saved.zoom)
        setPanOffset({ x: saved.panX, y: saved.panY })
      } else {
        fitToView()
      }
      lastViewSizeRef.current = dims
      viewReadyRef.current = true
      // Сразу закрепляем вид в памяти/localStorage: переключение подвкладки
      // может случиться до срабатывания debounce-эффекта ниже.
      persistViewNow()
      return
    }
    if (prev.w === dims.w && prev.h === dims.h) return
    lastViewSizeRef.current = dims
    fitToView()
    persistViewNow()
  }, [canvasW, canvasH, mounted, fitToView, persistViewNow])

  // (правка 1396) Любой zoom колесом/кнопками и пан меняют zoom/pan — пишем
  // вид через короткий debounce; при размонтировании cleanup сохранит сразу.
  useEffect(() => {
    if (!viewReadyRef.current) return
    const id = setTimeout(persistViewNow, 250)
    return () => clearTimeout(id)
  }, [zoom, panOffset, persistViewNow])

  // ─── Рисование ───────────────────────────────────────────────────────────

  const getCanvasCoords = useCallback((e: React.PointerEvent): { x: number; y: number } => {
    const canvas = mainCanvasRef.current!
    const rect = canvas.getBoundingClientRect()
    return {
      x: ((e.clientX - rect.left) / rect.width) * canvasW,
      y: ((e.clientY - rect.top) / rect.height) * canvasH,
    }
  }, [canvasW, canvasH])

  // Рамка трансформации и угловые ручки на оверлей-canvas.
  const drawTransformOverlay = useCallback(() => {
    const overlay = overlayCanvasRef.current
    if (!overlay) return
    const octx = overlay.getContext('2d')!
    octx.clearRect(0, 0, canvasW, canvasH)
    // (правка 1349) Рамка канваса — ВСЕГДА видна (любой инструмент, любой
    // зум): под трансформом холста lineWidth 1/zoom даёт постоянный 1 экраный
    // пиксель. var() в canvas-2D не работает — rgba-константа легальна.
    octx.strokeStyle = 'rgba(148,163,184,0.85)'
    octx.lineWidth = 1 / zoom
    octx.setLineDash([])
    octx.strokeRect(0, 0, canvasW, canvasH)
    // (правка 1346) Кроп: закреплённое выделение (во время протяжки рисуется
    // императивно тем же paintCropOverlay).
    if (tool === 'crop') {
      paintCropOverlay(octx, canvasW, canvasH, zoom, cropRect)
      return
    }
    if (tool !== 'move' || !activeLayerMeta) return
    const b = getLayerBounds(activeLayerMeta, canvasW, canvasH)
    // (правка 1335) цвет рамок — цвет режима «Изображения» из кодировки
    // MODE_COLOR; в canvas-2D var() не работает, hex-константа легальна.
    octx.strokeStyle = MODE_COLOR.photo
    octx.lineWidth = 1 / zoom
    octx.setLineDash([6 / zoom, 4 / zoom])
    octx.strokeRect(b.left, b.top, b.width, b.height)
    octx.setLineDash([])
    const hs = 10 / zoom
    const corners = [
      { x: b.left, y: b.top },
      { x: b.right, y: b.top },
      { x: b.left, y: b.bottom },
      { x: b.right, y: b.bottom },
    ]
    for (const c of corners) {
      octx.fillStyle = '#ffffff'
      octx.strokeStyle = MODE_COLOR.photo
      octx.lineWidth = 1 / zoom
      octx.fillRect(c.x - hs / 2, c.y - hs / 2, hs, hs)
      octx.strokeRect(c.x - hs / 2, c.y - hs / 2, hs, hs)
    }
  }, [tool, activeLayerMeta, canvasW, canvasH, zoom, cropRect])

  useEffect(() => {
    drawTransformOverlay()
  }, [drawTransformOverlay, tick])

  // (правка 1346) При смене инструмента выделение кропа снимается — иначе
  // кнопка «Применить кроп» висела бы над чужим режимом.
  useEffect(() => {
    setCropRect(null)
  }, [tool])

  const onPointerDown = useCallback((e: React.PointerEvent) => {
    if (e.button === 1) {
      e.preventDefault() // средняя кнопка — пан вьюпорта, не рисование
      return
    }
    const ctx = getActiveCtx()
    if (!ctx) return
    const activeMeta = layers.find((l) => l.id === activeLayerId)
    if (!activeMeta) return
    e.preventDefault()
    const mainPt = getCanvasCoords(e)

    // Пипетка читает цвет из КАПИТАЛЬНОГО холста (композит).
    if (tool === 'eyedropper') {
      const main = mainCanvasRef.current!
      const px = main.getContext('2d')!.getImageData(Math.floor(mainPt.x), Math.floor(mainPt.y), 1, 1).data
      const hex = '#' + [px[0], px[1], px[2]].map((v) => v.toString(16).padStart(2, '0')).join('')
      setBrushColor(hex)
      toast.info(`${tt('Цвет')}: ${hex}`)
      return
    }

    // (правка 1346) Кроп: старт выделения — координаты КАПИТАЛЬНЫЕ, кламп
    // по холсту (тянуть можно за пределы — точка прижмётся к краю).
    if (tool === 'crop') {
      cropDragRef.current = {
        x: Math.min(canvasW, Math.max(0, mainPt.x)),
        y: Math.min(canvasH, Math.max(0, mainPt.y)),
      }
      try {
        ;(e.target as HTMLElement).setPointerCapture(e.pointerId)
      } catch { /* ignore */ }
      return
    }

    const pt = mainToLayerCoords(mainPt.x, mainPt.y, activeMeta)

    if (tool === 'fill') {
      if (!activeMeta.visible) {
        toast.warning(tt('Активный слой скрыт — сделайте его видимым'))
        return
      }
      saveUndo()
      const imageData = ctx.getImageData(0, 0, canvasW, canvasH)
      floodFill(imageData, pt.x, pt.y, brushColor)
      ctx.putImageData(imageData, 0, 0)
      doComposite()
      forceTick()
      return
    }

    if (tool === 'text') {
      // (правка 1393) Текст на скрытом слое выглядел бы исчезнувшим: предупреждаем,
      // как для кисти/заливки.
      if (!activeMeta.visible) {
        toast.warning(tt('Активный слой скрыт — сделайте его видимым'))
        return
      }
      // Координаты храним КАПИТАЛЬНЫЕ — оверлей ввода позиционируется на экране.
      setTextOverlay({ x: mainPt.x, y: mainPt.y, value: '' })
      return
    }

    // (правка 1336) capture не критична: без неё рисование всё равно работает,
    // а чужой pointerId не должен убивать штрих.
    try {
      ;(e.target as HTMLElement).setPointerCapture(e.pointerId)
    } catch { /* ignore */ }

    if (tool === 'move') {
      // (правка 1391) Один meta-снимок на всё перетаскивание; сам снимок
      // сделаем при первом реальном движении, чтобы простой клик не съел undo.
      transformHistorySavedRef.current = false
      const handleSize = 12 / zoom
      const hit = hitTestLayer(mainPt.x, mainPt.y, activeMeta, canvasW, canvasH, handleSize)
      if (hit === null || hit === 'body') {
        transformRef.current = {
          mode: 'move',
          startMainX: mainPt.x, startMainY: mainPt.y,
          startOffsetX: activeMeta.offsetX, startOffsetY: activeMeta.offsetY,
          startScale: activeMeta.scale,
          anchorX: 0, anchorY: 0,
        }
      } else {
        // Угол — якорь: противоположный угол стоит на месте.
        const b = getLayerBounds(activeMeta, canvasW, canvasH)
        const anchorX = hit === 'tl' || hit === 'bl' ? b.right : b.left
        const anchorY = hit === 'tl' || hit === 'tr' ? b.bottom : b.top
        transformRef.current = {
          mode: hit,
          startMainX: mainPt.x, startMainY: mainPt.y,
          startOffsetX: activeMeta.offsetX, startOffsetY: activeMeta.offsetY,
          startScale: activeMeta.scale,
          anchorX, anchorY,
        }
      }
      return
    }

    if (!activeMeta.visible) {
      toast.warning(tt('Активный слой скрыт — сделайте его видимым'))
      return
    }
    saveUndo()
    drawingRef.current = true
    lastPointRef.current = pt
    shapeStartRef.current = pt

    if (tool === 'brush' || tool === 'eraser') {
      const isEraser = tool === 'eraser'
      ctx.strokeStyle = isEraser ? '#000000' : brushColor
      ctx.fillStyle = isEraser ? '#000000' : brushColor
      ctx.lineWidth = brushSize
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'
      ctx.globalAlpha = brushOpacity / 100
      ctx.globalCompositeOperation = isEraser ? 'destination-out' : 'source-over'
      ctx.beginPath()
      ctx.arc(pt.x, pt.y, brushSize / 2, 0, Math.PI * 2)
      ctx.fill()
      ctx.globalAlpha = 1
      ctx.globalCompositeOperation = 'source-over'
      doComposite()
    }
  }, [getActiveCtx, layers, activeLayerId, tool, brushColor, brushSize, brushOpacity, canvasW, canvasH, zoom, getCanvasCoords, saveUndo, doComposite, tt])

  const onPointerMove = useCallback((e: React.PointerEvent) => {
    const ctx = getActiveCtx()
    if (!ctx) return
    const activeMeta = layers.find((l) => l.id === activeLayerId)
    if (!activeMeta) return
    const mainPt = getCanvasCoords(e)

    if (tool === 'move' && transformRef.current) {
      const t = transformRef.current
      // (правка 1391) Первое движение сохраняет исходный meta-снимок; дальше
      // вся протяжка — один шаг undo.
      if (!transformHistorySavedRef.current) {
        saveMetaUndo()
        transformHistorySavedRef.current = true
      }
      if (t.mode === 'move') {
        updateLayer(activeMeta.id, {
          offsetX: t.startOffsetX + (mainPt.x - t.startMainX),
          offsetY: t.startOffsetY + (mainPt.y - t.startMainY),
        })
      } else {
        // Масштаб от угла: якорь (противоположный угол) неподвижен,
        // пропорции держит большая ось.
        const dx = Math.abs(mainPt.x - t.anchorX)
        const dy = Math.abs(mainPt.y - t.anchorY)
        const startW = canvasW * t.startScale
        const startH = canvasH * t.startScale
        const ratio = Math.max(dx / startW, dy / startH)
        // (правка 1393) 500 % — тот же потолок, что у ползунка и normalizeLayer;
        // раньше ручки давали 20×, а после перезапуска слой молча сжимался до 5×.
        const newScale = Math.max(0.05, Math.min(5, t.startScale * ratio))
        const newW = canvasW * newScale
        const newH = canvasH * newScale
        let newOffsetX = t.startOffsetX
        let newOffsetY = t.startOffsetY
        if (t.mode === 'tl') { newOffsetX = t.anchorX - newW; newOffsetY = t.anchorY - newH }
        else if (t.mode === 'tr') { newOffsetX = t.anchorX; newOffsetY = t.anchorY - newH }
        else if (t.mode === 'bl') { newOffsetX = t.anchorX - newW; newOffsetY = t.anchorY }
        else if (t.mode === 'br') { newOffsetX = t.anchorX; newOffsetY = t.anchorY }
        updateLayer(activeMeta.id, { scale: newScale, offsetX: newOffsetX, offsetY: newOffsetY })
      }
      return
    }

    // Курсор при наведении на рамки/тело (без протяжки).
    if (tool === 'move' && !transformRef.current) {
      const handleSize = 12 / zoom
      const hit = hitTestLayer(mainPt.x, mainPt.y, activeMeta, canvasW, canvasH, handleSize)
      let newCursor = 'default'
      if (hit === 'tl' || hit === 'br') newCursor = 'nwse-resize'
      else if (hit === 'tr' || hit === 'bl') newCursor = 'nesw-resize'
      else if (hit === 'body') newCursor = 'move'
      setCursor((prev) => (prev === newCursor ? prev : newCursor))
    }

    // (правка 1346) Кроп: превью протяжки на оверлей-канвасе.
    if (tool === 'crop' && cropDragRef.current) {
      const start = cropDragRef.current
      const endX = Math.min(canvasW, Math.max(0, mainPt.x))
      const endY = Math.min(canvasH, Math.max(0, mainPt.y))
      paintCropOverlay(
        overlayCanvasRef.current!.getContext('2d')!,
        canvasW,
        canvasH,
        zoom,
        {
          x: Math.min(start.x, endX),
          y: Math.min(start.y, endY),
          w: Math.abs(endX - start.x),
          h: Math.abs(endY - start.y),
        },
      )
      return
    }

    if (!drawingRef.current) return
    const pt = mainToLayerCoords(mainPt.x, mainPt.y, activeMeta)

    if (tool === 'brush' || tool === 'eraser') {
      const isEraser = tool === 'eraser'
      const last = lastPointRef.current!
      ctx.strokeStyle = isEraser ? '#000000' : brushColor
      ctx.lineWidth = brushSize
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'
      ctx.globalAlpha = brushOpacity / 100
      ctx.globalCompositeOperation = isEraser ? 'destination-out' : 'source-over'
      ctx.beginPath()
      ctx.moveTo(last.x, last.y)
      ctx.lineTo(pt.x, pt.y)
      ctx.stroke()
      ctx.globalAlpha = 1
      ctx.globalCompositeOperation = 'source-over'
      lastPointRef.current = pt
      doComposite()
      return
    }

    // Фигуры — предпросмотр на оверлей-canvas.
    if (tool === 'rect' || tool === 'ellipse' || tool === 'line') {
      const overlay = overlayCanvasRef.current!
      const octx = overlay.getContext('2d')!
      octx.clearRect(0, 0, canvasW, canvasH)
      const start = shapeStartRef.current!
      // (правка 1393) Фигура рисуется в координатах слоя, а оверлей — в
      // координатах документа. Раньше при scale≠1/смещении превью прыгало
      // относительно курсора; теперь start/pt переводятся в main и режутся
      // границами слоя, как реальный commit.
      const layerScale = activeMeta.scale || 1
      const mainStart = {
        x: activeMeta.offsetX + start.x * layerScale,
        y: activeMeta.offsetY + start.y * layerScale,
      }
      const mainPtLayer = {
        x: activeMeta.offsetX + pt.x * layerScale,
        y: activeMeta.offsetY + pt.y * layerScale,
      }
      const bounds = getLayerBounds(activeMeta, canvasW, canvasH)
      octx.save()
      octx.beginPath()
      octx.rect(bounds.left, bounds.top, bounds.width, bounds.height)
      octx.clip()
      octx.strokeStyle = brushColor
      octx.fillStyle = brushColor
      octx.lineWidth = brushSize * layerScale
      octx.globalAlpha = brushOpacity / 100
      if (tool === 'rect') {
        if (shapeFill) octx.fillRect(mainStart.x, mainStart.y, mainPtLayer.x - mainStart.x, mainPtLayer.y - mainStart.y)
        else octx.strokeRect(mainStart.x, mainStart.y, mainPtLayer.x - mainStart.x, mainPtLayer.y - mainStart.y)
      } else if (tool === 'ellipse') {
        octx.beginPath()
        octx.ellipse(
          (mainStart.x + mainPtLayer.x) / 2,
          (mainStart.y + mainPtLayer.y) / 2,
          Math.abs(mainPtLayer.x - mainStart.x) / 2,
          Math.abs(mainPtLayer.y - mainStart.y) / 2,
          0, 0, Math.PI * 2,
        )
        if (shapeFill) octx.fill()
        else octx.stroke()
      } else if (tool === 'line') {
        octx.beginPath()
        octx.lineCap = 'round'
        octx.moveTo(mainStart.x, mainStart.y)
        octx.lineTo(mainPtLayer.x, mainPtLayer.y)
        octx.stroke()
      }
      octx.restore()
    }
  }, [getActiveCtx, layers, activeLayerId, tool, brushColor, brushSize, brushOpacity, canvasW, canvasH, zoom, getCanvasCoords, doComposite, updateLayer, shapeFill, saveMetaUndo])

  const onPointerUp = useCallback((e: React.PointerEvent) => {
    const ctx = getActiveCtx()
    if (!ctx) return
    if (tool === 'move') {
      transformRef.current = null
      return
    }
    // (правка 1346) Кроп: протяжка завершена — выделение закрепляется,
    // в тулбаре появляются «Применить кроп» и «Отмена».
    if (tool === 'crop') {
      const start = cropDragRef.current
      cropDragRef.current = null
      if (!start) return
      const endPt = getCanvasCoords(e)
      const endX = Math.min(canvasW, Math.max(0, endPt.x))
      const endY = Math.min(canvasH, Math.max(0, endPt.y))
      const rect = {
        x: Math.min(start.x, endX),
        y: Math.min(start.y, endY),
        w: Math.abs(endX - start.x),
        h: Math.abs(endY - start.y),
      }
      // Мелкое выделение (< 4 px) не считаем — оверлей чистится эффектом.
      setCropRect(rect.w >= 4 && rect.h >= 4 ? rect : null)
      return
    }
    if (!drawingRef.current) return
    drawingRef.current = false
    const mainPt = getCanvasCoords(e)
    const activeMeta = layers.find((l) => l.id === activeLayerId)
    if (!activeMeta) return
    const pt = mainToLayerCoords(mainPt.x, mainPt.y, activeMeta)

    // Фигура commit'ом ложится в пиксели активного слоя.
    if (tool === 'rect' || tool === 'ellipse' || tool === 'line') {
      const start = shapeStartRef.current!
      ctx.strokeStyle = brushColor
      ctx.fillStyle = brushColor
      ctx.lineWidth = brushSize
      ctx.globalAlpha = brushOpacity / 100
      if (tool === 'rect') {
        if (shapeFill) ctx.fillRect(start.x, start.y, pt.x - start.x, pt.y - start.y)
        else ctx.strokeRect(start.x, start.y, pt.x - start.x, pt.y - start.y)
      } else if (tool === 'ellipse') {
        ctx.beginPath()
        ctx.ellipse((start.x + pt.x) / 2, (start.y + pt.y) / 2, Math.abs(pt.x - start.x) / 2, Math.abs(pt.y - start.y) / 2, 0, 0, Math.PI * 2)
        if (shapeFill) ctx.fill()
        else ctx.stroke()
      } else if (tool === 'line') {
        ctx.beginPath()
        ctx.lineCap = 'round'
        ctx.moveTo(start.x, start.y)
        ctx.lineTo(pt.x, pt.y)
        ctx.stroke()
      }
      ctx.globalAlpha = 1
      overlayCanvasRef.current!.getContext('2d')!.clearRect(0, 0, canvasW, canvasH)
      doComposite()
    }
    lastPointRef.current = null
    shapeStartRef.current = null
    forceTick()
  }, [getActiveCtx, layers, activeLayerId, tool, brushColor, brushSize, brushOpacity, canvasW, canvasH, getCanvasCoords, doComposite, shapeFill])

  // ─── Пан средней кнопкой (на контейнере — можно тянуть и вокруг холста) ──
  // (правка 1345) одна ветка на всех зумах — трансформ холста: scroll-ветка
  // работала только пока контейнер НЕ переполнен (малый зум), а на близком
  // приближении flex-центрирование с overflow давало snap-значения scrollLeft,
  // и перемещение «вставало». Трансформ-ветка от переполнения не зависит.

  const onContainerPointerDown = useCallback((e: React.PointerEvent) => {
    if (e.button !== 1) return
    e.preventDefault()
    panningRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      startOffsetX: panOffsetRef.current.x,
      startOffsetY: panOffsetRef.current.y,
    }
    setIsPanning(true)
    try {
      ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
    } catch { /* ignore */ }
  }, [])

  const onContainerPointerMove = useCallback((e: React.PointerEvent) => {
    const p = panningRef.current
    if (!p) return
    // (правка 1345) Кнопку могли отпустить без pointerup (auxclick/смена
    // фокуса) — пан завершается, а не залипает.
    if (!(e.buttons & 4)) {
      panningRef.current = null
      setIsPanning(false)
      return
    }
    const dx = e.clientX - p.startX
    const dy = e.clientY - p.startY
    // (правка 1339) Знак «как grab»: содержимое СЛЕДУЕТ за курсором — тянешь
    // вправо, картинка едет вправо (раньше было наоборот).
    const limX = canvasSizeRef.current.w * zoomRef.current
    const limY = canvasSizeRef.current.h * zoomRef.current
    const next = {
      x: Math.max(-limX, Math.min(limX, p.startOffsetX + dx)),
      y: Math.max(-limY, Math.min(limY, p.startOffsetY + dy)),
    }
    // (правка 1396) ref обновляем синхронно: cleanup при уходе с подвкладки
    // должен сохранить именно последний пан, а не значение прошлого рендера.
    panOffsetRef.current = next
    setPanOffset(next)
  }, [])

  const onContainerPointerUp = useCallback((e: React.PointerEvent) => {
    if (!panningRef.current) return
    panningRef.current = null
    setIsPanning(false)
    try {
      ;(e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId)
    } catch { /* ignore */ }
  }, [])

  // ─── Текст ───────────────────────────────────────────────────────────────

  const commitText = useCallback(() => {
    if (!textOverlay || !textOverlay.value.trim()) {
      setTextOverlay(null)
      return
    }
    const ctx = getActiveCtx()
    const activeMeta = layers.find((l) => l.id === activeLayerId)
    if (!ctx || !activeMeta) {
      setTextOverlay(null)
      return
    }
    saveUndo()
    const layerPt = mainToLayerCoords(textOverlay.x, textOverlay.y, activeMeta)
    ctx.fillStyle = brushColor
    ctx.globalAlpha = brushOpacity / 100
    // (правка 1393) Семейства с пробелами (Times New Roman, Courier New)
    // требуют кавычек в canvas-шорткате; без них браузер игнорировал font.
    ctx.font = `${fontSize}px "${fontFamily.replace(/"/g, '')}"`
    ctx.textBaseline = 'top'
    ctx.fillText(textOverlay.value, layerPt.x, layerPt.y)
    ctx.globalAlpha = 1
    doComposite()
    forceTick()
    setTextOverlay(null)
  }, [textOverlay, getActiveCtx, layers, activeLayerId, brushColor, brushOpacity, fontSize, fontFamily, saveUndo, doComposite])

  // ─── Горячие клавиши ─────────────────────────────────────────────────────

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // (правка 1394) Пока открыт любой диалог, глобальные хоткеи не должны
      // трогать холст под ним: Backspace/Delete иначе очищал активный слой.
      const modalOpen = newDialogOpen || sizeDialogOpen || adjOpen || sharpOpen || galleryPickerOpen
      if (textOverlay || modalOpen) return
      const target = e.target as HTMLElement
      const tag = target.tagName
      // (правка 1349) Ctrl+Z глотают только ТЕКСТОВЫЕ поля: ползунки (range)
      // и чекбоксы оставляют undo студии — раньше любой INPUT блокировал
      // горячую клавишу, и после ползунка свойств Ctrl+Z «мер».
      const isTextEntry =
        tag === 'TEXTAREA' || tag === 'SELECT' ||
        (tag === 'INPUT' && !['range', 'checkbox', 'radio', 'button', 'file', 'color'].includes((target as HTMLInputElement).type))
      if (isTextEntry) return
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        if (e.shiftKey) redo()
        else undo()
        return
      }
      const key = e.key.toLowerCase()
      const toolEntry = TOOLS.find((t) => t.key.toLowerCase() === key)
      if (toolEntry) {
        setTool(toolEntry.id)
        return
      }
      if (key === '[') setBrushSize((s) => Math.max(1, s - 2))
      else if (key === ']') setBrushSize((s) => Math.min(200, s + 2))
      else if (key === 'delete' || key === 'backspace') {
        e.preventDefault()
        clearLayer()
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [undo, redo, clearLayer, textOverlay, newDialogOpen, sizeDialogOpen, adjOpen, sharpOpen, galleryPickerOpen])

  // ─── Render ──────────────────────────────────────────────────────────────

  const currentTool = TOOLS.find((t) => t.id === tool)

  return (
    <div className="h-full w-full flex flex-col bg-[var(--surface-1)] text-foreground overflow-hidden">
      {/* (правка 1335) Верхняя панель: перенос с переносом строк — на узком
          окне кнопки не режутся, а переносятся (правило новичка). */}
      <div className="flex flex-wrap items-center gap-2 px-3 py-2 border-b border-border bg-[var(--surface-1)] shrink-0">
        <div className="flex items-center gap-2 mr-1">
          <div className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 gradient-creative">
            <PaletteIcon className="w-3.5 h-3.5 text-white" />
          </div>
          <div className="flex flex-col">
            <span className="text-sm font-semibold leading-tight">{tt('Графический редактор')}</span>
            <span className="text-[10px] text-muted-foreground leading-tight">{canvasW} × {canvasH}px</span>
          </div>
        </div>
        <Separator orientation="vertical" className="h-6 mx-1" />
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            setNewConfirmOpen(false)
            setNewDialogOpen(true)
          }}
        >
          <FileIcon className="w-3.5 h-3.5 mr-1.5" /> {tt('Новый')}
        </Button>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0]
            if (f) handleImport(f)
            e.target.value = ''
          }}
        />
        <Button variant="outline" size="sm" onClick={() => fileInputRef.current?.click()}>
          <UploadIcon className="w-3.5 h-3.5 mr-1.5" /> {tt('Импорт')}
        </Button>
        <Button variant="outline" size="sm" onClick={openGalleryPicker}>
          <ImagesIcon className="w-3.5 h-3.5 mr-1.5" /> {tt('Из галереи')}
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            setSizeW(String(canvasW))
            setSizeH(String(canvasH))
            setSizeDialogOpen(true)
          }}
          title={tt('Ресайз всех слоёв под новый размер холста')}
        >
          <ScalingIcon className="w-3.5 h-3.5 mr-1.5" /> {tt('Размер холста')}
        </Button>
        <Select value={String(exportScale)} onValueChange={(v) => setExportScale(Number(v))}>
          <SelectTrigger className="h-8 w-[64px] text-xs" title={tt('Размер экспортной картинки')}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {[1, 2, 4].map((s) => (
              <SelectItem key={s} value={String(s)}>×{s}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button variant="outline" size="sm" onClick={handleExport}>
          <DownloadIcon className="w-3.5 h-3.5 mr-1.5" /> {tt('Экспорт')}
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={handleSaveToGallery}
          disabled={saving}
          title={tt('В галерею')}
        >
          <GalleryHorizontalIcon className="w-3.5 h-3.5 mr-1.5" />
          {saving ? tt('Сохранение…') : tt('В галерею')}
        </Button>
        {/* (правка 1346) Кроп закреплён — кнопки Применить/Отмена */}
        {cropRect && (
          <>
            <Separator orientation="vertical" className="h-6 mx-1" />
            <Button size="sm" onClick={applyCrop}>
              <CropIcon className="w-3.5 h-3.5 mr-1.5" /> {tt('Применить кроп')}
            </Button>
            <Button variant="outline" size="sm" onClick={() => setCropRect(null)}>
              {tt('Отмена')}
            </Button>
          </>
        )}
        <Separator orientation="vertical" className="h-6 mx-1" />
        <Button variant="outline" size="icon" onClick={undo} title={tt('Отменить (Ctrl+Z)')}>
          <Undo2Icon className="w-4 h-4" />
        </Button>
        <Button variant="outline" size="icon" onClick={redo} title={tt('Повторить (Ctrl+Shift+Z)')}>
          <Redo2Icon className="w-4 h-4" />
        </Button>
        <Button variant="outline" size="sm" onClick={clearLayer} title={tt('Очистить')}>
          <Trash2Icon className="w-3.5 h-3.5 mr-1.5" /> {tt('Очистить')}
        </Button>
        {/* (правка 1349) Эффекты — одна оговорённая группа с подписью:
            поворот, зеркало, резкость, коррекция (раньше разбросаны по панели) */}
        <Separator orientation="vertical" className="h-6 mx-1" />
        <div className="flex items-center gap-1.5 rounded-lg border border-border px-2 py-1">
          <span className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{tt('Эффекты')}</span>
          <Button variant="outline" size="icon" onClick={rotateCanvas} title={tt('Поворот 90°')}>
            <RotateCwIcon className="w-4 h-4" />
          </Button>
          <Button variant="outline" size="icon" onClick={mirrorCanvas} title={tt('Зеркало')}>
            <FlipHorizontal2Icon className="w-4 h-4" />
          </Button>
          <Button variant="outline" size="sm" onClick={() => setSharpOpen(true)} title={tt('Резкость — до активного слоя, с ползунком силы')}>
            <FocusIcon className="w-3.5 h-3.5 mr-1.5" /> {tt('Резкость')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setAdj({ ...ADJUSTMENT_NEUTRAL })
              setAdjOpen(true)
            }}
            title={tt('Коррекция — до активного слоя')}
          >
            <SlidersHorizontalIcon className="w-3.5 h-3.5 mr-1.5" /> {tt('Коррекция')}
          </Button>
        </div>
        <Separator orientation="vertical" className="h-6 mx-1" />
        {/* (правка 1349) Кнопки зума — мультипликативный шаг и привязка к
            центру вьюпорта (тот же applyZoomAt, что у колеса — раньше были
            линейные ±0.1 без привязки, и вид «прыгал») */}
        <Button variant="outline" size="icon" onClick={() => applyZoomAt(zoomRef.current / 1.25)} title={tt('Уменьшить')}>
          <ZoomOutIcon className="w-4 h-4" />
        </Button>
        <span className="text-xs text-muted-foreground w-12 text-center tabular-nums">{Math.round(zoom * 100)}%</span>
        <Button variant="outline" size="icon" onClick={() => applyZoomAt(zoomRef.current * 1.25)} title={tt('Увеличить')}>
          <ZoomInIcon className="w-4 h-4" />
        </Button>
        <Button variant="outline" size="icon" onClick={fitToView} title={tt('Уместить холст в окно')}>
          <MaximizeIcon className="w-4 h-4" />
        </Button>
        <Button
          variant={showGrid ? 'default' : 'outline'}
          size="icon"
          onClick={() => setShowGrid(!showGrid)}
          title={tt('Сетка')}
        >
          <Grid3x3Icon className="w-4 h-4" />
        </Button>
      </div>
      {/* (правка 1390) silent-fail больше нет: если оба хранилища не записали
          проект, пользователь видит предупреждение всё время сессии. */}
      {persistFailed && (
        <div className="px-3 py-1.5 text-[11px] text-warning bg-warning/10 border-b border-warning/30 shrink-0">
          {tt('Не удалось сохранить проект — работа может пропасть после перезагрузки')}
        </div>
      )}

      {/* Тело: инструменты · холст · свойства/слои */}
      <div className="flex-1 min-h-0 flex">
        <div className="w-12 border-r border-border bg-[var(--surface-1)] flex flex-col items-center py-2 gap-1 shrink-0">
          {TOOLS.map((tl) => {
            const Icon = tl.icon
            return (
              <button
                key={tl.id}
                type="button"
                onClick={() => setTool(tl.id)}
                className={cn(
                  'w-9 h-9 rounded-lg flex items-center justify-center transition-colors',
                  tool === tl.id
                    ? 'bg-[var(--surface-3)] text-[var(--mode)]'
                    : 'text-muted-foreground hover:text-foreground hover:bg-[var(--surface-2)]',
                )}
                title={`${tt(tl.label)} (${tl.key})`}
              >
                <Icon className="w-4 h-4" />
              </button>
            )
          })}
        </div>

        <div
          ref={viewportRef}
          className="flex-1 min-w-0 overflow-hidden relative"
          /* (правка 1335) шахматка под холстом — из токенов темы, не hex:
             на светлой теме фон становится светлым, холст читается. */
          style={{
            backgroundImage:
              'linear-gradient(45deg, var(--surface-2) 25%, transparent 25%), linear-gradient(-45deg, var(--surface-2) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, var(--surface-2) 75%), linear-gradient(-45deg, transparent 75%, var(--surface-2) 75%)',
            backgroundSize: '20px 20px',
            backgroundPosition: '0 0, 0 10px, 10px -10px, -10px 0px',
            cursor: isPanning ? 'grabbing' : 'grab',
          }}
          title={tt('Средняя кнопка — перемещение, колесо — масштаб')}
          onPointerDown={onContainerPointerDown}
          onPointerMove={onContainerPointerMove}
          onPointerUp={onContainerPointerUp}
          onPointerLeave={onContainerPointerUp}
          onAuxClick={(e) => { if (e.button === 1) e.preventDefault() }} // (правка 1336) автоскролл/вставка по средней кнопке
        >
          {mounted && (
            /* (правка 1349) Холст — трансформ translate(pan) scale(zoom), начало
               координат 0,0: зум к курсору точен на любом масштабе, пан не
               зависит от того, переполнен контейнер или нет. */
            <div
              className="absolute left-0 top-0"
              style={{
                width: canvasW,
                height: canvasH,
                transformOrigin: '0 0',
                transform: `translate(${panOffset.x}px, ${panOffset.y}px) scale(${zoom})`,
              }}
            >
              {/* (правка 1349) Сетка — ПОЗАДИ всех слоёв (первый ребёнок):
                  видна сквозь прозрачные пиксели холста, а не поверх картинки.
                  Клетка 50px в координатах холста — трансформ масштабирует её сам. */}
              {showGrid && (
                <div
                  className="absolute inset-0 pointer-events-none"
                  style={{
                    backgroundImage:
                      'linear-gradient(to right, rgba(255,255,255,0.08) 1px, transparent 1px), linear-gradient(to bottom, rgba(255,255,255,0.08) 1px, transparent 1px)',
                    backgroundSize: '50px 50px',
                  }}
                />
              )}
              <canvas
                ref={mainCanvasRef}
                width={canvasW}
                height={canvasH}
                className="absolute inset-0 w-full h-full"
                style={{
                  imageRendering: zoom >= 2 ? 'pixelated' : 'auto',
                  touchAction: 'none',
                  cursor: isPanning ? 'grabbing' : (tool === 'move' ? cursor : 'crosshair'),
                }}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerLeave={onPointerUp}
                onAuxClick={(e) => { if (e.button === 1) e.preventDefault() }}
              />
              <canvas
                ref={overlayCanvasRef}
                width={canvasW}
                height={canvasH}
                className="absolute inset-0 w-full h-full pointer-events-none"
              />
              {textOverlay && (
                /* (правка 1349) Координаты — пиксели холста: трансформ
                   масштабирует оверлей и шрифт сам, множителя zoom нет */
                <div className="absolute" style={{ left: textOverlay.x, top: textOverlay.y }}>
                  <input
                    type="text"
                    value={textOverlay.value}
                    onChange={(e) => setTextOverlay({ ...textOverlay, value: e.target.value })}
                    onBlur={commitText}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') commitText()
                      if (e.key === 'Escape') setTextOverlay(null)
                    }}
                    autoFocus
                    placeholder={tt('Текст…')}
                    className="bg-transparent border-2 border-dashed border-[var(--mode)] outline-none px-1 text-foreground"
                    style={{
                      // (правка 1393) Итоговый текст рисуется в координатах
                      // слоя и масштабируется его scale — превью-инпут тоже.
                      fontSize: Math.max(1, fontSize * (activeLayerMeta?.scale ?? 1)),
                      fontFamily,
                      color: brushColor,
                      minWidth: 100,
                      lineHeight: 1,
                    }}
                  />
                </div>
              )}
            </div>
          )}
        </div>

        {/* Свойства + слои */}
        <div className="w-64 border-l border-border bg-[var(--surface-1)] flex flex-col shrink-0">
          <div className="p-3 border-b border-border space-y-3">
            <span className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wide">
              {tt('Свойства')} — {currentTool ? tt(currentTool.label) : ''}
            </span>

            <div className="space-y-1.5">
              <Label className="text-xs text-muted-foreground">{tt('Цвет')}</Label>
              <div className="flex items-center gap-2">
                <input
                  type="color"
                  value={brushColor}
                  onChange={(e) => setBrushColor(e.target.value)}
                  className="w-8 h-8 rounded-md border border-border cursor-pointer bg-transparent shrink-0"
                />
                <input
                  type="text"
                  value={brushColor}
                  onChange={(e) => setBrushColor(e.target.value)}
                  className="flex-1 min-w-0 bg-[var(--surface-2)] border border-border rounded-md px-2 py-1 text-xs font-mono"
                />
              </div>
            </div>

            <SettingSlider
              label={tt('Размер')}
              value={brushSize}
              min={1}
              max={200}
              step={1}
              onChange={setBrushSize}
              formatValue={(v) => `${v}px`}
            />

            <SettingSlider
              label={tt('Непрозрачность')}
              value={brushOpacity}
              min={0}
              max={100}
              step={1}
              onChange={setBrushOpacity}
              formatValue={(v) => `${v}%`}
            />

            {(tool === 'rect' || tool === 'ellipse') && (
              <label className="flex items-center gap-2 text-xs cursor-pointer">
                <input
                  type="checkbox"
                  checked={shapeFill}
                  onChange={(e) => setShapeFill(e.target.checked)}
                  className="accent-[var(--mode)]"
                />
                <span>{tt('Заливка фигуры')}</span>
              </label>
            )}

            {tool === 'text' && (
              <>
                <Separator className="bg-border opacity-50" />
                <div className="space-y-1.5">
                  <Label className="text-xs text-muted-foreground">{tt('Шрифт')}</Label>
                  <Select value={fontFamily} onValueChange={setFontFamily}>
                    <SelectTrigger className="h-8 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {FONTS.map((f) => (
                        <SelectItem key={f} value={f}>{f}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <SettingSlider
                  label={tt('Размер шрифта')}
                  value={fontSize}
                  min={8}
                  max={256}
                  step={1}
                  onChange={setFontSize}
                  formatValue={(v) => `${v}px`}
                />
              </>
            )}
          </div>

          <div className="flex-1 flex flex-col min-h-0">
            <div className="flex items-center justify-between px-3 py-2 border-b border-border">
              <div className="flex items-center gap-1.5">
                <LayersIcon className="w-3.5 h-3.5" />
                <span className="text-[10px] font-semibold uppercase tracking-wide">{tt('Слои')}</span>
                <span className="text-[10px] text-muted-foreground">({layers.length})</span>
              </div>
              <Button size="sm" variant="ghost" onClick={addLayer} className="h-6 px-2 text-xs">
                <PlusIcon className="w-3 h-3 mr-1" /> {tt('Слой')}
              </Button>
            </div>

            <div className="flex-1 overflow-y-auto">
              {[...layers].reverse().map((layer) => (
                <div
                  key={layer.id}
                  onClick={() => setActiveLayerId(layer.id)}
                  className={cn(
                    'flex items-center gap-1.5 px-2 py-1.5 border-b border-border/50 cursor-pointer transition-colors',
                    activeLayerId === layer.id ? 'bg-[var(--surface-3)]' : 'hover:bg-[var(--surface-2)]',
                  )}
                >
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      updateLayerWithHistory(layer.id, { visible: !layer.visible })
                    }}
                    className="shrink-0"
                  >
                    {layer.visible
                      ? <EyeIcon className="w-3.5 h-3.5" />
                      : <EyeOffIcon className="w-3.5 h-3.5 opacity-40" />}
                  </button>
                  {thumbnails[layer.id] && (
                    <img
                      src={thumbnails[layer.id]}
                      alt={layer.name}
                      className="w-9 h-9 rounded border border-border shrink-0"
                    />
                  )}
                  <span className="text-xs truncate flex-1 min-w-0">{layer.name}</span>
                  <div className="flex flex-col gap-0.5 shrink-0">
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); moveLayer(layer.id, 'up') }}
                      className="text-muted-foreground hover:text-foreground"
                      title={tt('Выше')}
                    >
                      <ChevronUpIcon className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); moveLayer(layer.id, 'down') }}
                      className="text-muted-foreground hover:text-foreground"
                      title={tt('Ниже')}
                    >
                      <ChevronDownIcon className="w-3 h-3" />
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={(e) => { e.stopPropagation(); duplicateLayer(layer.id) }}
                    className="text-muted-foreground hover:text-foreground shrink-0"
                    title={tt('Дублировать')}
                  >
                    <CopyIcon className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    onClick={(e) => { e.stopPropagation(); deleteLayer(layer.id) }}
                    className="text-muted-foreground hover:text-destructive shrink-0"
                    title={tt('Удалить')}
                  >
                    <Trash2Icon className="w-3 h-3" />
                  </button>
                </div>
              ))}
            </div>

            {activeLayerMeta && (
              <div className="p-3 border-t border-border space-y-2.5 bg-[var(--surface-1)]">
                <div className="text-[10px] text-muted-foreground uppercase tracking-wide">
                  {activeLayerMeta.name}
                </div>
                <SettingSlider
                  label={tt('Прозрачность слоя')}
                  value={activeLayerMeta.opacity}
                  min={0}
                  max={100}
                  step={1}
                  onChange={(v) => updateLayerWithHistory(
                    activeLayerMeta.id,
                    { opacity: v },
                    `opacity:${activeLayerMeta.id}`,
                  )}
                  formatValue={(v) => `${v}%`}
                />
                <SettingSlider
                  label={tt('Масштаб слоя')}
                  value={Math.round(activeLayerMeta.scale * 100)}
                  min={5}
                  max={500}
                  step={1}
                  onChange={(v) => {
                    // Масштаб от центра: центр слоя остаётся на месте.
                    const newScale = v / 100
                    const oldScale = activeLayerMeta.scale || 1
                    const oldCenterX = activeLayerMeta.offsetX + (canvasW * oldScale) / 2
                    const oldCenterY = activeLayerMeta.offsetY + (canvasH * oldScale) / 2
                    updateLayerWithHistory(
                      activeLayerMeta.id,
                      {
                        scale: newScale,
                        offsetX: oldCenterX - (canvasW * newScale) / 2,
                        offsetY: oldCenterY - (canvasH * newScale) / 2,
                      },
                      `scale:${activeLayerMeta.id}`,
                    )
                  }}
                  formatValue={(v) => `${v}%`}
                />
                <div className="grid grid-cols-2 gap-1.5">
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 text-xs"
                    onClick={() => updateLayerWithHistory(activeLayerMeta.id, { scale: 1, offsetX: 0, offsetY: 0 })}
                    title={tt('Сбросить масштаб и позицию')}
                  >
                    {tt('Сброс')}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 text-xs"
                    onClick={() => setTool('move')}
                    title={tt('Выбрать инструмент «Перемещение / Трансформация»')}
                  >
                    {tt('Трансформ.')}
                  </Button>
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs text-muted-foreground">{tt('Режим наложения')}</Label>
                  <Select
                    value={activeLayerMeta.blendMode}
                    onValueChange={(v) => updateLayerWithHistory(activeLayerMeta.id, { blendMode: v as BlendMode })}
                  >
                    <SelectTrigger className="h-8 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {BLEND_MODES.map((b) => (
                        <SelectItem key={b.value} value={b.value}>{tt(b.label)}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* (правка 1336) пикер «Из галереи» — сетка картинок из output */}
      {galleryPickerOpen && (
        <div
          className="modal-backdrop fixed inset-0 bg-black/60 flex items-center justify-center z-50"
          onClick={() => setGalleryPickerOpen(false)}
        >
          <div
            className="bg-[var(--surface-1)] border border-border rounded-xl p-5 w-[640px] max-w-[92vw] space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">{tt('Выбери картинку из галереи')}</h3>
              <div className="flex items-center gap-2">
                <Button variant="outline" size="sm" onClick={() => void loadGallery()} disabled={galleryLoading}>
                  {tt('Обновить')}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setGalleryPickerOpen(false)}>{tt('Закрыть')}</Button>
              </div>
            </div>
            {galleryLoading ? (
              <div className="text-xs text-muted-foreground py-8 text-center">{tt('Загрузка…')}</div>
            ) : galleryItems.length === 0 ? (
              <div className="text-xs text-muted-foreground py-8 text-center">{tt('В галереи пока нет картинок')}</div>
            ) : (
              <div className="grid grid-cols-4 gap-2 max-h-[60vh] overflow-y-auto pr-1">
                {galleryItems.map((item) => (
                  <button
                    key={item.url}
                    type="button"
                    onClick={() => {
                      addImageAsLayer(item.url, item.filename.replace(/\.[^.]+$/, ''))
                      setGalleryPickerOpen(false)
                    }}
                    className="group rounded-lg border border-border overflow-hidden bg-[var(--surface-2)]"
                    title={item.filename}
                  >
                    {/* (правка 1395) В сетке — лёгкое JPEG-превью (?width=320);
                        полный файл грузится только при клике-импорте. */}
                    <img src={galleryPreviewUrl(item.url)} alt={item.filename} loading="lazy" className="w-full h-24 object-cover" />
                    <span className="block px-1.5 py-1 text-[10px] truncate text-muted-foreground group-hover:text-foreground">
                      {item.filename}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Диалог «Размер холста» (правка 1345) */}
      {sizeDialogOpen && (
        <div
          className="modal-backdrop fixed inset-0 bg-black/60 flex items-center justify-center z-50"
          onClick={() => setSizeDialogOpen(false)}
        >
          <div
            className="bg-[var(--surface-1)] border border-border rounded-xl p-5 w-80 space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-sm font-semibold">{tt('Размер холста')}</h3>
            <div className="flex gap-2">
              <label className="flex-1 space-y-1 text-xs text-muted-foreground">
                {tt('Ширина')}
                <input
                  type="number"
                  min={16}
                  max={8192}
                  value={sizeW}
                  onChange={(e) => setSizeW(e.target.value)}
                  className="w-full h-9 rounded-md border border-border bg-[var(--surface-2)] px-2 text-xs tabular-nums"
                />
              </label>
              <label className="flex-1 space-y-1 text-xs text-muted-foreground">
                {tt('Высота')}
                <input
                  type="number"
                  min={16}
                  max={8192}
                  value={sizeH}
                  onChange={(e) => setSizeH(e.target.value)}
                  className="w-full h-9 rounded-md border border-border bg-[var(--surface-2)] px-2 text-xs tabular-nums"
                />
              </label>
            </div>
            <p className="text-[10px] text-muted-foreground leading-snug">
              {tt('Ресайз всех слоёв под новый размер холста')}
            </p>
            <div className="flex gap-2 justify-end">
              <Button variant="outline" size="sm" onClick={() => setSizeDialogOpen(false)}>{tt('Отмена')}</Button>
              <Button size="sm" onClick={() => resizeCanvas(Number(sizeW), Number(sizeH))}>{tt('Применить')}</Button>
            </div>
          </div>
        </div>
      )}

      {/* Диалог «Коррекция» (правка 1346): живое превью + 4 ползунка */}
      {adjOpen && (
        <div
          className="modal-backdrop fixed inset-0 bg-black/60 flex items-center justify-center z-50"
          onClick={() => setAdjOpen(false)}
        >
          <div
            className="bg-[var(--surface-1)] border border-border rounded-xl p-5 w-[380px] max-w-[94vw] space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-sm font-semibold">{tt('Коррекция')}</h3>
            <p className="text-[10px] text-muted-foreground leading-snug">
              {tt('Действует на активный слой')}
            </p>
            <canvas
              ref={adjPreviewRef}
              className="w-full rounded-md border border-border bg-[var(--surface-2)]"
            />
            {ADJ_SLIDERS.map((s) => (
              <label key={s.key} className="block space-y-1 text-xs text-muted-foreground">
                <span>
                  {tt(s.label)}: <span className="tabular-nums text-foreground">{adj[s.key]}</span>
                </span>
                <input
                  type="range"
                  min={ADJUSTMENT_LIMITS[s.key].min}
                  max={ADJUSTMENT_LIMITS[s.key].max}
                  value={adj[s.key]}
                  onChange={(e) => setAdj((prev) => ({ ...prev, [s.key]: Number(e.target.value) }))}
                  className="w-full accent-[var(--mode)]"
                />
              </label>
            ))}
            <div className="flex gap-2 justify-end">
              <Button variant="outline" size="sm" onClick={() => setAdj({ ...ADJUSTMENT_NEUTRAL })}>
                {tt('Сброс')}
              </Button>
              <Button variant="outline" size="sm" onClick={() => setAdjOpen(false)}>
                {tt('Отмена')}
              </Button>
              <Button size="sm" onClick={applyAdjustments}>
                {tt('Применить')}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Диалог «Резкость» (правка 1349): сила + живое превью */}
      {sharpOpen && (
        <div
          className="modal-backdrop fixed inset-0 bg-black/60 flex items-center justify-center z-50"
          onClick={() => setSharpOpen(false)}
        >
          <div
            className="bg-[var(--surface-1)] border border-border rounded-xl p-5 w-[380px] max-w-[94vw] space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-sm font-semibold">{tt('Резкость')}</h3>
            <p className="text-[10px] text-muted-foreground leading-snug">
              {tt('Действует на активный слой')}
            </p>
            <canvas
              ref={sharpPreviewRef}
              className="w-full rounded-md border border-border bg-[var(--surface-2)]"
            />
            <label className="block space-y-1 text-xs text-muted-foreground">
              <span>
                {tt('Сила')}: <span className="tabular-nums text-foreground">{sharpAmount}%</span>
              </span>
              <input
                type="range"
                min={0}
                max={200}
                step={1}
                value={sharpAmount}
                onChange={(e) => setSharpAmount(Number(e.target.value))}
                className="w-full accent-[var(--mode)]"
              />
            </label>
            <div className="flex gap-2 justify-end">
              <Button variant="outline" size="sm" onClick={() => setSharpAmount(Math.round(SHARPEN_AMOUNT * 100))}>
                {tt('Сброс')}
              </Button>
              <Button variant="outline" size="sm" onClick={() => setSharpOpen(false)}>
                {tt('Отмена')}
              </Button>
              <Button size="sm" onClick={sharpenActive}>
                {tt('Применить')}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Диалог «Новый холст» */}
      {newDialogOpen && (
        <div
          className="modal-backdrop fixed inset-0 bg-black/60 flex items-center justify-center z-50"
          onClick={() => {
            setNewDialogOpen(false)
            setNewConfirmOpen(false)
          }}
        >
          <div
            className="bg-[var(--surface-1)] border border-border rounded-xl p-5 w-80 space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-sm font-semibold">{tt('Новый холст')}</h3>
            <Select value={String(newPreset)} onValueChange={(v) => setNewPreset(Number(v))}>
              <SelectTrigger className="h-9 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {CANVAS_PRESETS.map((p, i) => (
                  <SelectItem key={i} value={String(i)}>{p.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            {newConfirmOpen && (
              <p className="text-xs text-warning leading-snug">
                {tt('Текущая работа будет потеряна. Создать новый холст?')}
              </p>
            )}
            <div className="flex gap-2 justify-end">
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setNewDialogOpen(false)
                  setNewConfirmOpen(false)
                }}
              >
                {tt('Отмена')}
              </Button>
              {newConfirmOpen ? (
                <Button
                  size="sm"
                  onClick={() => {
                    const preset = CANVAS_PRESETS[newPreset]
                    handleNew(preset.w, preset.h)
                    setNewDialogOpen(false)
                  }}
                >
                  {tt('Создать всё равно')}
                </Button>
              ) : (
                <Button
                  size="sm"
                  onClick={() => {
                    if (!isCanvasEmpty()) {
                      setNewConfirmOpen(true)
                      return
                    }
                    const preset = CANVAS_PRESETS[newPreset]
                    handleNew(preset.w, preset.h)
                    setNewDialogOpen(false)
                  }}
                >
                  {tt('Создать')}
                </Button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
