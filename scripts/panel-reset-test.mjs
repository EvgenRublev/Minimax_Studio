#!/usr/bin/env node
/**
 * (правка 1436) Кнопка сброса настроек панели.
 *
 * Проверяет реальные сторы (через SWC, как generation-contracts-test):
 * reset-методы возвращают заводские параметры, но не трогают контент —
 * промпт, режим, референсы, кадры, клипы, источник и папку вывода.
 * Плюс статически сверяет, что кнопка есть в шапках всех панелей.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { isDeepStrictEqual } from 'node:util'

const ROOT = process.cwd()
const require = createRequire(path.join(ROOT, 'package.json'))
const requireLocal = createRequire(import.meta.url)
const { transformSync } = require('next/dist/build/swc')

let pass = 0
let fail = 0
function check(ok, label) {
  if (ok) {
    pass += 1
  } else {
    fail += 1
    console.error('FAIL', label)
  }
}

const cache = new Map()
function resolveTs(spec, from) {
  let target
  if (spec.startsWith('@/')) target = path.join(ROOT, 'src', spec.slice(2))
  else if (spec.startsWith('.')) target = path.resolve(path.dirname(from), spec)
  else return null
  for (const candidate of [
    target, `${target}.ts`, `${target}.tsx`, `${target}.js`, `${target}.json`,
    path.join(target, 'index.ts'), path.join(target, 'index.tsx'), path.join(target, 'index.js'),
  ]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate
  }
  throw new Error(`cannot resolve ${spec} from ${from}`)
}
function loadTs(file) {
  const abs = path.resolve(ROOT, file)
  if (cache.has(abs)) return cache.get(abs).exports
  const mod = { exports: {} }
  cache.set(abs, mod)
  const code = transformSync(fs.readFileSync(abs, 'utf8'), {
    filename: abs,
    jsc: { parser: { syntax: 'typescript', tsx: abs.endsWith('.tsx') }, target: 'es2022' },
    module: { type: 'commonjs' },
  }).code
  const localRequire = (spec) => {
    const target = resolveTs(spec, abs)
    if (!target) return requireLocal(spec)
    if (target.endsWith('.json')) return JSON.parse(fs.readFileSync(target, 'utf8'))
    return loadTs(target)
  }
  new Function('exports', 'require', 'module', '__filename', '__dirname', code)(
    mod.exports, localRequire, mod, abs, path.dirname(abs),
  )
  return mod.exports
}

// У генерации в Node нет localStorage. Подставляем изолированное хранилище,
// чтобы проверить те же миграции и сохранение, которые работают в браузере.
let savedVideo
cache.set(path.join(ROOT, 'src/lib/settings-storage.ts'), { exports: {
  createMirrorStorage: () => ({
    getItem: () => null,
    setItem: (name, data) => { if (name === 'h3-gen-store') savedVideo = data.state.video },
    removeItem: () => {},
  }),
} })
const gen = loadTs('src/lib/gen-store.ts')
const photo = loadTs('src/lib/photo-store.ts')
const refine = loadTs('src/lib/refine-target-store.ts').useRefineTarget
const photoRefine = loadTs('src/lib/photo-refine-store.ts').usePhotoRefine
const controlnet = loadTs('src/lib/controlnet-target-store.ts').useControlNetTarget
const face = loadTs('src/lib/face-refine-target-store.ts').useFaceRefineTarget
const tile = loadTs('src/lib/tile-upscale-target-store.ts').useTileUpscaleTarget
const fps = loadTs('src/lib/fps-store.ts').useFpsTarget

/* ── video: настройки возвращаются, контент остаётся ── */
const videoContent = [
  'prompt', 'mode', 'refs', 'startFrame', 'endFrame',
  'extendClips', 'extendImageRefs', 'extendSourceVideoPath', 'extendSourceDuration',
  'extendSourceSubfolder', 'extendSourceName', 'outputFolder',
]
const vd = gen.videoPanelDefaults()
for (const k of videoContent) check(!(k in vd), `videoPanelDefaults excludes content ${k}`)
check(gen.DEFAULT_VIDEO_STATE.autoContextWindows === false && vd.autoContextWindows === false,
  'video default: auto time windows are off (1438)')
