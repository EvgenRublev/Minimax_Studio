'use client'

/**
 * (правка 1221) Один элемент «Доски».
 *
 * VisibleItems передаёт ссылку на сам объект и флаги. memo пропускает
 * соседние карточки при переносе и не подписывает каждую на все изменения стора.
 *
 * Координаты — world-px: элемент лежит внутри слоя `.board-world` с одной
 * трансформацией `translate(...) scale(zoom)`, поэтому здесь нет ни матрицы, ни
 * пересчёта размеров под зум — только дельты указателя, поделённые на `zoom`
 * (экранная дельта в CSS-px = world-px × zoom).
 *
 * Жесты:
 *  • ЛКМ по телу — выделение + перенос (сразу всего мультивыбора, чтобы
 *    привязанные стрелки ехали вместе);
 *  • ручки по краям — ресайз; у медиа только углы, пропорция кадра сохраняется;
 *  • всё интерактивное внутри помечено `data-nogesture` (текст, `<video
 *    controls>`), иначе нельзя ни напечатать, ни перемотать;
 *  • в режиме стрелки клик по элементу завершает связь;
 *  • у стрелки тело НЕ перехватывает клики (`pointer-events: none`), кликабельн
 *    только сам штрих: рамка bounding box иначе лежала бы поверх соседних
 *    элементов и не давала бы их выделить.
 */
