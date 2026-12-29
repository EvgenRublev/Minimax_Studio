import {
  boundedTokenChunk, extendOverlapFrames, extendTotalFrames, framesForDuration,
  generationCanvases, h3FFThreshold, h3WindowGeometry, nominalDimensions,
  type MiniMaxH3Params,
} from './minimax-h3-template'
import { PHOTO_LENGTHS, photoPasses } from './photo-quality'
import { estimateH3Peak, FIT_RATIO, h3ActivationsBudgetGb, h3FitsBudget, LORA_PATCH_GB_PER_LORA,
  type H3WindowChoice } from './h3-vram-plan'
import { isTierAvailable } from './resolution-tiers'

type Size = { width: number; height: number }
export interface H3References {
  images: (Size | null)[]
  videos: (Size & { seconds: number | null; audio: number | null; compress: boolean })[]
  audio: (number | null)[]
  unknown: number
}
export interface GenerationBudget {
  vramGb: number | null
  reserveGb: number
  headroomGb: number
  bounded: 'auto' | 'on' | 'off'
  supported: boolean
  autoWindow: boolean
  assets: number
  refs: H3References
}
export type H3Suggestion = Size & { seconds: number; peakGb: number; window: boolean }

// Python round() округляет половины к чётному. Единица сетки DiT — 32 px.
function cells(px: number) {
  const n = px / 32
  return Math.max(1, n % 2 === 0.5 ? Math.floor(n) : Math.round(n))
}

function imageGrid({ width: w, height: h }: Size, area: number, max: boolean) {
  const short = Math.min(w, h)
  const side = cells(short * Math.min(1, max ? 2048 / short : Math.sqrt(area / (w * h))))
  return side * cells(32 * side * (Math.max(w, h) / short))
}

function videoGrid({ width, height, compress }: H3References['videos'][number], codecSize: string | undefined, canvas: number) {
  if (compress && Math.min(width, height) > 480) {
    const scale = 480 / Math.min(width, height)
    width = 2 * Math.round(width * scale / 2)
    height = 2 * Math.round(height * scale / 2)
  }
  if (codecSize === 'exact') return cells(width) * cells(height)
  if (codecSize === 'adjusted') return canvas
  const scale = Math.min(768 / Math.min(width, height), Math.sqrt(768 * 1344 / (width * height)))
  const grid = cells(width * scale) * cells(height * scale)
  return width * height < grid * 1024 ? cells(width) * cells(height) : grid
}

const latentT = (frames: number) => 2 + 5 * Math.max(0, Math.floor((frames - 5) / 17))
const audioRows = (seconds: number) => 2 * Math.round(seconds * 40)

/** Conditioning строится на первой канве один раз. Даже при окнах видео-реф
 * обрезается по полной длительности задачи, звуковая дорожка — не обрезается. */
function referenceTokens(p: MiniMaxH3Params, cfg: GenerationBudget, w: number, h: number, frames: number) {
  const { refs } = cfg
  const extend = p.mode === 'extend'
  const ref = !p.mode || p.mode === 'ref'
  // CodecOPSD меняет правила размера и отбрасывает токены по содержимому.
  // До декодирования экономию от прореживания не закладываем.
  const codecSize = p.codecRefs ? p.codecRefsTuning?.size ?? 'adjusted' : undefined
  const max = extend || !!codecSize || p.refImageSize === 'max'
  let tokens = extend ? 0 : cfg.assets
  if (p.mode === 'flf') tokens += (1 + Number(!!p.lastFrame)) * w * h / 1024
  if (ref || extend) for (const image of refs.images.slice(0, 9)) {
    if (image && codecSize === 'exact') tokens += cells(image.width) * cells(image.height)
    else if (image && codecSize === 'adjusted') {
      const short = Math.min(image.width, image.height)
      const side = cells(Math.max(1024, Math.min(2048, short)))
      tokens += side * cells(32 * side * Math.max(image.width, image.height) / short)
    } else tokens += image ? imageGrid(image, w * h, max) : max ? 64 * 114 : w * h / 1024
  }
  if (extend) {
    const anchors = Number(!!p.extendSourceVideo && refs.images.length < 9)
      + Number((p.extendClips?.length ?? 0) > 1 && refs.images.length < 8)
    return tokens + anchors * imageGrid({ width: w, height: h }, w * h, true)
  }
  if (ref) for (const video of refs.videos.slice(0, 3)) {
    const n = Math.min(frames, Math.round((video.seconds ?? frames / 24) * 24))
    tokens += latentT(n) * videoGrid(video, codecSize, w * h / 1024)
    if (!p.photoMode) tokens += audioRows(video.audio ?? video.seconds ?? frames / 24)
  }
  if (!p.photoMode) for (const duration of refs.audio.slice(0, 3)) {
    const rows = audioRows(duration ?? frames / 24)
    tokens += ref && !p.audioGuide ? rows : Math.min(rows, audioRows(frames / 24))
  }
  return tokens
}

