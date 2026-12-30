'use client'

/**
 * (правка 1221) Канвас «Доски»: окно просмотра, жесты и приём внешнего контента.
 *
 * Что здесь живёт:
 *  • плавный зум: стор держит `viewport` (нарисовано) и `targetViewport` (цель),
 *    компонент крутит rAF-петлю, пока они не совпадут;
 *  • culling: за пределами вьюпорта DOM-узлов элементов нет — только так доска
 *    тянет сотни карточек (`visibleWorldRect` + `intersects`);
 *  • рамка выделения (marquee), рисование фигуры протяжкой, дорисовка стрелки;
 *  • клавиши: Delete/Backspace, Ctrl+C/X/V, Ctrl+D, Ctrl+A, стрелки, Escape,
 *    +/−/0/F, N/T/R/O/A (правка 1237 — буфер копирования объектов доски);
 *  • drop: картинки и видео из галерей студии (те же MIME, что у зон референсов)
 *    и файлы из Проводника.
 *
 * КОНВЕКЦИЯ ЖЕСТА (правка 1221 — по просьбе пользователя). КОЛЕСО МЫШИ = ЗУМ к
 * курсору. Ctrl/Cmd/Alt + колесо — тот же зум (на тачпаде pinch приходит как
 * ctrl+wheel, так что оба способа работают). Shift + колесо и горизонтальный
 * скролл = ПАН по горизонтали; перемещение доской вверх/вниз — средняя кнопка
 * мыши, пробел или Alt + перетаскивание, а также клавиши +/−/0/F в тулбаре.
 *
 * ВСЕ экранные координаты — из ОДНОЙ системы: `getBoundingClientRect()` и
 * `clientX/clientY`, но ПЕРЕСЧИТАННЫЕ в CSS-пиксели элемента. Интерфейс студии
 * рисуется с масштабом (`src/lib/ui-scale.ts`, по умолчанию 80 %), и в веб-
 * превью это CSS `zoom` на документ-элементе: тогда `clientX` и
 * `getBoundingClientRect()` приходят в ЭКРАННЫХ px, а `left/top` дочерних узлов
 * (рамка выделения, оверлей стрелки) живут в CSS-px элемента. Без деления на
 * фактор рамка выделения и точка зума уезжают к верхнему левому углу, а
 * карточка получается меньше, чем задумано (правка 1223). В Electron масштаб
 * делает нативный zoom Chromium — там фактор равен 1, и всё остаётся как есть.
 */
import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  BOARD_GRID_STEP,
  boardUiFx,
  clampZoom,
  edgePoint,
  intersects,
  normalizeRect,
  screenToWorld,
  visibleWorldRect,
  worldToScreen,
  type BoardPoint,
  type BoardRect,
} from '@/lib/board-geometry'
import { isLocked, itemBounds, useBoardStore, visibleOnBoard, type BoardItem, type BoardMediaRef } from '@/lib/board-store'
import { createBoardLayout } from '@/lib/board-rules'
import { cn } from '@/lib/utils'
import { pickMediaFiles, readDragMedia } from './board-media'
import { toneStyle } from './board-tone'
import { BoardItemView, BoardPreviewZoom } from './board-item'
import { ActiveFrame } from './card-strip'

/**
 * (правка 1227) «Сейчас печатают в поле» — но НЕ если поле только для чтения.
 *
 * Заметка и надпись держат `readOnly`, пока объект не в правке (правка 1225:
 * одинарный клик по такому объекту выделяет и переносит его). Прежний фильтр
 * считал такое поле «печатью», и у выбранной заметки не работали Delete,
 * Ctrl+D, стрелки и пробел-пан — объекты нельзя было удалить клавиатурой.
 */
function isTypingTarget(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null
  if (!el) return false
  const field = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA'
  if (field && (el as HTMLInputElement).readOnly) return false
  return field || el.isContentEditable
}

type CanvasDragKind = 'pan' | 'marquee' | 'shape'

interface CanvasDrag {
  kind: CanvasDragKind
  /** Shift/Ctrl — добавить к выделению, а не заменить */
  additive: boolean
  /** стартовая точка указателя в экранных CSS-px относительно канваса */
  startScreen: BoardPoint
  /** стартовая точка в world-px (для рисования фигур) */
  startWorld: BoardPoint
  lastScreen: BoardPoint
}