import { createContext, memo, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { LockIcon } from 'lucide-react'
import { focusItems } from '@/lib/board-workspace'
import { DEFAULT_STORY_SETTINGS } from '@/lib/board-story'
import { CardStrip, boardCommand } from './card-strip'
import {
  AlignCenterIcon,
  AlignLeftIcon,
  AlignRightIcon,
  ArrowDownToLineIcon,
  ArrowUpToLineIcon,
  ChevronRightIcon,
  CopyIcon,
  DropletIcon,
  GripVerticalIcon,
  ImageIcon,
  MoreHorizontalIcon,
  PaintBucketIcon,
  RotateCcwIcon,
  Trash2Icon,
  VideoIcon,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import {
  type BoardArrowItem,
  type BoardItem,
  type BoardMediaRef,
  type BoardTone,
  isBoxed,
  groupMembers, isLocked, visibleOnBoard,
  itemBounds,
  useBoardStore,
} from '@/lib/board-store'
import { boardUiFx, boardUiPx, clampLineWidth } from '@/lib/board-geometry'
// (правка 1249) привязка при переносе: чистая геометрия + тип направляющей
import { computeSnap, SNAP_PX, type SnapGuide, type SnapRect } from '@/lib/board-snap'
import {
  BOARD_TONE_KEYS,
  BOARD_TONE_LABELS,
  toneStyle,
  toneValue,
} from './board-tone'
import { boardMediaUrl } from './board-media'
// (правка 1316) таблица «оригинал или превью и какой ширины» — в отдельном
// импорт-фри модуле, его исполняет scripts/board-media-size-test.mjs
import {
  BOARD_VIDEO_PLAY_MIN_PX,
  getMediaSize,
  mediaSizeKey,
  noteMediaSize,
  pickBoardMediaSource,
  type MediaNaturalSize,
} from '@/lib/board-media-size'
import { BoardVideoPlayer } from './board-video'
import { BoardRegenOverlay } from './board-regen-overlay'

type ResizeDir = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w'

const CORNERS: readonly ResizeDir[] = ['nw', 'ne', 'se', 'sw']
const SIDES: readonly ResizeDir[] = ['n', 'e', 's', 'w']

/* (правка 1225) шрифт заметки растёт вместе со стикером: 13 px на стикере
   шириной 600 px читаются как сноска, а заметка как раз должна быть сопоставима
   с карточкой картинок */
function noteFontSize(width: number): number {
  return Math.max(15, Math.min(34, Math.round(width / 18)))
}

const MIN_SIZE = 28

/* (правка 1298) потолок авторазмера ширины текстового блока на «Доске»:
   длинная строка переносится в этой точке, а не растягивает холст на
   неограниченную ширину. */
const TEXT_AUTO_MAX_W = 1200

interface DragState {
  mode: 'move' | 'resize'
  dir?: ResizeDir
  startClientX: number
  startClientY: number
  /** накопленный сдвиг указателя в world-px: двигаем НА разницу, а не ОТ старта */
  lastDx: number
  lastDy: number
  /** (правка 1249) сырой сдвиг указателя БЕЗ поправки привязки: по нему
      узнаём, что курсор вообще сдвинулся, а lastDx/lastDy держат то, что
      реально применено к элементу — иначе поправка накоплялась бы каждый кадр */
  rawDx: number
  rawDy: number
  /** (правка 1249) снимок геометрии переносимого НА начало переноса и чужие
      объекты как цели привязки: привязка считает позицию от снимка */
  base?: { id: string; rect: SnapRect }[]
  snapTargets?: SnapRect[]
  ids: string[]
  /** пропорция h/w на начало ресайза (для медиа) */
  ratio?: number
  /** снимок геометрии НА начало ресайза: патчим от него, а не от текущего
      значения — иначе ресайз «накапливает» смещение каждый кадр */
  orig?: { x: number; y: number; width: number; height: number }
}

/* ─────────── (правка 1256) можно ли повторить эту работу ───────────
   Кнопка «Перегенерировать» имеет смысл только у работ студии: параметры
   повтора берутся из сайдкара `.meta.json`, который лежит рядом с файлом.
   Видео, попавшие в output не из студии (сохранённые из монтажки без
   сайдкара, чужие ролики), и загруженные с ПК файлы метаданных не имеют —
   кнопка была декоративной: нажатие давало тост «Перегенерация невозможна».
   Теперь её просто нет. Ответ кэшируется по файлу, чтобы не дёргать API при
   каждом выделении карточки; ключ держит mtime — после перегенерации файл
   новый, и его сайдкар проверяется заново. */
const sidecarCache = new Map<string, boolean>()

function useOutputSidecar(media: BoardMediaRef | null): boolean {
  const key = media ? `${media.subfolder}|${media.filename}|${media.mtime ?? 0}` : ''
  const [has, setHas] = useState<boolean>(() => (key ? sidecarCache.get(key) === true : false))
  useEffect(() => {
    if (!key || !media) {
      setHas(false)
      return
    }
    const cached = sidecarCache.get(key)
    if (cached !== undefined) {
      setHas(cached)
      return
    }
    let cancelled = false
    void (async () => {
      const path = `${media.subfolder ? media.subfolder + '/' : ''}${media.filename}`
      let ok = false
      try {
        const res = await fetch(`/api/comfy/meta?path=${encodeURIComponent(path)}`, { cache: 'no-store' })
        ok = res.ok
      } catch {
        ok = false // бэкенда нет — кнопку не показываем
      }
      sidecarCache.set(key, ok)
      if (!cancelled) setHas(ok)
    })()
    return () => {
      cancelled = true
    }
    // `media` каждый рендер новый объект из стора — значим только ключ файла
  }, [key])
  return has
}

export const BoardPreviewZoom = createContext({ zoom: 1 })

interface ItemProps {
  item: BoardItem
  locked: boolean
  selected: boolean
  showBar: boolean
  activeFrame: boolean
}

// (1457) Наследуемые переменные на .board-world пересчитывали даже картинки
// и текст у всех карточек при каждом изменении толщины одной рамки.
function ItemControls({ children }: { children: ReactNode }) {
  const uiFx = useBoardStore(s => boardUiFx(s.viewport.zoom, s.uiScale))
  const frameWidth = useBoardStore(s => boardUiPx(2, s.viewport.zoom, s.uiScale))
  return <div style={{
    display: 'contents',
    ['--fx' as string]: String(uiFx),
    ['--frame-w' as string]: `${frameWidth}px`,
  }}>{children}</div>
}

export const BoardItemView = memo(function BoardItemView({ item, locked, selected, showBar, activeFrame }: ItemProps) {
  const { t: tt } = useTranslation()
  const storySettings = useBoardStore((s) => s.storySettings ?? DEFAULT_STORY_SETTINGS)
  const { id } = item
  // Методы стора стабильны, подписка для каждого метода на каждой карточке избыточна.
  const { moveBy, setSnapGuides, patchItem, setSize, setSelection, completeArrow, beginArrow,
    raise, lower, duplicate, removeItems, setShapeTone, setLineWidth } = useBoardStore.getState()

  const dragRef = useRef<DragState | null>(null)
  const textRef = useRef<HTMLTextAreaElement | null>(null)
  /* (правка 1227) режим правки живёт НА КОРНЕ элемента. `setPointerCapture`
     (хват указателя для переноса) перенаправляет и `dblclick` на захвативший
     элемент, то есть на корень `.board-item`: обработчик внутри заметки или
     текстового поля не вызывался никогда, и в заметку нельзя было написать.
     Поэтому двойной клик слушает корень, а тела только рендерят переданный флаг. */
  const [editing, setEditing] = useState(false)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  useEffect(() => {
    /* «только что созданный»: фокус поле берёт лишь у свежего элемента, иначе
       пустые заметки со старой доски перехватывали фокус при загрузке */
    const it = useBoardStore.getState().items[id]
    if (!it) return
    setEditing((it.type === 'note' || it.type === 'text') && !it.text && !isLocked(it,useBoardStore.getState().items) && Date.now() - it.createdAt < 1500)
  }, [id])

  /* Медиа: приводим высоту к настоящей пропорции файла — карточка не должна
     кривить кадр, даже если размеры пришли из drop'а на глаз. */
  const applyNatural = useCallback(
    (naturalW: number, naturalH: number) => {
      const cur = useBoardStore.getState().items[id]
      if (!cur || !isBoxed(cur) || !(naturalW > 0) || !(naturalH > 0)) return
      // Кадр раскадровки имеет фиксированные габариты сетки; автоматическая
      // подгонка пропорции не должна сдвигать ряды и подписи.
      if ((cur.type === 'image' || cur.type === 'video') && cur.order) return
      const want = naturalH / naturalW
      if (Math.abs(cur.height / cur.width - want) < 0.02) return
      setSize(id, cur.width, Math.max(MIN_SIZE, Math.round(cur.width * want)))
    },
    [id, setSize],
  )

  /* (правка 1298) Текстовый блок живёт ПО РАЗМЕРУ ТЕКСТА: ширина — по самой
     длинной неразрывной строке (не больше TEXT_AUTO_MAX_W, дальше перенос),
     высота — по числу строк при этой ширине. Зеркальный div считает ровно те
     переносы, что даст textarea (тот же font/line-height/overflow-wrap).

     Ручной ресайз текста (любая ручка) пишет item.autoSize=false — с этого
     момента габариты не трогаются. Прежнее поведение (высота всегда авто)
     ломалось при вертикальном ресайзе: перетаскивание ставило одну высоту,
     эффект возвращал «по контенту», а Enter в растянутом объекте запускал
     цикл setSize→render→setSize — React #185 и падение страницы доски. */
  useEffect(() => {
    if (!item || item.type !== 'text' || item.autoSize === false) return
    if (dragRef.current) return // во время переноса/ресайза не меряем
    const el = textRef.current
    if (!el) return
    const cs = window.getComputedStyle(el)
    const probe = document.createElement('div')
    probe.style.position = 'fixed'
    probe.style.left = '-10000px'
    probe.style.top = '0'
    probe.style.visibility = 'hidden'
    probe.style.whiteSpace = 'pre-wrap'
    probe.style.overflowWrap = 'anywhere'
    probe.style.font = cs.font
    probe.style.fontFamily = cs.fontFamily
    probe.style.fontSize = cs.fontSize
    probe.style.fontWeight = cs.fontWeight
    probe.style.lineHeight = cs.lineHeight
    probe.style.letterSpacing = cs.letterSpacing
    // пустой текст мерим как один пробел, иначе нулевая строка схлопнется
    probe.textContent = item.text.length > 0 ? item.text : ' '
    document.body.appendChild(probe)
    // сначала желаемая ширина (shrink-to-fit = самая длинная строка),
    // затем высота при ограниченной этой шириной (или потолком)
    const intrinsic = probe.getBoundingClientRect().width
    /* (правка 1298б) ceil + запас 2 px: ширина строки дробная, округление
       ВНИЗ делало контент на доли пикселя уже текста — последний символ
       переносился, и высота прыгала на строку («вапвапвапва\п» при наборе).
       Запас также покрывает пунктирную рамку режима правки (1+1 px), которая
       съедает ширину контента textarea. */
    const w = Math.max(MIN_SIZE, Math.min(Math.ceil(intrinsic) + 2, TEXT_AUTO_MAX_W))
    probe.style.width = `${w}px`
    const h = Math.max(MIN_SIZE, Math.ceil(probe.getBoundingClientRect().height))
    probe.remove()
    // + padding поля (2px сверху/снизу, 4px слева/справа из globals.css)
    // + 1+1 px рамки правки по ширине и высоте (board-text--editing)
    const wantW = w + 10
    const wantH = h + 6
    const cur = useBoardStore.getState().items[id]
    if (!cur || cur.type !== 'text') return
    if (Math.abs(wantW - cur.width) <= 2 && Math.abs(wantH - cur.height) <= 2) return
    setSize(id, wantW, wantH)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item, id, setSize])

  /* (правка 1256) Хук всегда вызывается в одном порядке. Проверяет сайдкар
     только у единственной выделенной карточки:
     иначе доска из 60 работ обстреливала бы /api/comfy/meta при каждом рендере. */
  const regenProbe = showBar && (item.type === 'image' || item.type === 'video')
    && item.media.source === 'output' && !item.regen
    ? item.media
    : null
  const hasSidecar = useOutputSidecar(regenProbe)

  const bounds = itemBounds(item)
  const isMedia = item.type === 'image' || item.type === 'video'
  const isArrow = item.type === 'arrow'
  const tone: BoardTone = 'tone' in item ? item.tone : 'accent'
  /* (правка 1236) «Перегенерация» есть только у карточек, ссылающихся на работы
     студии (source 'output' — рядом с файлом лежит сайдкар .meta.json). Пока
     прогон идёт, кнопку не показываем: карточка уже рисует прогресс, а отмена —
     в виджете очереди.
     (правка 1256) дополнительно кнопка скрыта, если сайдкара у файла нет:
     видео, сохранённые в output не из студии (экспорт монтажки, чужие ролики),
     повторить нельзя в принципе, и прежний «отказ» тостом только мешал. */
  const mediaItem = item.type === 'image' || item.type === 'video' ? item : null
  const storyDescription = mediaItem
    ? [mediaItem.camera, mediaItem.action, mediaItem.prompt]
      .filter((value) => typeof value === 'string' && value.trim().length > 0)
      .join(' · ')
    : ''
  const showActions = hovered || focused || showBar
  const showStrip = mediaItem && (showActions || locked || activeFrame || (mediaItem.takes?.length ?? 0) > 1)
  const canRegen = !!mediaItem && mediaItem.media.source === 'output' && !mediaItem.regen && hasSidecar
  /* (правка 1227) двойной клик ловит корень: из-за `setPointerCapture` событие
     приходит на захвативший элемент, а не на заметку/поле (см. useState выше) */
  const onDoubleClick = (e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest('[data-nogesture],button,video'))return
    if(item.area){e.stopPropagation();focusItems([item]);return}
    if(item.type==='image'||item.type==='video'){e.stopPropagation();boardCommand(id,'view');return}
    if(locked)return
    if (item.type === 'note' || item.type === 'text') {
      e.stopPropagation()
      setEditing(true)
    }
  }

  const capture = (el: EventTarget | null, pointerId: number) => {
    // setPointerCapture бросает исключение, если указатель уже отпущен или
    // захвачен другим элементом (быстрый клик+drag, тачскрин). Без try/catch это
    // роняло обработчик, и жест обрывался на середине.
    try {
      if (el && typeof (el as HTMLElement).setPointerCapture === 'function') {
        ;(el as HTMLElement).setPointerCapture(pointerId)
      }
    } catch {
      /* захват недоступен — жест продолжится без него */
    }
  }

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return
    // (правка 1225) Alt или зажатый пробел — это пан доски, а не перенос
    // объекта: событие должно дойти до канваса, поэтому здесь ранний выход
    if (e.altKey || useBoardStore.getState().panMode) return
    // stopPropagation ОБЯЗАТЕЛЕН и для `data-nogesture`-целей: без него событие
    // всплывало к канвасу, тот снимал выделение (marquee-start) — и тулбар
    // элемента успевал размонтироваться ДО наступления click. Отсюда три
    // «разных» бага: кнопки бара не реагируют, при активном инструменте нельзя
    // выделить объект, в текстовый блок нельзя написать.
    e.stopPropagation()
    if ((e.target as HTMLElement).closest('[data-nogesture]')) return
    // режим связи читаем ИЗ СТОРА, а не из замыкания: два клика подряд
    // (первый элемент → второй элемент) приходят раньше, чем React перерисует
    // компонент, и замыкание всё ещё видит `arrowFromId === null` — второй клик
    // начинал новую стрелку вместо завершения первой.
    const st = useBoardStore.getState()
    const from = st.arrowFromId
    if (from && from !== id) {
      completeArrow(id)
      return
    }
    // инструмент «стрелка»: первый клик по элементу — начало связи
    if (!from && st.drawTool === 'arrow') {
      beginArrow(id)
      return
    }
    let ids = st.selected
    const single=e.ctrlKey || e.metaKey
    if (e.shiftKey) {
      const members=new Set(single?[id]:groupMembers(item,st.items))
      setSelection(ids.includes(id)?ids.filter(k=>!members.has(k)):[...new Set([...ids,...members])])
      return
    }
    if (!ids.includes(id) || (single && item.group)) {
      ids = single?[id]:groupMembers(item,st.items)
      setSelection(ids)
    }
    if(isLocked(item,st.items))return
    /* (правка 1249) снимок того, что переносится, и чужих объектов как целей
       привязки. Считаем один раз на старте: во время переноса чужие элементы
       стоят, а переносимые ездят — позицию привязки надо мерить от снимка,
       иначе поправка магнита накапливалась бы каждый кадр. */
    const dragged = new Set(ids.filter(k=>st.items[k] && !isLocked(st.items[k],st.items)))
    const base: { id: string; rect: SnapRect }[] = []
    const snapTargets: SnapRect[] = []
    for (const it of Object.values(st.items)) {
      if(!visibleOnBoard(it,st.items) || (it.parent && dragged.has(it.parent) && !dragged.has(it.id)))continue
      const b = itemBounds(it)
      if (!(b.w > 0) || !(b.h > 0)) continue
      const rect = { x: b.x, y: b.y, w: b.w, h: b.h }
      if (dragged.has(it.id)) base.push({ id: it.id, rect })
      else snapTargets.push(rect)
    }
    dragRef.current = {
      mode: 'move',
      startClientX: e.clientX,
      startClientY: e.clientY,
      lastDx: 0,
      lastDy: 0,
      rawDx: 0,
      rawDy: 0,
      base,
      snapTargets,
      ids,
    }
    capture(e.currentTarget, e.pointerId)
  }

  const startResize = (dir: ResizeDir) => (e: React.PointerEvent) => {
    if (e.button !== 0 || !isBoxed(item) || locked) return
    e.stopPropagation()
    setSelection([id])
    /* (правка 1298) текстовый блок, который человек тянет за ручку сам,
       перестает автоподгоняться: иначе эффект возвращает габариты «по
       контенту» посреди ресайза (война setState), а Enter в таком объекте
       обрывал страницу доски (React #185). */
    if (item.type === 'text' && item.autoSize !== false) patchItem(id, { autoSize: false })
    dragRef.current = {
      mode: 'resize',
      dir,
      startClientX: e.clientX,
      startClientY: e.clientY,
      lastDx: 0,
      lastDy: 0,
      rawDx: 0,
      rawDy: 0,
      ids: [id],
      ratio: item.width > 0 ? item.height / item.width : 1,
      orig: { x: item.x, y: item.y, width: item.width, height: item.height },
    }
    capture(e.currentTarget, e.pointerId)
  }

  const onPointerMove = (e: React.PointerEvent) => {
    const drag = dragRef.current
    if (!drag) return
    const zoom = useBoardStore.getState().viewport.zoom
    if (!(zoom > 0)) return
    // экранные px указателя → CSS-px мира: в веб-превью интерфейс рисуется с
    // CSS `zoom` 0.8, и без поправки элемент отставал бы от курсора (правка 1223)
    const ux = useBoardStore.getState().uiScale || 1
    const dx = (e.clientX - drag.startClientX) / (zoom * ux)
    const dy = (e.clientY - drag.startClientY) / (zoom * ux)
    if (drag.mode === 'move') {
      if (dx === drag.rawDx && dy === drag.rawDy) return
      /* (правка 1249) зажатый Ctrl (или ⌘) включает привязку к соседям: край в
         край, центр в центр и равные отступы между двумя соседями. Порог
         задаётся в ЭКРАННЫХ px и пересчитывается в world-px делением на зум и
         на масштаб интерфейса, иначе на 20 % магнит был бы в пять раз жирнее,
         а на 200 % — незаметен. */
      let snapDx = 0
      let snapDy = 0
      let guides: SnapGuide[] = []
      if ((e.ctrlKey || e.metaKey) && drag.base?.length && drag.snapTargets?.length) {
        const moving = drag.base.map((b) => ({ x: b.rect.x + dx, y: b.rect.y + dy, w: b.rect.w, h: b.rect.h }))
        const res = computeSnap(moving, drag.snapTargets, SNAP_PX / (zoom * ux))
        snapDx = res.dx
        snapDy = res.dy
        guides = res.guides
      }
      const totalX = dx + snapDx
      const totalY = dy + snapDy
      if (totalX !== drag.lastDx || totalY !== drag.lastDy) {
        moveBy(drag.ids, totalX - drag.lastDx, totalY - drag.lastDy)
        drag.lastDx = totalX
        drag.lastDy = totalY
      }
      drag.rawDx = dx
      drag.rawDy = dy
      setSnapGuides(guides)
      return
    }
    const src = drag.orig
    if (!src || !drag.dir) return
    const d = drag.dir
    let { x, y, width, height } = { x: src.x, y: src.y, width: src.width, height: src.height }
    if (d.includes('e')) width = src.width + dx
    if (d.includes('s')) height = src.height + dy
    if (d.includes('w')) {
      x = src.x + dx
      width = src.width - dx
    }
    if (d.includes('n')) {
      y = src.y + dy
      height = src.height - dy
    }
    if (isMedia && drag.ratio) {
      const w = Math.max(MIN_SIZE, Math.max(width, height / drag.ratio))
      height = w * drag.ratio
      width = w
      if (d.includes('w')) x = src.x + (src.width - w)
      if (d.includes('n')) y = src.y + (src.height - height)
    }
    if (width < MIN_SIZE || height < MIN_SIZE) return
    patchItem(id, { x, y, width, height })
  }

  const endDrag = (e: React.PointerEvent) => {
    if (!dragRef.current) return
    dragRef.current = null
    // (правка 1249) направляющие живут только пока идёт перенос
    setSnapGuides([])
    const el = e.currentTarget as HTMLElement
    if (typeof el.releasePointerCapture === 'function') {
      try {
        el.releasePointerCapture(e.pointerId)
      } catch {
        /* захват уже снят браузером */
      }
    }
  }

  return (
    <div
      className={cn(
        'board-item',
        isArrow && 'board-item--arrow',
        // (правка 1231) пустая рамка не накрывает то, что внутри неё
        item.type === 'shape' && !item.filled && 'board-item--hollow',
        selected && 'board-item--selected',
      )}
      style={{
        left: bounds.x,
        top: bounds.y,
        width: bounds.w,
        height: item.area && item.collapsed ? 42 : bounds.h,
        zIndex: item.area ? 0 : item.z,
        ...toneStyle(tone),
      } as React.CSSProperties}
      data-type={item.type}
      data-board-id={id}
      data-locked={locked}
      data-area={item.area}
      tabIndex={isMedia ? 0 : undefined}
      onPointerEnter={isMedia ? () => setHovered(true) : undefined}
      onPointerLeave={isMedia ? () => setHovered(false) : undefined}
      onFocus={isMedia ? () => setFocused(true) : undefined}
      onBlur={isMedia ? e => {
        if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false)
      } : undefined}
      onContextMenu={e=>{if(!(e.target as HTMLElement).closest('textarea,input')){e.preventDefault();e.stopPropagation();boardCommand(id,'menu',e.clientX,e.clientY)}}}
      onDoubleClick={onDoubleClick}
      onPointerDown={isArrow ? undefined : onPointerDown}
      onPointerMove={isArrow ? undefined : onPointerMove}
      onPointerUp={isArrow ? undefined : endDrag}
      onPointerCancel={isArrow ? undefined : endDrag}
    >
      {item.type === 'note' ? (
        <NoteBody item={item} editing={editing} setEditing={setEditing} fontSize={noteFontSize(item.width)} />
      ) : item.type === 'text' ? (
        <TextBody item={item} textRef={textRef} editing={editing} setEditing={setEditing} />
      ) : item.type === 'shape' ? (
        <ShapeBody item={item} />
      ) : item.type === 'arrow' ? (
        <ArrowBody
          item={item}
          width={Math.max(1, bounds.w)}
          height={Math.max(1, bounds.h)}
          selected={selected}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
        />
      ) : (
        <MediaBody key={mediaSizeKey(item.media)} item={item} selected={selected} onNatural={applyNatural} />
      )}

      {mediaItem && mediaItem.order && (storySettings.showCaptions || storySettings.showNumbers) ? (
        <div className="bw-story-caption" aria-hidden="true">
          {storySettings.showNumbers && <span className="bw-story-caption__number">{String(mediaItem.order).padStart(2, '0')}</span>}
          {storySettings.showCaptions && <div className="bw-story-caption__text">
            <span className="bw-story-caption__label">{mediaItem.label || mediaItem.media.filename}</span>
            {storyDescription && <span className="bw-story-caption__description">{storyDescription}</span>}
          </div>}
        </div>
      ) : null}

      {item.area && <div className="bw-area"><button data-nogesture title={item.collapsed?tt('Развернуть'):tt('Свернуть')} aria-expanded={!item.collapsed} onClick={()=>useBoardStore.getState().patchItem(id,{collapsed:!item.collapsed})}>{item.collapsed?'▸':'▾'}</button>{item.label}</div>}
      {(showStrip || selected || locked) && <ItemControls>
      {showStrip && <CardStrip item={mediaItem} locked={locked} active={activeFrame} showActions={showActions}/>}
      {locked&&!isMedia && <span className="bw-pin" style={{transform:'scale(var(--fx, 1))'}}><LockIcon/></span>}
      {!isArrow && (selected || activeFrame) ? <span className="board-frame" aria-hidden="true" /> : null}

      {showBar ? (
        <div
          className="board-item-bar"
          /* (правка 1231) смещение задаёт CSS: панель прикреплена нижней кромкой
             к верхней границе объекта, поэтому не налазит на неё ни при каком
             зуме; здесь только контр-масштаб */
          style={{ transform: 'scale(var(--fx, 1))' }}
        >
          {/* ручка перемещения: у заметки и текстового блока всё тело — поле
              ввода, поэтому их можно сдвинуть только за grip (или за полосу
              стикера) */}
          {!locked && <span
            className="board-item-bar__grip"
            title={tt('Переместить')}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
          >
            <GripVerticalIcon className="h-3.5 w-3.5" />
          </span>}
          <ItemBar
            tone={tone}
            showTone={!isMedia}
            align={item.type === 'text' ? item.align : undefined}
            fontSize={item.type === 'text' ? item.fontSize : undefined}
            dashed={item.type === 'arrow' ? item.dashed : undefined}
            head={item.type === 'arrow' ? item.head : undefined}
            onTone={(next) => {
              patchItem(id, { tone: next } as Partial<BoardItem>)
              // (правка 1229) выбранная фигура задаёт тон и для следующей:
              // превью протяжки рисует именно его
              if (item.type === 'shape') setShapeTone(next)
            }}
            // (правка 1229) толщина линии — в параметрах фигуры и стрелки
            strokeWidth={item.type === 'shape' || item.type === 'arrow' ? item.strokeWidth : undefined}
            filled={item.type === 'shape' ? item.filled : undefined}
            opacity={item.type === 'shape' ? (item.opacity ?? 100) : undefined}
            onFilled={item.type === 'shape' ? () => patchItem(id, { filled: !item.filled } as Partial<BoardItem>) : undefined}
            onOpacity={item.type === 'shape'
              ? (v) => patchItem(id, { opacity: Math.max(0, Math.min(100, Math.round(v))) } as Partial<BoardItem>)
              : undefined}
            onStrokeWidth={(delta) => {
              // (правка 1229) значение читаем ИЗ СТОРА, а не из замыкания:
              // два быстрых клика «+» подряд иначе дают +1, а не +2
              const cur = useBoardStore.getState().items[id] as { strokeWidth?: number } | undefined
              const v = clampLineWidth((cur?.strokeWidth ?? useBoardStore.getState().lineWidth) + delta)
              patchItem(id, { strokeWidth: v } as Partial<BoardItem>)
              setLineWidth(v)
            }}
            onAlign={(a) => patchItem(id, { align: a } as Partial<BoardItem>)}
            onFontSize={(n) => patchItem(id, { fontSize: n } as Partial<BoardItem>)}
            onDashed={item.type === 'arrow' ? () => patchItem(id, { dashed: !item.dashed }) : undefined}
            onHead={item.type === 'arrow' ? () => patchItem(id, { head: !item.head }) : undefined}
            onRaise={locked||item.area?undefined:() => raise([id])}
            onLower={locked||item.area?undefined:() => lower([id])}
            onDuplicate={() => duplicate([id])}
            onDelete={locked?undefined:() => removeItems([id])}
            // (правка 1236) запуск делает глобальный BoardRegenBridge (page.tsx):
            // у доски нет своего тракта генерации, а хук useVideoGen живёт в мосте
            // даже когда вкладка «Доска» свёрнута
            onRegen={canRegen
              ? () => window.dispatchEvent(new CustomEvent('h3:board-regen', { detail: { itemId: id } }))
              : undefined}
          />
        </div>
      ) : null}

      {showBar && !locked && !item.collapsed && isBoxed(item)
        ? (isMedia ? CORNERS : [...CORNERS, ...SIDES]).map((dir) => (
            <span
              key={dir}
              className={`board-handle board-handle--${dir}`}
              data-nogesture
              onPointerDown={startResize(dir)}
              onPointerMove={onPointerMove}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
            />
          ))
        : null}
      </ItemControls>}
    </div>
  )
})

