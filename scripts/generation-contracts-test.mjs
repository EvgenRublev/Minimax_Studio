#!/usr/bin/env node
/**
 * (правки 1380–1387) Регресс-тест контрактов цепочек генерации:
 * ControlNet-длина, папки результата, Face Refine 24 fps/сетка, seed,
 * фото-Refine без Audio Guide, цикл Refine и VRAM-план с RefMod; сырых
 * .latent-узлов (SaveAVLatent/LoadAVLatent) в графах больше нет.
 *
 * Компилирует настоящие TS-шаблоны через swc, графы не отправляет,
 * ComfyUI/GPU/веса не нужны.
 */
import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)
const ROOT = path.resolve(import.meta.dirname, '..')
const { transformSync } = require(path.join(ROOT, 'node_modules/next/dist/build/swc'))

const cache = new Map()
function loadTs(absFile) {
  absFile = path.resolve(absFile)
  if (cache.has(absFile)) return cache.get(absFile)
  const mod = { exports: {} }
  cache.set(absFile, mod)
  const out = transformSync(fs.readFileSync(absFile, 'utf-8'), {
    filename: absFile,
    jsc: { parser: { syntax: 'typescript', tsx: absFile.endsWith('.tsx') }, target: 'es2022' },
    module: { type: 'commonjs' },
    sourceMaps: 'inline',
  })
  const code = typeof out === 'string' ? out : out.code
  const req = (r) => {
    let target = r
    if (r.startsWith('@/')) target = path.join(ROOT, 'src', r.slice(2))
    else if (r.startsWith('./') || r.startsWith('../')) target = path.resolve(path.dirname(absFile), r)
    else return require(r)
    if (fs.existsSync(target) && fs.statSync(target).isDirectory()) target = path.join(target, 'index')
    for (const ext of ['.ts', '.tsx', '.js', '']) {
      const cand = target + ext
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return ext ? loadTs(cand).exports : require(cand)
    }
    throw new Error(`not found from ${absFile}: ${r}`)
  }
  req.resolve = (r) => r
  new Function('exports', 'require', 'module', '__filename', '__dirname', code)(
    mod.exports, req, mod, absFile, path.dirname(absFile),
  )
  return mod
}

const h3 = loadTs(path.join(ROOT, 'src/lib/comfy/minimax-h3-template.ts')).exports
const cnet = loadTs(path.join(ROOT, 'src/lib/comfy/controlnet-template.ts')).exports
const refine = loadTs(path.join(ROOT, 'src/lib/comfy/refine-template.ts')).exports
const face = loadTs(path.join(ROOT, 'src/lib/comfy/face-refine-template.ts')).exports
const tile = loadTs(path.join(ROOT, 'src/lib/comfy/tile-upscale-template.ts')).exports
const fpsTpl = loadTs(path.join(ROOT, 'src/lib/comfy/fps-template.ts')).exports
const seed = loadTs(path.join(ROOT, 'src/lib/comfy/seed.ts')).exports
const vramPlan = loadTs(path.join(ROOT, 'src/lib/comfy/h3-vram-plan.ts')).exports

let pass = 0
let fail = 0
const check = (cond, msg) => {
  if (cond) { pass++; console.log('PASS  ' + msg) } else { fail++; console.log('FAIL  ' + msg) }
}
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf-8')
const count = (src, needle) => src.split(needle).length - 1
const linksValid = (graph) => Object.values(graph).every((node) => Object.values(node.inputs ?? {}).every((v) =>
  !(Array.isArray(v) && v.length === 2 && typeof v[0] === 'string') || !!graph[v[0]]))

/* ── seed ── */
check(seed.resolveSeed(0) === 0, 'resolveSeed: 0 — валидный конкретный seed')
check(seed.resolveSeed(42) === 42, 'resolveSeed: положительный seed сохраняется')
const randomSeed = seed.resolveSeed(-1)
check(Number.isInteger(randomSeed) && randomSeed >= 0 && randomSeed <= 2 ** 31 - 1,
  'resolveSeed: -1 превращается в конкретное неотрицательное число')

/* ── ControlNet: сетка и длина H3 ── */
const cn120 = cnet.controlNetFrames(5, 120)
check(cn120 === 107, `controlNetFrames(5, 120) = 107 (получено ${cn120})`)
check(cn120 % 17 === 5, 'controlNetFrames: результат на сетке 17k+5')
check(cnet.controlNetFrames(5, 124) === 124, 'controlNetFrames: исходник 124 кадра не укорачивается')
check(cnet.controlNetFrames(5, 150) === 124, 'controlNetFrames: длинный источник клампится по длительности')
check(cnet.controlNetFrames(30, 40) === 39, 'controlNetFrames: короткий контроль не даёт 30-секундный граф')
const cnGraph = cnet.buildControlNetWorkflow({
  sourceVideo: 'c.mp4', sourceWidth: 512, sourceHeight: 512, sourceFrames: 120,
  controlType: 'direct', duration: 5, targetShortSide: 480,
})
const cnDuration = cnGraph['17']?.inputs?.value
check(typeof cnDuration === 'number' && Math.abs(cnDuration - cn120 / 24) < 1e-9,
  `ControlNet передаёт в H3 длину из controlNetFrames (${cnDuration})`)
