/**
 * (правка 1221) Стор «Доски» — модель данных, окно просмотра и операции.
 *
 * Взята СУТЬ из демо-проекта (см. dev-docs/board-mini-ps-plan.md), а не его код:
 *  • плоский словарь `items` + z-порядок, world-координаты (пан/зум элементы не
 *    переписывают);
 *  • пара `viewport`/`targetViewport` — рисуем одно, стремимся к другому (см.
 *    board-geometry.stepViewport), иначе зум колесом «прыгает»;
 *  • привязанные стрелки (`fromId`/`toId`) — концы пересчитываются при каждом
 *    перемещении, удаляемый элемент не оставляет висячих стрелок;
 *  • persist через zustand, ключ студийной конвенции `h3-board`.
 *
 * Чего здесь НЕТ сознательно:
 *  • `rotation` — в демо поле было, а UI поворота не было вовсе: мёртвый код;
 *  • hex-цветов — тон элемента хранится КЛЮЧОМ палитры (`'a'..'e'`, `'accent'`),
 *    а цвет даёт тема (токены `--board-*` / `--mode`). Перекрасить стикер —
 *    значит сменить тему, а не чинить сохранённые данные.
 */
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { createBoardStorage } from './board-storage'
import { DEFAULT_STORY_SETTINGS, normalizeStorySettings, type BoardStorySettings } from './board-story'
import {
  BOARD_ARROW_PAD,
  clampLineWidth,
  clampZoom,
  edgePoint,
  fitViewport,
  panBy,
  stepViewport,
  type BoardPoint,
  type BoardRect,
  type BoardViewport,
  unionBounds,
  zoomAt,
} from './board-geometry'
// (правка 1249) тип направляющей привязки — из чистой геометрии board-snap
import type { SnapGuide } from './board-snap'
import { copySet, isLocked, itemBounds, moveSet, remapCopies, reorderLayers, visibleOnBoard } from './board-rules'
export { groupMembers, isLocked, itemBounds, sortedItemIds, visibleOnBoard } from './board-rules'

/** Ключ палитры: `'accent'` = цвет вкладки, `'a'..'e'` = токены `--board-*`. */
export type BoardTone = 'accent' | 'a' | 'b' | 'c' | 'd' | 'e' | 'gray' | 'white'
export const BOARD_TONES: readonly BoardTone[] = ['accent', 'a', 'b', 'c', 'd', 'e', 'gray', 'white']

export type BoardShapeKind = 'rect' | 'rounded' | 'ellipse'
export type BoardTextAlign = 'left' | 'center' | 'right'

/* ── (правка 1260) ширина рейки «Источники» ──
   Заводская ширина лежит в CSS (.board-rail), здесь — пределы. Растянуть
   разрешено ровно вдвое: вдвое шире — и рейка начинает съедать холст, ради
   которого доска и сделана. Нижняя граница = заводская: ужимать рейку под
   неё нельзя, там уже не помещаются две колонки превью. */
export const RAIL_WIDTH_DEFAULT = 292
export const RAIL_WIDTH_MIN = 292
export const RAIL_WIDTH_MAX = RAIL_WIDTH_DEFAULT * 2

/** (правка 1259) порядок работ в рейке: папками или по свежести. */
export type RailSortMode = 'folder' | 'date'

/**
 * Ссылка на файл студии, а не URL. persist хранит именно её: адрес
 * `/api/comfy/file?...&_t=<mtime>` протухает (mtime меняется, файл переезжает в
 * папку проекта), а `{filename, subfolder, source}` переживает и перезапуск, и
 * перемещение галереи.
 */
export interface BoardMediaRef {
  filename: string
  subfolder: string
  /** output = работы из галерей, input = загруженные с ПК (ComfyUI input/). */
  source: 'output' | 'input'
  /** mtime в секундах — только для сброса кэша в URL (`&_t=`), данные от него не зависят */
  mtime?: number
}

interface BoardBase {
  label?: string
  locked?: boolean
  group?: string
  parent?: string
  area?: boolean
  collapsed?: boolean
  curved?: boolean
  id: string
  z: number
  createdAt: number
}