interface Props {
  onDropMedia: (media: BoardMediaRef, at: BoardPoint) => void
  onDropFiles: (files: File[], at: BoardPoint) => void
}

/**
 * Фактор между экранными px и CSS-px канваса: 1 в Electron (масштаб делает
 * нативный zoom Chromium) и 0.8 в веб-превью, где ui-scale рисует CSS `zoom`
 * на документ-элементе (правка 1223).
 */
function canvasScale(el: HTMLElement): number {
  const cw = el.clientWidth
  const ch = el.clientHeight
  if (!(cw > 0) || !(ch > 0)) return 1
  const r = el.getBoundingClientRect()
  const fx = r.width / cw
  const fy = r.height / ch
  // масштаб обязан быть одинаковым по обеим осям; всё странное считаем
  // отсутствующим (на ноль делить нельзя)
  if (!(fx > 0.2 && fx < 5) || !(fy > 0.2 && fy < 5) || Math.abs(fx - fy) > 0.05) return 1
  return fx
}

/** Экранные координаты указателя относительно канваса — в CSS-px элемента. */
function localPoint(el: HTMLElement, clientX: number, clientY: number): BoardPoint {
  const r = el.getBoundingClientRect()
  const f = canvasScale(el)
  return { x: (clientX - r.left) / f, y: (clientY - r.top) / f }
}

/** Захват указателя: бросает исключение, если он уже отпущен/захвачен. */
function capturePointer(el: HTMLElement, pointerId: number) {
  try {
    el.setPointerCapture(pointerId)
  } catch {
    /* жест продолжится без захвата */
  }
}

function rectFromPoints(a: BoardPoint, b: BoardPoint): BoardRect {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) }
}

/* (правка 1225) размеры заметки и надписи — доля от ширины окна, как у карточек
   медиа: раньше это были фиксированные 220×140 и 280×40 world-px, и рядом с
   картинкой на 790 px они выгляли заметками из записной книжки. */
const NOTE_SHARE = 0.32
const NOTE_MIN_W = 300
const NOTE_MAX_W = 1000
const TEXT_SHARE = 0.42
const TEXT_MIN_W = 340
const TEXT_MAX_W = 1100

/** мир, пересчитанный под текущий зум: 1 world-px × zoom = 1 экранный px. */
function viewWidth(st: { container: { w: number }; viewport: { zoom: number } }): number {
  const z = st.viewport.zoom > 0 ? st.viewport.zoom : 1
  return (st.container.w > 0 ? st.container.w : 1200) / z
}

function noteBox(st: { container: { w: number }; viewport: { zoom: number } }) {
  const width = Math.round(Math.min(NOTE_MAX_W, Math.max(NOTE_MIN_W, viewWidth(st) * NOTE_SHARE)))
  return { width, height: Math.round(width * 0.66) }
}

function textBox(st: { container: { w: number }; viewport: { zoom: number } }) {
  const width = Math.round(Math.min(TEXT_MAX_W, Math.max(TEXT_MIN_W, viewWidth(st) * TEXT_SHARE)))
  const fontSize = Math.round(Math.min(96, Math.max(28, width * 0.055)))
  return { width, fontSize }
}

// Пока в кадре те же id, сдвиг и зум меняют только трансформацию мира.
// Один Set на выделение вместо selected.includes() во всех карточках на каждом set().
const VisibleItems = memo(function VisibleItems({ ids, items }: { ids: string[]; items: Record<string, BoardItem> }) {
  const selected = useBoardStore((s) => s.selected)
  const activeFrame = useContext(ActiveFrame)
  const selection = useMemo(() => new Set(selected), [selected])
  return ids.map((id) => (
    <BoardItemView key={id} item={items[id]} locked={isLocked(items[id], items)} activeFrame={activeFrame === id}
      selected={selection.has(id)} showBar={selected.length === 1 && selected[0] === id} />
  ))
}, (a, b) => a.items === b.items && a.ids.length === b.ids.length && a.ids.every((id, i) => id === b.ids[i]))

