/**
 * Документ «Доски» для серверного хранилища и синка (правка 1430).
 *
 * Повторяет persist-поля zustand-стора (items, maxZ, viewport, настройки рейки
 * и рисования) плюс `selected`, чтобы выделение, выставленное агентом, было
 * видно пользователю. Модуль чистый: только типы из board-store и геометрия.
 */
import type {
  BoardArrowItem,
  BoardItem,
  BoardShapeKind,
  BoardTone,
  RailSortMode,
} from './board-store'
import { clampLineWidth, clampZoom, type BoardViewport } from './board-geometry'
import { normalizeStorySettings, type BoardStorySettings } from './board-story'

/* Значения дублируют константы board-store намеренно: этот модуль грузится и
   на сервере (MCP-маршрут), а стор тянет zustand/persist и клиентское хранилище. */
const BOARD_TONES: readonly BoardTone[] = ['accent', 'a', 'b', 'c', 'd', 'e', 'gray', 'white']
const RAIL_WIDTH_DEFAULT = 292
const RAIL_WIDTH_MIN = 292
const RAIL_WIDTH_MAX = RAIL_WIDTH_DEFAULT * 2

export interface BoardDoc {
  projectId?:string
  projectName?:string
  storySettings: BoardStorySettings
  items: Record<string, BoardItem>
  maxZ: number
  viewport: BoardViewport
  showGrid: boolean
  shapeTone: BoardTone
  lineWidth: number
  railOpen: boolean
  railWidth: number
  railSort: RailSortMode
  railFolder: string
  selected: string[]
}

const TONES = new Set<string>(BOARD_TONES)
const SHAPES = new Set(['rect', 'rounded', 'ellipse'])
const ALIGNS = new Set(['left', 'center', 'right'])

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const num = (v: unknown, def: number, lo: number, hi: number): number => {
  const n = typeof v === 'number' ? v : Number(v)
  if (!Number.isFinite(n)) return def
  return Math.max(lo, Math.min(hi, n))
}
const toneOf = (v: unknown, def: BoardTone = 'a'): BoardTone =>
  typeof v === 'string' && TONES.has(v) ? (v as BoardTone) : def

export function normalizeViewport(raw: unknown): BoardViewport {
  const v = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return {
    x: num(v.x, 0, -1e7, 1e7),
    y: num(v.y, 0, -1e7, 1e7),
    zoom: clampZoom(num(v.zoom, 1, 0.05, 8)),
  }
}

function normalizeMediaRef(raw: unknown): { filename: string; subfolder: string; source: 'output' | 'input'; mtime?: number } | null {
  if (!raw || typeof raw !== 'object') return null
  const m = raw as Record<string, unknown>
  if (typeof m.filename !== 'string' || !m.filename) return null
  const source: 'output' | 'input' = m.source === 'input' ? 'input' : 'output'
  const ref: { filename: string; subfolder: string; source: 'output' | 'input'; mtime?: number } = {
    filename: m.filename,
    subfolder: typeof m.subfolder === 'string' ? m.subfolder : '',
    source,
  }
  if (isNum(m.mtime)) ref.mtime = m.mtime
  return ref
}

function normalizeBoardItem(raw: unknown): BoardItem | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (typeof r.id !== 'string' || !r.id) return null
  const z = isNum(r.z) ? Math.round(r.z) : 1
  const text=(v:unknown,n=300)=>typeof v==='string'?v.slice(0,n):undefined
  const extra={label:text(r.label),locked:r.locked===true||undefined,group:text(r.group),parent:text(r.parent)}
  const createdAt = isNum(r.createdAt) ? r.createdAt : Date.now()
  const type = r.type

  if (type === 'arrow') {
    const fromId = typeof r.fromId === 'string' && r.fromId ? r.fromId : null
    const toId = typeof r.toId === 'string' && r.toId ? r.toId : null
    const arrow: BoardArrowItem = {
      ...extra,curved:r.curved===true||undefined,
      id: r.id,
      type: 'arrow',
      x1: num(r.x1, 0, -1e7, 1e7),
      y1: num(r.y1, 0, -1e7, 1e7),
      x2: num(r.x2, 100, -1e7, 1e7),
      y2: num(r.y2, 0, -1e7, 1e7),
      fromId,
      toId,
      tone: toneOf(r.tone, 'accent'),
      strokeWidth: clampLineWidth(num(r.strokeWidth, 2, 1, 12)),
      dashed: r.dashed === true,
      head: r.head !== false,
      z,
      createdAt,
    }
    return arrow
  }

  if (type !== 'image' && type !== 'video' && type !== 'note' && type !== 'text' && type !== 'shape') return null
  const base = {
    ...extra,area:type==='shape' && r.area===true||undefined,collapsed:type==='shape' && r.collapsed===true||undefined,
    id: r.id,
    x: num(r.x, 0, -1e7, 1e7),
    y: num(r.y, 0, -1e7, 1e7),
    width: num(r.width, 200, 8, 20000),
    height: num(r.height, 120, 8, 20000),
    z,
    createdAt,
  }

  if (type === 'image' || type === 'video') {
    const media = normalizeMediaRef(r.media)
    if (!media) return null
    const item: BoardItem = {
      ...base,
      type,
      media,
      tag:r.tag?toneOf(r.tag):undefined,favorite:r.favorite===true||undefined,
      takes:Array.isArray(r.takes)?r.takes.flatMap(entry=>{
        const ref=normalizeMediaRef(entry)
        return ref?[{...ref,draft:text(entry.draft,32000)}]:[]
      }):undefined,
      best:isNum(r.best)?Math.floor(r.best):undefined,order:isNum(r.order)?Math.max(1,Math.round(r.order)):undefined,
      duration:isNum(r.duration)?num(r.duration,5,0.1,3600):undefined,
      camera:text(r.camera,1000),action:text(r.action,4000),prompt:text(r.prompt,32000),
    }
    if (r.regen && typeof r.regen === 'object') {
      const rg = r.regen as Record<string, unknown>
      if (typeof rg.token === 'string' && isNum(rg.startedAt)) {
        item.regen = { token: rg.token, startedAt: rg.startedAt }
      }
    } else if (r.regen === null) {
      item.regen = null
    }
    return item
  }

  if (type === 'note') {
    return {
      ...base,
      type: 'note',
      text: typeof r.text === 'string' ? r.text : '',
      tone: toneOf(r.tone, 'a'),
    }
  }

  if (type === 'text') {
    const item: BoardItem = {
      ...base,
      type: 'text',
      text: typeof r.text === 'string' ? r.text : '',
      tone: toneOf(r.tone, 'a'),
      align: (typeof r.align === 'string' && ALIGNS.has(r.align) ? r.align : 'left') as 'left' | 'center' | 'right',
      fontSize: num(r.fontSize, 16, 8, 400),
    }
    if (typeof r.autoSize === 'boolean') item.autoSize = r.autoSize
    return item
  }

  return {
    ...base,
    type: 'shape',
    shape: (typeof r.shape === 'string' && SHAPES.has(r.shape) ? r.shape : 'rect') as BoardShapeKind,
    tone: toneOf(r.tone, 'a'),
    strokeWidth: clampLineWidth(num(r.strokeWidth, 2, 1, 12)),
    filled: r.filled === true,
    // (правка 1439) старые доски без поля → 100, вид не меняется.
    opacity: Math.round(num(r.opacity, 100, 0, 100)),
  }
}