check(h3.framesForDuration(cnDuration) === cn120,
  'H3 округляет длину ControlNet ровно в те же кадры')

/* ── Refine: seed 0, цикл, фото без Audio Guide ── */
const refineBase = {
  sourceVideo: 'v.mp4', sourceWidth: 480, sourceHeight: 854, sourceFrames: 241,
  targetShortSide: 'same', latentUpscalerBackend: '2d', outputSubfolder: '',
}
const rSeed0 = refine.buildRefineWorkflow({ ...refineBase, seed: 0 })
check(rSeed0['46:31'].inputs.noise_seed === 0, 'Refine: seed=0 попадает в RandomNoise')
const rLoop = refine.buildRefineWorkflow({ ...refineBase, loop: true })
check(linksValid(rLoop), 'Refine: цикл не оставляет висячих ссылок')
const hasLatentNode = (wf) => Object.values(wf).some((n) =>
  /SaveAVLatent|LoadAVLatent/.test(String(n?.class_type ?? '')))
check(!hasLatentNode(rSeed0) && !hasLatentNode(rLoop),
  'Refine: граф больше не строит Save/Load AV Latent (сырые .latent удалены)')
const rPhoto = refine.buildRefineWorkflow({
  ...refineBase, sourceVideo: 'p.png', photoMode: true, sourceImage: 'p.png', sourceFrames: 22,
})
check(!rPhoto.r_ag && !Object.values(rPhoto).some((n) => n.class_type === 'MiniMaxH3AddGuide'),
  'Refine фото: беззвучный Audio Guide не строится')
check(linksValid(rPhoto), 'Refine фото: ссылки графа валидны')

/* ── Face Refine ── */
const faceBase = {
  sourceVideo: 'v.mp4', sourceFrames: 121, width: 512, height: 512, frames: 121,
  select: 'largest_face', identityModel: 'insightface', pasteRegion: 'face_ellipse',
  undetectedFrames: 'fade_out', canvas: 512, outputSubfolder: '',
}
const faceNoSeed = face.buildFaceRefineWorkflow(faceBase)
const faceRandomSeed = faceNoSeed.fr_noise.inputs.noise_seed
check(Number.isInteger(faceRandomSeed) && faceRandomSeed >= 0,
  'Face Refine: шаблон без seed отдаёт валидный неотрицательный seed')
const faceSeed0 = face.buildFaceRefineWorkflow({ ...faceBase, seed: 0 })
check(faceSeed0.fr_noise.inputs.noise_seed === 0, 'Face Refine: seed=0 сохраняется')
check(faceSeed0.fr_src.inputs.force_rate === 24, 'Face Refine: VHS_LoadVideo читает источник в 24 fps')
check(faceNoSeed.fr_track.inputs.return_preview === false,
  'Face Refine: тяжёлый full-resolution preview не строится (return_preview=false)')
const faceNoLivePreview = face.buildFaceRefineWorkflow({ ...faceBase, seed: 0, previewEnabled: false })
check(!faceNoLivePreview.fr_preview,
  'Face Refine: live-preview ModelPreviewOverrideKJ отключается (access violation в tiny VAE)')
check(faceNoSeed.fr_stitch.inputs.in_place === true,
  'Face Refine: H3FaceStitch пишет в base_images без полного клона (in_place)')
const faceDefault = face.buildFaceRefineWorkflow({ ...faceBase, seed: 0 })
check(!faceDefault.fr_ls_res && !hasLatentNode(faceDefault),
  'Face Refine: граф больше не сохраняет .latent (ветка VAEEncode удалена)')

/* ── Tile seed и FPS без потолка 240 ── */
const tileBase = {
  sourceVideo: 'v.mp4', sourceWidth: 480, sourceHeight: 854, sourceFrames: 121,
  sourceAudioPath: 'v.mp4', targetResolution: 1080, tileSize: 1024, overlap: 128,
  upscaleModel: 'upscaler.safetensors', outputSubfolder: '',
}
const tileSeed0 = tile.buildTileUpscaleWorkflow({ ...tileBase, seed: 0 })
check(tileSeed0.tu_noise.inputs.noise_seed === 0, 'Tile Upscale: seed=0 сохраняется')
const fps120x4 = fpsTpl.buildFpsWorkflow({ sourceVideo: 'v.mp4', sourceFps: 120, mode: 'rife', multiplier: 4 })
check(fps120x4.fps_out.inputs.frame_rate === 480, 'FPS: 120 fps × 4 даёт 480 fps, а не 240')

