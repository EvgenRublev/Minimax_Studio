/**
 * Модель монтажа (правка 1430): типы, нормализация и расчёты длительностей.
 *
 * Модуль чистый (без React/Node), поэтому его используют и вкладка «Монтаж»,
 * и синхронизация с сервером, и MCP-инструменты. Одна нормализация на всех —
 * что бы ни лежало в localStorage или пришло от агента, на таймлайн попадает
 * одинаково провалидированный документ.
 */

export type MontageCurveNode = [number, number]
export type MontageCurvePts = MontageCurveNode[]

export type MontageCurves = {
  master?: MontageCurvePts
  r?: MontageCurvePts
  g?: MontageCurvePts
  b?: MontageCurvePts
}

export type MontageFx = {
  flipH?: boolean
  flipV?: boolean
  bright?: number
  contrast?: number
  sat?: number
  temp?: number
  hue?: number
  curves?: MontageCurves
  dispersion?: number
  dispersionMask?: number
  grain?: number
  bypass?: boolean
  bypassed?: Partial<Record<'flip' | 'curves' | 'temp' | 'hue' | 'bright' | 'contrast' | 'sat' | 'dispersion' | 'grain', boolean>>
}

export type MontageShot = {
  key: string
  filename: string
  subfolder: string
  url: string
  name: string
  trimStart: string
  trimEnd: string
  duration: number
  vol?: number
  fadeIn?: number
  fadeOut?: number
  speed?: number
  fx?: MontageFx
  gap?: number
  muted?: boolean
  audioClipKey?: string
  hasAudio?: boolean
}

export type MontageLayerFit = 'stretch' | 'cover' | 'contain' | 'blur'

export type MontageLayerClip = {
  key: string
  filename: string
  subfolder?: string
  name: string
  url: string
  at: number
  track: number
  trimStart: number
  trimEnd: number
  speed: number
  fit: MontageLayerFit
  duration: number
  hidden?: boolean
  fx?: MontageFx
  vol?: number
  fadeIn?: number
  fadeOut?: number
  muted?: boolean
  audioClipKey?: string
  hasAudio?: boolean
}

export type MontageAudioClip = {
  key: string
  file: string
  name: string
  url: string
  at: number
  track: number
  trimStart: number
  trimEnd: number
  vol: number
  fadeIn: number
  fadeOut: number
  duration: number
  muted?: boolean
  fromShotKey?: string
  fromLayerKey?: string
}

export type MontageSeq = {
  w: number
  h: number
  fps: number
  fit: 'stretch' | 'cover' | 'contain' | 'blur'
  quality: 'high' | 'standard' | 'fast'
  codec: 'auto' | 'cpu' | 'gpu'
}

export const DEFAULT_MONTAGE_SEQ: MontageSeq = {
  w: 0,
  h: 0,
  fps: 0,
  fit: 'stretch',
  quality: 'standard',
  codec: 'auto',
}

export const MONTAGE_LIMITS = {
  shots: 60,
  layers: 40,
  audios: 60,
  tracks: 12,
} as const

/** Документ монтажа в активном файловом проекте (data/montage/*.json) = сохранённые параметры вкладки. */
export interface MontageDoc {
  shots: MontageShot[]
  layers: MontageLayerClip[]
  audios: MontageAudioClip[]
  layerTracks: number
  audioTracks: number
  seq: MontageSeq
  selectedKey: string | null
  folderFilter: string
  pps: number
  loop: boolean
  trackH: number
  tlH: number
  vScale: number
  masterVol: number
  muted: boolean
  snap: boolean
  loopClip: boolean
}

export const clamp01 = (n: number) => Math.max(0, Math.min(1, n))

const clampNum = (v: unknown, lo: number, hi: number, def: number): number => {
  const n = typeof v === 'number' ? v : Number(v)
  if (!Number.isFinite(n)) return def
  return Math.max(lo, Math.min(hi, n))
}

export function montageFileUrl(filename: string, subfolder?: string): string {
  const parts = [`filename=${encodeURIComponent(filename)}`]
  if (subfolder) parts.push(`subfolder=${encodeURIComponent(subfolder)}`)
  parts.push('type=output')
  return `/api/comfy/file?${parts.join('&')}`
}

export function montageAudioUrl(file: string): string {
  return `/api/montage/audio?f=${encodeURIComponent(file)}`
}