type Pass = Size & { frames: number; seqTokens: number; budgetGb: number; loraPatchGb: number }

/** Общая цепочка: выбираем первую достаточно быструю комбинацию, которая
 * проходит ОБА бюджета. При провале сохраняем самую экономную для предупреждения. */
function chooseChunks(p: MiniMaxH3Params, cfg: GenerationBudget, passes: Pass[]) {
  const disabled = p.h3Splitting === 'off'
  const low = !disabled && p.lowVramAttention !== false && !p.codecRefs
  const ff = !disabled && p.chunkFeedForward !== false
  const threshold = h3FFThreshold(p.chunkFFThreshold)
  const minimum = ff ? Math.max(1, Math.min(64, Math.round(Number(p.chunkFFChunks) || 2))) : 1
  const manualHeads = Math.min(56, Math.round(Number(p.lowVramHeadChunks) || 0))
  const groups = !low ? [1] : manualHeads > 0 ? [manualHeads] : [1, 2, 4, 8, 16]
  const maxFF = ff ? Math.max(minimum, 8) : 1
  const seq = Math.max(...passes.map(pass => pass.seqTokens))
  const tokenChunk = boundedTokenChunk(cfg.vramGb, seq, p.boundedTokenChunk)
  const canBound = !disabled && cfg.supported && !p.codecRefs && !p.vedaAttention && cfg.bounded !== 'off'
  function evaluate(headChunks: number, ffChunks: number, bounded: boolean) {
    const chunks = { headChunks, ffChunks, tokenChunk, threshold }
    const estimates = passes.map(pass => {
      const effectiveFF = pass.seqTokens > threshold ? ffChunks : 1
      // На короткой последовательности узел Bounded вызывает исходный forward.
      const effectiveBounded = bounded && pass.seqTokens > tokenChunk
      const { peakGb } = estimateH3Peak(pass.seqTokens, effectiveBounded, tokenChunk, effectiveFF, headChunks)
      return { ...pass, effectiveFF, effectiveBounded, peakGb, fits: h3FitsBudget(peakGb, pass.budgetGb) }
    })
    const worst = estimates.reduce((a, b) => a.peakGb - a.budgetGb * FIT_RATIO > b.peakGb - b.budgetGb * FIT_RATIO ? a : b)
    return { chunks, bounded, passes: estimates, worst, overBudget: !worst.fits,
      profile: disabled ? 'off' : bounded ? 'bounded' : headChunks === groups[0] && ffChunks === minimum ? 'fast' : 'split' }
  }
  let best: ReturnType<typeof evaluate> | undefined
  // Сначала без повторной QKV-проекции. Порядок — по числу вызовов ядер;
  // при равенстве оставляем меньше групп внимания. Ручное число групп фиксировано.
  const choices: [number, number][] = []
  for (const heads of groups) for (let n = minimum; n <= maxFF; n++) choices.push([heads, n])
  choices.sort(([a, b], [c, d]) => a + b - c - d)
  const modes = canBound ? cfg.bounded === 'on' ? [true] : [false, true] : [false]
  const coversAll = passes.every(pass => pass.seqTokens > tokenChunk)
  function search(bounded: boolean, candidates: [number, number][]) {
    for (const [heads, n] of candidates) {
      if (bounded && heads !== groups[0] && coversAll) continue
      const trial = evaluate(heads, n, bounded)
      if (!trial.overBudget) return trial
      if (!best || trial.worst.peakGb - trial.worst.budgetGb * FIT_RATIO < best.worst.peakGb - best.worst.budgetGb * FIT_RATIO) best = trial
    }
  }
  for (const bounded of modes) {
    const fit = search(bounded, choices)
    if (fit) return fit
  }
  // Большое дробление дороже. Перед окнами пробуем прежний предел авто-FFN
  // в наиболее экономном режиме, только если FFN реально срабатывает.
  if (ff && maxFF < 32 && best && best.worst.seqTokens > threshold) {
    const extra: [number, number][] = []
    for (let n = maxFF + 1; n <= 32; n++) for (const heads of groups) extra.push([heads, n])
    const fit = search(best.bounded, extra)
    if (fit) return fit
  }
  return best!
}