/* ── VRAM-план: аварийная ветка учитывает токены ассетов ── */
const vramCommon = {
  width: 3840, height: 2160, seconds: 20, vramGb: 4, reserveGb: 0, headroomGb: 0,
  bounded: true, autoWindow: true, loraPatches: 0, fitsFull: false,
}
const planNoRefs = vramPlan.planH3Vram({ ...vramCommon, refTokens: 0 })
const planRefs = vramPlan.planH3Vram({ ...vramCommon, refTokens: 200000 })
check(planRefs.overBudget && planRefs.overBudget === planNoRefs.overBudget,
  'VRAM-план: искусственный тяжёлый случай остаётся overBudget')
check(planRefs.peakGb > planNoRefs.peakGb,
  'VRAM-план: в аварийной ветке токены RefMod увеличивают прогноз пика')
const planWindowsDefault = vramPlan.planH3Vram({ ...vramCommon, autoWindow: undefined })
check(planNoRefs.window !== null && planWindowsDefault.window === null,
  'VRAM-план: без явного autoWindow=true авто-временные окна выключены (правка 1438)')

// (правка 1444) Старая работа не разрешает окна в обход настроек машины.
const board = loadTs(path.join(ROOT, 'src/lib/board-regen.ts')).exports
for (const stored of [undefined, false, true]) {
  for (const current of [undefined, false, true]) {
    const mapped = board.mapSidecarToRegenParams({ prompt: 't', params: { auto_context_windows: stored } },
      { mods: [], presetResolutions: new Set(), autoContextWindows: current })
    check(mapped.ok && mapped.params.autoContextWindows === (current === true),
      `Доска: окна из настроек (${current}), прежний сайдкар (${stored}) не переопределяет выбор`)
  }
}

/* ── (правка 1419) Pass 1 без окон при окнах у Pass 2 ── */
const pass1Ctx = {
  prompt: 't', aspectRatio: '9:16 (Portrait Widescreen)', duration: 19, seed: 7,
  mode: 't2v', pipeline: 'full', targetDimensions: { width: 720, height: 1280 },
  finalResolution: 0.7, lowResMP: 0.5, refImages: [],
  contextWindow: { length: 192, overlap: 56 },
}
const gWinOnly = h3.buildMiniMaxH3Workflow(pass1Ctx)
for (const extra of [{ h3Splitting: 'off' }, { mode: 'flf', firstFrame: 'f.png' }, { loop: true }, { photoMode: true }]) {
  const graph = h3.buildMiniMaxH3Workflow({ ...pass1Ctx, ...extra })
  check(!graph['46:70'] && linksValid(graph), `Старое окно игнорируется: ${JSON.stringify(extra)}`)
}
const gPass1Free = h3.buildMiniMaxH3Workflow({ ...pass1Ctx, pass1NoWindow: true })
const gPass1FreeNoPrev = h3.buildMiniMaxH3Workflow({ ...pass1Ctx, pass1NoWindow: true, previewEnabled: false })
const gPass1FreeRefiner = h3.buildMiniMaxH3Workflow({ ...pass1Ctx, pass1NoWindow: true, refinerLoraStrength: 1 })
const gDraftNoWindowFlag = h3.buildMiniMaxH3Workflow({ ...pass1Ctx, pass1NoWindow: true, pipeline: 'draft' })
check(gWinOnly['12']?.inputs?.model?.[0] === '46:70' && gWinOnly['46:29']?.inputs?.model?.[0] === '12',
  'Pass 1 (без флага): превью/гайдер идут через окна 46:70, как раньше')
check(gPass1Free['12']?.inputs?.model?.[0] === '46:37' && gPass1Free['46:29']?.inputs?.model?.[0] === '12',
  'Pass 1 без окон: превью и гайдер идут мимо 46:70')
check(gPass1FreeNoPrev['46:29']?.inputs?.model?.[0] === '46:37',
  'Pass 1 без окон (превью выкл.): гайдер напрямую мимо 46:70')
check(gPass1Free['13']?.inputs?.model?.[0] === '46:70'
  && gPass1FreeNoPrev['46:32']?.inputs?.model?.[0] === '46:70',
  'Pass 2 остаётся на цепочке с окнами 46:70')
check(gPass1FreeRefiner['46:39r']?.inputs?.model?.[0] === '46:70'
  && gPass1FreeRefiner['13']?.inputs?.model?.[0] === '46:39r',
  'Refiner-LoRA Pass 2 по-прежнему поверх окон 46:70')