/** «12,5» → 12.5; пусто/мусор → null */
export function parseMontageSec(raw: string | number | null | undefined): number | null {
  if (raw == null) return null
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= 0 ? raw : null
  const s = String(raw).trim().replace(',', '.')
  if (!s) return null
  const n = Number(s)
  return Number.isFinite(n) && n >= 0 ? n : null
}

/** Поддерживает пары [вход, выход] и старые три значения яркости. */
export function normalizeMontageCurve(raw?: unknown): MontageCurvePts {
  const clean = (arr: MontageCurveNode[]): MontageCurvePts =>
    arr
      .filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y))
      .map(([x, y]) => [clamp01(x), clamp01(y)] as MontageCurveNode)
      .sort((a, b) => a[0] - b[0])
      .filter(([x, y], i, all) => {
        // Концы по умолчанию не храним. Сдвиг на одно деление (1/255) уже видим.
        if ((x <= 0.004 || x >= 0.996) && Math.abs(y - x) < 0.0005) return false
        const prev = all[i - 1]
        return !prev || x - prev[0] > 0.004
      })

  if (!Array.isArray(raw) || raw.length === 0) return []
  if (raw.length === 3 && typeof raw[0] === 'number') {
    return clean([
      [0.25, clamp01(Number(raw[0]))],
      [0.5, clamp01(Number(raw[1]))],
      [0.75, clamp01(Number(raw[2]))],
    ])
  }
  if (!Array.isArray(raw[0])) return []
  const pts: MontageCurveNode[] = []
  for (let i = 0; i < raw.length; i++) {
    const p = raw[i] as unknown
    const def = i * 0.25
    const x = Array.isArray(p) && Number.isFinite(p[0]) ? clamp01(Number(p[0])) : def
    const y = Array.isArray(p) && Number.isFinite(p[1]) ? clamp01(Number(p[1])) : def
    pts.push([x, y])
  }
  return clean(pts)
}

export function isMontageCurveActive(raw?: unknown): boolean {
  return normalizeMontageCurve(raw).some(([x, y]) => Math.abs(y - x) >= 0.0005)
}

export function hasMontageCurves(c?: MontageCurves): boolean {
  if (!c) return false
  return isMontageCurveActive(c.master) || isMontageCurveActive(c.r) || isMontageCurveActive(c.g) || isMontageCurveActive(c.b)
}

export function hasMontageFx(fx?: MontageFx | null): boolean {
  if (!fx) return false
  return !!(
    fx.flipH ||
    fx.flipV ||
    fx.bright ||
    fx.contrast ||
    (fx.sat !== undefined && fx.sat !== 1) ||
    (fx.temp && Math.abs(fx.temp) >= 1) ||
    (fx.hue && Math.abs(fx.hue) >= 1) ||
    hasMontageCurves(fx.curves) ||
    (fx.dispersion && fx.dispersion > 0) ||
    (fx.grain && fx.grain > 0)
  )
}

/** Нейтральные опорные точки сохраняем в проекте без включения фильтра. */
export function hasMontageFxSettings(fx?: MontageFx | null): boolean {
  return hasMontageFx(fx) || !!(fx?.curves && Object.values(fx.curves).some(pts => normalizeMontageCurve(pts).length))
}

/** Провалидировать и почистить эффекты; пустой набор → undefined. */
export function normalizeMontageFx(raw?: unknown): MontageFx | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  const fx: MontageFx = {}
  if (r.flipH === true) fx.flipH = true
  if (r.flipV === true) fx.flipV = true
  if (Number.isFinite(Number(r.bright)) && Number(r.bright) !== 0) fx.bright = clampNum(r.bright, -0.5, 0.5, 0)
  if (Number.isFinite(Number(r.contrast)) && Number(r.contrast) !== 0) fx.contrast = clampNum(r.contrast, -0.5, 0.5, 0)
  if (Number.isFinite(Number(r.sat)) && Number(r.sat) !== 1) fx.sat = clampNum(r.sat, 0, 2, 1)
  if (Number.isFinite(Number(r.temp)) && Number(r.temp) !== 0) fx.temp = clampNum(r.temp, -100, 100, 0)
  if (Number.isFinite(Number(r.hue)) && Number(r.hue) !== 0) fx.hue = clampNum(r.hue, -180, 180, 0)
  if (r.curves && typeof r.curves === 'object') {
    const c = r.curves as Record<string, unknown>
    const curves: MontageCurves = {}
    for (const ch of ['master', 'r', 'g', 'b'] as const) {
      const pts = normalizeMontageCurve(c[ch])
      if (pts.length) curves[ch] = pts
    }
    if (curves.master || curves.r || curves.g || curves.b) fx.curves = curves
  }
  if (Number.isFinite(Number(r.dispersion)) && Number(r.dispersion) > 0) fx.dispersion = clampNum(r.dispersion, 0, 20, 0)
  if (Number.isFinite(Number(r.dispersionMask)) && Number(r.dispersionMask) >= 0) fx.dispersionMask = clampNum(r.dispersionMask, 0, 90, 35)
  if (Number.isFinite(Number(r.grain)) && Number(r.grain) > 0) fx.grain = clampNum(r.grain, 0, 100, 0)
  if (r.bypass === true) fx.bypass = true
  if (r.bypassed && typeof r.bypassed === 'object') {
    const src = r.bypassed as Record<string, unknown>
    const bypassed: NonNullable<MontageFx['bypassed']> = {}
    for (const k of ['flip', 'curves', 'temp', 'hue', 'bright', 'contrast', 'sat', 'dispersion', 'grain'] as const) {
      if (src[k] === true) bypassed[k] = true
    }
    if (Object.keys(bypassed).length) fx.bypassed = bypassed
  }
  return hasMontageFxSettings(fx) ? fx : undefined
}