/* ─────────────────────────── тела элементов ─────────────────────────── */

const MediaBody = memo(function MediaBody({
  item,
  selected,
  onNatural,
}: {
  item: Extract<BoardItem, { type: 'image' | 'video' }>
  selected: boolean
  onNatural: (w: number, h: number) => void
}) {
  const { t: tt } = useTranslation()
  const [broken, setBroken] = useState(false)
  /* (правка 1292, 1308 → 1316) Ширина запроса считается в РЕАЛЬНЫХ пикселях
     экрана карточки, а сама таблица «когда оригинал, когда превью и какой
     ширины» вынесена в src/lib/board-media-size.ts — потому что её правили
     дважды по глазам и она снова уезжала. Коротко: карточка занимает
     world × зум × фактор интерфейса × dpr device-пикселей; картинку берём
     ОРИГИНАЛОМ, когда карточка крупная ИЛИ когда превью всё равно не было бы
     меньше файла (перекодировать PNG в JPEG «1-в-1» смысла нет); превью просим
     с 2× запасом, но НЕ больше реальной ширины файла — иначе сервер для видео
     раздувает кадр апскейлом, браузер его сжимает, и кадр выглядит «сжатым». */
  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1
  const uiScale = useBoardStore((s) => s.uiScale) || 1
  const preview = useContext(BoardPreviewZoom)
  // Если карточка впервые появилась во время отдаления, сразу просим
  // целевой размер, иначе весь новый ряд запросит крупные оригиналы.
  const [first] = useState(() => ({ preview, zoom: useBoardStore.getState().targetViewport.zoom }))
  const zoom = preview === first.preview ? first.zoom : preview.zoom
  const sizeKey = mediaSizeKey(item.media)
  const [natural, setNatural] = useState<MediaNaturalSize | null>(() => getMediaSize(sizeKey))
  const pick = pickBoardMediaSource({
    kind: item.type,
    worldWidth: item.width,
    zoom,
    dpr,
    uiScale,
    natural,
  })
  /* Размер файла записываем только когда он известен точно (см. модуль):
     original → naturalWidth = файл; превью уже чем просили → файл ровно такой. */
  const noteNatural = useCallback(
    (w: number, h: number) => {
      if (noteMediaSize(sizeKey, w, h, pick.original ? 0 : pick.width)) {
        setNatural(getMediaSize(sizeKey))
      }
    },
    [sizeKey, pick.original, pick.width],
  )
  const thumb = pick.original
    ? boardMediaUrl(item.media)
    : boardMediaUrl(item.media, pick.width)
  // (1457) Мелкая карточка видео показывает постер, а не отдельный декодер.
  // Выбранная карточка играет всегда — её контролы и превью важны пользователю.
  const liveVideo = item.type === 'video'
    && (selected || pick.onScreenPx / dpr >= BOARD_VIDEO_PLAY_MIN_PX)

  /* (правка 1223) Пропорция карточки берётся из постера: серверный ffmpeg-постер
     имеет настоящие размеры видео, и они известны РАНЬШЕ, чем дойдут метаданные
     самого потока. Иначе первые полсекунды карточка стоит с неправильным
     соотношением, а `object-fit: contain` рисует чёрные полосы.
     (правка 1316) тот же замер питает кэш настоящих размеров — по нему потолок
     запроса превью. */
  useEffect(() => {
    if (item.type !== 'video' || !thumb) return
    const probe = new window.Image()
    probe.onload = () => {
      if (probe.naturalWidth > 0 && probe.naturalHeight > 0) {
        onNatural(probe.naturalWidth, probe.naturalHeight)
        noteNatural(probe.naturalWidth, probe.naturalHeight)
      }
    }
    probe.src = thumb
    return () => {
      probe.onload = null
    }
  }, [item.type, thumb, onNatural, noteNatural])
  /* (правка 1236) пока с этой карточки идёт «Перегенерация», вместо старого
     кадра показываем живой прогон (спиннер/процент/превью из /api/comfy/preview);
     по done мост BoardRegenBridge подменит media на новый файл.
     Ветка стоит ПОСЛЕ всех хуков — ранний return выше уронил бы React (#310). */
  if (item.regen) {
    /* (правка 1248) размер подписей «шаг/процент», плашки «Перегенерация»,
       колёсика и полосы прогресса привязан к РАЗМЕРУ КАРТОЧКИ, а не к
       фиксированным пикселям: карточка на доске рисуется от ~200 до 1200+ px,
       и 13 px текста на карточке в 700 px выглядели микроскопически.
       Коэффициент живёт в CSS-переменной --regen-k; (правка 1401) плашка,
       подписи и полоса дополнительно ограничены в CSS сверху 1.2×, чтобы
       на больших карточках не становиться гигантскими. */
    const uiScale = Math.max(0.75, Math.min(2.6, item.width / 380))
    return (
      <div className="board-card" style={{ '--regen-k': uiScale.toFixed(3) } as React.CSSProperties}>
        {/* (правка 1250) кадр прогона заполняет карточку (object-fit: cover),
            поэтому пустых полей по бокам нет, а proportion и размер карточки
            остаются от РАБОТЫ — правка 1241 пыталась тянуть размер под превью,
            из-за чего карточка прыгала, а поля всё равно оставались */}
        <BoardRegenOverlay token={item.regen.token} />
      </div>
    )
  }
  if (broken) {
    return (
      <div className="board-card">
        <div className="board-card__broken">
          {item.type === 'video' ? (
            <VideoIcon className="h-5 w-5 opacity-50" />
          ) : (
            <ImageIcon className="h-5 w-5 opacity-50" />
          )}
          <span>{tt('Файл недоступен')}</span>
          <span className="text-[10px] opacity-70">{item.media.filename}</span>
        </div>
      </div>
    )
  }
  return (
    <div className="board-card">
      {item.type === 'image' || !liveVideo ? (
        <img
          className="board-card__media"
          src={thumb}
          alt={item.label || item.media.filename}
          loading="lazy"
          draggable={false}
          onLoad={(e) => {
            const el = e.currentTarget
            if (el.naturalWidth) {
              onNatural(el.naturalWidth, el.naturalHeight)
              // (правка 1316) этот же замер кормит потолок запроса превью
              noteNatural(el.naturalWidth, el.naturalHeight)
            }
          }}
          onError={() => setBroken(true)}
        />
      ) : (
        <BoardVideoPlayer
          src={boardMediaUrl(item.media)}
          poster={thumb}
          selected={selected}
          onNatural={onNatural}
          onBroken={() => setBroken(true)}
        />
      )}
      {/* (правка 1232) подписи с именем файла над кадром больше нет: слой лежал
          у нижней кромки и налазил на контролы видеоплеера. Имя видно в
          строке состояния и в подсказке рейки, а в карточке — сам кадр */}
    </div>
  )
}, (a, b) => a.selected === b.selected && a.onNatural === b.onNatural &&
  a.item.type === b.item.type && a.item.width === b.item.width && a.item.media === b.item.media &&
  a.item.label === b.item.label && a.item.regen === b.item.regen)