interface Boxed extends BoardBase {
  x: number
  y: number
  width: number
  height: number
}

export interface BoardMediaItem extends Boxed {
  takes?: Array<BoardMediaRef & {draft?:string}>
  best?: number
  favorite?: boolean
  tag?: BoardTone
  order?: number
  duration?: number
  camera?: string
  action?: string
  prompt?: string
  type: 'image' | 'video'
  media: BoardMediaRef
  /** подпись под карточкой (имя файла без расширения, правится пользователем) */
  label?: string
  /**
   * (правка 1236) «Перегенерация» с этой карточки: задача поставлена в общую
   * очередь генерации, а карточка показывает живой прогон вместо файла.
   * `token` — clientToken, переданный в useVideoGen.generate(): по нему
   * карточка находит СВОЙ элемент очереди (элемент появляется синхронно,
   * ещё до того как generate() дождётся хода в шлюзе). Переживает перезагрузку
   * доски — элемент очереди тоже персистится и восстанавливается по token'у.
   */
  regen?: { token: string; startedAt: number } | null
}

export interface BoardNoteItem extends Boxed {
  type: 'note'
  text: string
  tone: BoardTone
}

export interface BoardTextItem extends Boxed {
  type: 'text'
  text: string
  tone: BoardTone
  align: BoardTextAlign
  fontSize: number
  /** (правка 1298) авторазмер по содержимому: undefined/true — размер под
   *  текстом; false — человек растянул объект сам, студия больше не трогает
   *  габариты. До этого высота ALWAYS подтягивалась эффектом: вертикальный
   *  ресайз текста вызывал войну «перетаскивание ↔ эффект» и краш страницы
   *  (React #185 maximum update depth) при Enter в растянутом объекте. */
  autoSize?: boolean
}

export interface BoardShapeItem extends Boxed {
  type: 'shape'
  shape: BoardShapeKind
  tone: BoardTone
  strokeWidth: number
  filled: boolean
  /**
   * (правка 1439) Непрозрачность фигуры 0–100 (как CSS opacity: 100 —
   * полностью видимая, 0 — прозрачная). Поле необязательно в старых
   * персистах: UI читает `opacity ?? 100`, а normalizeBoardDoc его дописывает.
   */
  opacity: number
}

export interface BoardArrowItem extends BoardBase {
  type: 'arrow'
  /** концы в world-px; когда есть fromId/toId — они производные от элементов */
  x1: number
  y1: number
  x2: number
  y2: number
  fromId: string | null
  toId: string | null
  tone: BoardTone
  strokeWidth: number
  dashed: boolean
  head: boolean
}

export type BoardItem = BoardMediaItem | BoardNoteItem | BoardTextItem | BoardShapeItem | BoardArrowItem

/**
 * Вход `addItem`. `Omit` применяется ПОСОЛЕВО: если написать
 * `Omit<BoardItem, 'id' | 'z' | 'createdAt'>`, TypeScript схлопнет union в один
 * тип с общими полями, и `type: 'note'` перестанет требовать `text`/`tone`.
 */
export type BoardItemInput =
  | Omit<BoardMediaItem, 'id' | 'z' | 'createdAt'>
  | Omit<BoardNoteItem, 'id' | 'z' | 'createdAt'>
  | Omit<BoardTextItem, 'id' | 'z' | 'createdAt'>
  | Omit<BoardShapeItem, 'id' | 'z' | 'createdAt'>
  | Omit<BoardArrowItem, 'id' | 'z' | 'createdAt'>

export function isBoxed(item: BoardItem): item is BoardMediaItem | BoardNoteItem | BoardTextItem | BoardShapeItem {
  return item.type !== 'arrow'
}

/** Разрядный номер карточки («004») — как в галереях студии. */
export function boardOrdinal(index: number, total: number): string {
  return String(total - index).padStart(3, '0')
}

export type BoardTool = 'note' | 'text' | 'rect' | 'rounded' | 'ellipse' | 'arrow'