export function cloneMontageFx(fx?: MontageFx | null): MontageFx {
  const fx2 = normalizeMontageFx(fx)
  return fx2 ? JSON.parse(JSON.stringify(fx2)) : {}
}

function normalizeShot(raw: unknown): MontageShot | null {
  if (!raw || typeof raw !== 'object') return null
  const x = raw as Record<string, unknown>
  if (typeof x.key !== 'string' || !x.key) return null
  if (typeof x.filename !== 'string' || !x.filename) return null
  const subfolder = typeof x.subfolder === 'string' ? x.subfolder : ''
  const url = typeof x.url === 'string' && x.url ? x.url : montageFileUrl(x.filename, subfolder)
  const trimStart = typeof x.trimStart === 'number' ? String(x.trimStart) : typeof x.trimStart === 'string' ? x.trimStart : ''
  const trimEnd = typeof x.trimEnd === 'number' ? String(x.trimEnd) : typeof x.trimEnd === 'string' ? x.trimEnd : ''
  const shot: MontageShot = {
    key: x.key,
    filename: x.filename,
    subfolder,
    url,
    name: typeof x.name === 'string' && x.name ? x.name : x.filename.replace(/\.[^.]+$/, ''),
    trimStart,
    trimEnd,
    duration: Number.isFinite(Number(x.duration)) ? Math.max(0, Number(x.duration)) : 0,
  }
  if (Number.isFinite(Number(x.vol))) shot.vol = clamp01(Number(x.vol))
  if (Number.isFinite(Number(x.fadeIn))) shot.fadeIn = clampNum(x.fadeIn, 0, 30, 0)
  if (Number.isFinite(Number(x.fadeOut))) shot.fadeOut = clampNum(x.fadeOut, 0, 30, 0)
  if (Number.isFinite(Number(x.speed))) shot.speed = clampNum(x.speed, 0.25, 4, 1)
  const fx = normalizeMontageFx(x.fx)
  if (fx) shot.fx = fx
  if (Number.isFinite(Number(x.gap))) shot.gap = Math.max(0, Number(x.gap))
  if (x.muted === true) shot.muted = true
  if (typeof x.audioClipKey === 'string') shot.audioClipKey = x.audioClipKey
  if (x.hasAudio === true) shot.hasAudio = true
  else if (x.hasAudio === false) shot.hasAudio = false
  return shot
}