function NoteBody({
  item,
  editing,
  setEditing,
  fontSize,
}: {
  item: Extract<BoardItem, { type: 'note' }>
  editing: boolean
  setEditing: (on: boolean) => void
  fontSize: number
}) {
  const { t: tt } = useTranslation()
  const patch = useBoardStore((s) => s.patchItem)
  const ref = useRef<HTMLTextAreaElement | null>(null)
  /* (правка 1225) Заметка редактируется по ДВОЙНОМУ клику. Одинарный клик по
     стикеру теперь переносит и выделяет его: раньше textarea перехватывал
     pointerdown, и стикер нельзя было сдвинуть — только за grip в баре.
     (правка 1227) сам двойной клик ловит корень элемента — см. BoardItem. */
  useEffect(() => {
    if (!editing) return
    const t = window.setTimeout(() => ref.current?.focus(), 0)
    return () => window.clearTimeout(t)
  }, [editing])
  return (
    <div className="board-note">
      <textarea
        ref={ref}
        className={cn('board-note__text', editing && 'board-note__text--editing')}
        style={{ fontSize }}
        value={item.text}
        readOnly={!editing}
        {...(editing ? { 'data-nogesture': '' } : {})}
        placeholder={editing ? tt('Заметка…') : ''}
        onChange={(e) => patch(item.id, { text: e.target.value })}
        onBlur={() => setEditing(false)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation()
            setEditing(false)
            ref.current?.blur()
          }
        }}
        onPointerDown={(e) => {
          if (editing) e.stopPropagation()
        }}
      />
    </div>
  )
}