export interface BoardProject {
  projectId:string
  projectName:string
  modified:number
  items:Record<string,BoardItem>
  maxZ:number
  viewport:BoardViewport
  storySettings?: BoardStorySettings
}
interface BoardState {
  projectName: string
  projectId: string
  modified: number
  projects: BoardProject[]
  storySettings: BoardStorySettings
  setStorySettings: (patch: Partial<BoardStorySettings>) => void
  remoteEpoch: number
  sizingEpoch: number
  items: Record<string, BoardItem>
  maxZ: number
  selected: string[]
  viewport: BoardViewport
  targetViewport: BoardViewport
  /** ид элемента, от которого тянут стрелку (режим связи), или null */
  arrowFromId: string | null
  /** какой инструмент протяжки активен (фигура рисуется рамкой) */
  drawTool: BoardTool | null
  /** размер окна канваса в экранных CSS-px: нужен fitToContent из тулбара */
  container: { w: number; h: number }
  setContainer: (w: number, h: number) => void
  /**
   * между экранными px указателя и CSS-px канваса (правка 1223): в веб-превью
   * интерфейс рисуется с CSS `zoom` 0.8, и без этой поправки перенос и ресайз
   * элементов отстают от курсора, а рамка выделения уезжает к левому верхнему
   * углу. В Electron масштаб делает нативный zoom Chromium — там фактор 1.
   */
  uiScale: number
  setUiScale: (scale: number) => void
  /**
   * зажата ли клавиша «пан» (пробел). Борды обязаны пропустить такой
   * pointerdown себе, иначе пан не работает поверх объектов (правка 1225).
   */
  panMode: boolean
  setPanMode: (on: boolean) => void
  /**
   * (правка 1229) точечная сетка фона: пользователь попросил возможность её
   * гасить — на пёстром скриншоте или кадре точки только мешают.
   */
  showGrid: boolean
  setShowGrid: (on: boolean) => void
  toggleGrid: () => void
  /**
   * (правка 1240) рейка «Источники» сворачивается как панель ассистента.
   * По умолчанию СВЁРНУТА: доска — рабочее пространство, и список галерей
   * справа постоянным не нужен, а на маленьких окнах он съедает холст.
   */
  railOpen: boolean
  setRailOpen: (on: boolean) => void
  /**
   * (правка 1260) ширину рейки «Источники» можно тянуть за левый край.
   * Заводская 292 px — на узком окне список из 2–3 колонок тесен, поэтому
   * рейку разрешают растянуть ровно вдвое (RAIL_WIDTH_MAX). Настройка
   * человека, персистится.
   */
  railWidth: number
  setRailWidth: (px: number) => void
  /**
   * (правка 1259) порядок работ в рейке: 'folder' — группами по папкам
   * (внутри папки свежие выше), 'date' — прежнее поведение (свежее выше).
   */
  railSort: RailSortMode
  setRailSort: (mode: RailSortMode) => void
  /** (правка 1259) выбранная папка фильтра ('' = все папки). Персистится. */
  railFolder: string
  setRailFolder: (folder: string) => void
  /**
   * (правка 1249) направляющие привязки во время переноса с зажатым Ctrl.
   * Транзиент: их нет в persist — это подсказка курсора, а не содержимое доски.
   */
  snapGuides: SnapGuide[]
  setSnapGuides: (lines: SnapGuide[]) => void
  /**
   * (правка 1229) тон и толщина НОВЫХ фигур и стрелок. Тулбар выбранного
   * элемента правит и сам объект, и эту настройку: следующая фигура выходит
   * такой же толщины, как только что подогнанная, — и её прев видно ещё во
   * время протяжки.
   */
  shapeTone: BoardTone
  setShapeTone: (t: BoardTone) => void
  lineWidth: number
  setLineWidth: (n: number) => void