function normalizeLayer(raw: unknown): MontageLayerClip | null {
  if (!raw || typeof raw !== 'object') return null
  const x = raw as Record<string, unknown>
  if (typeof x.key !== 'string' || !x.key) return null
  if (typeof x.filename !== 'string' || !x.filename) return null
  const subfolder = typeof x.subfolder === 'string' ? x.subfolder : ''
  const url = typeof x.url === 'string' && x.url ? x.url : montageFileUrl(x.filename, subfolder)
  const fit = (['stretch', 'cover', 'contain', 'blur'] as const).includes(x.fit as MontageLayerFit)
    ? (x.fit as MontageLayerFit)
    : 'contain'
  const layer: MontageLayerClip = {
    key: x.key,
    filename: x.filename,
    subfolder,
    name: typeof x.name === 'string' && x.name ? x.name : x.filename.replace(/\.[^.]+$/, ''),
    url,
    at: Number.isFinite(Number(x.at)) ? Math.max(0, Number(x.at)) : 0,
    track: Number.isFinite(Number(x.track)) ? Math.max(1, Math.round(Number(x.track))) : 1,
    trimStart: Number.isFinite(Number(x.trimStart)) ? Math.max(0, Number(x.trimStart)) : 0,
    trimEnd: Number.isFinite(Number(x.trimEnd)) ? Math.max(0, Number(x.trimEnd)) : 0,
    speed: Number.isFinite(Number(x.speed)) ? clampNum(x.speed, 0.25, 4, 1) : 1,
    fit,
    duration: Number.isFinite(Number(x.duration)) ? Math.max(0, Number(x.duration)) : 0,
  }
  if (x.hidden === true) layer.hidden = true
  const fx = normalizeMontageFx(x.fx)
  if (fx) layer.fx = fx
  if (Number.isFinite(Number(x.vol))) layer.vol = clamp01(Number(x.vol))
  if (Number.isFinite(Number(x.fadeIn))) layer.fadeIn = clampNum(x.fadeIn, 0, 30, 0)
  if (Number.isFinite(Number(x.fadeOut))) layer.fadeOut = clampNum(x.fadeOut, 0, 30, 0)
  if (x.muted === true) layer.muted = true
  if (typeof x.audioClipKey === 'string') layer.audioClipKey = x.audioClipKey
  if (x.hasAudio === true) layer.hasAudio = true
  else if (x.hasAudio === false) layer.hasAudio = false
  return layer
}

function normalizeAudio(raw: unknown): MontageAudioClip | null {
  if (!raw || typeof raw !== 'object') return null
  const x = raw as Record<string, unknown>
  if (typeof x.key !== 'string' || !x.key) return null
  if (typeof x.file !== 'string' || !x.file) return null
  if (typeof x.url !== 'string' || !x.url) return null
  const clip: MontageAudioClip = {
    key: x.key,
    file: x.file,
    name: typeof x.name === 'string' && x.name ? x.name : x.file,
    url: x.url,
    at: Number.isFinite(Number(x.at)) ? Math.max(0, Number(x.at)) : 0,
    track: Number.isFinite(Number(x.track)) ? Math.max(1, Math.round(Number(x.track))) : 1,
    trimStart: Number.isFinite(Number(x.trimStart)) ? Math.max(0, Number(x.trimStart)) : 0,
    trimEnd: Number.isFinite(Number(x.trimEnd)) ? Math.max(0, Number(x.trimEnd)) : 0,
    vol: Number.isFinite(Number(x.vol)) ? Math.max(0, Math.min(200, Number(x.vol))) : 100,
    fadeIn: Number.isFinite(Number(x.fadeIn)) ? Math.max(0, Number(x.fadeIn)) : 0,
    fadeOut: Number.isFinite(Number(x.fadeOut)) ? Math.max(0, Number(x.fadeOut)) : 0,
    duration: Number.isFinite(Number(x.duration)) ? Math.max(0, Number(x.duration)) : 0,
  }
  if (x.muted === true) clip.muted = true
  if (typeof x.fromShotKey === 'string') clip.fromShotKey = x.fromShotKey
  if (typeof x.fromLayerKey === 'string') clip.fromLayerKey = x.fromLayerKey
  return clip
}

export function normalizeMontageSeq(raw?: unknown): MontageSeq {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_MONTAGE_SEQ }
  const q = raw as Record<string, unknown>
  const num = (v: unknown, hi: number) => (Number.isFinite(Number(v)) ? Math.max(0, Math.min(hi, Number(v))) : 0)
  return {
    w: num(q.w, 7680),
    h: num(q.h, 4320),
    fps: num(q.fps, 120),
    fit: (['stretch', 'cover', 'contain', 'blur'] as const).includes(q.fit as 'blur') ? (q.fit as MontageSeq['fit']) : 'stretch',
    quality: (['high', 'standard', 'fast'] as const).includes(q.quality as 'fast') ? (q.quality as MontageSeq['quality']) : 'standard',
    codec: (['auto', 'cpu', 'gpu'] as const).includes(q.codec as 'cpu') ? (q.codec as MontageSeq['codec']) : 'auto',
  }
}

