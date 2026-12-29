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
import { LockIcon, LockOpenIcon, PanelRightIcon, PanelLeftIcon, MoreHorizontalIcon, SendIcon } from 'lucide-react'
import { Dial, EditorMenu, cropBounds, neutralTone, toneImage, paintHistogram } from './editor-controls'
import { AssetCreateDialog } from './asset-create-dialog'
import { usePasteImageFiles } from '@/hooks/use-paste-image-files'
import { addMediaToBoard } from '@/lib/board-send'
import { sendPhotoToRefine } from '@/lib/photo-refine-store'
import { useUpscaleTarget } from '@/lib/upscale-target-store'
import { useGenStore } from '@/lib/gen-store'
import { usePhotoStore, PHOTO_MAX_REFS } from '@/lib/photo-store'
import { newPhotoRefId } from './photo-card-actions'
import { beginReferenceUpload, beginSourceUpload } from '@/lib/assistant-ref-uploads'
import './photo-editor.css'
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { toast } from '@/lib/toast'
import { MODE_COLOR } from '@/lib/mode-colors' // (правка 1197) единая кодировка цветов
import { useGalleryRefresh } from '@/lib/gallery-refresh-store' // (правка 134)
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
  layerTransform,
  isAdjustmentNeutral,
  loadEditorView,
  loadStoredProject,
  recentProjects, openRecent, updateRecent, type RecentProject,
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
  { id: 'crop', label: 'Кадрирование', icon: CropIcon, key: 'C' },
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
    drawLayerAtDocument(mainCtx, c.canvas, meta, w, h)
  }
  mainCtx.globalAlpha = 1
  mainCtx.globalCompositeOperation = 'source-over'
}