export function planGeneration(p: MiniMaxH3Params, cfg: GenerationBudget) {
  const { final, lowRes } = generationCanvases(p)
  const extend = p.mode === 'extend'
  const photo = p.photoMode ? photoPasses(p.photoQuality) : null
  const two = !extend && p.pipeline !== 'draft'
  const frames = extend && p.extendClips?.length
    ? Math.max(...p.extendClips.map((c, i) => extendTotalFrames(c.duration, extendOverlapFrames(i, p.extendSourceFrames))))
    : photo ? 22 : framesForDuration(p.duration ?? 5)
  const refs = referenceTokens(p, cfg, lowRes.w, lowRes.h, frames)
  const loras = (p.customLoras?.filter(l => l.strength !== 0).length ?? 0) + Number(!!p.codecRefs && p.codecRefsTuning?.strength !== 0)
  function pass(second: boolean, n: number): Pass {
    const width = second ? final.genW : lowRes.w
    const height = second ? final.genH : lowRes.h
    const loraPatches = loras + Number(second && (p.refinerLoraStrength ?? 0) > 0)
    const pad = p.loop && !extend ? 34 * Math.max(1, Math.min(8, Math.round(p.loopPadClips ?? 1))) : 0
    const length = photo ? (second ? photo.second : photo.first) : n + pad
    const t = photo ? PHOTO_LENGTHS.findIndex(x => x === length) + 1 : latentT(length)
    const seqTokens = width * height / 1024 * t + 3072 + refs + (photo ? 0 : audioRows(length / 24))
    const budgetGb = h3ActivationsBudgetGb({ ...cfg, loraPatches, strict: true })
    return { width, height, frames: length, seqTokens, budgetGb, loraPatchGb: loraPatches * LORA_PATCH_GB_PER_LORA }
  }
  const fullFirst = pass(false, frames)
  const full = chooseChunks(p, cfg, two ? [fullFirst, pass(true, frames)] : [fullFirst])
  let result = full
  let window: H3WindowChoice | null = null
  let pass1NoWindow = false
  const windowMode = !p.mode || p.mode === 'ref' || p.mode === 't2v'
  if (full.overBudget && cfg.autoWindow === true && windowMode && p.h3Splitting !== 'off' && !p.loop && !photo) {
    for (let seconds = 8; seconds >= 2; seconds--) {
      const { context_length: length, context_overlap: overlap } = h3WindowGeometry(seconds)
      if (length >= frames) continue
      const last = pass(two, length)
      const firstFull = two ? chooseChunks(p, cfg, [fullFirst, last]) : null
      const both = firstFull && !firstFull.overBudget ? firstFull : chooseChunks(p, cfg, two ? [pass(false, length), last] : [last])
      if (both.overBudget) continue
      result = both
      window = { seconds, length, overlap }
      pass1NoWindow = firstFull === both
      break
    }
  }
  const { worst, passes, ...selection } = result
  return { ...selection, frames, window, pass1NoWindow, pass1: passes[0], pass2: passes[1] ?? null,
    width: final.outW, height: final.outH, refTokens: refs, unknownRefs: cfg.refs.unknown, vramGb: cfg.vramGb,
    peakGb: worst.peakGb, budgetGb: worst.budgetGb, safeGb: worst.budgetGb * FIT_RATIO,
    loraPatchGb: Math.max(...passes.map(pass => pass.loraPatchGb)), fullPeakGb: full.worst.peakGb,
    limitingPass: passes.indexOf(worst) + 1, codecRefs: !!p.codecRefs,
  }
}

export type GenerationPlan = ReturnType<typeof planGeneration>

/** Ищем варианты только после превышения. Не меняем исходное задание. */
export function suggestGeneration(p: MiniMaxH3Params, cfg: GenerationBudget, plan: GenerationPlan): H3Suggestion[] {
  if (!plan.overBudget) return []
  const extend = p.mode === 'extend'
  const seconds = extend ? Math.max(...(p.extendClips ?? []).map(c => c.duration)) : p.duration
  const sizes = [{ width: plan.width, height: plan.height }]
  if (!extend) for (const side of [1440, 1080, 720, 480]) {
    if (side >= Math.min(plan.width, plan.height) || !isTierAvailable(`${side}p`, cfg.vramGb)) continue
    const { w, h } = nominalDimensions(`${plan.width}:${plan.height}`, side)
    sizes.push({ width: w, height: h })
  }
  const suggestions: H3Suggestion[] = []
  for (const [i, size] of sizes.entries()) {
    const base = i === 0 ? p : { ...p, targetDimensions: size, finalResolution: size.width * size.height / 1e6 }
    const minimum = p.photoMode ? seconds : extend ? 3 : 1
    for (let s = i ? seconds : Math.ceil(seconds) - 1; s >= minimum; s = Math.ceil(s) - 1) {
      const alt = planGeneration(extend
        ? { ...base, extendClips: base.extendClips?.map(c => ({ ...c, duration: Math.min(s, c.duration) })) }
        : { ...base, duration: s }, cfg)
      if (alt.overBudget) continue
      if (!suggestions.some(a => a.seconds >= s)) suggestions.push({ ...size, seconds: s, peakGb: alt.peakGb, window: !!alt.window })
      break
    }
    if (suggestions.at(-1)?.seconds === seconds) break
  }
  return suggestions
}