/**
 * Полная нормализация документа монтажа. Повторяет правила гидратации вкладки:
 * лимиты клипов/дорожек, очистка битых ссылок audioClipKey, клампы секвенции.
 */
export function normalizeMontageDoc(raw: unknown): MontageDoc {
  const s = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const shotsRaw = Array.isArray(s.shots)
    ? s.shots.map(normalizeShot).filter((x): x is MontageShot => !!x).slice(0, MONTAGE_LIMITS.shots)
    : []
  const layers = Array.isArray(s.layers)
    ? s.layers.map(normalizeLayer).filter((x): x is MontageLayerClip => !!x).slice(0, MONTAGE_LIMITS.layers)
    : []
  const audios = Array.isArray(s.audios)
    ? s.audios.map(normalizeAudio).filter((x): x is MontageAudioClip => !!x).slice(0, MONTAGE_LIMITS.audios)
    : []
  const audioKeys = new Set(audios.map((a) => a.key))
  for (const sh of shotsRaw) {
    if (sh.audioClipKey && !audioKeys.has(sh.audioClipKey)) delete sh.audioClipKey
  }
  for (const l of layers) {
    if (l.audioClipKey && !audioKeys.has(l.audioClipKey)) delete l.audioClipKey
  }

  const savedLT = Number.isFinite(Number(s.layerTracks))
    ? Math.max(0, Math.min(MONTAGE_LIMITS.tracks, Math.round(Number(s.layerTracks))))
    : 0
  const layerMaxT = layers.reduce((m, l) => Math.max(m, l.track), 0)
  const layerTracks = layerMaxT > 0
    ? Math.max(layerMaxT, savedLT)
    : (savedLT > 1 ? savedLT : 0)

  const savedAT = Number.isFinite(Number(s.audioTracks))
    ? Math.max(0, Math.min(MONTAGE_LIMITS.tracks, Math.round(Number(s.audioTracks))))
    : 0
  const audioTracks = Math.min(
    MONTAGE_LIMITS.tracks,
    Math.max(1, savedAT, audios.reduce((m, a) => Math.max(m, a.track), 0)),
  )

  return {
    shots: shotsRaw,
    layers,
    audios,
    layerTracks: Math.min(MONTAGE_LIMITS.tracks, Math.max(0, layerTracks)),
    audioTracks,
    seq: normalizeMontageSeq(s.seq),
    selectedKey: typeof s.selectedKey === 'string' ? s.selectedKey : null,
    folderFilter: typeof s.folderFilter === 'string' ? s.folderFilter : '__all__',
    pps: Number.isFinite(Number(s.pps)) ? Math.max(8, Math.min(240, Number(s.pps))) : 30,
    loop: s.loop === true,
    trackH: Number.isFinite(Number(s.trackH)) ? Math.max(40, Math.min(480, Number(s.trackH))) : 64,
    tlH: Number.isFinite(Number(s.tlH)) ? Math.max(96, Math.min(900, Number(s.tlH))) : 240,
    vScale: Number.isFinite(Number(s.vScale)) ? Math.max(0.2, Math.min(1, Number(s.vScale))) : 0.8,
    masterVol: Number.isFinite(Number(s.masterVol)) ? clamp01(Number(s.masterVol)) : 1,
    muted: s.muted === true,
    snap: s.snap !== false,
    loopClip: s.loopClip === true,
  }
}

export function montageJson(doc: MontageDoc): string {
  return JSON.stringify(doc)
}

export function hasMontageContent(doc: MontageDoc | null | undefined): boolean {
  return !!doc && (doc.shots.length > 0 || doc.layers.length > 0 || doc.audios.length > 0)
}

export function shotSpeedOf(s: MontageShot): number {
  const v = typeof s.speed === 'number' && Number.isFinite(s.speed) ? s.speed : 1
  return Math.max(0.25, Math.min(4, v))
}

/** Эффективный диапазон исходника с учётом подрезки (как effRange в UI). */
export function shotEffRange(s: MontageShot): { start: number; end: number } {
  const st = parseMontageSec(s.trimStart)
  const en = parseMontageSec(s.trimEnd)
  const full = s.duration || 0
  let start = st && st > 0 ? st : 0
  if (full > 0 && start >= full - 0.1) start = Math.max(0, full - 0.1)
  let end = full || (en && en > start ? en : start + 2)
  if (en && en > 0) end = Math.min(end, en)
  if (end <= start) end = full > 0 ? Math.min(full, start + 0.1) : start + 0.2
  return { start, end }
}

