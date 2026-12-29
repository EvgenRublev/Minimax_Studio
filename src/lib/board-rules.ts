// Shared by the canvas and server commands. Never load the client store on the server.
import type { BoardItem } from './board-store'
import type { BoardRect } from './board-geometry'

type BoardItems = Record<string, BoardItem>

export function itemBounds(item: BoardItem): BoardRect {
  if (item.type === 'arrow') {
    const x = Math.min(item.x1, item.x2)
    const y = Math.min(item.y1, item.y2)
    return { x, y, w: Math.abs(item.x2 - item.x1), h: Math.abs(item.y2 - item.y1) }
  }
  return { x: item.x, y: item.y, w: item.width, h: item.area && item.collapsed ? 42 : item.height }
}

export function isLocked(item: BoardItem, items: BoardItems) {
  return !!item.locked || !!(item.parent && items[item.parent]?.locked)
}

export function visibleOnBoard(item: BoardItem, items: BoardItems) {
  function hidden(id?: string | null) {
    const parent = id && items[id]?.parent
    return !!(parent && items[parent]?.collapsed)
  }
  return !hidden(item.id) && (item.type !== 'arrow' || (!hidden(item.fromId) && !hidden(item.toId)))
}

export function groupMembers(item: BoardItem, items: BoardItems) {
  if (!item.group) return [item.id]
  return Object.values(items).filter(it => it.group === item.group && visibleOnBoard(it, items)).map(it => it.id)
}

export function moveSet(ids: string[], items: BoardItems) {
  const moved = new Set(ids.filter(id => items[id] && !isLocked(items[id], items)))
  if (ids.some(id => items[id]?.area)) {
    for (const it of Object.values(items)) {
      if (it.parent && moved.has(it.parent) && !it.locked) moved.add(it.id)
    }
  }
  return moved
}

// Include an area's children and internal arrows only once, even in a marquee selection.
export function copySet(ids: string[], items: BoardItems) {
  const chosen = new Set(ids.filter(id => !!items[id]))
  if (ids.some(id => items[id]?.area)) {
    for (const it of Object.values(items)) if (it.parent && chosen.has(it.parent)) chosen.add(it.id)
  }
  if (chosen.size > 1) {
    for (const it of Object.values(items)) {
      if (it.type === 'arrow' && it.fromId && it.toId && chosen.has(it.fromId) && chosen.has(it.toId)) chosen.add(it.id)
    }
  }
  return [...chosen]
}

/** Only mutate fresh copies. Do not share group identity, timeline slots or live jobs. */
export function remapCopies(items: BoardItems, ids: Map<string, string>, newId: () => string) {
  const groups = new Map<string, string>()
  for (const id of ids.values()) {
    const it = items[id]
    if (it.group) {
      if (!groups.has(it.group)) groups.set(it.group, newId())
      it.group = groups.get(it.group)
    }
    if (it.parent) it.parent = ids.get(it.parent)
    if ('regen' in it) it.regen = null
    if ('order' in it) it.order = undefined
  }
}

export function sortedItemIds(items: BoardItems) {
  return Object.values(items).sort((a,b) => a.z - b.z || a.createdAt - b.createdAt).map(it => it.id)
}

/** (1455) Кэш конкретного холста. При переносе меняются координаты,
 * но сохраняется порядок слоёв. Порядок ключей важен при одинаковых z/createdAt. */
export function createBoardLayout() {
  let previous: BoardItems = {}
  let keys: string[] = []
  let sorted: string[] = []
  return (items: BoardItems) => {
    const next = Object.keys(items)
    if (keys.length !== next.length || next.some((id, i) => {
      const a = previous[id], b = items[id]
      return id !== keys[i] || a.z !== b.z || a.createdAt !== b.createdAt
    })) sorted = sortedItemIds(items)
    keys = next
    previous = items
    const layout: { id: string; bounds: BoardRect }[] = []
    for (const id of sorted) {
      const item = items[id]
      if (visibleOnBoard(item, items)) layout.push({ id, bounds: itemBounds(item) })
    }
    return layout
  }
}

export function reorderLayers(items: BoardItems, maxZ: number, ids: string[], action: 'raise' | 'lower') {
  const picked = new Set(ids.filter(id => items[id] && !items[id].area && !isLocked(items[id], items)))
  if (!picked.size) return null
  const sorted = sortedItemIds(items).filter(id => !items[id].area)
  const chosen = sorted.filter(id => picked.has(id))
  const rest = sorted.filter(id => !picked.has(id))
  const order = action === 'lower' ? [...chosen, ...rest] : [...rest, ...chosen]
  if (order.every((id, i) => id === sorted[i])) return null
  const next = { ...items }
  order.forEach((id, i) => { if (items[id].z !== i + 1) next[id] = { ...items[id], z: i + 1 } })
  return { items: next, maxZ: Math.max(maxZ, order.length) }
}