function TextBody({
  item,
  textRef,
  editing,
  setEditing,
}: {
  item: Extract<BoardItem, { type: 'text' }>
  textRef: React.RefObject<HTMLTextAreaElement | null>
  editing: boolean
  setEditing: (on: boolean) => void
}) {
  const patch = useBoardStore((s) => s.patchItem)
  // (правка 1225) тот же порядок, что у заметки: двойной клик — правка
  useEffect(() => {
    if (!editing) return
    const t = window.setTimeout(() => textRef.current?.focus(), 0)
    return () => window.clearTimeout(t)
  }, [editing, textRef])
  return (
    <textarea
      ref={textRef}
      className={cn('board-text', editing && 'board-text--editing')}
      style={{ fontSize: item.fontSize, textAlign: item.align }}
      value={item.text}
      rows={1}
      spellCheck={false}
      readOnly={!editing}
      {...(editing ? { 'data-nogesture': '' } : {})}
      onBlur={() => setEditing(false)}
      onChange={(e) => patch(item.id, { text: e.target.value })}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation()
          setEditing(false)
          textRef.current?.blur()
        }
      }}
      onPointerDown={(e) => {
        if (editing) e.stopPropagation()
      }}
    />
  )
}

function ShapeBody({ item }: { item: Extract<BoardItem, { type: 'shape' }> }) {
  // (правка 1231) ширина полосы попадания: сам штрих, но не меньше ~11 экран px
  // (uiFx уже переворачивает и зум мира, и CSS-zoom интерфейса)
  const uiFx = useBoardStore(s => boardUiFx(s.viewport.zoom, s.uiScale))
  const hit = Math.max(11 * uiFx, item.strokeWidth * 2)
  /* (правка 1299) толщина рамки фигуры — в ЭКРАННЫХ пикселях при любом зуме
     (тот же boardUiPx, что у рамки выделения, правка 1255): раньше borderWidth
     был в world-px, и при отдалении рамка становилась волосяной и исчезала. */
  const strokeW = useBoardStore(s => Math.max(1, boardUiPx(item.strokeWidth, s.viewport.zoom, s.uiScale)))
  return (
    <>
      <div
        className={cn(
          'board-shape',
          item.shape === 'rounded' && 'board-shape--rounded',
          item.shape === 'ellipse' && 'board-shape--ellipse',
          !item.filled && 'board-shape--empty',
        )}
        style={{
          borderWidth: strokeW,
          // (правка 1439) CSS-непрозрачность фигуры; 100 = как раньше.
          opacity: Math.max(0, Math.min(100, item.opacity ?? 100)) / 100,
        }}
      />
      {/* незаполненная рамка: клик берётся только за штрих, interior проваливается
          к объектам под ней (и к рамке выделения канваса) */}
      {item.filled ? null : (
        <svg
          className={cn('board-shape__hit', item.shape === 'rounded' && 'board-shape__hit--rounded')}
          width="100%"
          height="100%"
          aria-hidden="true"
          focusable="false"
        >
          {item.shape === 'ellipse' ? (
            <ellipse cx="50%" cy="50%" rx="50%" ry="50%" strokeWidth={hit} />
          ) : (
            <rect x="0" y="0" width="100%" height="100%" strokeWidth={hit} />
          )}
        </svg>
      )}
    </>
  )
}