const persistence = gen.useGenStore.persist.getOptions()
for (const version of [11, 19, 20]) {
  for (const autoContextWindows of [undefined, false, true]) {
    const data = { video: { autoContextWindows } }
    const migrated = version === persistence.version ? data : persistence.migrate(data, version)
    const restored = persistence.merge(migrated, gen.useGenStore.getState())
    check(restored.video.autoContextWindows === (version >= 20 && autoContextWindows === true),
      `video: restored auto windows v${version}, stored=${autoContextWindows}`)
  }
}
// (правка 1444) Пресеты должны снимать старый true даже после «Не дробить ничего».
for (const kind of ['8gb', '10gb', '12gb', 'medium', 'strong']) {
  const preset = gen.videoMemoryPreset(kind)
  const store = gen.useGenStore.getState()
  store.patchVideo({ autoContextWindows: true, h3Splitting: 'off', boundedAttention: 'off', prompt: 'test' })
  store.patchVideo(preset.video)
  const v = gen.useGenStore.getState().video
  check(v.autoContextWindows === false && v.h3Splitting === 'auto' && v.boundedAttention === 'auto'
    && v.lowVramAttention && v.chunkFeedForward && v.prompt === 'test', `preset ${kind}: windows off, other protection on`)
  check(preset.reserve === (kind === 'strong' ? 4 : 2) && preset.headroom === 1
    && v.chunkFFChunks === 2 && v.chunkFFThreshold === 4096
    && v.boundedTokenChunk === ({'8gb':2048, '10gb':3072, '12gb':8192}[kind] ?? 0), `preset ${kind}: budget, token block and FFN minimum`)
  check(gen.activeVideoMemoryPreset(v, preset.reserve, 1, true) === kind, `preset ${kind}: active`)
  check(gen.activeVideoMemoryPreset(v, preset.reserve, 0, true) === null &&
    gen.activeVideoMemoryPreset({...v, autoContextWindows:true}, preset.reserve, 1, true) === null &&
    gen.activeVideoMemoryPreset(v, preset.reserve, 1, false) === null, `preset ${kind}: manual settings`)
  store.patchVideo({ autoContextWindows: true })
  check(savedVideo?.autoContextWindows === true && gen.useGenStore.getState().video.autoContextWindows === true,
    `preset ${kind}: explicit opt-in persists`)
}
check(
  Object.keys(vd).length === Object.keys(gen.DEFAULT_VIDEO_STATE).length - videoContent.length,
  'videoPanelDefaults covers every non-content field',
)
const vref = { id: 'r1', kind: 'image', name: 'ref.png', path: 'ref.png' }
const vframe = { name: 'frame.png', path: 'frame.png', url: 'blob:frame' }
const vclip = [{ prompt: 'next scene', duration: 5, seed: 7 }]
gen.useGenStore.setState({
  video: {
    ...gen.DEFAULT_VIDEO_STATE,
    prompt: 'keep prompt', mode: 'flf', refs: [vref], startFrame: vframe, endFrame: vframe,
    extendClips: vclip, extendImageRefs: [vref], extendSourceVideoPath: 'source.mp4',
    extendSourceDuration: 7, extendSourceSubfolder: 'sub', extendSourceName: 'src.mp4',
    outputFolder: 'projects/cats', seed: 42, resolution: '1280x720', videoLength: 124,
    pipeline: 'draft', audioGuide: true, loop: true, firstSamplerSteps: 9,
    firstSamplerTotalSteps: 10, draftSteps: 8, sigmaVariant: '5step',
    pass1Sampler: 'heun', pass1Scheduler: 'karras', pass2Sampler: 'heun',
    refinerDetail: 1.2, freeResolution: true, finalResolution: 3, lowResMP: 0.8,
    lowResMPManual: true, referenceDetail: 'max', presetStyle: 'custom-x',
    sparseAttention: true, vedaAttention: true, chunkFeedForward: false,
    boundedAttention: 'on', h3Splitting: 'off', latentUpscalerBackend: '3d',
    latentUpscalerSharpness: 0.5, extendClipSteps: 12, loopViews: 2, autoContextWindows: true,
  },
})
gen.useGenStore.getState().resetVideoPanelSettings()
const vAfter = gen.useGenStore.getState().video
for (const [k, v] of Object.entries(vd)) check(isDeepStrictEqual(vAfter[k], v), `video reset ${k}`)
for (const k of videoContent) check(isDeepStrictEqual(vAfter[k], gen.useGenStore.getState().video[k]), `video preserved ${k}`)
check(vAfter.prompt === 'keep prompt' && vAfter.mode === 'flf' && vAfter.outputFolder === 'projects/cats', 'video content kept')
check(vAfter.refs[0] === vref && vAfter.startFrame === vframe && vAfter.extendClips === vclip, 'video refs/frames/clips kept')

