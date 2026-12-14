/**
 * (правка 1331) Мини-превью пресетов: что рисует SVG-карточка у каждой записи
 * справочника PROMPT_PRESETS.
 *
 * Картинки не генерируются и не лежат на диске — превью процедурные: палитра
 * (2–3 hex-цвета, градиент сверху вниз) плюс мотив, который компонент
 * PresetThumb раскладывает в маленькую сцену (силуэт пейзажа, мазки кисти,
 * зерно плёнки, рамка кадра, стрелка движения). У грейдов палитра и есть
 * карточка: это и есть цвет того грейда.
 *
 * Свои пресеты пользователя получают превью из хэша названия — детерминированно:
 * одно название — одна палитра навсегда.
 *
 * Модуль импорт-фри: его исполняют офлайн-тест scripts/preset-thumbs-test.mjs
 * и страж check:comfy-sync.
 */

export type ThumbMotif = 'scene' | 'brush' | 'grain' | 'frame' | 'arrow' | 'none'

export interface ThumbSpec {
  /** hex-цвета фона: градиент 0% → 100% (третий, если есть, — середина) */
  palette: string[]
  /** наложение поверх фона */
  motif: ThumbMotif
  /** уточнение мотива: класс рамки кадра, направление стрелки */
  opt?: string
}

export const HEX_RE = /^#[0-9a-f]{6}$/i

/** «Не применять» — нейтральная карточка со косой чертой. */
export const PRESET_NONE_THUMB: ThumbSpec = { palette: ['#6b7280', '#9ca3af'], motif: 'none' }

const NEUTRAL = ['#94a3b8', '#cbd5e1']

/* ─────────────────────────── Стиль ─────────────────────────── */

const STYLE: Record<string, ThumbSpec> = {
  cinematic: { palette: ['#0f766e', '#b45309'], motif: 'scene' },
  arcane: { palette: ['#b45309', '#0e7490'], motif: 'scene' },
  anime90: { palette: ['#fb7185', '#60a5fa'], motif: 'scene' },
  ghibli: { palette: ['#7dd3fc', '#86efac'], motif: 'scene' },
  pixar: { palette: ['#fbbf24', '#f472b6'], motif: 'scene' },
  clay: { palette: ['#d97706', '#a78bfa'], motif: 'scene' },
  watercolor: { palette: ['#c4b5fd', '#fde68a'], motif: 'brush' },
  inkwash: { palette: ['#e5e7eb', '#111827', '#dc2626'], motif: 'brush' },
  sincity: { palette: ['#0b0f19', '#e5e7eb'], motif: 'scene' },
  vhs80: { palette: ['#e879f9', '#22d3ee'], motif: 'scene' },
  gamecg: { palette: ['#64748b', '#38bdf8'], motif: 'scene' },
  documentary: { palette: ['#a8a29e', '#78716c'], motif: 'scene' },
  noir40: { palette: ['#1f2937', '#9ca3af'], motif: 'scene' },
  anderson: { palette: ['#f9a8d4', '#fbbf24'], motif: 'scene' },
  tarkovsky: { palette: ['#4d7c0f', '#78716c'], motif: 'scene' },
}

/* ────────────────────────── Колор-грейд ────────────────────────── */

const GRADE: Record<string, ThumbSpec> = {
  tealorange: { palette: ['#f59e0b', '#0e7490'], motif: 'scene' },
  bleach: { palette: ['#94a3b8', '#e2e8f0'], motif: 'scene' },
  vintage: { palette: ['#d6b98c', '#8c6a4a'], motif: 'scene' },
  morandi: { palette: ['#b8a8a0', '#8d9aa5'], motif: 'scene' },
  cyberpunk: { palette: ['#111827', '#e879f9', '#22d3ee'], motif: 'scene' },
  goldwarm: { palette: ['#f59e0b', '#fde68a'], motif: 'scene' },
  blackgold: { palette: ['#111827', '#d4af37'], motif: 'scene' },
  hkretro: { palette: ['#f97316', '#65a30d'], motif: 'scene' },
  jppastel: { palette: ['#bae6fd', '#fef3c7'], motif: 'scene' },
  darkmoody: { palette: ['#475569', '#1e293b'], motif: 'scene' },
  vividpop: { palette: ['#3b82f6', '#facc15', '#ef4444'], motif: 'scene' },
  monochrome: { palette: ['#374151', '#e5e7eb'], motif: 'scene' },
  creamyhaze: { palette: ['#e8c9a8', '#fef0e0'], motif: 'scene' },
  matrixgreen: { palette: ['#22c55e', '#14532d'], motif: 'scene' },
  sodium: { palette: ['#f97316', '#7c2d12'], motif: 'scene' },
  dayfornight: { palette: ['#60a5fa', '#1e3a8a'], motif: 'scene' },
}

/* ─────────────────────────── Плёнка и оптика ─────────────────── */