/**
 * Стрелка: SVG в своих габаритах, концы уже посчитаны стором (для привязанных
 * — на границе элементов). Прозрачный широкий штрих под основным — чтобы в
 * тонкую стрелку можно было попасть курсором.
 */
function ArrowBody({
  item,
  width,
  height,
  selected,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
}: {
  item: BoardArrowItem
  width: number
  height: number
  selected: boolean
  onPointerDown: (e: React.PointerEvent) => void
  onPointerMove: (e: React.PointerEvent) => void
  onPointerUp: (e: React.PointerEvent) => void
  onPointerCancel: (e: React.PointerEvent) => void
}) {
  const x1 = item.x1 - Math.min(item.x1, item.x2)
  const y1 = item.y1 - Math.min(item.y1, item.y2)
  const x2 = item.x2 - Math.min(item.x1, item.x2)
  const y2 = item.y2 - Math.min(item.y1, item.y2)
  /* (правка 1299) штрих стрелки — в экранных пикселях при любом зуме
     (boardUiPx, как у рамки выделения и рамки фигуры). */
  const lineW = useBoardStore(s => boardUiPx(Math.max(1, item.strokeWidth + (selected ? 1.5 : 0)), s.viewport.zoom, s.uiScale))
  const hitW = useBoardStore(s => boardUiPx(Math.max(14, item.strokeWidth * 6), s.viewport.zoom, s.uiScale))
  const mx=(x1+x2)/2,my=(y1+y2)/2
  const bend=item.curved ? Math.min(130,Math.hypot(x2-x1,y2-y1)*.28) : 0
  const path=`M ${x1} ${y1} Q ${mx} ${my-bend} ${x2} ${y2}`
  return (
    <svg className="board-preview" width={width} height={height} style={{ overflow: 'visible' }}>
      <defs>
        <marker
          id={`bh-${item.id}`}
          viewBox="0 0 10 10"
          refX="8"
          refY="5"
          markerWidth="6"
          markerHeight="6"
          orient="auto-start-reverse"
        >
          <path d="M 0 0 L 10 5 L 0 10 z" fill="context-stroke" />
        </marker>
      </defs>
      <g onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerCancel}>
        <path d={path} fill="none" stroke="transparent" strokeWidth={hitW} />
        {item.label && <text x={mx} y={my-bend/2-6} textAnchor="middle" fill={toneValue(item.tone)} fontSize={16}>{item.label}</text>}
        <path d={path} fill="none"
          stroke={toneValue(item.tone)}
          strokeWidth={lineW}
          strokeDasharray={item.dashed ? '6 4' : undefined}
          markerEnd={item.head ? `url(#bh-${item.id})` : undefined}
        />
      </g>
    </svg>
  )
}

