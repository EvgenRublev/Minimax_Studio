/**
 * Чистые операции над документом «Доски» для MCP-инструментов (правка 1430).
 *
 * Повторяют действия zustand-стора (addItem/removeItems/duplicate/moveBy/...),
 * но не импортируют стор: серверный маршрут MCP не должен поднимать клиентское
 * хранилище. Геометрия стрелок та же (edgePoint, unionBounds).
 */
import type {
  BoardArrowItem,
  BoardItem,
  BoardItemInput,
  BoardMediaItem,
  BoardShapeItem,
} from './board-store'
import { copySet, isLocked, itemBounds, moveSet, remapCopies, reorderLayers, sortedItemIds, visibleOnBoard } from './board-rules'
import {
  BOARD_ARROW_PAD,
  BOARD_MAX_ZOOM,
  BOARD_MIN_ZOOM,
  edgePoint,
  unionBounds,
  zoomAt,
  type BoardPoint,
} from './board-geometry'
import { normalizeBoardDoc, type BoardDoc } from './board-doc'

function isBoxed(item: BoardItem): item is Exclude<BoardItem, BoardArrowItem> {
  return item.type !== 'arrow'
}

let seq = 0
export function newBoardId(existing: Record<string, BoardItem>): string {
  let id = ''
  do {
    seq += 1
    id = `b${Date.now().toString(36)}${seq.toString(36)}${Math.random().toString(36).slice(2, 6)}`
  } while (existing[id])
  return id
}

/** Пересчёт концов привязанных стрелок после сдвига элементов (как в board-store). */
function reattachArrows(items: Record<string, BoardItem>, moved: Set<string>): Record<string, BoardItem> {
  const out = { ...items }
  for (const [id, it] of Object.entries(items)) {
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
    out[id] = { ...it, x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y }
  }
  return out
}

export function addBoardItem(doc: BoardDoc, input: BoardItemInput): { doc: BoardDoc; id: string } {
  const id = newBoardId(doc.items)
  const z = doc.maxZ + 1
  const item = { ...input, id, z, createdAt: Date.now() } as BoardItem
  return {
    id,
    doc: normalizeBoardDoc({
      ...doc,
      items: { ...doc.items, [id]: item },
      maxZ: z,
      selected: [id],
    }),
  }
}

/** Свободная точка для новой карточки: центр уже лежащего контента + каскад. */
export function nextBoardSpot(doc: BoardDoc, width: number, height: number): BoardPoint {
  const all = Object.values(doc.items).filter(it=>visibleOnBoard(it,doc.items)).map(itemBounds)
  const b = all.length ? unionBounds(all) : null
  const cx = b ? b.x + b.w / 2 : 0
  const cy = b ? b.y + b.h / 2 : 0
  const cascade = (Object.keys(doc.items).length % 6) * 28
  return { x: Math.round(cx - width / 2 + cascade), y: Math.round(cy - height / 2 + cascade) }
}

/**
 * Концы привязанной стрелки между двумя уже лежащими карточками — те же
 * edgePoint, что у рисования стрелки мышью. null, если одного элемента нет.
 */
export function arrowEndpoints(
  items: Record<string, BoardItem>,
  fromId: string,
  toId: string,
): { x1: number; y1: number; x2: number; y2: number } | null {
  const a = items[fromId]
  const b = items[toId]
  if (!a || !b) return null
  const ab = itemBounds(a)
  const bb = itemBounds(b)
  const p1 = edgePoint(ab, bb.x + bb.w / 2, bb.y + bb.h / 2, BOARD_ARROW_PAD)
  const p2 = edgePoint(bb, p1.x, p1.y, BOARD_ARROW_PAD)
  return { x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y }
}

export function patchBoardItem(doc: BoardDoc, id: string, patch: Record<string, unknown>): BoardDoc | null {
  const cur = doc.items[id]
  if (!cur) return null
  const geometry=['x','y','width','height','x1','y1','x2','y2','fromId','toId'].some(k=>k in patch)
  if(geometry && isLocked(cur,doc.items))throw new Error('Элемент закреплён на доске')
  if(cur.area && isBoxed(cur) && ('x' in patch || 'y' in patch)){
    const dx=typeof patch.x==='number'?patch.x-cur.x:0,dy=typeof patch.y==='number'?patch.y-cur.y:0
    doc=moveBoardItems(doc,[id],dx,dy)
  }
  const merged = { ...cur, ...patch, id: cur.id, z: cur.z, createdAt: cur.createdAt, type: cur.type } as BoardItem
  const next=normalizeBoardDoc({ ...doc, items: { ...doc.items, [id]: merged } })
  return geometry?{...next,items:reattachArrows(next.items,new Set([id]))}:next
}