const FILM: Record<string, ThumbSpec> = {
  portra: { palette: ['#f5d0a9', '#e8b4b8'], motif: 'grain' },
  t500: { palette: ['#fbbf24', '#3b82f6'], motif: 'grain' },
  cinestill: { palette: ['#0f172a', '#ef4444'], motif: 'grain' },
  super8: { palette: ['#d9a066', '#7c5a3a'], motif: 'grain' },
  technicolor: { palette: ['#dc2626', '#f59e0b', '#2563eb'], motif: 'grain' },
  anamorphic: { palette: ['#1d4ed8', '#60a5fa'], motif: 'grain' },
  grain35: { palette: ['#b08d57', '#e7dcc3'], motif: 'grain' },
}

/* ─────────────── Ракурс и композиция (статичный кадр) ─────────── */

const CAMERA: Record<string, ThumbSpec> = {
  closeup: { palette: NEUTRAL, motif: 'frame', opt: 'close' },
  medium: { palette: NEUTRAL, motif: 'frame', opt: 'medium' },
  wide: { palette: NEUTRAL, motif: 'frame', opt: 'wide' },
  macro: { palette: NEUTRAL, motif: 'frame', opt: 'macro' },
  lowangle: { palette: NEUTRAL, motif: 'frame', opt: 'low' },
  highangle: { palette: NEUTRAL, motif: 'frame', opt: 'high' },
  dutch: { palette: NEUTRAL, motif: 'frame', opt: 'tilt' },
  pov: { palette: NEUTRAL, motif: 'frame', opt: 'pov' },
  ots: { palette: NEUTRAL, motif: 'frame', opt: 'shoulder' },
  portrait85: { palette: NEUTRAL, motif: 'frame', opt: 'portrait' },
  tele: { palette: NEUTRAL, motif: 'frame', opt: 'lens' },
  wide24: { palette: NEUTRAL, motif: 'frame', opt: 'wide' },
}

/* ────────────── Движение камеры (только видео) ────────────────── */

const MOTION: Record<string, ThumbSpec> = {
  static: { palette: NEUTRAL, motif: 'arrow', opt: 'hold' },
  pushin: { palette: NEUTRAL, motif: 'arrow', opt: 'in' },
  pullout: { palette: NEUTRAL, motif: 'arrow', opt: 'out' },
  panleft: { palette: NEUTRAL, motif: 'arrow', opt: 'left' },
  panright: { palette: NEUTRAL, motif: 'arrow', opt: 'right' },
  tiltup: { palette: NEUTRAL, motif: 'arrow', opt: 'up' },
  truck: { palette: NEUTRAL, motif: 'arrow', opt: 'truck' },
  crane: { palette: NEUTRAL, motif: 'arrow', opt: 'up' },
  arc: { palette: NEUTRAL, motif: 'arrow', opt: 'arc' },
  tracking: { palette: NEUTRAL, motif: 'arrow', opt: 'track' },
  handheld: { palette: NEUTRAL, motif: 'arrow', opt: 'wavy' },
  whip: { palette: NEUTRAL, motif: 'arrow', opt: 'fast' },
  dollyzoom: { palette: NEUTRAL, motif: 'arrow', opt: 'zoom' },
  rackfocus: { palette: NEUTRAL, motif: 'arrow', opt: 'focus' },
}

const TABLES: Record<string, Record<string, ThumbSpec>> = {
  style: STYLE,
  grade: GRADE,
  film: FILM,
  camera: CAMERA,
  motion: MOTION,
}

/** Превью встроенного пресета; null — если записи нет (старый персист). */
export function thumbFor(category: string, id: string): ThumbSpec | null {
  const table = TABLES[category]
  return table ? (table[id] ?? null) : null
}

/** Запасной вид категории — UI не должен ломаться на неизвестном id. */
export function categoryDefaultThumb(category: string): ThumbSpec {
  switch (category) {
    case 'camera': return { palette: NEUTRAL, motif: 'frame', opt: 'medium' }
    case 'motion': return { palette: NEUTRAL, motif: 'arrow', opt: 'hold' }
    case 'grade': return { palette: ['#8b98a8', '#cbd5e1'], motif: 'scene' }
    case 'film': return { palette: ['#b08d57', '#e7dcc3'], motif: 'grain' }
    default: return { palette: ['#8b98a8', '#cbd5e1'], motif: 'scene' }
  }
}

/** FNV-1a — детерминированный хэш строки (превью своих пресетов). */
export function hashStr(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

/** HSL → hex; s и l — в процентах. */
export function hslHex(h: number, s: number, l: number): string {
  const sn = s / 100
  const ln = l / 100
  const k = (n: number) => (n + h / 30) % 12
  const a = sn * Math.min(ln, 1 - ln)
  const f = (n: number) =>
    ln - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))
  const hex = (x: number) =>
    Math.round(255 * Math.max(0, Math.min(1, x))).toString(16).padStart(2, '0')
  return '#' + hex(f(0)) + hex(f(8)) + hex(f(4))
}

/** (правка 1332) Превью своего пресета: палитра из хэша названия. */
export function customThumb(label: string): ThumbSpec {
  const hue = hashStr(label) % 360
  return {
    palette: [hslHex(hue, 55, 62), hslHex((hue + 48) % 360, 45, 34)],
    motif: 'brush',
  }
}