/** Длина шота на шкале сборки, сек (с учётом скорости). */
export function shotTimelineLen(s: MontageShot): number {
  const r = shotEffRange(s)
  return Math.max(0.05, (r.end - r.start) / shotSpeedOf(s))
}

export function layerTimelineLen(l: MontageLayerClip): number {
  return Math.max(0.05, (l.duration - l.trimStart - l.trimEnd) / (l.speed || 1))
}

export function audioTimelineLen(a: MontageAudioClip): number {
  return Math.max(0.05, a.duration - a.trimStart - a.trimEnd)
}

/** Полная длина шкалы монтажа: сумма шотов с паузами + хвосты слоёв и аудио. */
export function montageDurationSec(doc: MontageDoc): number {
  let acc = 0
  for (const s of doc.shots) {
    const gap = typeof s.gap === 'number' && Number.isFinite(s.gap) ? Math.max(0, s.gap) : 0
    acc += gap + shotTimelineLen(s)
  }
  let span = acc
  for (const l of doc.layers) span = Math.max(span, l.at + layerTimelineLen(l))
  for (const a of doc.audios) span = Math.max(span, a.at + audioTimelineLen(a))
  return Math.round(span * 1000) / 1000
}

/** Тело POST /api/montage/render из документа (повторяет runRender из вкладки). */
export function buildMontageRenderBody(doc: MontageDoc, outSubfolder?: string) {
  return {
    inputs: doc.shots.map((s) => {
      const r = shotEffRange(s)
      const hasStart = parseMontageSec(s.trimStart) != null && r.start > 0.001
      const hasEnd = parseMontageSec(s.trimEnd) != null && (!s.duration || r.end < s.duration - 0.01)
      return {
        name: s.filename,
        subfolder: s.subfolder || undefined,
        trimStart: hasStart ? +r.start.toFixed(3) : undefined,
        trimEnd: hasEnd ? +r.end.toFixed(3) : undefined,
        vol: s.muted ? 0 : (s.vol ?? 1),
        fadeIn: s.fadeIn || undefined,
        fadeOut: s.fadeOut || undefined,
        speed: s.speed && s.speed !== 1 ? shotSpeedOf(s) : undefined,
        fx: hasMontageFx(s.fx) ? s.fx : undefined,
        gap: s.gap && s.gap >= 0.02 ? +s.gap.toFixed(3) : undefined,
      }
    }),
    layers: doc.layers
      .filter((l) => !l.hidden)
      .map((l) => ({
        name: l.filename,
        subfolder: l.subfolder || undefined,
        at: +l.at.toFixed(3),
        track: Math.max(0, l.track - 1),
        trimStart: l.trimStart > 0.001 ? +l.trimStart.toFixed(3) : undefined,
        trimEnd: l.duration > 0 && l.trimEnd > 0.001 ? +Math.max(0.05, l.duration - l.trimEnd).toFixed(3) : undefined,
        speed: l.speed !== 1 ? l.speed : undefined,
        fit: l.fit,
        fx: hasMontageFx(l.fx) ? l.fx : undefined,
        vol: l.muted ? 0 : (l.vol ?? 1),
        fadeIn: (l.fadeIn || 0) > 0.04 ? +(l.fadeIn || 0).toFixed(2) : undefined,
        fadeOut: (l.fadeOut || 0) > 0.04 ? +(l.fadeOut || 0).toFixed(2) : undefined,
      })),
    audios: doc.audios
      .filter((a) => !a.muted)
      .map((a) => ({
        file: a.file,
        at: +a.at.toFixed(3),
        trimStart: a.trimStart > 0.001 ? +a.trimStart.toFixed(3) : undefined,
        trimEnd: a.duration > 0 && a.trimEnd > 0.001 ? +Math.max(0.05, a.duration - a.trimEnd).toFixed(3) : undefined,
        vol: (a.vol ?? 100) / 100,
        fadeIn: a.fadeIn > 0.04 ? +a.fadeIn.toFixed(2) : undefined,
        fadeOut: a.fadeOut > 0.04 ? +a.fadeOut.toFixed(2) : undefined,
      })),
    seq: doc.seq,
    outSubfolder: outSubfolder || undefined,
  }
}

let montageCounter = 0
export function newMontageKey(prefix: 'shot' | 'lay' | 'aud'): string {
  montageCounter += 1
  return `${prefix}-${Date.now()}-${montageCounter}${Math.random().toString(36).slice(2, 6)}`
}