/* ── photo: отдельный стор, качество изображений живёт в config ── */
const pref = { id: 'p1', name: 'p1.png', path: 'p1.png' }
photo.usePhotoStore.setState({
  ...photo.DEFAULT_PHOTO_PANEL_SETTINGS,
  prompt: 'keep photo prompt', mode: 't2v', refs: [pref], outputFolder: 'projects/cats',
  seed: 77, resolution: '1920x1080', firstSteps: 9, sigmaVariant: '3step',
  lowResMP: 1.2, refinerDetail: 1.4, freeResolution: true, finalResolution: 4,
  presetStyle: 'custom-x', presetGrade: 'custom-y',
})
photo.usePhotoStore.getState().resetPhotoPanelSettings()
const pAfter = photo.usePhotoStore.getState()
for (const [k, v] of Object.entries(photo.DEFAULT_PHOTO_PANEL_SETTINGS)) {
  check(isDeepStrictEqual(pAfter[k], v), `photo reset ${k}`)
}
check(pAfter.prompt === 'keep photo prompt' && pAfter.mode === 't2v' && pAfter.outputFolder === 'projects/cats', 'photo content kept')
check(pAfter.refs === photo.usePhotoStore.getState().refs && pAfter.refs[0] === pref, 'photo refs kept')

/* ── dedicated param stores: resetParams не трогает контент ── */
const rDefaults = refine.getState().params
const rSource = { filename: 'src.mp4', subfolder: '', url: '/src.mp4' }
const rUserRef = { id: 'ur1', name: 'anchor.png', path: 'anchor.png', previewUrl: '' }
refine.getState().patchParams({
  target: '1080', mode: 'chunks', chunkSec: '7', steps: '7', strength: 0.5,
  detail: 1, refDetail: 'max', targetMp: 3, tessera: true, tesseraParams: { tile: 99 },
})
refine.getState().setPrompt('keep refine prompt')
refine.getState().setSource(rSource)
refine.getState().addUserRefs([rUserRef])
refine.getState().resetParams()
check(isDeepStrictEqual(refine.getState().params, rDefaults), 'refine params reset to defaults')
check(isDeepStrictEqual(refine.getState().prompt, 'keep refine prompt'), 'refine prompt kept')
check(refine.getState().source === rSource, 'refine source kept')
check(isDeepStrictEqual(refine.getState().userRefs, [rUserRef]), 'refine user refs kept')
check(refine.getState().params.tesseraParams !== rDefaults.tesseraParams, 'refine tessera params cloned')

const prDefaults = photoRefine.getState().params
const prSource = { filename: 'src.png', subfolder: '', url: '/src.png' }
photoRefine.getState().patchParams({ target: '1080', steps: '7', strength: 0.4, detail: 1, refDetail: 'max', targetMp: 4 })
photoRefine.getState().setPrompt('keep photo refine prompt')
photoRefine.getState().setSource(prSource)
photoRefine.getState().resetParams()
check(isDeepStrictEqual(photoRefine.getState().params, prDefaults), 'photo-refine params reset to defaults')
check(photoRefine.getState().prompt === 'keep photo refine prompt', 'photo-refine prompt kept')
check(photoRefine.getState().source === prSource, 'photo-refine source kept')

