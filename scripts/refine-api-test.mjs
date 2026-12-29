/** (правка 1442) Реальные API, клиент, графы и прогресс. Без ComfyUI, GPU и пользовательских данных. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { transformSync } = require('next/dist/build/swc')
const root = path.join(import.meta.dirname, '..', 'src')
const cache = new Map()
let vram, loop, probe, meta, graph, livePreview, available, submitted = 0
const config = { inputDir: 'input', outputDir: 'output', comfyCore: 'comfy', get livePreview() { return livePreview } }
const files = new Set([path.join('input', 'source.mp4'), path.join('output', 'source.mp4')])
const fakeFs = {
  existsSync: name => files.has(name),
  promises: {
    constants: fs.constants, mkdir: async () => {},
    copyFile: async (src, dest) => {
      assert(files.has(src))
      if (files.has(dest)) throw Object.assign(new Error('exists'), { code: 'EEXIST' })
      files.add(dest)
    },
    unlink: async name => { assert.notEqual(name, path.join('input', 'source.mp4')); files.delete(name) },
  },
}
const mocks = {
  'next/server': { NextResponse: Response }, fs: fakeFs, os: { totalmem: () => 16 * 1024 ** 3 }, path,
  ws: class { on() {} },
  'lib/app-config': { getAppConfig: () => config },
  'lib/comfy/core-version': {},
  'lib/comfy/gpu-vram': { gpuVramTotalGb: () => vram, resolveBoundedAttention: () => false, normalizeBoundedAttentionMode: x => x },
  'lib/comfy/h3-attention-autotune': { autotuneH3Chunks: () => ({ profile: 'safe' }) },
  'lib/comfy/refmod-nodes': {},
  'lib/loras-config': { enabledCustomLoras: () => [], loraTriggerSuffix: () => '' },
  'lib/model-downloader': { resolveConfiguredDiffusionModel: () => 'stub', modelExists: () => true },
  'lib/refmod-select': { resolveRefMods: () => ({ unknown: [], mods: [], tokens: 0 }) },
  'lib/refine-meta': { readMetaImageRefs: () => [], readMetaLoop: () => ({ loop }), readPromptChain: () => null },
  'lib/pending-meta': { recordPendingMetaRaw: (_, data) => { meta = data } },
  'lib/video-format-server': { getVideoFormatSettings: () => ({ codec: 'h264', crf: 13 }) },
  'lib/vram-arbiter': { runGeneration: async submit => ({ ok: true, result: await submit() }), assertGenerationAllowed: () => null },
  'lib/i18n/server': { st: s => s },
  'lib/thumb': {},
}
const localFetch = async (url, options) => {
  if (url.endsWith('/object_info/MiniMaxStudioRefineSave')) return Response.json(available ? { MiniMaxStudioRefineSave: {} } : {})
  assert(url.endsWith('/prompt'))
  graph = JSON.parse(options.body).prompt
  return Response.json({ prompt_id: `test${++submitted}` })
}
function load(file) {
  if (mocks[file]) return mocks[file]
  if (cache.has(file)) return cache.get(file)
  const filename = path.join(root, file + '.ts')
  const src = transformSync(fs.readFileSync(filename, 'utf8'), {
    filename, jsc: { parser: { syntax: 'typescript' }, target: 'es2022' }, module: { type: 'commonjs' },
  })
  const exports = {}
  cache.set(file, exports)
  const req = name => {
    if (name.startsWith('@/')) return load(name.slice(2))
    if (name.startsWith('.')) return load(path.posix.join(path.posix.dirname(file), name))
    return mocks[name] ?? require(name)
  }
  new Function('exports', 'require', 'fetch', 'console', src.code)(exports, req, localFetch, { warn() {}, log() {} })
  return exports
}
mocks['lib/video-probe'] = { ...load('lib/video-probe'), probeVideoFile: () => probe }
const { POST } = load('app/api/comfy/refine/route')
const { GET } = load('app/api/comfy/progress/route')
const { applyTrackerMessage } = load('lib/comfy/progress-tracker')
async function test({ disk = false, fps = 24, seconds = 10, gb = 24, cycle = false, preview = false,
  stream = true, expect = 200, ...params } = {}) {
  vram = gb; loop = cycle; livePreview = preview; available = stream; meta = graph = null
  probe = { frames: seconds * fps, durationSec: seconds, fps, width: 640, height: 352 }
  const body = { seed: 0, [disk ? 'inputSource' : 'sourceFilename']: 'source.mp4', ...params }
  const res = await POST({ json: async () => body })
  const data = await res.json()
  assert.equal(res.status, expect, JSON.stringify(data))
  if (expect !== 200) {
    assert.equal(graph, null); assert.equal(files.size, 2)
    return
  }
  if (!disk) assert(files.delete(path.join('input', data.inputName)))
  assert.equal(files.size, 2)
  assert.equal(data.source.frames, Math.round(seconds * 24))
  assert.equal(meta.source.frames, data.source.frames)
  assert.equal(meta.refine_mode, params.windowed ? 'chunks' : 'whole')
  assert.equal(Boolean(meta.loop), cycle && !params.windowed && !disk)
  const sigmas = graph['46:33'].inputs.sigmas
  assert.equal(data.sigma_start, sigmas ? parseFloat(sigmas) : null)
  assert.equal(meta.sigma_start ?? null, data.sigma_start)
  if (params.windowed) {
    if (params.steps !== 2) assert.equal(meta.sigma_start, params.sigmaStart ?? 0.7)
    assert.equal(meta.chunk_seconds, Math.min(params.chunkSeconds ?? 5, gb < 10 ? 2 : gb < 13 ? 3 : 8))
    assert.equal(data.chunk_seconds, meta.chunk_seconds)
    assert.equal(Boolean(meta.tessera), !!params.tessera)
    assert.equal(Boolean(graph.t_ref), !!params.tessera)
    assert.equal(Boolean(graph['46:70']), !params.tessera)
    assert.equal(meta.windowed, true)
    if (!params.tessera) {
      assert.equal(graph['46:70'].class_type, 'MiniMaxH3ContextWindows')
      assert.equal(graph['46:21'].class_type, 'SamplerCustomAdvanced')
      assert.deepEqual(graph['46:29'].inputs.model, [preview ? '12' : '46:70', 0])
      if (preview) assert.deepEqual(graph['12'].inputs.model, ['46:70', 0])
      assert.deepEqual(graph.r_rst.inputs.flow, ['46:21', 0])
    }
    assert(!graph['46:60r'])
    if (params.tessera) {
      assert.equal(graph.t_ref.inputs.temporal_size, meta.tessera_params.nodeTemporalSize)
      assert.equal(graph.t_ref.inputs.temporal_tile, meta.tessera_params.nodeTemporalTile)
      assert.equal(data.tessera_temporal_window, meta.tessera_temporal_window)
      assert.equal(graph.t_args.inputs.composite, meta.tessera_composite)
      assert.equal(data.tessera_composite, meta.tessera_params.composite)
    }
  }
  return data.prompt_id
}

for (const disk of [true, false]) for (const gb of [8, 12, 24]) for (const chunkSeconds of [2, 3, 5, 8]) {
  for (const tessera of [false, true]) {
    await test({ disk, gb, windowed: true, chunkSeconds, tessera, cycle: true })
    const size = gb < 10 ? 56 : gb < 13 || chunkSeconds <= 3 ? 73 : 124
    if (tessera) assert.equal(graph.t_ref.inputs.temporal_size, size)
    else {
      const { context_length, context_overlap } = graph['46:70'].inputs
      assert.deepEqual([context_length, context_overlap], ({ 2: [56,39], 3: [73,39], 5: [124,73], 8: [192,107] })[meta.chunk_seconds])
    }
  }
}
console.log('PASS  48 gallery/upload, mode, VRAM and window combinations including loop sources')
for (const tessera of [false, true]) {
  const settings = { windowed: true, tessera, gb: 8, chunkSeconds: 2, preview: true }
  const tuning = () => ['46:40', '46:43', '12', 'prev_clamp'].map(id => graph[id].inputs)
  await test({ ...settings, seconds: 10 })
  const short = tuning()
  await test({ ...settings, seconds: 180 })
  assert.deepEqual(tuning(), short)
  await test({ ...settings, h3Splitting: 'off' })
  assert(!graph['46:40'] && !graph['46:43'] && !graph['46:45'])
}
console.log('PASS  memory tuning and preview match across 10 s and 180 s at fixed window length')
for (const disk of [true, false]) {
  await test({ disk, target: 2160, windowed: true, stream: false, expect: 409 })
  await test({ disk, target: 2160, windowed: true })
  await test({ disk, steps: 2, windowed: true, sigmaStart: 0.8 })
  assert.equal(graph['46:33'].inputs.denoise, 0.2)
  for (const seconds of [3, 4]) {
    await test({ disk, seconds, windowed: true, tessera: true, tesseraParams: { temporalTile: '73', composite: 'pixel' } })
    assert.equal(meta.tessera_requested_composite, 'pixel')
    assert.equal(meta.tessera_composite, seconds === 3 ? 'pixel' : 'latent')
    assert.equal(graph.t_ref.inputs.pixel_out, seconds === 3)
    assert.deepEqual(graph['45'].inputs[seconds === 3 ? 'images' : 'samples'], ['t_ref', seconds === 3 ? 2 : 0])
  }
  await test({ disk, fps: 60, seconds: 60 })
  assert.equal(meta.sigma_start, 0.9035)
  await test({ disk, fps: 12, seconds: 180, expect: 400 })
  await test({ disk, fps: 12, seconds: 180, windowed: true, stream: false, expect: 409 })
  for (const tessera of [true, false]) {
    await test({ disk, fps: 12, seconds: 180, windowed: true, tessera })
    assert.equal(graph['46:11r'].inputs.length, 5)
    assert.equal(graph.r_src.class_type, 'MiniMaxStudioRefineEncode')
    assert.deepEqual(graph['45'].inputs.frames, ['r_src', 3])
    await test({ disk, fps: 60, windowed: true, tessera, stream: false })
    assert.equal(graph.r_asafe.inputs.fallback_seconds, 10)
    assert.deepEqual(graph['45'].inputs.images, ['r_outtrim', 0])
  }
}
await test({ cycle: true })
assert(graph['46:60r'] && graph['46:60:decr'])
for (const temporalTile of ['off', '192']) {
  await test({ gb: 8, windowed: true, tessera: true, tesseraParams: { temporalTile }, sigmaStart: 0.52 })
  assert.equal(meta.tessera_temporal_window, 56)
  assert.equal(meta.tessera_requested_window, temporalTile)
}
console.log('PASS  rate conversion, limits, cleanup, fallback, whole loop, small GPU and explicit strength')
for (const preview of [true, false]) for (const tessera of [true, false]) {
  const prompt_id = await test({ windowed: true, tessera, preview })
  const progress = async () => (await GET({ url: `http://test/progress?prompt_id=${prompt_id}` })).json()
  applyTrackerMessage({ type: 'executing', data: { prompt_id, node: 'r_src' } })
  applyTrackerMessage({ type: 'progress', data: { prompt_id, node: 'r_src', value: 120, max: 240 } })
  const reading = await progress()
  assert.equal(reading.progress.percent, 0)
  assert.equal(reading.node, 'r_src')
  assert(Number.isFinite(reading.lastEventMs))
  const node = tessera ? 't_ref' : '46:21'
  applyTrackerMessage({ type: 'executing', data: { prompt_id, node } })
  const values = []
  for (let value = 0; value <= 4; value++) {
    applyTrackerMessage({ type: 'progress', data: { prompt_id, node, value, max: 4 } })
    if (tessera && preview) applyTrackerMessage({ type: 'kj_preview_override', data: { image: 'sample', node_id: '12', step: 3, total: 3 } })
    const result = await progress()
    assert.equal(result.total, 4); assert.equal(result.step, value)
    values.push(result.progress.percent)
  }
  assert.deepEqual(values, [0, 25, 50, 75, 100])
  applyTrackerMessage({ type: 'executing', data: { prompt_id, node: '45' } })
  applyTrackerMessage({ type: 'progress', data: { prompt_id, node: '45', value: 1, max: 240 } })
  assert.equal((await progress()).progress.percent, 100)
  console.log(`PASS  ${node}, preview=${preview}: ${values}`)
}
