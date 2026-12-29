import {
  type MontageCurvePts as CurvePts, type MontageCurves,
  normalizeMontageCurve as normalizeCurvePts, isMontageCurveActive as isCurveActive,
} from './montage-model'

export const CURVE_PRESETS: [string, MontageCurves][] = [
  [
    'S-контраст',
    { master: [[0, 0], [0.25, 0.18], [0.5, 0.5], [0.75, 0.82], [1, 1]] },
  ],
  [
    'Мягкие тени',
    { master: [[0, 0.06], [0.25, 0.3], [0.5, 0.52], [0.75, 0.76], [1, 0.96]] },
  ],
  [
    'Тёплое кино',
    {
      master: [[0, 0.02], [0.25, 0.22], [0.5, 0.5], [0.75, 0.8], [1, 0.98]],
      r: [[0, 0], [0.25, 0.27], [0.5, 0.54], [0.75, 0.79], [1, 1]],
      b: [[0, 0.03], [0.25, 0.22], [0.5, 0.46], [0.75, 0.71], [1, 0.94]],
    },
  ],
  [
    'Холодный циан',
    {
      master: [[0, 0], [0.25, 0.21], [0.5, 0.5], [0.75, 0.81], [1, 1]],
      r: [[0, 0], [0.25, 0.21], [0.5, 0.46], [0.75, 0.72], [1, 0.95]],
      b: [[0, 0.03], [0.25, 0.28], [0.5, 0.54], [0.75, 0.8], [1, 1]],
    },
  ],
]

/** FFmpeg принимает 32 узла, пропускает пары ближе 0,015 и округляет до тысячных. */
export const MAX_CURVE_POINTS = 32
const GAP = 0.016
const unit = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 1000) / 1000

/** В редакторе всегда видны чёрная и белая точки, в файле нейтральные концы не нужны. */
export function curveHandles(raw?: unknown): CurvePts {
  const pts = normalizeCurvePts(raw)
  if (!pts.length || pts[0][0] > 0.002) pts.unshift([0, 0])
  if (pts[pts.length - 1][0] < 0.998) pts.push([1, 1])
  return pts
}

export function curveBounds(pts: CurvePts, i: number) {
  const x = pts[i][0]
  if (i === 0 || i === pts.length - 1) return [x, x]
  // Для близко стоящих точек старых проектов оставляем исходный X допустимым.
  return [Math.min(x, unit(pts[i - 1][0] + GAP)), Math.max(x, unit(pts[i + 1][0] - GAP))]
}

export function moveCurvePoint(pts: CurvePts, i: number, x: number, y: number): CurvePts {
  const [lo, hi] = curveBounds(pts, i)
  const next = pts.slice()
  next[i] = [Math.max(lo, Math.min(hi, unit(x))), unit(y)]
  return next
}

/** Если под курсором уже есть входной уровень, выделяем его, не создавая дубликат. */
export function insertCurvePoint(pts: CurvePts, x: number, y: number) {
  const px = unit(x)
  const near = pts.findIndex(p => Math.abs(p[0] - px) < GAP - 1e-8)
  if (near !== -1) return { pts, index: near }
  if (pts.length >= MAX_CURVE_POINTS) return { pts, index: -1 }
  const index = pts.findIndex(p => p[0] > px)
  const next = pts.slice()
  next.splice(index, 0, [px, unit(y)])
  return { pts: next, index }
}

export function curvePath(pts?: CurvePts): string {
  const evaluate = curveEvaluator(pts)
  // Включаем и сами узлы, чтобы линия точно проходила через ручки на крутых участках.
  const xs = Array.from({ length: 129 }, (_, i) => i / 128)
  for (const [x] of normalizeCurvePts(pts)) xs.push(x)
  return xs.sort((a, b) => a - b).map((x, i) =>
    `${i ? 'L' : 'M'}${(x * 1000).toFixed(1)},${((1 - evaluate(x)) * 1000).toFixed(1)}`,
  ).join(' ')
}

/**
 * (правка 1124) Монотонная кубическая интерполяция (Фрич–Карлсон, как в
 * DaVinci Resolve) по ЛЮБОМУ числу узлов. Неявные концы (0,0)/(1,1) добавляются,
 * если своих точек в 0/1 нет; за крайними точками значение удерживается.
 */
export function curveEvaluator(raw: unknown): (x: number) => number {
  if (!raw || !isCurveActive(raw)) return x => x
  const nodes = curveHandles(raw)

  const n = nodes.length
  const xs = nodes.map((p) => p[0])
  const ys = nodes.map((p) => p[1])
  const dx: number[] = []
  const m: number[] = []
  for (let i = 0; i < n - 1; i++) {
    const dxi = Math.max(0.001, xs[i + 1] - xs[i])
    dx.push(dxi)
    m.push((ys[i + 1] - ys[i]) / dxi)
  }
  const tangents: number[] = [m[0]]
  for (let i = 1; i < n - 1; i++) {
    if (m[i - 1] * m[i] <= 0) {
      tangents.push(0)
    } else {
      const w1 = 2 * dx[i] + dx[i - 1]
      const w2 = dx[i] + 2 * dx[i - 1]
      tangents.push((w1 + w2) / (w1 / m[i - 1] + w2 / m[i]))
    }
  }
  tangents.push(m[n - 2])

  return x => {
    const cx = Math.max(0, Math.min(1, x))
    if (cx <= nodes[0][0]) return nodes[0][1]
    if (cx >= nodes[nodes.length - 1][0]) return nodes[nodes.length - 1][1]

    let k = 0
    while (k < n - 2 && cx > xs[k + 1]) k++
    const h = dx[k]
    const t = (cx - xs[k]) / h
    const t2 = t * t
    const t3 = t2 * t
    const h00 = 2 * t3 - 3 * t2 + 1
    const h10 = t3 - 2 * t2 + t
    const h01 = -2 * t3 + 3 * t2
    const h11 = t3 - t2
    const v = h00 * ys[k] + h10 * h * tangents[k] + h01 * ys[k + 1] + h11 * h * tangents[k + 1]
    return Math.max(0, Math.min(1, v))
  }
}

/** (правка 859, 861) строит строку из 65 значений 0..1 для SVG <feFuncR/G/B type="table"> с учётом температуры */
export function buildChannelTable(master?: CurvePts, ch?: CurvePts, tempShift = 0): string {
  const applyMaster = curveEvaluator(master)
  const applyChannel = curveEvaluator(ch)
  const out: string[] = []
  // (правка 966) 65 узлов вместо 17: SVG-таблица линейно интерполируется между
  // ними, и при редкой сетке температура в превью отличалась от ffmpeg до 2/255.
  for (let i = 0; i <= 64; i++) {
    const x = i / 64
    let v = applyMaster(applyChannel(x))
    if (tempShift !== 0) {
      // мягкий сдвиг баланса белого с сохранением 0 и 1 (колокол синуса/параболы)
      v = Math.max(0, Math.min(1, v + tempShift * (0.35 + 0.65 * Math.sin(Math.PI * v))))
    }
    out.push(v.toFixed(3))
  }
  return out.join(' ')
}