  addItem: (item: BoardItemInput) => string
  patchItem: (id: string, patch: Partial<BoardItem>) => void
  setSize: (id: string, width: number, height: number) => void
  removeItems: (ids: string[]) => void
  moveBy: (ids: string[], dx: number, dy: number) => void
  duplicate: (ids: string[]) => string[]
  /**
   * (правка 1237) внутренний буфер доски для Ctrl+C / Ctrl+X / Ctrl+V.
   * `clipboard` — снимки скопированных элементов (НЕ сериализуется: ссылка на
   * конкретную доску, а карточка с чужой машины всё равно не имеет смысла);
   * `pasteCounter` — на сколько каскада уезжает каждая следующая вставка,
   * сбрасывается при новом копировании.
   */
  clipboard: BoardItem[]
  pasteCounter: number
  copyItems: (ids: string[], exact?: boolean) => void
  cutItems: (ids: string[]) => void
  /**
   * Вставка. `at` — мировая точка, в центр которой ставят габарит вставки
   * (канвас передаёт центр вьюпорта — так вставка гарантированно на экране);
   * без `at` — обычный каскад от исходных координат. Стрелки внутри набора
   * связываются с ВСТАВЛЕННЫМИ элементами, концы на чужие — отвязываются.
   */
  pasteItems: (at?: BoardPoint) => string[]
  raise: (ids: string[]) => void
  lower: (ids: string[]) => void

  setSelection: (ids: string[]) => void
  toggleSelected: (id: string) => void
  clearSelection: () => void

  beginArrow: (fromId: string) => void
  completeArrow: (toId: string) => void
  cancelArrow: () => void
  setDrawTool: (tool: BoardTool | null) => void
  createShape: (rect: BoardRect) => string | null

  panView: (dx: number, dy: number) => void
  zoomView: (factor: number, center: BoardPoint) => void
  setZoom: (zoom: number, center: BoardPoint) => void
  /** зум шагом вокруг центра окна — для кнопок тулбара и клавиш +/− */
  zoomStep: (factor: number) => void
  settleView: () => void
  /** один кадр плавного зума; true = долетели до цели, rAF-петлю можно гасить */
  stepView: (elapsedMs?: number) => boolean
  fitToContent: (container?: { w: number; h: number }) => void
  resetView: () => void
  clearBoard: () => void
}