export function removeBoardItems(doc: BoardDoc, ids: string[]): { doc: BoardDoc; removed: string[] } {
  const gone = new Set(ids.filter(id=>doc.items[id] && !isLocked(doc.items[id],doc.items)))
  const removed = [...gone]
  const items: Record<string, BoardItem> = {}
  for (const [id, it] of Object.entries(doc.items)) {
    if (gone.has(id)) continue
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
    items[id] = it.parent && gone.has(it.parent)?{...it,parent:undefined}:it
  }
  Object.values(items).filter((it):it is BoardMediaItem=>'order' in it && !!it.order)
    .sort((a,b)=>a.order!-b.order!).forEach((it,n)=>{items[it.id]={...it,order:n+1}})
  return {
    doc: normalizeBoardDoc({
      ...doc,
      items,
      selected: doc.selected.filter((id) => !gone.has(id)),
    }),
    removed,
  }
}

export function moveBoardItems(doc: BoardDoc, ids: string[], dx: number, dy: number): BoardDoc {
  if (!ids.length || (!dx && !dy)) return doc
  const moved = moveSet(ids,doc.items)
  const items: Record<string, BoardItem> = { ...doc.items }
  for (const id of moved) {
    const it = items[id]
    if (!it) continue
    if (isBoxed(it)) items[id] = { ...it, x: it.x + dx, y: it.y + dy }
    else {
      items[id] = { ...it, x1: it.x1 + dx, y1: it.y1 + dy, x2: it.x2 + dx, y2: it.y2 + dy }
    }
  }
  return normalizeBoardDoc({ ...doc, items: reattachArrows(items, moved) })
}

export function duplicateBoardItems(doc: BoardDoc, ids: string[], dx = 24, dy = 24): { doc: BoardDoc; created: string[] } {
  const created: string[] = []
  const items = { ...doc.items }
  let maxZ = doc.maxZ
  const byOld = new Map<string, string>()
  for (const id of copySet(ids,items)) {
    const src = items[id]
    if (!src) continue
    const nid = newBoardId(items)
    created.push(nid)
    maxZ += 1
    if (isBoxed(src)) {
      items[nid] = { ...src, id: nid, z: maxZ, createdAt: Date.now(), x: src.x + dx, y: src.y + dy }
    } else {
      items[nid] = {
        ...src,
        id: nid,
        z: maxZ,
        createdAt: Date.now(),
        x1: src.x1 + dx,
        y1: src.y1 + dy,
        x2: src.x2 + dx,
        y2: src.y2 + dy,
      }
    }
    byOld.set(id, nid)
  }
  for (const nid of byOld.values()) {
    const it = items[nid]
    if (it?.type !== 'arrow') continue
    const fromId = it.fromId ? byOld.get(it.fromId) ?? it.fromId : it.fromId
    const toId = it.toId ? byOld.get(it.toId) ?? it.toId : it.toId
    items[nid] = { ...it, fromId, toId }
  }
  remapCopies(items,byOld,()=>newBoardId(items))
  return { doc: normalizeBoardDoc({ ...doc, items, maxZ, selected: created.filter(id=>visibleOnBoard(items[id],items)) }), created }
}

export function orderBoardItems(doc: BoardDoc, ids: string[], action: 'raise' | 'lower'): BoardDoc {
  const result=reorderLayers(doc.items,doc.maxZ,ids,action)
  return result?normalizeBoardDoc({...doc,...result}):doc
}

export function selectBoardItems(doc: BoardDoc, ids: string[]): BoardDoc {
  const selected = ids.filter((id) => !!doc.items[id] && visibleOnBoard(doc.items[id],doc.items))
  return { ...doc, selected }
}

export function clearBoardDoc(doc: BoardDoc): BoardDoc {
  return normalizeBoardDoc({ ...doc, items: {}, maxZ: 1, selected: [] })
}

