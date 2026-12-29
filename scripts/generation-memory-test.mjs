/** (1446) Реальный POST, планировщик и графы. Никакого доступа к студии, диску с моделями и GPU. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { transformSync } = require('next/dist/build/swc')
const modules = new Map()
let vramGb = 8, supported = true, codec = false, loras = [], graph, sent, calls = 0, submitted = 0, transfers = 0
let codecSize = 'adjusted', missing = false, compressedFiles = 0, uploads = 0, gpuInfo = 'Test GPU, 8.6'
let browserFetch = () => assert.fail('network'), testWindow
const mocks = {
  'next/server': { NextResponse: Response }, fs: { existsSync: () => true },
  'lib/app-config': { getAppConfig: () => ({ inputDir: 'input', reserveGb: 2, vramHeadroom: 1, livePreview: false, codecRefsTuning: { size: codecSize } }) },
  'lib/refmod-select': { resolveRefMods: () => ({ mods: [], unknown: [], tokens: 0 }) },
  'lib/comfy/codec-refs-state': { codecRefsVerdict: async count => ({ use: codec && count > 0 }) },
  'lib/comfy/core-version': { coreSupportsVeda: () => true },
  'lib/comfy/minimax-h3-client': { uploadImage: async () => { uploads++; return 'uploaded.png' }, submitVideo: async body => {
    sent = body
    graph = tpl.buildMiniMaxH3Workflow(body)
    return { prompt_id: `mock-${++submitted}` }
  } },
  'lib/comfy/progress-tracker': { setActivePrompt() {} }, 'lib/inflight-journal': { recordInflight() {} },
  'lib/pending-meta': { recordPendingMeta() {} }, 'lib/gallery-folders': { sanitizeFolderPath: s => s },
  'lib/loras-config': { listLoraFiles: () => loras.map(l => l.name), loadLoras: () => loras, filterBrokenLoras: v => v },
  'lib/staging': { stagedPath: async () => null, readStaged: async () => { transfers++; return null } },
  'lib/vram-arbiter': { assertGenerationAllowed: () => null, runGeneration: async cb => ({ ok: true, result: await cb() }) },
  'lib/model-downloader': { modelExists: () => true, resolveConfiguredDiffusionModel: () => 'mock', vedaPredictorAvailable: () => true },
  'lib/i18n/server': { st: s => s }, 'lib/thumb': {}, 'lib/ref-video-compress': { compressRefVideo480: async () => { compressedFiles++; return 'small.mp4' } }, 'lib/comfy/refmod-nodes': {},
  'lib/video-probe': { resolveFfprobe: async () => 'mock', probeHasAudio: async () => true },
  sharp: () => ({ metadata: async () => missing ? {} : { width: 2048, height: 1024 } }),
  'node:child_process': { execFile: (cmd, args, options, cb) => {
    if (cmd === 'nvidia-smi') return cb(null, { stdout: gpuInfo })
    assert.equal(cmd, 'mock')
    if (missing) return cb(new Error('no metadata'))
    cb(null, { stdout: JSON.stringify({ streams: [
      { codec_type: 'video', width: 1920, height: 1080, duration: '12' },
      { codec_type: 'audio', duration: '12' },
    ] }) })
  } },
}
function load(name) {
  if (mocks[name]) return mocks[name]
  if (modules.has(name)) return modules.get(name)
  const tsx = name.endsWith('board-regen-bridge')
  const filename = path.resolve(import.meta.dirname, '../src', name + (tsx ? '.tsx' : '.ts'))
  const { code } = transformSync(fs.readFileSync(filename, 'utf8'), {
    filename, jsc: { parser: { syntax: 'typescript', tsx }, target: 'es2022' }, module: { type: 'commonjs' },
  })
  const exports = {}
  modules.set(name, exports)
  function req(id) {
    if (id.startsWith('@/')) return load(id.slice(2))
    if (id.startsWith('.')) return load(path.posix.join(path.posix.dirname(name), id))
    return mocks[id] ?? require(id)
  }
  new Function('exports', 'require', 'console', 'fetch', 'window', 'setInterval', code)(exports, req,
    { log() {}, warn() {}, error() {}, info() {} }, (...args) => browserFetch(...args), testWindow, () => 1)
  return exports
}
delete process.env.MINIMAX_BOUNDED_ATTN
const tpl = load('lib/comfy/minimax-h3-template')
for (const [cap, expected] of [['7.5', false], ['8.0', true], ['8.6', true], ['N/A', false]]) {
  gpuInfo = 'Test GPU, ' + cap
  modules.delete('lib/comfy/gpu-vram')
  assert.equal(await load('lib/comfy/gpu-vram').gpuSupportsBounded(), expected)
}
mocks['lib/comfy/gpu-vram'] = { ...load('lib/comfy/gpu-vram'), gpuVramTotalGb: () => vramGb, gpuSupportsBounded: () => supported }
const { POST } = load('app/api/comfy/generate/route')
const { planGeneration } = load('lib/comfy/h3-generation-plan')
const hd = { width: 1280, height: 720 }
const small = { width: 854, height: 480 }
const base = { mode: 't2v', prompt: 'test', seed: 7, duration: 10, targetDimensions: hd,
  contextWindow: { length: 22, overlap: 5 }, pass1NoWindow: true, generationChunks: { headChunks: 999 } }
async function run(options = {}, status = 200) {
  const body = { ...base, ...options }
  const before = [submitted, transfers, uploads, compressedFiles]
  const response = await POST(new Request('http://localhost/api/comfy/generate', { method: 'POST', body: JSON.stringify(body) }))
  calls++
  const data = await response.json()
  assert.equal(response.status, status, JSON.stringify(data))
  const plan = data.vramPlan
  if (options.checkVramOnly || status !== 200) {
    assert.deepEqual([submitted, transfers, uploads, compressedFiles], before)
    assert(!data.prompt_id)
    if (status === 409) assert.equal(data.code, 'VRAM_RISK')
  } else {
    assert.equal(submitted, before[0] + 1)
    assert.deepEqual(sent.generationChunks, plan.chunks)
    assert.equal(plan.bounded, !!graph['46:45'])
    assert.equal(!!plan.window, !!graph['46:70'])
    assert.equal(plan.pass1NoWindow, sent.pass1NoWindow)
    assert.equal(plan.chunks.headChunks, graph['46:43']?.inputs.head_chunks ?? 1)
    assert.equal(plan.chunks.ffChunks, graph['46:40']?.inputs.chunks ?? 1)
    if (plan.window) assert.equal(graph['46:70'].inputs.context_length, plan.window.length)
    if (plan.bounded) assert.equal(graph['46:45'].inputs.token_chunk, plan.chunks.tokenChunk)
    assert(!('acceptVramRisk' in sent || 'confirmedPlan' in sent || 'checkVramOnly' in sent))
  }
  return data
}
for (vramGb of [8, 10, 11.91, 12]) {
  const heavy = { targetDimensions: { width: 1920, height: 1080 } }
  const { vramPlan: risk, suggestions } = await run({ ...heavy, checkVramOnly: true })
  assert(risk.overBudget && !risk.window && suggestions.length)
  for (const s of suggestions) {
    const { vramPlan } = await run({ targetDimensions: { width: s.width, height: s.height }, duration: s.seconds })
    assert(!vramPlan.overBudget && !vramPlan.window)
  }
  for (const autoContextWindows of [false, undefined, 'true', 1]) {
    const blocked = await run({ ...heavy, autoContextWindows }, 409)
    assert(!blocked.vramPlan.window)
  }
  await run({ ...heavy, acceptVramRisk: 'true' }, 409)
  await run({ ...heavy, acceptVramRisk: true, confirmedPlan: 'stale' }, 409)
  await run({ ...heavy, acceptVramRisk: true, confirmedPlan: JSON.stringify(risk) })
  assert(!sent.contextWindow && !sent.pass1NoWindow && sent.duration === 10)
  for (const pipeline of ['full', 'draft']) {
    const { vramPlan } = await run({ ...heavy, autoContextWindows: true, pipeline })
    assert(vramPlan.window && vramPlan.window.length > 22)
    assert.equal(!!vramPlan.pass2, pipeline === 'full')
  }
  for (const extra of [{ loop: true }, { mode: 'flf', firstFrame: 'a.png' }, { h3Splitting: 'off' }, { photoMode: true }]) {
    const { vramPlan } = await run({ ...heavy, ...extra, autoContextWindows: true, acceptVramRisk: true })
    assert(!vramPlan.window)
    if (extra.h3Splitting) assert(!graph['46:43'] && !graph['46:40'] && !graph['46:45'])
  }
  const quick = (await run({ targetDimensions: small, duration: 3 })).vramPlan
  assert(quick.profile === 'fast' && quick.chunks.ffChunks === 2 && !quick.bounded)
  const manual = (await run({ lowVramHeadChunks: 12, chunkFFChunks: 6, boundedTokenChunk: 1024, boundedAttentionMode: 'on', acceptVramRisk: true })).vramPlan
  assert(manual.chunks.headChunks === 12 && manual.chunks.ffChunks >= 6 && manual.chunks.tokenChunk === 1024 && manual.bounded)
}
vramGb = 12
assert((await run({ duration: 15 })).vramPlan.bounded)
vramGb = 10
const border = (await run({ duration: 5, targetDimensions: { width: 1920, height: 1080 } })).vramPlan
assert(border.bounded && !border.overBudget && !border.window && border.chunks.ffChunks === 9)
vramGb = 8
const five = { duration: 5 }
assert((await run(five)).vramPlan.bounded)
assert(!(await run({ ...five, boundedAttentionMode: 'off' }, 409)).vramPlan.bounded)
assert(!(await run({ ...five, vedaAttention: true }, 409)).vramPlan.bounded)
supported = false
assert(!(await run({ ...five, boundedAttentionMode: 'on' }, 409)).vramPlan.bounded)
supported = true
await run({ ...five, lowVramAttention: false, chunkFeedForward: false, acceptVramRisk: true })
assert(!graph['46:40'] && !graph['46:43'])
const highThreshold = (await run({ ...five, chunkFFThreshold: 262144, checkVramOnly: true })).vramPlan
assert.equal(highThreshold.pass2.effectiveFF, 1)
const ref = { checkVramOnly: true, mode: 'ref', duration: 5, targetDimensions: small }
const inspect = async opts => (await run({ ...ref, ...opts })).vramPlan
const img = { refImages: ['ref.png'] }
const video = { refVideos: [{ path: 'ref.mp4' }] }
const original = await inspect({})
const match = await inspect(img)
const max = await inspect({ ...img, refImageSize: 'max' })
assert(max.refTokens > match.refTokens && match.refTokens > original.refTokens)
const clip = await inspect(video)
const compressed = await inspect({ refVideos: [{ path: 'ref.mp4', compress: true }] })
const muted = await inspect({ refVideos: [{ path: 'ref.mp4', includeAudio: false }] })
assert(clip.refTokens > compressed.refTokens && clip.refTokens - muted.refTokens === 12 * 80)
assert.equal((await inspect({ refAudios: ['x.wav'], refAudioTrims: [{ start: 1, end: 4 }] })).refTokens, 240)
assert.equal((await inspect({ mode: 't2v', refAudios: ['x.wav'] })).refTokens, 2 * Math.round(original.frames * 40 / 24))
await run({ ...video, mode: 'ref', autoContextWindows: true }, 409)
codec = true
assert(!(await inspect({ ...video, boundedAttentionMode: 'on' })).bounded)
const codecTokens = {}
for (codecSize of ['exact', 'adjusted', 'official']) codecTokens[codecSize] = (await inspect(video)).refTokens
assert.equal(codecTokens.exact, 37 * 60 * 34 + 960)
assert.equal(codecTokens.adjusted, 37 * 27 * 15 + 960)
assert.equal(codecTokens.official, clip.refTokens)
codec = false
missing = true
const unknown = await inspect({ ...video, ...img, refAudios: ['test.wav'] })
assert(unknown.unknownRefs === 3 && unknown.refTokens > original.refTokens)
missing = false
await run({ mode: 'ref', refVideos: [{ path: 'ref.mp4', compress: true }], duration: 30 }, 409)
assert.equal(compressedFiles, 0)
loras = [{ name: 'test.safetensors', enabled: true, strength: 1 }]
const detailed = await inspect({ refinerDetail: 1 })
assert.equal(detailed.pass1.loraPatchGb, 0.8)
assert.equal(detailed.pass2.loraPatchGb, 1.6)
const draft = await inspect({ pipeline: 'draft', refinerDetail: 1 })
assert(!draft.pass2 && draft.pass1.loraPatchGb === 0.8)
const photo = await inspect({ photoMode: true, photoQuality: '22-9' })
assert(photo.pass1.frames === 22 && photo.pass2.frames === 9)
loras = []
for (const options of [{ photoMode: true, photoQuality: '22-22' }, { mode: 'flf', firstFrame: 'a.png', lastFrame: 'b.png' }, {}]) {
  const portrait = { targetDimensions: { width: 2160, height: 3840 }, ...options }
  const { vramPlan, suggestions } = await run({ ...portrait, checkVramOnly: true })
  assert(vramPlan.overBudget && suggestions.length > 0)
  for (const s of suggestions) {
    assert(s.width < s.height && !s.window)
    if (options.photoMode) assert.equal(s.seconds, tpl.PHOTO_DURATION_SECONDS)
    const attempt = await run({ ...portrait, targetDimensions: { width: s.width, height: s.height }, duration: s.seconds })
    assert.equal(attempt.vramPlan.peakGb, s.peakGb)
  }
}
loras = Array.from({ length: 6 }, (_, i) => ({ name: `${i}.safetensors`, enabled: true, strength: 1 }))
const noSpace = await run({ autoContextWindows: true }, 409)
assert(!noSpace.vramPlan.window && noSpace.vramPlan.safeGb === 0 && !noSpace.suggestions.length)
loras = []
const ext = { mode: 'extend', extendClips: [3, 7].map(duration => ({ duration, prompt: 'test', seed: 5 })) }
const extended = (await run({ ...ext, acceptVramRisk: true, autoContextWindows: true })).vramPlan
assert(!extended.window && !extended.pass2 && extended.frames === graph.ext_cond_1.inputs.length)
for (const options of [{ extendRefs: ['ref.png'] }, { ...img, extendRefs: ['ref.png'] }, { extendRefsBase64: ['data:image/png;base64,eA=='] }]) {
  const check = (await run({ ...ext, ...options, checkVramOnly: true })).vramPlan
  assert.equal(check.refTokens - extended.refTokens, 64 * 32)
  const real = await run({ ...ext, ...options, acceptVramRisk: true, confirmedPlan: JSON.stringify(check) })
  assert.deepEqual(real.vramPlan, check)
  assert.deepEqual(sent.extendRefs, sent.refImages)
  assert.equal(sent.refImages.length, 1)
  const [loadId] = graph.ext_cond_0.inputs['ref_images.ref_image_0']
  assert.equal(graph[loadId].inputs.image, options.extendRefsBase64 ? 'uploaded.png' : 'ref.png')
}
assert.equal(uploads, 1)
const refs = { images: [], videos: [], audio: [], unknown: 0 }
const cfg = { vramGb, reserveGb: 2, headroomGb: 1, supported: true, bounded: 'auto', refs, assets: 1000, autoWindow: false }
assert.equal(planGeneration(base, cfg).refTokens, 1000)
assert.equal(planGeneration(base, { ...cfg, reserveGb: 8 }).safeGb, 0)
assert(planGeneration(base, { ...cfg, assets: 250000, autoWindow: true }).overBudget)

// Изолированный клиент: настоящий generate(), обработчик доски и POST, без
// реального localStorage, таймеров, очереди, сетевых запросов и GPU.
const events = [], errors = [], stored = new Map(), listeners = new Map()
let decide, afterTurn, nextId = 0, lastWarning
testWindow = { localStorage: { getItem: k => stored.get(k), setItem: (k, v) => stored.set(k, v) },
  addEventListener: (name, fn) => listeners.set(name, fn) }
const store = state => Object.assign(() => state, { getState: () => state, subscribe() {}, persist: { hasHydrated: () => true } })
const queue = {
  items: [],
  enqueue(type) {
    events.push('enqueue')
    const id = `q-${++nextId}`
    queue.items.push({ type, id, status: 'queued' })
    return id
  },
  remove(id) { queue.items = queue.items.filter(i => i.id !== id) },
  setClientToken(id, token) { queue.items.find(i => i.id === id).clientToken = token },
  setPromptId(id, pid) { queue.items.find(i => i.id === id).promptId = pid },
  setStatus(id, status) { queue.items.find(i => i.id === id).status = status },
}
const progress = { video: { phase: 'idle' }, beginVideoSubmit() {}, startVideoGen() {}, resetVideoGen() {}, setVideoPhase() {}, setVideoError() {} }
const settings = Object.freeze({ chunkFFChunks: 2, boundedTokenChunk: 2048, h3Splitting: 'auto', autoContextWindows: false })
const board = { items: { a: { id: 'a', type: 'video', order: 1, media: { source: 'output', filename: 'a.mp4' } } },
  patchItem(id, patch) { Object.assign(board.items[id], patch) } }
const hooks = { useEffect() {}, useCallback: fn => fn, useRef: current => ({ current }) }
Object.assign(mocks, {
  react: hooks, 'react-i18next': { useTranslation: () => ({ t: s => s }) },
  'lib/toast': { toast: { error: (_, detail) => errors.push(detail.description), info() {} } },
  'lib/gen-progress-store': { useGenProgress: store(progress) }, 'lib/gen-queue-store': { useGenQueue: store(queue) },
  'lib/gen-store': { useGenStore: store({ video: settings }) }, 'lib/board-store': { useBoardStore: store(board) },
  'lib/board-workspace': {}, 'components/h3/video-shared': { collectResolutionValues: () => ['1920x1080'] },
  'lib/refmod-selection-store': { refModsForSubmit() {}, useRefModSelection: store({ hint: false }), normalizeMetaMods: () => [] },
  'lib/gallery-refresh-store': {}, 'lib/gen-duration-store': {}, 'lib/sound': {}, 'lib/i18n': { t: s => s },
  'hooks/use-gpu-vram': { getFreeResolutionCapMp: () => 4 },
  'lib/comfy-turn': { isComfyTurnActive: () => true, acquireComfyTurn: async () => { events.push('turn'); afterTurn?.(); return true } },
  'components/h3/vram-warning': { askVramWarning: async w => { events.push('ask'); lastWarning = w; return decide(w) } },
})
browserFetch = async (url, init) => {
  assert.equal(url, '/api/comfy/generate')
  events.push(JSON.parse(init.body).checkVramOnly ? 'check' : 'submit')
  calls++
  return POST(new Request('http://localhost' + url, init))
}
const client = load('hooks/use-video-gen').useVideoGen()
const input = Object.freeze({ prompt: 'test', mode: 't2v', videoLength: 240, resolution: '1920x1080', seed: 123 })
const metadata = () => JSON.parse(stored.get('h3_gen_params_v1'))[`mock-${submitted}`]
const initial = submitted
decide = () => 'cancel'
hooks.useEffect = fn => fn()
load('components/h3/board/board-regen-bridge').BoardRegenBridge()
hooks.useEffect = () => {}
await listeners.get('h3:board-regen')({ detail: { itemId: 'a', animate: {
  generation_mode: 't2v', resolution: '1920x1080', video_length: 240, prompt: 'test', auto_context_windows: true,
} } })
assert.deepEqual(events.splice(0), ['check', 'ask'])
assert.equal(board.items.a.regen, null)
assert.equal(queue.items.length, 0)
assert.equal(submitted, initial)
decide = w => w.suggestions.at(-1)
assert(await client.generate(input), errors.join('; '))
assert.deepEqual(events.splice(0), ['check', 'ask', 'enqueue', 'turn', 'submit'])
const alternative = lastWarning.suggestions.at(-1)
assert(!sent.contextWindow && sent.duration === alternative.seconds && sent.seed === input.seed)
assert.equal(metadata().resolution, `${alternative.width}x${alternative.height}`)
assert.equal(metadata().video_length, tpl.framesForDuration(alternative.seconds))
assert.equal(metadata().auto_context_windows, false)
decide = () => 'original'
assert(await client.generate(input))
assert.deepEqual(sent.targetDimensions, { width: 1920, height: 1080 })
assert(!sent.contextWindow && sent.duration === 10 && metadata().seed === 123)
assert.equal(metadata().resolution, input.resolution)
assert(!('acceptVramRisk' in metadata()))
const beforeStale = submitted
afterTurn = () => { loras = [{ name: 'extra.safetensors', strength: 1, enabled: true }] }
assert.equal(await client.generate(input), undefined)
assert.equal(queue.items.at(-1).status, 'error')
assert.match(errors.pop(), /видеопамяти/)
assert.equal(submitted, beforeStale)
loras = []
afterTurn = undefined
events.length = 0
assert(await client.generate({ ...input, autoContextWindows: true }))
assert.deepEqual(events.splice(0), ['check', 'enqueue', 'turn', 'submit'])
assert(sent.contextWindow && metadata().auto_context_windows)
assert(await client.generate({ ...input, photoMode: true, resolution: '854x480' }))
assert(sent.photoMode && sent.boundedTokenChunk === settings.boundedTokenChunk && !sent.contextWindow)
vramGb = 10
decide = w => w.suggestions[0]
const durations = [3, 15].map(duration => Object.freeze({ prompt: 'abc', duration, seed: 1 }))
assert(await client.generate({ ...input, mode: 'extend', resolution: '1280x720', extendClips: durations }), errors.join('; '))
assert(lastWarning.extend && lastWarning.suggestions.length)
assert.deepEqual(sent.extendClips.map(c => c.duration), [3, lastWarning.suggestions[0].seconds])
assert.equal(metadata().video_length, tpl.framesForDuration(lastWarning.suggestions[0].seconds))
assert(!sent.contextWindow && sent.duration === lastWarning.suggestions[0].seconds)
assert.equal(durations[1].duration, 15)
// Остановить текущую задачу, пока следующая ждёт решения в диалоге.
const waiting = Promise.withResolvers(), choice = Promise.withResolvers()
decide = () => { waiting.resolve(); return choice.promise }
const pending = client.generate(input)
await waiting.promise
queue.items.at(-1).status = 'submitting'
queue.items.at(-1).promptId = null
await client.interrupt()
choice.resolve('original')
assert(await pending)
assert(!sent.contextWindow)
assert.deepEqual(errors, [])
console.log(`[generation-memory] ${calls} API calls, ${submitted} graphs, OK`)