let seq = 0
function newId(): string {
  seq += 1
  return `b${Date.now().toString(36)}${seq.toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

const DEFAULT_VIEWPORT: BoardViewport = { x: 0, y: 0, zoom: 1 }

/** (правка 1237) на сколько world-px уезжает каждая повторная вставка из буфера */
const PASTE_CASCADE = 28

// В локальной копии нет выделения, направляющих и промежуточной цели зума.
function boardSnapshot(s: BoardState) {
  return {
    projects: s.projects, projectName: s.projectName, projectId: s.projectId, modified: s.modified,
    storySettings: s.storySettings,
    items: s.items, maxZ: s.maxZ,
    viewport: s.viewport, targetViewport: s.viewport,
    showGrid: s.showGrid, shapeTone: s.shapeTone, lineWidth: s.lineWidth,
    railOpen: s.railOpen, railWidth: s.railWidth, railSort: s.railSort, railFolder: s.railFolder,
  }
}

const localBoard = createBoardStorage<ReturnType<typeof boardSnapshot>>()
export const flushBoardStorage = localBoard.flush

export const useBoardStore = create<BoardState>()(
  persist(
    (set, get) => ({
      projectName:'', projectId:'main', modified:0, projects:[], storySettings:DEFAULT_STORY_SETTINGS,
      setStorySettings:(patch)=>set((s)=>({storySettings:normalizeStorySettings({...s.storySettings,...patch})})),
      remoteEpoch:0,sizingEpoch:0,
      items: {},
      maxZ: 1,
      selected: [],
      // (правка 1237) внутренний буфер Ctrl+C/X/V; в persist не попадает
      clipboard: [],
      pasteCounter: 0,
      viewport: DEFAULT_VIEWPORT,
      targetViewport: DEFAULT_VIEWPORT,
      arrowFromId: null,
      drawTool: null,
      container: { w: 0, h: 0 },
      setContainer: (w, h) => set((s) => (s.container.w === w && s.container.h === h ? s : { container: { w, h } })),
      uiScale: 1,
      setUiScale: (scale) =>
        set((s) => (Math.abs(s.uiScale - scale) < 0.001 ? s : { uiScale: scale })),
      panMode: false,
      setPanMode: (on) => set((s) => (s.panMode === on ? s : { panMode: on })),
      /* (правка 1229) настройки новых объектов: тон и толщина линии, которые
         тулбар элемента синхронизирует с выбранной карточкой, и точки фона */
      showGrid: true,
      setShowGrid: (on) => set((s) => (s.showGrid === on ? s : { showGrid: on })),
      toggleGrid: () => set((s) => ({ showGrid: !s.showGrid })),
      /* (правка 1240) рейка «Источники» по умолчанию свёрнута; состояние —
         настройка человека, персистится вместе с остальными */
      railOpen: false,
      setRailOpen: (on) => set((s) => (s.railOpen === on ? s : { railOpen: on })),
      /* (правка 1260) ширина рейки: clamp в сеттере — ручка тянет за край, а
         пределы знает стор, иначе у человека на узком окне рейка съела бы холст */
      railWidth: RAIL_WIDTH_DEFAULT,
      setRailWidth: (px) => {
        const v = Math.min(RAIL_WIDTH_MAX, Math.max(RAIL_WIDTH_MIN, Math.round(px)))
        set((s) => (s.railWidth === v ? s : { railWidth: v }))
      },
      /* (правка 1259) по умолчанию — по папкам: список из десятков работ
         в алфавите папок находится глазами, а «свежее сверху» годится, когда
         человек только что что-то сгенерировал */
      railSort: 'folder',
      setRailSort: (mode) => set((s) => (s.railSort === mode ? s : { railSort: mode })),
      railFolder: '',
      setRailFolder: (folder) => set((s) => (s.railFolder === folder ? s : { railFolder: folder })),
      /* (правка 1249) направляющие привязки: живут только пока идёт перенос */
      snapGuides: [],
      setSnapGuides: (lines) => {
        const prev = get().snapGuides
        if (prev !== lines && (prev.length || lines.length)) set({ snapGuides: lines })
      },
      shapeTone: 'a',
      setShapeTone: (tone) => set((s) => (s.shapeTone === tone ? s : { shapeTone: tone })),
      lineWidth: 2,
      setLineWidth: (n) => {
        const v = clampLineWidth(n)
        set((s) => (s.lineWidth === v ? s : { lineWidth: v }))
      },

      addItem: (raw) => {
        const id = newId()
        set((s) => {
          const z = s.maxZ + 1
          const item = { ...raw, id, z, createdAt: Date.now() } as BoardItem
          return { items: { ...s.items, [id]: item }, maxZ: z, selected: [id] }
        })
        return id
      },

      patchItem: (id, patch) =>
        set((s) => {
          const cur = s.items[id]
          if (!cur) return s
          const geometry='width' in patch || 'height' in patch || 'x' in patch || 'y' in patch
          if(geometry && isLocked(cur,s.items))return s
          const items={ ...s.items, [id]: { ...cur, ...patch } as BoardItem }
          const collapse='collapsed' in patch
          return { items:geometry||collapse?reattachArrows(items,new Set([id])):items,
            selected:collapse && patch.collapsed?s.selected.filter(k=>items[k] && visibleOnBoard(items[k],items)):s.selected }
        }),

      setSize: (id, width, height) =>
        set((s) => {
          const cur = s.items[id]
          if (!cur || isLocked(cur,s.items) || !isBoxed(cur)) return s
          if (Math.abs(cur.width - width) < 0.5 && Math.abs(cur.height - height) < 0.5) return s
          return { sizingEpoch:s.sizingEpoch+1,items:reattachArrows({ ...s.items, [id]: { ...cur, width, height } },new Set([id])) }
        }),

      removeItems: (ids) =>
        set((s) => {
          const gone = new Set(ids.filter(id=>s.items[id] && !isLocked(s.items[id],s.items)))
          if(!gone.size)return s
          const items: Record<string, BoardItem> = {}
          for (const [id, it] of Object.entries(s.items)) {
            if (gone.has(id)) continue
            // стрелка не должна переживать свой конец: либо отвязываем конец,
            // либо удаляем стрелку целиком, если от неё ничего не осталось
            if (it.type === 'arrow') {
              const fromId = it.fromId && gone.has(it.fromId) ? null : it.fromId
              const toId = it.toId && gone.has(it.toId) ? null : it.toId
              if ((it.fromId && !fromId) && (it.toId && !toId)) continue
              if (fromId === it.fromId && toId === it.toId) {
                items[id] = it
                continue
              }
              items[id] = { ...it, fromId, toId }
              continue
            }
            items[id] = it.parent && gone.has(it.parent) ? {...it,parent:undefined} : it
          }
          if([...gone].some(id=>{const i=s.items[id];return i && 'order' in i && i.order})){
            Object.values(items).filter((it):it is BoardMediaItem=>'order' in it && !!it.order)
              .sort((a,b)=>a.order!-b.order!).forEach((it,n)=>{items[it.id]={...it,order:n+1}})
          }
          return { items, selected: s.selected.filter((id) => !!items[id]) }
        }),

      moveBy: (ids, dx, dy) =>
        set((s) => {
          if (!ids.length || (!dx && !dy)) return s
          const moved = moveSet(ids,s.items)
          if(!moved.size)return s
          const items: Record<string, BoardItem> = { ...s.items }
          for (const id of moved) {
            const it = items[id]
            if (!it) continue
            if (isBoxed(it)) items[id] = { ...it, x: it.x + dx, y: it.y + dy }
            else {
              items[id] = { ...it, x1: it.x1 + dx, y1: it.y1 + dy, x2: it.x2 + dx, y2: it.y2 + dy }
            }
          }
          return { items: reattachArrows(items, moved) }
        }),

      duplicate: (ids) => {
        const created: string[] = []
        set((s) => {
          const items = { ...s.items }
          let maxZ = s.maxZ
          const byOld = new Map<string, string>()
          for (const id of copySet(ids,s.items)) {
            const src = items[id]
            if (!src) continue
            const nid = newId()
            created.push(nid)
            maxZ += 1
            if (isBoxed(src)) {
              items[nid] = { ...src, id: nid, z: maxZ, createdAt: Date.now(), x: src.x + 24, y: src.y + 24 }
            } else {
              // концы копируем привязанными к тем же элементам (или свободными)
              items[nid] = {
                ...src,
                id: nid,
                z: maxZ,
                createdAt: Date.now(),
                x1: src.x1 + 24,
                y1: src.y1 + 24,
                x2: src.x2 + 24,
                y2: src.y2 + 24,
              }
            }
            byOld.set(id, nid)
          }
          // дубликат мультивыбора сохраняет связи внутри копируемого набора
          for (const id of byOld.values()) {
            const it = items[id]
            if (it?.type !== 'arrow') continue
            const fromId = it.fromId ? byOld.get(it.fromId) ?? it.fromId : it.fromId
            const toId = it.toId ? byOld.get(it.toId) ?? it.toId : it.toId
            items[id] = { ...it, fromId, toId }
          }
          remapCopies(items,byOld,newId)
          return { items, maxZ, selected: created.filter(id=>visibleOnBoard(items[id],items)) }
        })
        return created
      },

      /* ── (правка 1237) буфер обмена доски: Ctrl+C / Ctrl+X / Ctrl+V ── */

      copyItems: (ids, exact=false) =>
        set((s) => {
          const picked = (exact?ids:copySet(ids,s.items))
            .map((id) => s.items[id])
            .filter((it): it is BoardItem => !!it)
          if (!picked.length) return s
          // ГЛУБОКИЙ снимок (данные элементов — чистый JSON: media-ссылки,
          // текст, тон): иначе последующий перенос оригинала сдвинет и то,
          // что лежит в буфере.
          return { clipboard: JSON.parse(JSON.stringify(picked)) as BoardItem[], pasteCounter: 0 }
        }),

      cutItems: (ids) => {
        const {items}=get()
        const picked=copySet(ids,items).filter(id=>items[id] && !isLocked(items[id],items))
        if(!picked.length)return
        get().copyItems(picked,true)
        get().removeItems(picked)
      },

      pasteItems: (at) => {
        const created: string[] = []
        set((s) => {
          if (!s.clipboard.length) return s
          const items = { ...s.items }
          let maxZ = s.maxZ
          // куда ставим габарит вставки: в мировую точку `at` (центр вида) с
          // каскадом за каждую повторную вставку, либо от исходных координат
          const b = unionBounds(s.clipboard.map(itemBounds))
          const step = PASTE_CASCADE * (s.pasteCounter + 1)
          const dx = at && b ? Math.round(at.x - (b.x + b.w / 2)) + step : step
          const dy = at && b ? Math.round(at.y - (b.y + b.h / 2)) + step : step
          const byOld = new Map<string, string>()
          for (const src of s.clipboard) {
            const nid = newId()
            created.push(nid)
            maxZ += 1
            if (isBoxed(src)) {
              items[nid] = { ...src, id: nid, z: maxZ, createdAt: Date.now(), x: src.x + dx, y: src.y + dy }
            } else {
              items[nid] = {
                ...src, id: nid, z: maxZ, createdAt: Date.now(),
                x1: src.x1 + dx, y1: src.y1 + dy, x2: src.x2 + dx, y2: src.y2 + dy,
              }
            }
            byOld.set(src.id, nid)
          }
          // стрелки связываем только с ВСТАВЛЕННЫМИ элементами: концы на чужие
          // объекты при вставке с новым центром повисли бы через полдоски
          for (const id of byOld.values()) {
            const it = items[id]
            if (it?.type !== 'arrow') continue
            items[id] = {
              ...it,
              fromId: it.fromId ? byOld.get(it.fromId) ?? null : it.fromId,
              toId: it.toId ? byOld.get(it.toId) ?? null : it.toId,
            }
          }
          remapCopies(items,byOld,newId)
          return { items, maxZ, selected:created.filter(id=>visibleOnBoard(items[id],items)), pasteCounter: s.pasteCounter + 1 }
        })
        return created
      },

      raise: (ids) => set(s=>reorderLayers(s.items,s.maxZ,ids,'raise')??s),
      lower: (ids) => set(s=>reorderLayers(s.items,s.maxZ,ids,'lower')??s),

      setSelection: (ids) => set({ selected: ids }),
      toggleSelected: (id) =>
        set((s) => ({
          selected: s.selected.includes(id) ? s.selected.filter((x) => x !== id) : [...s.selected, id],
        })),
      clearSelection: () => set({ selected: [] }),

      beginArrow: (fromId) => set({ arrowFromId: fromId, drawTool: null }),
      completeArrow: (toId) =>
        set((s) => {
          const from = s.arrowFromId
          if (!from || from === toId) return { arrowFromId: null, drawTool: null }
          const a = s.items[from]
          const b = s.items[toId]
          if (!a || !b) return { arrowFromId: null, drawTool: null }
          const ab = itemBounds(a)
          const bb = itemBounds(b)
          const p1 = edgePoint(ab, bb.x + bb.w / 2, bb.y + bb.h / 2, BOARD_ARROW_PAD)
          const p2 = edgePoint(bb, ab.x + ab.w / 2, ab.y + ab.h / 2, BOARD_ARROW_PAD)
          const id = newId()
          const z = s.maxZ + 1
          const arrow: BoardArrowItem = {
            id,
            type: 'arrow',
            x1: p1.x,
            y1: p1.y,
            x2: p2.x,
            y2: p2.y,
            fromId: from,
            toId,
            tone: 'accent',
            // (правка 1229) стрелка наследует текущую толщину линии: человек
            // задаёт её один раз и дальше рисует одинаково
            strokeWidth: get().lineWidth,
            dashed: false,
            head: true,
            z,
            createdAt: Date.now(),
          }
          return { items: { ...s.items, [id]: arrow }, maxZ: z, arrowFromId: null, selected: [id] }
        }),
      cancelArrow: () => set({ arrowFromId: null }),

      setDrawTool: (tool) => set({ drawTool: tool, arrowFromId: null }),

      createShape: (rect) => {
        if (rect.w < 8 || rect.h < 8) return null
        const tool = get().drawTool
        const shape: BoardShapeKind = tool === 'ellipse' ? 'ellipse' : tool === 'rounded' ? 'rounded' : 'rect'
        // (правка 1229) тон и толщина берутся из настройки: превью протяжки рисует
        // ровно то, что потом появится на доске
        const st = get()
        return get().addItem({
          type: 'shape',
          x: rect.x,
          y: rect.y,
          width: rect.w,
          height: rect.h,
          shape,
          tone: st.shapeTone,
          strokeWidth: st.lineWidth,
          filled: false,
          opacity: 100,
        })
      },

      panView: (dx, dy) =>
        set((s) => {
          // пан пишут оба viewport'а сразу, иначе движение «догоняется» с лагом
          const next = panBy(s.viewport, dx, dy)
          return { viewport: next, targetViewport: next }
        }),

      zoomView: (factor, center) =>
        set((s) => ({ targetViewport: zoomAt(s.targetViewport, s.targetViewport.zoom * factor, center) })),

      zoomStep: (factor) =>
        set((s) => {
          const c = s.container
          const center = c.w > 0 && c.h > 0 ? { x: c.w / 2, y: c.h / 2 } : { x: 0, y: 0 }
          return { targetViewport: zoomAt(s.targetViewport, s.targetViewport.zoom * factor, center) }
        }),

      setZoom: (zoom, center) =>
        set((s) => ({ targetViewport: zoomAt(s.targetViewport, clampZoom(zoom), center) })),

      settleView: () =>
        set((s) => (s.viewport === s.targetViewport ? s : { viewport: s.targetViewport })),

      // один кадр lerp к цели: канвас крутит это в rAF, пока не долетим
      stepView: (elapsedMs) => {
        const s = get()
        if (s.viewport === s.targetViewport) return true
        const { vp, done } = stepViewport(s.viewport, s.targetViewport, elapsedMs, s.container)
        set({ viewport: vp })
        return done
      },

      fitToContent: (container) =>
        set((s) => {
          const box = container ?? s.container
          const all = Object.values(s.items).filter(it=>visibleOnBoard(it,s.items)).map(itemBounds)
          const next = fitViewport(unionBounds(all), box)
          return { targetViewport: next }
        }),

      resetView: () => set({ targetViewport: DEFAULT_VIEWPORT }),

      clearBoard: () => set({ items: {}, selected: [], maxZ: 1, arrowFromId: null, drawTool: null }),
    }),
    {
      name: 'h3-board',
      version: 1,
      storage: localBoard.storage,
      partialize: boardSnapshot,
    },
  ),
)

/**
 * Пересчёт концов привязанных стрелок после сдвига элементов: у стрелки
 * пересчитывается ТОЛЬКО привязанная сторона — она берётся на границе элемента
 * (edgePoint) и смотрит на другой конец. Свободный конец остаётся там, где его
 * поставил пользователь. Без этого стрелки «отстают» при драге карточки.
 */
export function reattachArrows(items: Record<string, BoardItem>, moved: Set<string>): Record<string, BoardItem> {
  // Движение уже создало новый словарь. Вторая копия нужна лишь при
  // пересчёте связанных стрелок, например при перетаскивании их концов.
  let out = items
  for (const id in items) {
    const it = items[id]
    if (it.type !== 'arrow') continue
    if ((!it.fromId || !moved.has(it.fromId)) && (!it.toId || !moved.has(it.toId))) continue
    const a = it.fromId ? items[it.fromId] : null
    const b = it.toId ? items[it.toId] : null
    if (!a && !b) continue
    const ab = a ? itemBounds(a) : null
    const bb = b ? itemBounds(b) : null
    const p1 = ab
      ? edgePoint(ab, b ? bb!.x + bb!.w / 2 : it.x2, b ? bb!.y + bb!.h / 2 : it.y2, BOARD_ARROW_PAD)
      : { x: it.x1, y: it.y1 }
    const p2 = bb
      ? edgePoint(bb, p1.x, p1.y, BOARD_ARROW_PAD)
      : { x: it.x2, y: it.y2 }
    if (out === items) out = { ...items }
    out[id] = { ...it, x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y }
  }
  return out
}