check(gPass1Free['46:70'] && gPass1Free['46:44'] === undefined && linksValid(gPass1Free),
  'Pass 1 без окон: граф без висячих ссылок, лишних узлов нет')
check(gDraftNoWindowFlag['12']?.inputs?.model?.[0] === '46:70'
  && gDraftNoWindowFlag['46:39r'] === undefined && linksValid(gDraftNoWindowFlag),
  'Draft: ветка не разделяется, окна 46:70 остаются у единственного прохода')
check(vramPlan.h3FitsBudget(5.49, 7.91) && !vramPlan.h3FitsBudget(9.24, 7.91),
  'h3FitsBudget: Pass 1 720p (5.49 ГБ) влезает в 7.91 ГБ, полный проход (9.24) — нет')
const p1Budget = vramPlan.h3ActivationsBudgetGb({ vramGb: 11.91, reserveGb: 2, headroomGb: 1, loraPatches: 0 })
const p1Peak = vramPlan.estimateH3Peak(h3.h3TransientGB(544, 960, h3.framesForDuration(19)).seq, true, 3072, 8)
check(Math.abs(p1Budget - 7.91) < 0.01 && Math.abs(p1Peak.peakGb - 5.49) < 0.02
  && vramPlan.h3FitsBudget(p1Peak.peakGb, p1Budget),
  `Pass 1 720p 9:16 19 с (544×960): прогноз ${p1Peak.peakGb.toFixed(2)} ГБ из ${p1Budget.toFixed(2)} ГБ — влезает без окон`)
const gUserProbe = h3.buildMiniMaxH3Workflow({
  ...pass1Ctx, pass1NoWindow: true, vramTotalGb: 11.91, boundedAttention: true, vramFitsFull: false,
})
check(gUserProbe['46:45']?.inputs?.token_chunk === 3072 && gUserProbe['46:40']?.inputs?.chunks === 8
  && gUserProbe['46:43']?.inputs?.head_chunks === 8,
  'Pass 1 без окон 720p 19 с: чанки общей цепочки 3072/8/8 — совпадают с прогнозом')
/* ── Контракты маршрутов/UI (статические) ── */
const fpsRoute = read('src/app/api/comfy/fps/route.ts')
const tileRoute = read('src/app/api/comfy/tile-upscale/route.ts')
const refineRoute = read('src/app/api/comfy/refine/route.ts')
const faceRoute = read('src/app/api/comfy/face-refine/route.ts')
const generateRoute = read('src/app/api/comfy/generate/route.ts')
const controlnetRoute = read('src/app/api/comfy/controlnet/route.ts')
const generationPlan = read('src/lib/comfy/h3-generation-plan.ts')
check(generateRoute.includes('pass1NoWindow = vramPlan.pass1NoWindow') && generationPlan.includes('estimateH3Peak(')
  && generationPlan.includes('generationCanvases(p)') && generateRoute.includes('body.generationChunks = vramPlan.chunks'),
  'generate/route: считает прогноз Pass 1 по низкой канве и ставит pass1NoWindow')
check(!fpsRoute.includes("outputSubfolder: ''") && count(fpsRoute, 'outputSubfolder: outSub') >= 2,
  'FPS: обе ветки источника передают выбранную папку')
check(!tileRoute.includes("outputSubfolder: ''") && count(tileRoute, 'outputSubfolder: outSub') >= 2,
  'Tile Upscale: обе ветки источника передают выбранную папку')
check(!refineRoute.includes("outputSubfolder: ''") && count(refineRoute, 'outputSubfolder: outSub') >= 5,
  'Refine: все ветки (целиком/фото/частями) передают выбранную папку')
check(read('src/components/h3/photo-refine-view.tsx').includes('refModHint: useRefModSelection.getState().hint'),
  'Фото-Refine передаёт тумблер описаний ассетов')
check(faceRoute.includes('fps=24,tpad') && faceRoute.includes("'-c:a', 'aac'")
  && faceRoute.includes("'-map', '0:a:0?'") && !faceRoute.includes("'-an'"),
  'Face Refine: подготовка входа 24 fps/сетка сохраняет звук')
check(generateRoute.includes('resolveSeed(body.seed)') && controlnetRoute.includes('resolveSeed(body.seed)')
  && refineRoute.includes('resolveSeed(body.seed)') && tileRoute.includes('resolveSeed(body.seed)')
  && faceRoute.includes('resolveSeed(body.seed)'),
  'Маршруты нормализуют seed до сборки графа')
check(!read('src/components/h3/fps-view.tsx').includes('24 →'),
  'FPS: подпись больше не утверждает, что источник всегда 24 fps')

console.log(`\n[generation-contracts] PASS=${pass} FAIL=${fail}`)
if (fail > 0) process.exit(1)