function getLayerBounds(meta: LayerMeta, w: number, h: number) {
  return layerTransform(meta,w,h).bounds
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
  cx.transform(...layerTransform(meta,w,h).matrix)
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
    if (meta.id === opts.activeLayerId && opts.activePixels) {
      ctx.drawImage(opts.activePixels, 0, 0, targetW, targetH)
    } else {
      ctx.save()
      ctx.scale(sx,sy)
      drawLayerAtDocument(ctx,lc.canvas,meta,docW,docH)
      ctx.restore()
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
  const [welcome, setWelcome] = useState(false)
  const [recents, setRecents] = useState<RecentProject[]>([])
  const [switching, setSwitching] = useState(false)
  const autoFit = useRef(true)
  useEffect(() => { void recentProjects().then(setRecents) }, [])
  const [compact, setCompact] = useState(false)
  const [focusMode, setFocusMode] = useState(false)
  const [rightHidden, setRightHidden] = useState(false)
  const editorRoot = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const root = editorRoot.current
    if (!root) return
    let narrow = false
    const observer = new ResizeObserver(([entry]) => {
      const next = entry.contentRect.width <= 740
      if (next !== narrow) setRightHidden(next)
      narrow = next
    })
    observer.observe(root)
    return () => observer.disconnect()
  }, [])
  const [panelWidth, setPanelWidth] = useState(294)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [layerMenu, setLayerMenu] = useState(false)
  const [assetFile, setAssetFile] = useState<File | null>(null)
  const [ratio, setRatio] = useState(0)
  const [bold, setBold] = useState(false)
  const [italic, setItalic] = useState(false)
  const [underline, setUnderline] = useState(false)
  const [align, setAlign] = useState<'left'|'center'|'right'>('left')
  const [tone, setTone] = useState(neutralTone)
  const [split, setSplit] = useState(0)
  const [original, setOriginal] = useState(false)
  const histogram = useRef<HTMLCanvasElement>(null)
  const space = useRef(false)
  const pointerReadout = useRef<HTMLSpanElement>(null)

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
  const editing = adjOpen || sharpOpen
  const busy = switching || editing || !!assetFile || newDialogOpen || galleryPickerOpen || sizeDialogOpen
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
      setWelcome(true)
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
        if (metas.length===1 && !metas[0].locked && metas[0].visible && metas[0].name===tt('Фон') && layerIsBlank(layerCanvasesRef.current.get(metas[0].id)!.canvas)) setWelcome(true)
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
    if (!meta.visible || meta.locked || meta.opacity !== 100 || meta.blendMode !== 'source-over') return false
    if (meta.offsetX !== 0 || meta.offsetY !== 0 || meta.scale !== 1 || meta.turns) return false
    const { w, h } = canvasSizeRef.current
    if (lc.canvas.width !== w || lc.canvas.height !== h) return false
    return layerIsBlank(lc.canvas)
  }, [])

  const archiveCurrent = async () => {
    if (isCanvasEmpty()) return true
    try {
      const doc = serializeProject(canvasW,canvasH,layers,id => layerCanvasesRef.current.get(id)?.canvas.toDataURL() ?? null)
      if (doc && mainCanvasRef.current) {
        const time = Date.now()
        const entry = {key:'recent:'+time, time, name:layers[layers.length-1].name,thumb:getThumbnail(mainCanvasRef.current,64)}
        if (await updateRecent(entry,doc)) {
          setRecents(await recentProjects())
          return true
        }
      }
    } catch { /* keep current document */ }
    toast.error(tt('Не удалось сохранить копию проекта'))
    return false
  }
  const restoreRecent = async (r: RecentProject) => {
    setSwitching(true)
    try {
      const doc = await openRecent(r.key)
      if (!doc) throw Error()
      const map = new Map<string,LayerCanvas>()
      for (const l of doc.layers) {
        const lc = await restoreLayerCanvas(l.png)
        if (!lc) throw Error()
        map.set(l.meta.id,lc)
      }
      if (!aliveRef.current || !await archiveCurrent() || !aliveRef.current) return
      layerCanvasesRef.current = map
      const metas = doc.layers.map(l => l.meta)
      setLayers(metas); setActiveLayerId(metas[metas.length-1].id)
      setCanvasW(doc.w); setCanvasH(doc.h); setWelcome(false); setCropRect(null)
      clearHistory(); autoFit.current = true
      requestAnimationFrame(() => fitToView())
    } catch { toast.error(tt('Не удалось открыть проект')) }
    finally {setSwitching(false)}
  }
  const handleNew = async (w: number, h: number) => {
    setSwitching(true)
    const archived = await archiveCurrent()
    setSwitching(false)
    if (!archived || !aliveRef.current) return
    setWelcome(false)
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
    requestAnimationFrame(() => fitToView())
  }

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
      setLayers((prev) => prev.map((l) => ({ ...l, offsetX: 0, offsetY: 0, scale: 1, turns: 0 })))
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
    if (isAdjustmentNeutral(adj) && !Object.values(tone).some(Boolean)) {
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
    toneImage(ctx, tone)
    doComposite()
    forceTick()
    setAdjOpen(false)
    toast.success(tt('Коррекция применена'))
  }, [activeLayerId, adj, tone, adjFilter, canvasW, canvasH, saveUndo, doComposite, forceTick, tt])

  // Живое превью коррекции: композит с фильтром, пока диалог открыт.
  useEffect(() => {
    if (!adjOpen) return
    const pv = adjPreviewRef.current
    if (!pv || canvasW < 1 || canvasH < 1) return
    const pw = Math.max(1, Math.round(canvasW * Math.min(1, 1440 / Math.max(canvasW, canvasH))))
    const ph = Math.max(1, Math.round((pw * canvasH) / canvasW))
    if (pv.width !== pw || pv.height !== ph) {
      pv.width = pw
      pv.height = ph
    }
    const pctx = pv.getContext('2d')!
    // (правка 1393) Только активный слой получает CSS-фильтр — как и при
    // «Применить»; раньше превью фильтровало весь композит.
    const temp = document.createElement('canvas')
    temp.width = pw
    temp.height = ph
    const c = temp.getContext('2d')!
    const src = activeLayerId && layerCanvasesRef.current.get(activeLayerId)
    if (!src || !activeLayerMeta) return
    c.filter = adjFilter
    c.scale(pw/canvasW,ph/canvasH)
    drawLayerAtDocument(c,src.canvas,activeLayerMeta,canvasW,canvasH)
    toneImage(c, tone)
    renderPreviewLayers(pctx, layers, layerCanvasesRef.current, canvasW, canvasH, pw, ph, { activeLayerId, activePixels: temp })
    paintHistogram(pv, histogram.current)
  }, [adjOpen, adjFilter, tone, canvasW, canvasH, tick, layers, activeLayerId, activeLayerMeta])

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
    const pw = Math.max(1, Math.round(canvasW * Math.min(1, 1024 / Math.max(canvasW, canvasH))))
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
      tctx.scale(sx,sy)
      drawLayerAtDocument(tctx,activeLc.canvas,activeMeta,canvasW,canvasH)
      const img = tctx.getImageData(0, 0, pw, ph)
      const out = unsharpPixels(img.data, pw, ph, sharpAmount / 100, SHARPEN_RADIUS)
      tctx.putImageData(new ImageData(new Uint8ClampedArray(out), pw, ph), 0, 0)
      activePixels = tmp
    }
    renderPreviewLayers(pctx, layers, layerCanvasesRef.current, canvasW, canvasH, pw, ph, {
      activeLayerId,
      activePixels,
    })
    paintHistogram(pv, histogram.current)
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
      turns: src.turns,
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
    if (layersRef.current.find(l => l.id === activeLayerIdRef.current)?.locked) return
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
      setWelcome(false)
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

  useEffect(()=>{
    if(!mounted || switching)return
    const source=sessionStorage.getItem('h3-board-layer')
    if(!source?.startsWith('/api/comfy/file?'))return
    sessionStorage.removeItem('h3-board-layer')
    addImageAsLayer(source,new URL(source,location.href).searchParams.get('filename') || tt('Доска'))
  },[mounted,switching,addImageAsLayer,tt])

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
    if (scale === 1) return {canvas:native,w:ew,h:eh}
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
  usePasteImageFiles(files => { for (const file of files) handleImport(file) }, mounted && !busy && !textOverlay && !renaming)

  const handleSaveToGallery = useCallback(async (dest = 'gallery') => {
    if (saving) return
    setSaving(true)
    const frame = dest === 'video' ? beginSourceUpload('start') : undefined
    const finishPhoto = dest === 'photo' ? beginReferenceUpload('photo') : undefined
    let added = false
    try {
      // (правка 1392) Долгое кодирование PNG — внутри try и под saving, иначе
      // двойной клик успевал отправить два запроса до блокировки кнопки.
      const { canvas: exportCanvas } = buildExportCanvas(1)
      if (dest === 'asset') {
        const png = await new Promise<Blob | null>(resolve => exportCanvas.toBlob(resolve))
        if (!png) throw new Error(tt('Ошибка экспорта'))
        setAssetFile(new File([png], 'editor.png', {type:'image/png'}))
        return
      }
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
      const file = { filename: data.filename as string, subfolder: data.subfolder || '' }
      if (dest === 'gallery') toast.success(`${tt('Сохранено в галерею')}: ${data.filename}`)
      else if (dest === 'board') {
        if (addMediaToBoard({...file, source:'output', mtime:Date.now()})) window.dispatchEvent(new Event('h3:goto-board'))
      } else if (dest === 'refine') sendPhotoToRefine(file)
      else if (dest === 'upscale') {
        useUpscaleTarget.getState().setTarget(file)
        window.dispatchEvent(new Event('h3:goto-upscale'))
      } else {
        const path = file.subfolder ? `${file.subfolder}/${file.filename}` : file.filename
        const r = await fetch('/api/comfy/photo-to-ref', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({path})})
        const {name, error} = await r.json()
        if (!r.ok || !name) throw new Error(error || tt('Не удалось добавить картинку в референсы'))
        if (dest === 'video') {
          if (!frame?.current()) return
          useGenStore.getState().patchVideo({mode:'flf', startFrame:{name,path:name,previewUrl:'',width:exportCanvas.width,height:exportCanvas.height}})
          added = true
          window.dispatchEvent(new Event('h3:goto-generate'))
        } else {
          const photo = usePhotoStore.getState()
          if (photo.refs.length >= PHOTO_MAX_REFS) throw new Error(tt('Достигнут лимит референсов'))
          photo.addRef({id:newPhotoRefId(), name,path:name})
          photo.setMode('ref')
          added = true
          window.dispatchEvent(new Event('h3:goto-photo-generate'))
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      toast.error(`${dest === 'gallery' ? tt('Не удалось сохранить в галерею') : tt('Не удалось отправить изображение')}: ${msg}`)
    } finally {
      frame?.finish(added)
      finishPhoto?.(added)
      setSaving(false)
    }
  }, [buildExportCanvas, saving, tt])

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
    autoFit.current = false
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
    autoFit.current = true
    const z = Math.max(
      EDITOR_VIEW_ZOOM_MIN,
      Math.min(EDITOR_VIEW_ZOOM_MAX, Math.min((rect.width-40) / w, (rect.height-40) / h)),
    )
    const pan = { x: (rect.width - w * z) / 2, y: (rect.height - h * z) / 2 }
    zoomRef.current = z
    panOffsetRef.current = pan
    setZoom(z)
    setPanOffset(pan)
  }, [])

  useEffect(() => {
    const vp = viewportRef.current
    if (!vp) return
    const observer = new ResizeObserver(() => { if (autoFit.current && viewReadyRef.current) fitToView() })
    observer.observe(vp)
    return () => observer.disconnect()
  }, [fitToView])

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
        autoFit.current = false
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
    if (space.current || editing || e.button !== 0) return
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

    if (activeMeta.locked) { toast.warning(tt('Слой заблокирован')); return }
    const pt = layerTransform(activeMeta,canvasW,canvasH).inverse(mainPt.x,mainPt.y)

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
  }, [editing, getActiveCtx, layers, activeLayerId, tool, brushColor, brushSize, brushOpacity, canvasW, canvasH, zoom, getCanvasCoords, saveUndo, doComposite, tt])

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
        const swapped = (activeMeta.turns ?? 0) % 2
        const startW = (swapped ? canvasH : canvasW) * t.startScale
        const startH = (swapped ? canvasW : canvasH) * t.startScale
        const ratio = Math.max(dx / startW, dy / startH)
        // (правка 1393) 500 % — тот же потолок, что у ползунка и normalizeLayer;
        // раньше ручки давали 20×, а после перезапуска слой молча сжимался до 5×.
        const newScale = Math.max(0.05, Math.min(5, t.startScale * ratio))
        const newW = (swapped ? canvasH : canvasW) * newScale
        const newH = (swapped ? canvasW : canvasH) * newScale
        let newOffsetX = t.startOffsetX
        let newOffsetY = t.startOffsetY
        if (t.mode === 'tl') { newOffsetX = t.anchorX - newW; newOffsetY = t.anchorY - newH }
        else if (t.mode === 'tr') { newOffsetX = t.anchorX; newOffsetY = t.anchorY - newH }
        else if (t.mode === 'bl') { newOffsetX = t.anchorX - newW; newOffsetY = t.anchorY }
        else if (t.mode === 'br') { newOffsetX = t.anchorX; newOffsetY = t.anchorY }
        // Offsets refer to the unrotated top-left; handles use the rotated bounds.
        updateLayer(activeMeta.id, {
          scale: newScale,
          offsetX: newOffsetX + (newW - canvasW * newScale) / 2,
          offsetY: newOffsetY + (newH - canvasH * newScale) / 2,
        })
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
        cropBounds(start, endX, endY, ratio),
      )
      return
    }

    if (!drawingRef.current) return
    const pt = layerTransform(activeMeta,canvasW,canvasH).inverse(mainPt.x,mainPt.y)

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
      const transform = layerTransform(activeMeta,canvasW,canvasH)
      const mainStart = transform.project(start.x,start.y)
      const mainPtLayer = transform.project(pt.x,pt.y)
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
  }, [ratio, getActiveCtx, layers, activeLayerId, tool, brushColor, brushSize, brushOpacity, canvasW, canvasH, zoom, getCanvasCoords, doComposite, updateLayer, shapeFill, saveMetaUndo])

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
      const rect = cropBounds(start, endX, endY, ratio)
      // Мелкое выделение (< 4 px) не считаем — оверлей чистится эффектом.
      setCropRect(rect.w >= 4 && rect.h >= 4 ? rect : null)
      return
    }
    if (!drawingRef.current) return
    drawingRef.current = false
    const mainPt = getCanvasCoords(e)
    const activeMeta = layers.find((l) => l.id === activeLayerId)
    if (!activeMeta) return
    const pt = layerTransform(activeMeta,canvasW,canvasH).inverse(mainPt.x,mainPt.y)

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
  }, [ratio, getActiveCtx, layers, activeLayerId, tool, brushColor, brushSize, brushOpacity, canvasW, canvasH, getCanvasCoords, doComposite, shapeFill])

  // ─── Пан средней кнопкой (на контейнере — можно тянуть и вокруг холста) ──
  // (правка 1345) одна ветка на всех зумах — трансформ холста: scroll-ветка
  // работала только пока контейнер НЕ переполнен (малый зум), а на близком
  // приближении flex-центрирование с overflow давало snap-значения scrollLeft,
  // и перемещение «вставало». Трансформ-ветка от переполнения не зависит.

  const onContainerPointerDown = useCallback((e: React.PointerEvent) => {
    if (e.button !== 1 && !(space.current && e.button === 0)) return
    e.preventDefault()
    panningRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      startOffsetX: panOffsetRef.current.x,
      startOffsetY: panOffsetRef.current.y,
    }
    setIsPanning(true)
    autoFit.current = false
    try {
      ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
    } catch { /* ignore */ }
  }, [])

  const onContainerPointerMove = useCallback((e: React.PointerEvent) => {
    const p = panningRef.current
    if (!p) return
    // (правка 1345) Кнопку могли отпустить без pointerup (auxclick/смена
    // фокуса) — пан завершается, а не залипает.
    if (!(e.buttons & 4) && !(e.buttons & 1)) {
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
    const layerPt = layerTransform(activeMeta,canvasW,canvasH).inverse(textOverlay.x,textOverlay.y)
    ctx.save()
    ctx.translate(layerPt.x,layerPt.y)
    ctx.rotate(-(activeMeta.turns ?? 0)*Math.PI/2)
    ctx.fillStyle = brushColor
    ctx.globalAlpha = brushOpacity / 100
    // (правка 1393) Семейства с пробелами (Times New Roman, Courier New)
    // требуют кавычек в canvas-шорткате; без них браузер игнорировал font.
    ctx.font = `${italic ? 'italic ' : ''}${bold ? 'bold ' : ''}${fontSize}px "${fontFamily.replace(/"/g, '')}"`
    ctx.textAlign = align
    ctx.textBaseline = 'top'
    ctx.fillText(textOverlay.value, 0, 0)
    if (underline) {
      const width = ctx.measureText(textOverlay.value).width
      ctx.fillRect(-width * (align === 'center' ? .5 : align === 'right' ? 1 : 0), fontSize, width, Math.max(1,fontSize/18))
    }
    ctx.restore()
    ctx.globalAlpha = 1
    doComposite()
    forceTick()
    setTextOverlay(null)
  }, [canvasW,canvasH,bold,italic,underline,align,textOverlay, getActiveCtx, layers, activeLayerId, brushColor, brushOpacity, fontSize, fontFamily, saveUndo, doComposite])

  // ─── Горячие клавиши ─────────────────────────────────────────────────────

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // (правка 1394) Пока открыт любой диалог, глобальные хоткеи не должны
      // трогать холст под ним: Backspace/Delete иначе очищал активный слой.
      const modalOpen = newDialogOpen || sizeDialogOpen || adjOpen || sharpOpen || galleryPickerOpen
      if (textOverlay || modalOpen) return
      if (switching || assetFile || document.querySelector('[role="dialog"]')) return
      const target = e.target as HTMLElement
      const tag = target.tagName
      // (правка 1349) Ctrl+Z глотают только ТЕКСТОВЫЕ поля: ползунки (range)
      // и чекбоксы оставляют undo студии — раньше любой INPUT блокировал
      // горячую клавишу, и после ползунка свойств Ctrl+Z «мер».
      const isTextEntry =
        tag === 'TEXTAREA' || tag === 'SELECT' ||
        (tag === 'INPUT' && !['range', 'checkbox', 'radio', 'button', 'file', 'color'].includes((target as HTMLInputElement).type))
      if (isTextEntry || target.isContentEditable) return
      if (e.key === 'Tab' && (tag === 'BODY' || tag === 'CANVAS')) {
        e.preventDefault(); setFocusMode(v => !v); return
      }
      if (e.code === 'Space' && tag !== 'BUTTON' && tag !== 'SUMMARY') { e.preventDefault(); space.current = true; return }
      if (e.key === 'Escape') { setLayerMenu(false); setFocusMode(false); setCropRect(null); return }
      if (welcome || layerMenu) return
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        if (e.shiftKey) redo()
        else undo()
        return
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return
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
    const release = (e: KeyboardEvent | Event) => { if (!('code' in e) || e.code === 'Space') space.current = false }
    window.addEventListener('keyup', release)
    window.addEventListener('blur', release)
    return () => {
      window.removeEventListener('keydown', handler)
      window.removeEventListener('keyup', release)
      window.removeEventListener('blur', release)
    }
  }, [switching,welcome,layerMenu,assetFile,undo, redo, clearLayer, textOverlay, newDialogOpen, sizeDialogOpen, adjOpen, sharpOpen, galleryPickerOpen])

  // ─── Render ──────────────────────────────────────────────────────────────

  const currentTool = TOOLS.find((t) => t.id === tool)

  const layer = activeLayerMeta
  const index = layers.findIndex(l => l.id === activeLayerId)
  const below = layers[index - 1]
  const canMerge = layer && below && [layer, below].every(l => l.visible && !l.locked && l.blendMode === 'source-over')
  const mergeDown = () => {
    if (!layer || !canMerge) return
    const snapshot = snapshotDocument()
    if (!snapshot) { warnHistoryTooBig(); return }
    const canvas = document.createElement('canvas')
    canvas.width = canvasW
    canvas.height = canvasH
    const ctx = canvas.getContext('2d')!
    const map = layerCanvasesRef.current
    compositeLayers(ctx, [below, layer], map, canvasW, canvasH)
    pushUndo(snapshot)
    lastMetaHistoryRef.current = null
    map.set(below.id, {canvas,ctx})
    map.delete(layer.id)
    const next = [...layers]
    next.splice(index-1, 2, {...below, opacity:100, scale:1, offsetX:0, offsetY:0, turns:0})
    setLayers(next)
    setActiveLayerId(below.id)
    forceTick()
  }
  const rotateLayer = () => {
    if (!layer || layer.locked) return
    updateLayerWithHistory(layer.id, {turns: ((layer.turns ?? 0)+1)%4})
  }
  const reorder = (id: string, target: number) => {
    const from = layers.findIndex(l => l.id === id)
    if (from < 0 || from === target || layers[from].locked) return
    pushMetaUndo()
    const next = [...layers]
    next.splice(target, 0, ...next.splice(from, 1))
    setLayers(next)
  }
  const editLayer = (patch: Partial<LayerMeta>, key?:string) => {
    if (layer && !layer.locked) updateLayerWithHistory(layer.id, patch, key && `${key}:${layer.id}`)
  }
  const resetEffects = () => {
    setAdj({...ADJUSTMENT_NEUTRAL}); setTone(neutralTone); setSharpAmount(60)
  }
  const showEffect = (kind: 'light' | 'sharp') => {
    resetEffects(); setSplit(0); setOriginal(false); setRightHidden(false); setFocusMode(false)
    setCropRect(null); setLayerMenu(false)
    setAdjOpen(kind === 'light'); setSharpOpen(kind === 'sharp')
  }
  const closeEffect = () => { setAdjOpen(false); setSharpOpen(false) }
  const newCanvas = () => { setNewConfirmOpen(false); setNewDialogOpen(true) }
  const openImage = () => fileInputRef.current?.click()
  const openResize = () => { setSizeW(String(canvasW)); setSizeH(String(canvasH)); setSizeDialogOpen(true) }
  const imageCommands = <>
    <button onClick={openResize}><ScalingIcon/>{tt('Размер холста')}</button>
    <button onClick={rotateCanvas}><RotateCwIcon/>{tt('Поворот 90°')}</button>
    <button onClick={mirrorCanvas}><FlipHorizontal2Icon/>{tt('Зеркало')}</button>
  </>
  const groups: [string, EditorTool[]][] = [
    [tt('Основные'), ['move','crop']], [tt('Рисование'), ['brush','eraser','fill','eyedropper']],
    [tt('Объекты'), ['text','rect','ellipse','line']],
  ]
  const tips: Record<EditorTool,string> = {
    move:tt('Перетащите слой или потяните за угол'), crop:tt('Выделите область на холсте'),
    brush:tt('Рисование на выбранном слое'), eraser:tt('Стирание до прозрачности'),
    fill:tt('Заливка области одного цвета'), eyedropper:tt('Выберите цвет на холсте'),
    text:tt('Щёлкните на холсте и введите текст'), line:tt('Протяните линию'),
    rect:tt('Потяните от угла к углу'), ellipse:tt('Потяните от угла к углу'),
  }
  const presets = [
    {label:tt('Оригинал'), values:ADJUSTMENT_NEUTRAL},
    {label:tt('Кино'), values:{exposure:96,contrast:120,saturation:82,hue:-5}},
    {label:tt('Ярко'), values:{exposure:107,contrast:110,saturation:126,hue:0}},
    {label:tt('Ч/Б'), values:{exposure:103,contrast:118,saturation:0,hue:0}},
  ]
  const effectDisabled = !layer?.visible || layer.locked || welcome
  const hideSides = focusMode && !editing
  const recentList = recents.length > 0 && <div className="pe-recent">
    <strong>{tt('Недавние проекты')}</strong>
    {recents.map(r => <div key={r.key}>
      <button onClick={() => void restoreRecent(r)} title={new Date(r.time).toLocaleString()}><img width="30" height="30" src={r.thumb} alt=""/><span>{r.name}</span></button>
      <button title={tt('Удалить из недавних')} onClick={async () => {
        if (window.confirm(tt('Удалить сохранённую копию проекта?')) && await updateRecent(r)) setRecents(await recentProjects())
      }}>×</button>
    </div>)}
  </div>
  return (
    <div ref={editorRoot} inert={switching} className="pe h-full w-full flex flex-col bg-[var(--surface-1)] text-foreground overflow-hidden"
      onPointerDownCapture={e => { if (!(e.target as Element).closest('.pe-layer-menu,.pe-more')) setLayerMenu(false) }}>
      <input ref={fileInputRef} type="file" accept="image/*" hidden onChange={e => {
        const file = e.target.files?.[0]; if (file) handleImport(file); e.target.value = ''
      }}/>
      {assetFile && <AssetCreateDialog open initialFile={assetFile} onOpenChange={open => {if (!open) setAssetFile(null)}}/>}
      <div className="pe-top pe-controls" inert={!mounted || editing}>
        <EditorMenu label={tt('Файл')}>
          <button onClick={newCanvas}><FileIcon/>{tt('Новый холст')}</button>
          <button onClick={openImage}><UploadIcon/>{tt('Импорт')}</button>
          <button onClick={openGalleryPicker}><ImagesIcon/>{tt('Из галереи')}</button>
          {recentList}
        </EditorMenu>
        <EditorMenu label={tt('Правка')}>
          <button onClick={undo}><Undo2Icon/>{tt('Отменить')} · Ctrl+Z</button>
          <button onClick={redo}><Redo2Icon/>{tt('Повторить')} · Ctrl+Shift+Z</button>
          <button disabled={layer?.locked} onClick={clearLayer}><Trash2Icon/>{tt('Очистить слой')}</button>
        </EditorMenu>
        <EditorMenu label={tt('Изображение')}>{imageCommands}</EditorMenu>
        <button title={tt('Отменить (Ctrl+Z)')} onClick={undo}><Undo2Icon/></button>
        <button title={tt('Повторить (Ctrl+Shift+Z)')} onClick={redo}><Redo2Icon/></button>
        <div className="pe-actions" inert={saving || welcome}>
          <EditorMenu label={tt('Отправить в…')}>
            {Object.entries({video:tt('Видео · первый кадр'),photo:tt('Изображения · референс'),refine:tt('Refine'),upscale:tt('Апскейл'),asset:tt('Ассеты'),board:tt('Доска')}).map(([id,label]) =>
              <button key={id} onClick={() => void handleSaveToGallery(id)}><SendIcon/>{label}</button>)}
          </EditorMenu>
          <button onClick={() => void handleSaveToGallery()}><GalleryHorizontalIcon/>{saving ? tt('Сохранение…') : tt('В галерею')}</button>
          <EditorMenu label={tt('Экспорт')}>
            <label>PNG <select aria-label={tt('Размер экспортной картинки')} value={exportScale} onChange={e => setExportScale(+e.target.value)}>
              {[1,2,4].map(n => <option key={n} value={n}>×{n} · {canvasW*n} × {canvasH*n}</option>)}
            </select></label>
            <button onClick={handleExport}><DownloadIcon/>{tt('Скачать PNG')}</button>
          </EditorMenu>
        </div>
      </div>
      {!hideSides && !welcome && <div className="pe-context pe-controls">
        <strong>{editing ? (sharpOpen ? tt('Резкость') : tt('Коррекция')) : currentTool && tt(currentTool.label)}</strong>
        {editing ? <><span>{layer?.name}</span><button onClick={closeEffect}>{tt('Отмена')}</button></> : <>
          {tool === 'crop' && <>
            <select aria-label={tt('Пропорции')} value={ratio} onChange={e => {setRatio(+e.target.value);setCropRect(null)}}>
              <option value={0}>{tt('Свободно')}</option>
              {['1:1','16:9','9:16','4:3','3:2','4:5'].map(r => {const [a,b] = r.split(':').map(Number); return <option key={r} value={a/b}>{r}</option>})}
            </select>
            {cropRect ? <><span>{Math.round(cropRect.w)} × {Math.round(cropRect.h)}</span><button className="pe-primary" onClick={applyCrop}>{tt('Применить')}</button></> : tips.crop}
            <button onClick={() => {setCropRect(null);setTool('move')}}>{tt('Отмена')}</button>
          </>}
          {tool === 'move' && <>{tips.move}<button onClick={rotateCanvas} title={tt('Поворот 90°')}><RotateCwIcon/></button><button onClick={mirrorCanvas} title={tt('Зеркало')}><FlipHorizontal2Icon/></button></>}
          {!['move','crop','eraser'].includes(tool) && <label>{tt('Цвет')}<input type="color" value={brushColor} onChange={e => setBrushColor(e.target.value)}/><input key={brushColor} aria-label="HEX" defaultValue={brushColor} maxLength={7} onBlur={e => {
            if (/^#[\da-f]{6}$/i.test(e.target.value)) setBrushColor(e.target.value); else e.target.value=brushColor
          }} onKeyDown={e => {if (e.key==='Enter') e.currentTarget.blur()}}/></label>}
          {tool === 'text' && <>
            <select aria-label={tt('Шрифт')} value={fontFamily} onChange={e => setFontFamily(e.target.value)}>{FONTS.map(f => <option key={f}>{f}</option>)}</select>
            <Dial label={tt('Размер шрифта')} min={1} max={512} value={fontSize} reset={48} change={setFontSize} unit="px"/>
            <button aria-pressed={bold} onClick={() => setBold(!bold)}><b>B</b></button><button aria-pressed={italic} onClick={() => setItalic(!italic)}><i>I</i></button><button aria-pressed={underline} onClick={() => setUnderline(!underline)}><u>U</u></button>
            <select aria-label={tt('Выравнивание')} value={align} onChange={e => setAlign(e.target.value as typeof align)}><option value="left">{tt('Слева')}</option><option value="center">{tt('По центру')}</option><option value="right">{tt('Справа')}</option></select>
          </>}
          {['brush','eraser','rect','ellipse','line'].includes(tool) && <Dial label={tt('Размер')} value={brushSize} min={1} max={200} reset={20} change={setBrushSize} unit="px"/>}
          {!['move','crop','eyedropper','fill'].includes(tool) && <Dial label={tt('Непрозрачность')} value={brushOpacity} min={0} max={100} reset={100} change={setBrushOpacity} unit="%"/>}
          {(tool==='rect'||tool==='ellipse') && <label><input type="checkbox" checked={shapeFill} onChange={e => setShapeFill(e.target.checked)}/>{tt('Заливка фигуры')}</label>}
          {['fill','eyedropper'].includes(tool) && tips[tool]}
        </>}
      </div>}
      {/* (правка 1390) silent-fail больше нет: если оба хранилища не записали
          проект, пользователь видит предупреждение всё время сессии. */}
      {persistFailed && (
        <div className="px-3 py-1.5 text-[11px] text-warning bg-warning/10 border-b border-warning/30 shrink-0">
          {tt('Не удалось сохранить проект — работа может пропасть после перезагрузки')}
        </div>
      )}

      <div className="pe-body" data-editing={editing}>
        {!hideSides && <div className="pe-tools pe-controls" data-compact={compact} inert={editing}>
          <button title={tt('Панель инструментов')} onClick={() => setCompact(!compact)}><PanelLeftIcon/><span>{tt('Инструменты')}</span></button>
          {groups.map(([label,ids]) => <div className="pe-section" key={label}>
            <small>{label}</small>
            {ids.map(id => {
              const item = TOOLS.find(t => t.id===id)!
              const Icon = item.icon
              return <button key={id} aria-pressed={tool===id} title={tt(item.label)+' ('+item.key+') · '+tips[id]} onClick={e => {setTool(id);setWelcome(false);if(e.detail) mainCanvasRef.current?.focus()}}>
                <Icon/><span>{id==='move'?tt('Перемещение'):tt(item.label)}</span><kbd>{item.key}</kbd>
              </button>
            })}
          </div>)}
          <div className="pe-section"><small>{tt('Обработка')}</small>
            <button title={tt('Коррекция')} disabled={effectDisabled} aria-pressed={adjOpen} onClick={() => showEffect('light')}><SlidersHorizontalIcon/><span>{tt('Коррекция')}</span></button>
            <button title={tt('Резкость')} disabled={effectDisabled} aria-pressed={sharpOpen} onClick={() => showEffect('sharp')}><FocusIcon/><span>{tt('Резкость')}</span></button>
          </div>
        </div>}
        <div
          ref={viewportRef}
          className="flex-1 min-w-0 overflow-hidden relative"
          style={{background: 'var(--pe-desk)', cursor: isPanning ? 'grabbing' : 'grab'}}
          onDragOver={e => {if(e.dataTransfer.types.includes('Files')) e.preventDefault()}}
          onDrop={e => {e.preventDefault();if(mounted && !busy) for(const f of Array.from(e.dataTransfer.files)) if(f.type.startsWith('image/')) handleImport(f)}}
          onPointerMoveCapture={e => {
            if (!pointerReadout.current || !mainCanvasRef.current) return
            const p=getCanvasCoords(e)
            pointerReadout.current.textContent=p.x>=0&&p.x<canvasW&&p.y>=0&&p.y<canvasH?'X '+Math.floor(p.x)+'   Y '+Math.floor(p.y):''
          }}
          title={tt('Средняя кнопка — перемещение, колесо — масштаб')}
          onPointerDown={onContainerPointerDown}
          onPointerMove={onContainerPointerMove}
          onPointerUp={onContainerPointerUp}
          onPointerLeave={onContainerPointerUp}
          onAuxClick={(e) => { if (e.button === 1) e.preventDefault() }} // (правка 1336) автоскролл/вставка по средней кнопке
        >
          {mounted && welcome && <div className="pe-welcome pe-controls">
            <PaletteIcon/><strong>{tt('Начните редактирование')}</strong>
            <span>{tt('Перетащите изображение или нажмите Ctrl+V')}</span>
            <div><button className="pe-primary" onClick={openImage}><UploadIcon/>{tt('Открыть фото')}</button><button onClick={openGalleryPicker}><ImagesIcon/>{tt('Из галереи')}</button></div>
            <button onClick={newCanvas}><FileIcon/>{tt('Новый холст')}</button>
            {recentList}
          </div>}
          {mounted && (
            /* (правка 1349) Холст — трансформ translate(pan) scale(zoom), начало
               координат 0,0: зум к курсору точен на любом масштабе, пан не
               зависит от того, переполнен контейнер или нет. */
            <div
              className="absolute left-0 top-0 pe-paper"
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
                tabIndex={-1}
                width={canvasW}
                height={canvasH}
                className="absolute inset-0 w-full h-full"
                style={{
                  imageRendering: zoom >= 2 ? 'pixelated' : 'auto',
                  clipPath: editing && !original ? `inset(0 ${100-split}% 0 0)` : undefined,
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
                hidden={editing}
                width={canvasW}
                height={canvasH}
                className="absolute inset-0 w-full h-full pointer-events-none"
              />
              {editing && <>
                <canvas ref={adjOpen ? adjPreviewRef : sharpPreviewRef} className="absolute inset-0 w-full h-full pointer-events-none" style={{opacity:original?0:1,clipPath:'inset(0 0 0 '+split+'%)'}}/>
                {!!split && !original && <div className="pe-split" style={{left:split+'%',width:2/zoom}} onPointerDown={e => {e.stopPropagation(); e.currentTarget.setPointerCapture(e.pointerId)}} onPointerMove={e => {
                  if(e.currentTarget.hasPointerCapture(e.pointerId)) setSplit(Math.max(1,Math.min(99,getCanvasCoords(e).x*100/canvasW)))
                }}/>}
              </>}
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
                      fontWeight:bold?'bold':'normal',fontStyle:italic?'italic':'normal',textDecoration:underline?'underline':'none',
                      textAlign:align,transform:align==='center'?'translateX(-50%)':align==='right'?'translateX(-100%)':undefined,
                      minWidth: 100,
                      lineHeight: 1,
                    }}
                  />
                </div>
              )}
            </div>
          )}
        </div>

        {(!welcome && !rightHidden && !hideSides || editing) && <aside className="pe-side pe-controls" style={{width:panelWidth}}>
          <div className="pe-resize" onPointerDown={e => { e.currentTarget.setPointerCapture(e.pointerId) }} onPointerMove={e => {
            if (e.currentTarget.hasPointerCapture(e.pointerId)) setPanelWidth(Math.max(256,Math.min(420,e.currentTarget.parentElement!.getBoundingClientRect().right-e.clientX)))
          }}/>
          {editing ? <>
            <div className="pe-group pe-effects">
              <canvas ref={histogram} width={256} height={64} className="pe-hist" aria-label={tt('Гистограмма')}/>
              <button className="pe-hold" onPointerDown={e => {e.currentTarget.setPointerCapture(e.pointerId);setOriginal(true)}} onLostPointerCapture={() => setOriginal(false)} onPointerUp={() => setOriginal(false)} onBlur={() => setOriginal(false)} onKeyDown={e => {if(e.key===' ') setOriginal(true)}} onKeyUp={() => setOriginal(false)}><EyeIcon/>{tt('Удерживайте для сравнения')}</button>
              <label><input type="checkbox" checked={!!split} onChange={e => setSplit(e.target.checked?50:0)}/>{tt('До / После')}</label>
              {split>0 && <input type="range" min={1} max={99} value={split} aria-label={tt('До / После')} onChange={e => setSplit(+e.target.value)}/>}
              {sharpOpen ? <Dial label={tt('Резкость')} min={0} max={200} value={sharpAmount} change={setSharpAmount} reset={60} unit="%"/> : <>
                <div className="pe-presets">{presets.map(p => <button key={p.label} onClick={() => {setAdj(p.values);setTone(neutralTone)}}>
                  {layer && thumbnails[layer.id] && <img alt="" src={thumbnails[layer.id]} style={{filter:adjustmentFilterString(p.values)}}/>}{p.label}
                </button>)}</div>
                {ADJ_SLIDERS.map(({key,label}) => <Dial key={key} label={tt(label)} {...ADJUSTMENT_LIMITS[key]} value={adj[key]} reset={ADJUSTMENT_NEUTRAL[key]} change={v => setAdj(a => ({...a,[key]:v}))} unit={key==='hue'?'°':'%'}/>)}
                {(['shadows','highlights','temperature'] as const).map((key,i) => <Dial key={key} label={[tt('Тени'),tt('Светлые участки'),tt('Температура')][i]} min={-100} max={100} value={tone[key]} reset={0} change={v => setTone(t => ({...t,[key]:v}))}/>)}
              </>}
              <button onClick={resetEffects}>{tt('Сброс')}</button>
            </div>
            <div className="pe-row"><button onClick={closeEffect}>{tt('Отмена')}</button><button className="pe-primary" onClick={adjOpen ? applyAdjustments : sharpenActive}>{tt('Применить')}</button></div>
          </> : <>
            {layer && <details className="pe-props" open>
              <summary>{tt('Свойства слоя')}<ChevronDownIcon/></summary>
              <fieldset disabled={layer.locked} className="pe-group" key={layer.id}>
                <div className="pe-row">{(['offsetX','offsetY'] as const).map((key,i) => <label key={key}>{i?'Y':'X'}<input key={Math.round(layer[key])} type="number" defaultValue={Math.round(layer[key])} onKeyDown={e => {if(e.key==='Enter')e.currentTarget.blur()}} onBlur={e => {if(e.target.value)editLayer({[key]:+e.target.value},key)}} /></label>)}
                  <button title={`${tt('Повернуть слой на 90°')} · ${(layer.turns ?? 0)*90}°`} onClick={rotateLayer}><RotateCwIcon/></button>
                  <button onClick={() => editLayer({offsetX:0,offsetY:0,scale:1,turns:0})}>{tt('Сброс')}</button></div>
                <Dial label={tt('Масштаб слоя')} min={5} max={500} value={Math.round(layer.scale*100)} reset={100} unit="%" change={v => {
                  const d = (layer.scale-v/100)/2
                  editLayer({scale:v/100,offsetX:layer.offsetX+canvasW*d,offsetY:layer.offsetY+canvasH*d},'scale')
                }}/>
                <select aria-label={tt('Режим наложения')} value={layer.blendMode} onChange={e => editLayer({blendMode:e.target.value as BlendMode})}>{BLEND_MODES.map(b => <option key={b.value} value={b.value}>{tt(b.label)}</option>)}</select>
                <Dial label={tt('Непрозрачность слоя')} min={0} max={100} value={layer.opacity} reset={100} unit="%" change={v => editLayer({opacity:v},'opacity')}/>
              </fieldset>
            </details>}
            <div className="pe-row"><strong>{tt('Слои')} · {layers.length}</strong><button onClick={addLayer}><PlusIcon/>{tt('Слой')}</button></div>
            <div className="pe-list">
              {[...layers].reverse().map((l,i) => <div key={l.id} className="pe-layer" data-active={layer?.id===l.id}
                onClick={() => setActiveLayerId(l.id)} onContextMenu={e => {e.preventDefault();setActiveLayerId(l.id);setLayerMenu(true)}}
                draggable={!l.locked && !renaming} onDragStart={e => {e.dataTransfer.setData('application/x-h3-layer',l.id);e.dataTransfer.effectAllowed='move'}}
                onDragOver={e => {if(e.dataTransfer.types.includes('application/x-h3-layer')){e.preventDefault();e.currentTarget.dataset.over='true'}}}
                onDragLeave={e => delete e.currentTarget.dataset.over}
                onDrop={e => {e.preventDefault();delete e.currentTarget.dataset.over;reorder(e.dataTransfer.getData('application/x-h3-layer'),layers.length-i-1)}}>
                <button title={tt('Видимость')} onClick={e => {e.stopPropagation();updateLayerWithHistory(l.id,{visible:!l.visible})}}>{l.visible?<EyeIcon/>:<EyeOffIcon/>}</button>
                {thumbnails[l.id] && <img alt="" draggable={false} style={{transform:`rotate(${(l.turns ?? 0)*90}deg)`}} src={thumbnails[l.id]}/>}
                {renaming===l.id ? <input autoFocus defaultValue={l.name} maxLength={80} onFocus={e => e.target.select()} onKeyDown={e => {
                  if (e.key==='Enter') e.currentTarget.blur()
                  if (e.key==='Escape') {e.currentTarget.value=l.name;e.currentTarget.blur()}
                }} onBlur={e => {updateLayerWithHistory(l.id,{name:e.target.value.trim()||l.name});setRenaming(null)}}/> :
                  <button className="pe-name" title={l.name} onDoubleClick={() => setRenaming(l.id)}><span>{l.name}</span></button>}
                <button aria-pressed={!!l.locked} title={l.locked?tt('Разблокировать'):tt('Заблокировать')} onClick={() => updateLayerWithHistory(l.id,{locked:!l.locked})}>{l.locked?<LockIcon/>:<LockOpenIcon/>}</button>
              </div>)}
            </div>
            {layer && <div className="pe-row pe-layer-actions">
              <button disabled={layer.locked || index===layers.length-1} title={tt('Выше')} onClick={() => moveLayer(layer.id,'up')}><ChevronUpIcon/></button>
              <button disabled={layer.locked || index===0} title={tt('Ниже')} onClick={() => moveLayer(layer.id,'down')}><ChevronDownIcon/></button>
              <button title={tt('Дублировать')} onClick={() => duplicateLayer(layer.id)}><CopyIcon/></button>
              <button title={tt('Удалить')} disabled={layers.length<2 || layer.locked} onClick={() => deleteLayer(layer.id)}><Trash2Icon/></button>
              <button className="pe-more" title={tt('Действия со слоем')} onClick={() => setLayerMenu(!layerMenu)}><MoreHorizontalIcon/></button>
              {layerMenu && <div className="pe-menu pe-layer-menu" onClick={() => setLayerMenu(false)}>
                <button onClick={() => setRenaming(layer.id)}>{tt('Переименовать')}</button>
                <button onClick={() => duplicateLayer(layer.id)}>{tt('Дублировать')}</button>
                <button disabled={!canMerge} title={tt('Два видимых незаблокированных слоя с обычным наложением')} onClick={mergeDown}>{tt('Объединить с нижним')}</button>
                <button disabled={layer.locked} onClick={clearLayer}>{tt('Очистить слой')}</button>
                <button disabled={layer.locked || layers.length===1} onClick={() => deleteLayer(layer.id)}>{tt('Удалить')}</button>
              </div>}
            </div>}
          </>}
        </aside>}
      </div>
      <div className="pe-status pe-controls">
        <span>{canvasW} × {canvasH} px</span><span ref={pointerReadout}/>
        <div className="pe-actions">
          <button title={tt('Уменьшить')} onClick={() => applyZoomAt(zoomRef.current / 1.25)}><ZoomOutIcon/></button>
          <button onClick={() => applyZoomAt(1)} title="100%">{Math.round(zoom*100)}%</button>
          <button title={tt('Увеличить')} onClick={() => applyZoomAt(zoomRef.current * 1.25)}><ZoomInIcon/></button>
          <button title={tt('Уместить холст в окно')} onClick={fitToView}><MaximizeIcon/>{tt('Вписать')}</button>
          <button aria-pressed={showGrid} title={tt('Сетка')} onClick={() => setShowGrid(!showGrid)}><Grid3x3Icon/></button>
          <button disabled={editing} aria-pressed={!rightHidden} title={tt('Слои')} onClick={() => {setFocusMode(false); setRightHidden(!rightHidden)}}><PanelRightIcon/></button>
          <button disabled={editing} title={tt('Скрыть панели')+' · Tab'} onClick={() => setFocusMode(!focusMode)}><PanelLeftIcon/></button>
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
                {tt('Текущий проект останется в «Недавних». Хранятся три последние копии. Создать новый холст?')}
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
                  {tt('Создать')}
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