export function normalizeBoardDoc(raw: unknown): BoardDoc {
  const s = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const itemsIn = (s.items && typeof s.items === 'object' ? s.items : {}) as Record<string, unknown>
  const items: Record<string, BoardItem> = {}
  for (const [key, val] of Object.entries(itemsIn)) {
    const item = normalizeBoardItem(val)
    if (!item || item.id !== key) continue
    items[item.id] = item
  }
  // стрелки не должны ссылаться на отсутствующие элементы
  for (const [id, it] of Object.entries({ ...items })) {
    if (it.type !== 'arrow') continue
    const origFrom = it.fromId
    const origTo = it.toId
    const fromId = origFrom && items[origFrom] ? origFrom : null
    const toId = origTo && items[origTo] ? origTo : null
    if (origFrom && origTo && !fromId && !toId) {
      delete items[id]
      continue
    }
    if (fromId !== origFrom || toId !== origTo) {
      items[id] = { ...it, fromId, toId }
    }
  }
  let maxZ = isNum(s.maxZ) ? Math.round(s.maxZ) : 1
  for (const it of Object.values(items)) maxZ = Math.max(maxZ, it.z)
  const selected = Array.isArray(s.selected)
    ? s.selected.filter((id): id is string => typeof id === 'string' && !!items[id])
    : []
  const railSort: RailSortMode = s.railSort === 'date' ? 'date' : 'folder'
  return {
    projectId:typeof s.projectId==='string' && s.projectId?s.projectId.slice(0,100):'main',
    projectName:typeof s.projectName==='string'?s.projectName.slice(0,100):'',
    storySettings:normalizeStorySettings(s.storySettings),
    items,
    maxZ: Math.max(1, maxZ),
    viewport: normalizeViewport(s.viewport),
    showGrid: s.showGrid !== false,
    shapeTone: toneOf(s.shapeTone, 'a'),
    lineWidth: clampLineWidth(num(s.lineWidth, 2, 1, 12)),
    railOpen: s.railOpen === true,
    railWidth: num(s.railWidth, RAIL_WIDTH_DEFAULT, RAIL_WIDTH_MIN, RAIL_WIDTH_MAX),
    railSort,
    railFolder: typeof s.railFolder === 'string' ? s.railFolder : '',
    selected,
  }
}

export function boardDocJson(doc: BoardDoc): string {
  return JSON.stringify(doc)
}

export function boardDocFromPartial(src: {
  projectId?:string
  projectName?:string
  storySettings?: BoardStorySettings
  items: Record<string, BoardItem>
  maxZ: number
  viewport: BoardViewport
  showGrid: boolean
  shapeTone: BoardTone
  lineWidth: number
  railOpen: boolean
  railWidth: number
  railSort: RailSortMode
  railFolder: string
  selected: string[]
}): BoardDoc {
  return normalizeBoardDoc({
    projectId:src.projectId,projectName:src.projectName,
    storySettings:src.storySettings,
    items: src.items,
    maxZ: src.maxZ,
    viewport: src.viewport,
    showGrid: src.showGrid,
    shapeTone: src.shapeTone,
    lineWidth: src.lineWidth,
    railOpen: src.railOpen,
    railWidth: src.railWidth,
    railSort: src.railSort,
    railFolder: src.railFolder,
    selected: src.selected,
  })
}