/* ─────────────────────── тулбар выделенного элемента ─────────────────── */

function ItemBar({
  tone,
  showTone,
  align,
  fontSize,
  dashed,
  head,
  strokeWidth,
  filled,
  opacity,
  onTone,
  onAlign,
  onFontSize,
  onStrokeWidth,
  onFilled,
  onOpacity,
  onDashed,
  onHead,
  onRaise,
  onLower,
  onDuplicate,
  onDelete,
  onRegen,
}: {
  tone: BoardTone
  /** (правка 1225) у картинок и видео тон ни на что не влияет — свотчи не показываем */
  showTone: boolean
  align?: 'left' | 'center' | 'right'
  fontSize?: number
  dashed?: boolean
  head?: boolean
  /** (правка 1229) толщина линии: есть у фигур и стрелок; дельту считает родитель из стора */
  strokeWidth?: number
  /** (правка 1439) заливка и непрозрачность (0–100, 100 — видимая) — только у фигур */
  filled?: boolean
  opacity?: number
  onTone: (t: BoardTone) => void
  onAlign: (a: 'left' | 'center' | 'right') => void
  onFontSize: (n: number) => void
  onStrokeWidth?: (delta: number) => void
  onFilled?: () => void
  onOpacity?: (value: number) => void
  onDashed?: () => void
  onHead?: () => void
  onRaise?: () => void
  onLower?: () => void
  onDuplicate: () => void
  onDelete?: () => void
  /** (правка 1236) «Перегенерировать»: есть только у медиа-карточек работ студии */
  onRegen?: () => void
}) {
  const { t: tt } = useTranslation()
  const ALIGN_ICON = { left: AlignLeftIcon, center: AlignCenterIcon, right: AlignRightIcon } as const
  return (
    <>
      {align !== undefined ? (
        <div className="ui-icon-seg" data-nogesture>
          {(['left', 'center', 'right'] as const).map((a) => {
            const Icon = ALIGN_ICON[a]
            return (
              <button
                key={a}
                type="button"
                className="ui-icon-seg__item"
                aria-pressed={align === a}
                title={tt('Выравнивание')}
                onClick={() => onAlign(a)}
              >
                <Icon className="h-3.5 w-3.5" />
              </button>
            )
          })}
        </div>
      ) : null}
      {fontSize !== undefined ? (
        <div className="ui-icon-seg" data-nogesture>
          <button
            type="button"
            className="ui-icon-seg__item"
            title={tt('Мельче')}
            onClick={() => onFontSize(Math.max(11, fontSize - 2))}
          >
            <span className="text-[10px] leading-none">A−</span>
          </button>
          <button
            type="button"
            className="ui-icon-seg__item"
            title={tt('Крупнее')}
            onClick={() => onFontSize(Math.min(120, fontSize + 2))}
          >
            <span className="text-[12px] leading-none">A+</span>
          </button>
        </div>
      ) : null}
      {strokeWidth !== undefined ? (
        /* (правка 1229) толщина линии: у фигуры она идёт в рамку, у стрелки —
           в штрих. Значение показывает число px, чтобы человек не гадывал */
        <div className="ui-icon-seg" data-nogesture>
          <button
            type="button"
            className="ui-icon-seg__item"
            title={tt('Тоньше')}
            onClick={() => onStrokeWidth?.(-1)}
          >
            <span className="text-[11px] leading-none">−</span>
          </button>
          <span
            className="ui-num px-1 text-[10px] leading-none whitespace-nowrap text-muted-foreground"
            title={tt('Толщина линии')}
          >
            {strokeWidth} px
          </span>
          <button
            type="button"
            className="ui-icon-seg__item"
            title={tt('Толще')}
            onClick={() => onStrokeWidth?.(1)}
          >
            <span className="text-[12px] leading-none">+</span>
          </button>
        </div>
      ) : null}
      {onFilled && filled !== undefined ? (
        <button
          type="button"
          className="ui-icon-seg__item"
          data-nogesture
          aria-pressed={filled}
          aria-label={tt('Заливка фигуры')}
          title={tt('Заливка фигуры')}
          onClick={onFilled}
          style={{ width: 'auto', paddingInline: 6 }}
        >
          <span className="inline-flex items-center gap-1">
            <PaintBucketIcon className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="text-[10px] leading-none">{tt('Заливка')}</span>
          </span>
        </button>
      ) : null}
      {opacity !== undefined && onOpacity ? (
        <label
          className="flex items-center gap-1 px-1 text-[10px] text-muted-foreground"
          data-nogesture
          title={tt('Прозрачность фигуры: 0% — непрозрачная, 100% — полностью прозрачная')}
        >
          <DropletIcon className="h-3 w-3 shrink-0" aria-hidden="true" />
          <input
            type="range"
            min={0}
            max={100}
            step={1}
            value={100 - Math.max(0, Math.min(100, Math.round(opacity)))}
            onChange={(e) => onOpacity(100 - Number(e.target.value))}
            style={{ width: 64 }}
            aria-label={tt('Прозрачность фигуры')}
          />
          <span className="w-7 text-right tabular-nums text-foreground">
            {100 - Math.max(0, Math.min(100, Math.round(opacity)))}%
          </span>
        </label>
      ) : null}
      {onDashed && onHead ? (
        <div className="ui-icon-seg" data-nogesture>
          <button type="button" className="ui-icon-seg__item" aria-pressed={dashed} title={tt('Пунктир')} onClick={onDashed}>
            <MoreHorizontalIcon className="h-3.5 w-3.5" />
          </button>
          <button type="button" className="ui-icon-seg__item" aria-pressed={head} title={tt('Остриё')} onClick={onHead}>
            <ChevronRightIcon className="h-3.5 w-3.5" />
          </button>
        </div>
      ) : null}
      {showTone ? (
        <div className="board-swatches" data-nogesture>
          {BOARD_TONE_KEYS.map((key) => (
            <button
              key={key}
              type="button"
              className="board-swatch"
              style={toneStyle(key)}
              aria-pressed={tone === key}
              title={tt(BOARD_TONE_LABELS[key])}
              onClick={() => onTone(key)}
            />
          ))}
        </div>
      ) : null}
      <div className="ui-icon-seg" data-nogesture>
        {/* (правка 1236) перегенерация — действие над СОДЕРЖИМЫМ карточки,
            поэтому стоит первым в сегменте, до порядка и дубликата */}
        {onRegen ? (
          <button type="button" className="ui-icon-seg__item" title={tt('Перегенерировать')} onClick={onRegen}>
            <RotateCcwIcon className="h-3.5 w-3.5" />
          </button>
        ) : null}
        <button type="button" className="ui-icon-seg__item" title={tt('На передний план')} disabled={!onRaise} onClick={onRaise}>
          <ArrowUpToLineIcon className="h-3.5 w-3.5" />
        </button>
        <button type="button" className="ui-icon-seg__item" title={tt('На задний план')} disabled={!onLower} onClick={onLower}>
          <ArrowDownToLineIcon className="h-3.5 w-3.5" />
        </button>
        <button type="button" className="ui-icon-seg__item" title={tt('Дублировать')} onClick={onDuplicate}>
          <CopyIcon className="h-3.5 w-3.5" />
        </button>
        <button type="button" className="ui-icon-seg__item" title={tt('Удалить')} disabled={!onDelete} onClick={onDelete}>
          <Trash2Icon className="h-3.5 w-3.5" />
        </button>
      </div>
    </>
  )
}