const cnDefaults = controlnet.getState().params
const cnRef = { id: 'cn1', path: 'cn.png', name: 'cn.png', previewUrl: '' }
controlnet.getState().patchParams({ controlType: 'canny', duration: 9, pipeline: 'full', targetShortSide: 1080 })
controlnet.getState().setPrompt('keep controlnet prompt')
controlnet.getState().setSeed(123)
controlnet.getState().addRefImages([cnRef])
controlnet.getState().resetParams()
controlnet.getState().setSeed(-1)
check(isDeepStrictEqual(controlnet.getState().params, cnDefaults), 'controlnet params reset to defaults')
check(controlnet.getState().prompt === 'keep controlnet prompt', 'controlnet prompt kept')
check(controlnet.getState().seed === -1, 'controlnet seed reset separately')
check(isDeepStrictEqual(controlnet.getState().refImages, [cnRef]), 'controlnet refs kept')

const faceDefaults = face.getState().params
const faceSource = { filename: 'face.mp4', subfolder: '', url: '/face.mp4' }
const faceIdentity = { name: 'identity.png', previewUrl: '' }
face.getState().patchParams({ canvas: 768, denoise: 0.8, select: 'right_most', audioGuide: true })
face.getState().setSource(faceSource)
face.getState().setIdentityRef(faceIdentity)
face.getState().setFacePoint({ x: 0.4, y: 0.5, frame: 2 })
face.getState().resetParams()
check(isDeepStrictEqual(face.getState().params, faceDefaults), 'face params reset to defaults')
check(face.getState().source === faceSource && face.getState().identityRef === faceIdentity, 'face source/identity kept')
check(face.getState().facePoint?.x === 0.4, 'face point kept')

const tuDefaults = tile.getState().params
const tuSource = { filename: 'tile.mp4', subfolder: '', url: '/tile.mp4' }
tile.getState().patchParams({ targetResolution: 1440, steps: 5, denoise: 0.5 })
tile.getState().setSource(tuSource)
tile.getState().resetParams()
check(isDeepStrictEqual(tile.getState().params, tuDefaults), 'tile params reset to defaults')
check(tile.getState().source === tuSource, 'tile source kept')

const fpsDefaults = fps.getState().params
const fpsSource = { filename: 'fps.mp4', subfolder: '', url: '/fps.mp4' }
fps.getState().patchParams({ mode: 'film', multiplier: 4, rifeFastMode: true })
fps.getState().setSource(fpsSource)
fps.getState().resetParams()
check(isDeepStrictEqual(fps.getState().params, fpsDefaults), 'fps params reset to defaults')
check(fps.getState().source === fpsSource, 'fps source kept')

/* ── каждая панель настроек (ViewHeader) имеет кнопку сброса ── */
const panelViews = [
  'generate-view.tsx', 'photo-view.tsx', 'extend-view.tsx', 'refine-view.tsx',
  'photo-refine-view.tsx', 'face-refine-view.tsx', 'controlnet-view.tsx',
  'tile-upscale-view.tsx', 'fps-view.tsx', 'upscale-view.tsx',
]
for (const file of panelViews) {
  const src = fs.readFileSync(path.join(ROOT, 'src/components/h3', file), 'utf8')
  check(src.includes('ResetPanelButton'), `${file}: ResetPanelButton in header`)
  check(src.includes('Сбросить настройки панели'), `${file}: reset tooltip`)
  check(src.includes('Сбросить') || src.includes('reset'), `${file}: reset handler wired`)
}
for (const file of ['generate-view.tsx', 'photo-view.tsx']) {
  const src = fs.readFileSync(path.join(ROOT, 'src/components/h3', file), 'utf8')
  check(/reset(?:Video|Photo)PanelSettings\(\)/.test(src), `${file}: store reset is called`)
}
const kit = fs.readFileSync(path.join(ROOT, 'src/components/h3/kit/view.tsx'), 'utf8')
check(kit.includes("aria-label={label}") && kit.includes("title={label}"), 'reset button is accessible')
const metaDialog = fs.readFileSync(path.join(ROOT, 'src/components/h3/meta-dialog.tsx'), 'utf8')
check(metaDialog.includes('navigator.clipboard.writeText(prompt)'), 'meta dialog copies the prompt text')
check(metaDialog.includes('CopyIcon'), 'meta dialog has the copy prompt button')
check(metaDialog.includes('Скопировать промпт') && metaDialog.includes('aria-label'), 'copy button is labelled')

console.log(`${pass} passed, ${fail} failed`)
if (fail) process.exit(1)