export function BoardCanvas({ onDropMedia, onDropFiles }: Props) {
  const { t: tt } = useTranslation()
  const rootRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<CanvasDrag | null>(null)
  const spaceRef = useRef(false)

  const viewport = useBoardStore((s) => s.viewport)
  const items = useBoardStore((s) => s.items)
  const drawTool = useBoardStore((s) => s.drawTool)
  const arrowFromId = useBoardStore((s) => s.arrowFromId)
  // (правка 1229) превью протяжки обязано совпадать с будущей фигурой: тон,
  // форма и толщина берутся из тех же настроек, что подставляет createShape
  const showGrid = useBoardStore((s) => s.showGrid)
  const shapeTone = useBoardStore((s) => s.shapeTone)
  const lineWidth = useBoardStore((s) => s.lineWidth)
  // (правка 1229) пол толщины превью считается и от зума мира, и от CSS-zoom
  const uiScale = useBoardStore((s) => s.uiScale)

  const [box, setBox] = useState({ w: 0, h: 0 })
  const [marquee, setMarquee] = useState<BoardRect | null>(null)
  const [shapeRect, setShapeRect] = useState<BoardRect | null>(null)
  // черновик фигуры держится и в ref: onPointerUp читает ЕГО, иначе быстрый
  // «нажал-протянул-отпустил» внутри одного кадра теряется (React не успевает
  // перерисовать компонент, и замыкание видит shapeRect === null)
  const shapeRef = useRef<BoardRect | null>(null)
  const [cursorWorld, setCursorWorld] = useState<BoardPoint | null>(null)
  const [panning, setPanning] = useState(false)
  const [dropping, setDropping] = useState(false)

  /* размеры окна — getBoundingClientRect, но пересчитанные в CSS-px элемента
     (см. шапку файла): оверлей и мир живут именно в них. Размер публикуется в
     стор: из тулбара «вписать содержимое» без ref-перехвата */
  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    const setContainer = useBoardStore.getState().setContainer
    const measure = () => {
      const r = el.getBoundingClientRect()
      const f = canvasScale(el) || 1
      const w = r.width / f
      const h = r.height / f
      setBox({ w, h })
      setContainer(w, h)
      // бордам нужен тот же пересчёт: они видят только clientX/clientY
      useBoardStore.getState().setUiScale(f)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // (1455) Одна петля на весь жест. Перезапуск эффекта по targetViewport
  // отменял следующий кадр до его исполнения при быстром вращении колеса.
  const [preview, setPreview] = useState(() => ({ zoom: useBoardStore.getState().targetViewport.zoom }))
  useEffect(() => {
    let raf: number | undefined
    let timer: number | undefined
    let lastFrame: number | undefined
    const tick = (now: number) => {
      const elapsed = lastFrame === undefined ? undefined : now - lastFrame
      const done = useBoardStore.getState().stepView(elapsed)
      lastFrame = done ? undefined : now
      raf = done ? undefined : requestAnimationFrame(tick)
    }
    const start = () => {
      const { viewport, targetViewport } = useBoardStore.getState()
      if (raf === undefined && viewport !== targetViewport) raf = requestAnimationFrame(tick)
    }
    const off = useBoardStore.subscribe(({ targetViewport }, prev) => {
      if (targetViewport === prev.targetViewport) return
      start()
      if (targetViewport.zoom === prev.targetViewport.zoom) return
      // Один таймер на все превью. Сервер получает целевой размер после
      // паузы колеса, без промежуточных кадров плавного приближения.
      window.clearTimeout(timer)
      timer = window.setTimeout(() => setPreview({ zoom: targetViewport.zoom }), 110)
    })
    start()
    return () => {
      off()
      window.clearTimeout(timer)
      if (raf !== undefined) cancelAnimationFrame(raf)
    }
  }, [])

  const layoutFor = useMemo(createBoardLayout, [])
  const layout = useMemo(() => layoutFor(items), [items, layoutFor])
  const visibleIds = useMemo(() => {
    // До первого замера не монтируем всю доску, особенно видеоплееры.
    if (!(box.w > 0) || !(box.h > 0)) return []
    const view = visibleWorldRect(box, viewport)
    const ids: string[] = []
    for (const { id, bounds } of layout) if (intersects(bounds, view)) ids.push(id)
    return ids
  }, [layout, viewport, box])

  /* точечная сетка: world-шаг × zoom, с укрупнением на сильном отдалении.
     (правка 1229) её можно выключить — точки мешают, когда на доске лежит
     скриншот или кадр, по которому человек водит глазами */
  const gridStyle = useMemo(() => {
    if (!showGrid) return { backgroundImage: 'none' } as const
    let step = BOARD_GRID_STEP * viewport.zoom
    while (step < 14) step *= 4
    while (step > 120) step /= 4
    return {
      backgroundSize: `${step}px ${step}px`,
      backgroundPosition: `${((viewport.x % step) + step) % step}px ${((viewport.y % step) + step) % step}px`,
    }
  }, [viewport, showGrid])

  const toWorld = useCallback((clientX: number, clientY: number): BoardPoint => {
    const el = rootRef.current
    if (!el) return { x: clientX, y: clientY }
    const p = localPoint(el, clientX, clientY)
    return screenToWorld(p, useBoardStore.getState().viewport)
  }, [])

  /* колесо = ЗУМ к курсору (правка 1221); Shift + колесо и горизонтальный
     скролл тачпада = пан по горизонтали */
  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const center = localPoint(el, e.clientX, e.clientY)
      // дельты колеса приходят в экранных px — их тоже надо переводить в CSS-px
      // канваса, иначе пан при масштабе 80 % отстаёт от жеста (правка 1223)
      const ux = canvasScale(el) || 1
      const st = useBoardStore.getState()
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        st.panView(-(e.deltaX || e.deltaY) / ux, 0)
      } else {
        st.zoomView(Math.exp(-e.deltaY * 0.0022), center)
      }
    }
    // passive:false обязателен: иначе браузер прокрутит/отмасштабирует страницу
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  /* средняя кнопка: браузерный autoscroll глушим ещё на mousedown (на
     pointerdown уже поздно) */
  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    const onDown = (e: MouseEvent) => {
      if (e.button === 1) e.preventDefault()
    }
    el.addEventListener('mousedown', onDown)
    return () => el.removeEventListener('mousedown', onDown)
  }, [])

  /* пробел = пан (флаг живёт и в сторе: борды обязаны пропустить такой
     pointerdown, иначе пан не работает поверх объектов — правка 1225) */
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || e.defaultPrevented || document.querySelector('.bw-modal,.bw-menu')) return
      if (isTypingTarget(e.target)) return
      spaceRef.current = true
      useBoardStore.getState().setPanMode(true)
      e.preventDefault()
    }
    const up = (e: KeyboardEvent | Event) => {
      if (spaceRef.current && (!('code' in e) || e.code === 'Space')) {
        spaceRef.current = false
        useBoardStore.getState().setPanMode(false)
      }
    }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    window.addEventListener('blur', up)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      window.removeEventListener('blur', up)
      if(spaceRef.current)useBoardStore.getState().setPanMode(false)
    }
  }, [])

  /* клавиши доски: фильтруем «печатают ли в поле», иначе Delete съест текст.
     (правка 1227) readOnly-поле печатью не считается — иначе у выбранной
     заметки или надписи не удалялось ничего клавиатурой */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || document.querySelector('.bw-modal,.bw-menu')) return
      if (isTypingTarget(e.target)) return
      const st = useBoardStore.getState()
      const mod = e.ctrlKey || e.metaKey
      const key = e.key
      const center = { x: box.w / 2, y: box.h / 2 }
      if (mod && (key === 'a' || key === 'A' || key === 'ф' || key === 'Ф')) {
        e.preventDefault()
        st.setSelection(Object.keys(st.items).filter(id=>visibleOnBoard(st.items[id],st.items)))
        return
      }
      if (mod && (key === 'd' || key === 'D' || key === 'в' || key === 'В')) {
        e.preventDefault()
        st.duplicate(st.selected)
        return
      }
      /* (правка 1237) Ctrl+C / Ctrl+X / Ctrl+V — копирование объектов доски.
         Буфер внутренний (стор), вставкой ведёт он сам: так работает и вставка
         после вырезания, и несколько вставок подряд с каскадом. Раскладка —
         любая: ловим и латиницу, и кириллицу на тех же клавишах. */
      if (mod && (key === 'c' || key === 'C' || key === 'с' || key === 'С')) {
        if (!st.selected.length) return
        e.preventDefault()
        st.copyItems(st.selected)
        return
      }
      if (mod && (key === 'x' || key === 'X' || key === 'ч' || key === 'Ч')) {
        if (!st.selected.length) return
        e.preventDefault()
        st.cutItems(st.selected)
        return
      }
      if (mod && (key === 'v' || key === 'V' || key === 'м' || key === 'М')) {
        // буфер пуст — клавишу НЕ едим: тогда работает системная вставка
        // картинки/файла на доску (слушатель `paste` ниже)
        if (!st.clipboard.length) return
        e.preventDefault()
        st.pasteItems(screenToWorld(center, st.viewport))
        return
      }
      if(mod || e.altKey)return
      if (key === 'Delete' || key === 'Backspace') {
        if (!st.selected.length) return
        e.preventDefault()
        st.removeItems(st.selected)
        return
      }
      if (key === 'Escape') {
        if (st.drawTool) st.setDrawTool(null)
        else if (st.arrowFromId) st.cancelArrow()
        else st.clearSelection()
        return
      }
      if (key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown') {
        if (!st.selected.length) return
        e.preventDefault()
        const s = e.shiftKey ? 10 : 1
        st.moveBy(st.selected, (key === 'ArrowRight' ? s : key === 'ArrowLeft' ? -s : 0), (key === 'ArrowDown' ? s : key === 'ArrowUp' ? -s : 0))
        return
      }
      if (key === '+' || key === '=') {
        st.setZoom(clampZoom(st.targetViewport.zoom * 1.2), center)
        return
      }
      if (key === '-' || key === '_') {
        st.setZoom(clampZoom(st.targetViewport.zoom / 1.2), center)
        return
      }
      if (key === '0') {
        st.resetView()
        return
      }
      if (key === 'f' || key === 'F' || key === 'а' || key === 'А') {
        st.fitToContent({ w: box.w, h: box.h })
        return
      }
      /* (правка 1229) G — выключить/включить точки фона: на скриншоте или кадре
         они мешаются, а мышью по сетке кликать неудобно */
      if (key === 'g' || key === 'G' || key === 'п' || key === 'П') {
        st.toggleGrid()
        return
      }
      // (правка 1223) V — явный возврат в режим выделения: тот же режим теперь
      // показан и первой кнопкой тулбара
      if (key === 'v' || key === 'V' || key === 'м' || key === 'М') {
        st.setDrawTool(null)
        st.cancelArrow()
        return
      }
      const tool = { n: 'note', t: 'text', r: 'rect', o: 'ellipse', a: 'arrow' } as const
      const k = (e.code?.startsWith('Key')?e.code.slice(3):key).toLowerCase() as keyof typeof tool
      if (tool[k]) st.setDrawTool(tool[k])
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [box])

  /* (правка 1237) Ctrl+V, когда буфер доски ПУСТ: если в системном буфере
     лежит картинка/файл (скриншот, копия из Проводника), он приходит сюда
     ClipboardEvent'ом и заводится на доску тем же путём, что и drop из
     Проводника — onDropFiles. Внутридосочную вставку обрабатывает keydown
     выше, поэтому здесь буфер доски пропускаем. */
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if(document.querySelector('.bw-modal,.bw-menu'))return
      if (isTypingTarget(e.target)) return
      const st = useBoardStore.getState()
      if (st.clipboard.length) return
      const files = e.clipboardData?.files
      if (!files || files.length === 0) return
      e.preventDefault()
      const at = screenToWorld({ x: box.w / 2, y: box.h / 2 }, st.viewport)
      onDropFiles(Array.from(files), at)
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [box, onDropFiles])

  const onPointerDown = (e: React.PointerEvent) => {
    const el = rootRef.current
    if (!el) return
    const st = useBoardStore.getState()
    const screen = localPoint(el, e.clientX, e.clientY)
    // (правка 1225) пан средней кнопкой / пробелом / Alt работает НАД объектами:
    // раньше выход был раньше по `.board-item`, и доску нельзя было двигать,
    // пока курсор на карточке — а карточек на холсте большинство
    if (e.button === 1 || useBoardStore.getState().panMode || e.altKey) {
      dragRef.current = { kind: 'pan', additive: false, startScreen: screen, startWorld: { x: 0, y: 0 }, lastScreen: screen }
      setPanning(true)
      capturePointer(el, e.pointerId)
      return
    }
    // событие от элемента доски (в т.ч. от его полей и кнопок) — не жест канваса:
    // иначе marquee-start снимал выделение и тулбар элемента «не работал»
    if ((e.target as HTMLElement).closest('.board-item')) return
    if (e.button !== 0) return
    const world = screenToWorld(screen, st.viewport)
    if (st.arrowFromId) {
      // клик по пустому месту срывает недотянутую стрелку
      st.cancelArrow()
      return
    }
    const tool = st.drawTool
    if (tool === 'note' || tool === 'text') {
      // одиночный клик с активным инструментом ставит элемент сразу: двойной
      // клик по пустому месту работает и без выбранного инструмента
      if (tool === 'note') {
        const s = noteBox(st)
        st.addItem({
          type: 'note',
          x: world.x - s.width / 2,
          y: world.y - s.height / 2,
          width: s.width,
          height: s.height,
          text: '',
          tone: 'a',
        })
      } else {
        const s = textBox(st)
        st.addItem({
          type: 'text',
          x: world.x,
          y: world.y,
          width: s.width,
          height: Math.round(s.fontSize * 1.4),
          text: '',
          // (правка 1225) надпись по умолчанию белая: акцент вкладки на фоне
          // карточек читался как цветной объект, а не как подпись
          tone: 'white',
          align: 'left',
          fontSize: s.fontSize,
        })
      }
      // (правка 1223) инструмент ОДНОРАЗОВЫЙ: доска сразу возвращается в режим
      // выделения, иначе следующий клик по холсту плодит второй объект там,
      // где пользователь хотел просто выделить или сдвинуть
      st.setDrawTool(null)
      return
    }
    if (tool === 'rect' || tool === 'rounded' || tool === 'ellipse') {
      dragRef.current = { kind: 'shape', additive: false, startScreen: screen, startWorld: world, lastScreen: screen }
      shapeRef.current = { x: world.x, y: world.y, w: 0, h: 0 }
      setShapeRect(shapeRef.current)
    } else {
      dragRef.current = {
        kind: 'marquee',
        additive: e.shiftKey || e.ctrlKey || e.metaKey,
        startScreen: screen,
        startWorld: world,
        lastScreen: screen,
      }
      setMarquee({ x: screen.x, y: screen.y, w: 0, h: 0 })
      if (!dragRef.current.additive) st.clearSelection()
    }
    capturePointer(el, e.pointerId)
  }

  const onPointerMove = (e: React.PointerEvent) => {
    const el = rootRef.current
    const drag = dragRef.current
    if (arrowFromId && el) setCursorWorld(screenToWorld(localPoint(el, e.clientX, e.clientY), useBoardStore.getState().viewport))
    if (!drag || !el) return
    const screen = localPoint(el, e.clientX, e.clientY)
    if (drag.kind === 'pan') {
      useBoardStore.getState().panView(screen.x - drag.lastScreen.x, screen.y - drag.lastScreen.y)
      drag.lastScreen = screen
      return
    }
    if (drag.kind === 'marquee') {
      setMarquee(rectFromPoints(drag.startScreen, screen))
      return
    }
    shapeRef.current = normalizeRect(drag.startWorld, screenToWorld(screen, useBoardStore.getState().viewport))
    setShapeRect(shapeRef.current)
  }

  const onPointerUp = (e: React.PointerEvent) => {
    const el = rootRef.current
    const drag = dragRef.current
    dragRef.current = null
    setPanning(false)
    if (el) {
      try {
        el.releasePointerCapture(e.pointerId)
      } catch {
        /* захват уже снят браузером */
      }
    }
    if (!drag || !el) return
    const st = useBoardStore.getState()
    if (drag.kind === 'marquee') {
      setMarquee(null)
      const screen = localPoint(el, e.clientX, e.clientY)
      const box0 = rectFromPoints(drag.startScreen, screen)
      if (box0.w < 4 && box0.h < 4) return
      const a = screenToWorld({ x: box0.x, y: box0.y }, st.viewport)
      const b = screenToWorld({ x: box0.x + box0.w, y: box0.y + box0.h }, st.viewport)
      const worldRect = normalizeRect(a, b)
      const hit = Object.keys(st.items).filter((id) => {
        const it = st.items[id]
        if(!visibleOnBoard(it,st.items))return false
        if(it.area && it.type==='shape')return it.x>=worldRect.x && it.y>=worldRect.y && it.x+it.width<=worldRect.x+worldRect.w && it.y+(it.collapsed?42:it.height)<=worldRect.y+worldRect.h
        return it ? intersects(itemBounds(it), worldRect) : false
      })
      st.setSelection(drag.additive ? Array.from(new Set([...st.selected, ...hit])) : hit)
      return
    }
    if (drag.kind === 'shape') {
      const rect = shapeRef.current
      shapeRef.current = null
      setShapeRect(null)
      if (rect) st.createShape(rect)
      // (правка 1223) фигура создана — инструмент сразу гасим, доска в режиме
      // выделения (просьба пользователя: один объект за клик по панели)
      st.setDrawTool(null)
    }
  }

  const onDoubleClick = (e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest('.board-item,button')) return
    const st = useBoardStore.getState()
    const world = toWorld(e.clientX, e.clientY)
    if (st.drawTool === 'text') {
      const s = textBox(st)
      st.addItem({ type: 'text', x: world.x, y: world.y, width: s.width, height: Math.round(s.fontSize * 1.4), text: '', tone: 'white', align: 'left', fontSize: s.fontSize })
      return
    }
    const s = noteBox(st)
    st.addItem({ type: 'note', x: world.x - s.width / 2, y: world.y - s.height / 2, width: s.width, height: s.height, text: '', tone: 'a' })
  }

  const onDragOver = (e: React.DragEvent) => {
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    setDropping(true)
  }
  const onDragLeave = (e: React.DragEvent) => {
    if (e.currentTarget.contains(e.relatedTarget as Node)) return
    setDropping(false)
  }
  const onDrop = (e: React.DragEvent) => {
    e.preventDefault()
    setDropping(false)
    const at = toWorld(e.clientX, e.clientY)
    const media = readDragMedia(e)
    if (media) onDropMedia(media, at)
    const files = pickMediaFiles(Array.from(e.dataTransfer.files ?? []))
    if (files.length) onDropFiles(files, at)
  }

  const empty = layout.length === 0
  const zoom = viewport.zoom
  const arrowFrom = arrowFromId ? items[arrowFromId] : null

  return (
    <div
      ref={rootRef}
      className="board-canvas"
      data-tool={drawTool ?? (arrowFromId ? 'arrow' : '')}
      data-panning={panning ? '1' : '0'}
      data-drop={dropping ? '1' : '0'}
      style={gridStyle}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onDoubleClick={onDoubleClick}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <div className="board-world" style={{
        transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${zoom})`,
      }}>
        <BoardPreviewZoom.Provider value={preview}>
          <VisibleItems ids={visibleIds} items={items} />
        </BoardPreviewZoom.Provider>
        {shapeRect ? (
          /* (правка 1229) превью фигуры ПОКАЗЫВАЕТСЯ ВО ВРЕМЯ ПРОТЯЖКИ. Раньше
             здесь висел класс `.board-shape`, а его рамка и подложка берут
             `--tone` — переменную задаёт корень элемента (toneStyle), а у превью
             корня нет: color-mix с пустой переменной делил всю декларацию
             недействительной, и протяжка была не видна до отпускания кнопки.
             Теперь тон, форма и толщина задаются явно — ровно те, что получит
             созданная фигура. */
          <div
            className={cn(
              'board-shape board-shape--draft',
              drawTool === 'ellipse' && 'board-shape--ellipse',
              drawTool === 'rounded' && 'board-shape--rounded',
            )}
            style={{
              left: shapeRect.x,
              top: shapeRect.y,
              width: shapeRect.w,
              height: shapeRect.h,
              // (правка 1229) пол толщины: на сильном отдалении 2 world-px
              // превращались в доли пикселя, и протяжка снова почти не видно
              borderWidth: Math.max(lineWidth, boardUiFx(viewport.zoom, uiScale)),
              ...toneStyle(shapeTone),
            } as React.CSSProperties}
          />
        ) : null}
      </div>

      {/* оверлей в экранных координатах: рамка протяжки и недотянутая стрелка
          не должны масштабироваться вместе с миром */}
      <div className="board-overlay">
        {marquee ? (
          <div className="board-marquee" style={{ left: marquee.x, top: marquee.y, width: marquee.w, height: marquee.h }} />
        ) : null}
        {arrowFrom && cursorWorld ? <ArrowPreview fromId={arrowFrom.id} to={cursorWorld} /> : null}
        {/* (правка 1249) направляющие привязки при переносе с Ctrl */}
        <SnapGuides />
      </div>

      {empty ? (
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 px-6 text-center">
          <div className="bw-paper"><i/><i/><i/></div>
          <p className="bw-welcome">{tt('С чего начнём сцену?')}</p>
          <p className="ui-hint">{tt('Перетащите фото или видео сюда. Двойной клик добавит заметку.')}</p>
          <button className="bw-primary pointer-events-auto" onPointerDown={e=>e.stopPropagation()} onClick={()=>window.dispatchEvent(new Event('h3:board-sources'))}>{tt('Открыть источники')}</button>
        </div>
      ) : null}
    </div>
  )
}

/** Дорисовка стрелки от элемента до курсора (экранная, до второго клика). */
function ArrowPreview({ fromId, to }: { fromId: string; to: BoardPoint }) {
  const viewport = useBoardStore((s) => s.viewport)
  const from = useBoardStore((s) => s.items[fromId])
  if (!from) return null
  const fb = itemBounds(from)
  const p = edgePoint(fb, to.x, to.y)
  const s0 = worldToScreen(p, viewport)
  const s1 = worldToScreen(to, viewport)
  return (
    <svg className="board-preview" width="100%" height="100%" style={{ position: 'absolute', inset: 0, overflow: 'visible' }}>
      <line
        x1={s0.x}
        y1={s0.y}
        x2={s1.x}
        y2={s1.y}
        stroke="var(--mode)"
        strokeWidth={2}
        strokeDasharray="6 4"
        opacity={0.8}
      />
    </svg>
  )
}

/**
 * (правка 1249) Направляющие привязки. Рисуются в ЭКРАННОМ оверлее и переводом
 * world→screen: так линия остаётся толщиной в 1 px и с той же штриховкой при
 * любом зуме доски (в world-слое она то превращалась бы в кашу на 200 %, то
 * исчезала на 20 %).
 */
function SnapGuides() {
  const guides = useBoardStore((s) => s.snapGuides)
  const viewport = useBoardStore((s) => s.viewport)
  if (!guides.length) return null
  return (
    <svg
      className="board-preview"
      width="100%"
      height="100%"
      style={{ position: 'absolute', inset: 0, overflow: 'visible' }}
      aria-hidden
    >
      {guides.map((g, i) => {
        const a = g.axis === 'x' ? { x: g.pos, y: g.from } : { x: g.from, y: g.pos }
        const b = g.axis === 'x' ? { x: g.pos, y: g.to } : { x: g.to, y: g.pos }
        const p0 = worldToScreen(a, viewport)
        const p1 = worldToScreen(b, viewport)
        return (
          <line
            key={`${g.axis}:${g.pos}:${i}`}
            x1={p0.x}
            y1={p0.y}
            x2={p1.x}
            y2={p1.y}
            className={cn('board-guide', g.kind === 'gap' && 'board-guide--gap')}
          />
        )
      })}
    </svg>
  )
}
