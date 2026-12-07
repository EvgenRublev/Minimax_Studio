/**
 * (правка 1249) Привязка при переносе элементов «Доски».
 *
 * Зажатый Ctrl (или ⌘) во время перетаскивания включает магнит к соседним
 * элементам: карточка (или группа) выравнивается ПО КРАЯМ и ПО ЦЕНТРАМ чужих
 * объектов, а также встаёт так, что ОТСТУПЫ слева и справа (сверху и снизу) от
 * ближайших соседей становятся одинаковыми — ровно то, что нужно, чтобы
 * разложить работы на доске ровно, не считая пиксели глазами.
 *
 * Модуль чистый: никакой React и никаких стором — только геометрия. Порог
 * передаётся в world-px (вызывающий делит экранные px на zoom), поэтому захват
 * одинаково ощущается и при 100 %, и при 20 %.
 *
 * Что возвращается — ПОПРАВКА к уже выбранной курсором позиции: вызывающий
 * сдвигает объект на (dx + out.dx, dy + out.dy). Направляющие (guides) тот
 * рисует сам, они транзиентные и в persist доски не попадают.
 */

export interface SnapRect {
  x: number
  y: number
  w: number
  h: number
}

export type SnapKind = 'edge' | 'center' | 'gap'

export interface SnapGuide {
  /** 'x' — вертикальная линия (координата pos по X), 'y' — горизонтальная */
  axis: 'x' | 'y'
  /** координата линии в world-px */
  pos: number
  /** протяжка линии по другой оси, world-px */
  from: number
  to: number
  kind: SnapKind
}

export interface SnapResult {
  /** поправка к позиции курсора; 0 = привязки нет */
  dx: number
  dy: number
  guides: SnapGuide[]
}

/** Порог захвата в ЭКРАННЫХ px: при зуме делится на масштаб (см. board-item). */
export const SNAP_PX = 9

/** Насколько «одинаковость» отступов считается достигнутой, в world-px. */
export const SNAP_GAP_EPS = 0.75

function bounds(rects: SnapRect[]): SnapRect | null {
  if (!rects.length) return null
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  for (const r of rects) {
    if (!(r.w > 0) || !(r.h > 0)) continue
    x0 = Math.min(x0, r.x)
    y0 = Math.min(y0, r.y)
    x1 = Math.max(x1, r.x + r.w)
    y1 = Math.max(y1, r.y + r.h)
  }
  if (!Number.isFinite(x0) || !Number.isFinite(y0)) return null
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

interface Candidate {
  off: number
  kind: SnapKind
  /** у привязки «равные отступы» линий две — границы канала, а не одна */
  guides: SnapGuide[]
}

/** Общая протяжка по «другой» оси: направляющая должна закрывать и свой, и чужой объект. */
function spanY(a: SnapRect, b: SnapRect): { from: number; to: number } {
  return { from: Math.min(a.y, b.y), to: Math.max(a.y + a.h, b.y + b.h) }
}
function spanX(a: SnapRect, b: SnapRect): { from: number; to: number } {
  return { from: Math.min(a.x, b.x), to: Math.max(a.x + a.w, b.x + b.w) }
}

/** Привязки по одной оси: group — общий контур переносимого, statics — чужие объекты. */
function axisCandidates(group: SnapRect, statics: SnapRect[], threshold: number, axis: 'x' | 'y'): Candidate[] {
  const out: Candidate[] = []
  const gStart = axis === 'x' ? group.x : group.y
  const gSize = axis === 'x' ? group.w : group.h
  for (const s of statics) {
    if (s === group) continue
    const sStart = axis === 'x' ? s.x : s.y
    const sSize = axis === 'x' ? s.w : s.h
    const span = axis === 'x' ? spanY(group, s) : spanX(group, s)
    const push = (pos: number, kind: SnapKind) => {
      const off = pos - gStart
      if (Math.abs(off) > threshold) return
      out.push({ off, kind, guides: [{ axis, pos, from: span.from, to: span.to, kind }] })
    }
    // край в край (левый/правый ↔ левый/правый) и центр в центр
    push(sStart, 'edge')
    push(sStart + sSize, 'edge')
    push(sStart + sSize / 2 - gSize / 2, 'center')
    push(sStart + sSize / 2, 'center')
  }

  /* Равные отступы: группа встаёт посередине между двумя соседями так, чтобы
     разрыв слева и справа совпали. Пара обязана реально стоять по бокам от
     группы — иначе «равнение» уезжало бы к объектам на другом конце доски. */
  const sorted = [...statics].sort((a, b) => (axis === 'x' ? a.x - b.x : a.y - b.y))
  for (let i = 0; i < sorted.length; i += 1) {
    for (let j = i + 1; j < sorted.length; j += 1) {
      const a = sorted[i]
      const b = sorted[j]
      const aStart = axis === 'x' ? a.x : a.y
      const aEnd = aStart + (axis === 'x' ? a.w : a.h)
      const bStart = axis === 'x' ? b.x : b.y
      if (bStart < aEnd - SNAP_GAP_EPS) continue // перекрываются — пары нет
      const channel = bStart - aEnd
      if (channel < gSize) continue // группа между ними не помещается
      // группа должна стоять в этом канале (хотя бы частично), иначе пара чужая
      if (gStart + gSize < aEnd - threshold || gStart > bStart + threshold) continue
      const overlap = axis === 'x'
        ? Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
        : Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
      if (overlap <= 0) continue // соседи смотрят в разные стороны
      const desired = aEnd + (channel - gSize) / 2
      const off = desired - gStart
      if (Math.abs(off) > threshold) continue
      const span = axis === 'x' ? { from: Math.min(a.y, b.y, group.y), to: Math.max(a.y + a.h, b.y + b.h, group.y + group.h) } : { from: Math.min(a.x, b.x, group.x), to: Math.max(a.x + a.w, b.x + b.w, group.x + group.w) }
      // обе границы канала: человек видит, что разрывы слева и справа одинаковы
      out.push({
        off,
        kind: 'gap',
        guides: [
          { axis, pos: aEnd, from: span.from, to: span.to, kind: 'gap' },
          { axis, pos: bStart, from: span.from, to: span.to, kind: 'gap' },
        ],
      })
    }
  }
  return out
}

function pick(list: Candidate[]): Candidate | null {
  let best: Candidate | null = null
  for (const c of list) {
    if (!best || Math.abs(c.off) < Math.abs(best.off) - 1e-9) best = c
    // одинаковый захват: край важнее центра, центр важнее «равных отступов»
    else if (Math.abs(Math.abs(c.off) - Math.abs(best.off)) < 1e-9 && rank(c.kind) < rank(best.kind)) best = c
  }
  return best
}

function rank(kind: SnapKind): number {
  return kind === 'edge' ? 0 : kind === 'center' ? 1 : 2
}

/**
 * @param moving rects переносимой группы УЖЕ в позиции курсора
 * @param statics rects остальных видимых элементов (не переносимых)
 * @param threshold порог в world-px
 */
export function computeSnap(moving: SnapRect[], statics: SnapRect[], threshold: number): SnapResult {
  const group = bounds(moving)
  if (!group || !(threshold > 0)) return { dx: 0, dy: 0, guides: [] }
  const pool = statics.filter((s) => s && s.w > 0 && s.h > 0)
  const x = pick(axisCandidates(group, pool, threshold, 'x'))
  const y = pick(axisCandidates(group, pool, threshold, 'y'))
  const guides: SnapGuide[] = []
  if (x) guides.push(...x.guides)
  if (y) guides.push(...y.guides)
  return { dx: x ? x.off : 0, dy: y ? y.off : 0, guides }
}