export function setBoardView(
  doc: BoardDoc,
  input: {
    action?: 'fit' | 'reset' | 'zoom_in' | 'zoom_out'
    zoom?: number
    panX?: number
    panY?: number
    centerX?: number
    centerY?: number
  },
  container: { w: number; h: number },
): BoardDoc {
  let vp = { ...doc.viewport }
  if (input.action === 'fit') {
    const all = Object.values(doc.items).filter(it=>visibleOnBoard(it,doc.items)).map(itemBounds)
    if (all.length && container.w > 0 && container.h > 0) {
      const b = unionBounds(all)
      const pad = 48
      const zw = (container.w - pad * 2) / Math.max(1, b.w)
      const zh = (container.h - pad * 2) / Math.max(1, b.h)
      const zoom = Math.max(BOARD_MIN_ZOOM, Math.min(1, Math.min(zw, zh)))
      vp = {
        zoom,
        x: Math.round(container.w / 2 - (b.x + b.w / 2) * zoom),
        y: Math.round(container.h / 2 - (b.y + b.h / 2) * zoom),
      }
    }
  } else if (input.action === 'reset') {
    vp = { x: 0, y: 0, zoom: 1 }
  } else if (input.action === 'zoom_in' || input.action === 'zoom_out') {
    const center = container.w > 0 && container.h > 0
      ? { x: container.w / 2, y: container.h / 2 }
      : { x: 0, y: 0 }
    vp = zoomAt(vp, Math.max(BOARD_MIN_ZOOM, Math.min(BOARD_MAX_ZOOM, vp.zoom * (input.action === 'zoom_in' ? 1.25 : 0.8))), center)
  }
  if (typeof input.zoom === 'number' && Number.isFinite(input.zoom)) {
    const center = container.w > 0 && container.h > 0
      ? { x: container.w / 2, y: container.h / 2 }
      : { x: 0, y: 0 }
    vp = zoomAt(vp, Math.max(BOARD_MIN_ZOOM, Math.min(BOARD_MAX_ZOOM, input.zoom)), center)
  }
  if (typeof input.panX === 'number' && Number.isFinite(input.panX)) vp = { ...vp, x: vp.x + input.panX }
  if (typeof input.panY === 'number' && Number.isFinite(input.panY)) vp = { ...vp, y: vp.y + input.panY }
  if (typeof input.centerX === 'number' && typeof input.centerY === 'number' && container.w > 0) {
    vp = {
      ...vp,
      x: Math.round(container.w / 2 - input.centerX * vp.zoom),
      y: Math.round(container.h / 2 - input.centerY * vp.zoom),
    }
  }
  return { ...doc, viewport: vp }
}

/** Сводка доски для ответа инструмента (без тяжёлых полей media-объектов). */
export function boardSummary(doc: BoardDoc) {
  const order = sortedItemIds(doc.items)
  return {
    count: order.length,
    selected: doc.selected,
    maxZ: doc.maxZ,
    viewport: doc.viewport,
    settings: {
      showGrid: doc.showGrid,
      shapeTone: doc.shapeTone,
      lineWidth: doc.lineWidth,
      railOpen: doc.railOpen,
      railWidth: doc.railWidth,
      railSort: doc.railSort,
      railFolder: doc.railFolder,
    },
    items: order.map((id) => {
      const it = doc.items[id]
      const bounds = itemBounds(it)
      const base = { id: it.id, type: it.type, z: it.z, bounds, locked:isLocked(it,doc.items), area:it.area, parent:it.parent, collapsed:it.collapsed, group:it.group }
      if (it.type === 'arrow') {
        const a = it as BoardArrowItem
        return { ...base, fromId: a.fromId, toId: a.toId, tone: a.tone, strokeWidth: a.strokeWidth, dashed: a.dashed, head: a.head }
      }
      if (it.type === 'image' || it.type === 'video') {
        const m = it as BoardMediaItem
        return { ...base, media: m.media, label: m.label ?? null }
      }
      if (it.type === 'note') return { ...base, text: it.text, tone: it.tone }
      if (it.type === 'text') return { ...base, text: it.text, tone: it.tone, align: it.align, fontSize: it.fontSize, autoSize: it.autoSize ?? null }
      const s = it as BoardShapeItem
      return { ...base, shape: s.shape, tone: s.tone, strokeWidth: s.strokeWidth, filled: s.filled, opacity: s.opacity ?? 100 }
    }),
  }
}
