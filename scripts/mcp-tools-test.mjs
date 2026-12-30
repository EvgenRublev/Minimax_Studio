#!/usr/bin/env node
/**
 * (правка 1420) Контрактный тест MCP-параметров генерации и Refine.
 *
 * Прогоняет настоящие zod-схемы и маппинг из src/lib/mcp/generation-params.ts
 * через swc. Сеть/ComfyUI/GPU не нужны: проверяем, что ползунки и галочки
 * доезжают до полей /api/comfy/generate и /api/comfy/refine.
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
    jsc: { parser: { syntax: 'typescript', tsx: false }, target: 'es2022' },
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

const params = loadTs(path.join(ROOT, 'src/lib/mcp/generation-params.ts')).exports
const toolNames = loadTs(path.join(ROOT, 'src/lib/mcp/tool-names.ts')).exports
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf-8')

let pass = 0
let fail = 0
const check = (cond, msg) => {
  if (cond) { pass++; console.log('PASS  ' + msg) } else { fail++; console.log('FAIL  ' + msg) }
}

/* ── Новый инструмент и имена ── */
check(toolNames.STUDIO_MCP_TOOL_NAMES.includes('studio_refine'), 'имя studio_refine добавлено в общий список MCP-инструментов')
const toolsSrc = read('src/lib/mcp/tools.ts')
check(toolsSrc.includes("'studio_refine'") && toolsSrc.includes('inputSchema: refineSchema'),
  'tools.ts регистрирует studio_refine со схемой refineSchema')
check(toolsSrc.includes("'studio_extend_video'") && toolsSrc.includes('inputSchema: extendSchema'),
  'tools.ts регистрирует studio_extend_video со схемой extendSchema')
check(/kind:\s*z\.enum\(\['all', 'video', 'image', 'extend', 'refine'\]\)/.test(toolsSrc),
  'studio_get_options принимает kind="extend" и kind="refine"')
check(toolsSrc.includes('...generationTunablesShape') && toolsSrc.includes('applyGenerationTunables(body, input)'),
  'generateVideo и generateImage используют полную схему и маппинг настроек')
check(read('src/app/api/comfy/generate/route.ts').includes('isPhotoQuality(body.photoQuality)')
  && read('src/app/api/comfy/refine/route.ts').includes('body.photoRefineQuality'),
  'маршруты принимают per-call качество изображения/Refine фото из MCP')
const mcpRouteSrc = read('src/app/api/mcp/route.ts')
const mcpDocsSrc = read('docs/mcp.md')
check(mcpRouteSrc.includes('если пользователь явно не попросил изменить конкретную настройку — не передавай её'),
  'server instructions: не передавать настройку без явного запроса пользователя')
check(toolsSrc.split('По умолчанию не передавай необязательные параметры: используй значения по умолчанию студии').length - 1 === 4,
  'описания studio_generate_video, studio_generate_image, studio_extend_video и studio_refine требуют дефолты без явного запроса')
check(mcpDocsSrc.includes('## Настройки по умолчанию — только по явному запросу')
  && mcpDocsSrc.includes('Если пользователь явно не попросил изменить конкретную настройку — не передавайте её.'),
  'docs/mcp.md: раздел о настройках по умолчанию по явному запросу')

/* ── Справочники ── */
for (const apply of [params.applyGenerationTunables, params.applyExtendTunables]) {
  const body = {}
  apply(body, {})
  check(!('acceptVramRisk' in body), `${apply.name}: нет согласия по умолчанию`)
  apply(body, { accept_vram_risk: true })
  check(body.acceptVramRisk === true && !body.autoContextWindows, `${apply.name}: разовый риск не разрешает окна`)
}
check(params.MCP_ASPECTS.join(',') === '16:9,9:16,1:1,4:3,3:4,21:9', 'MCP_ASPECTS: шесть форматов кадра')
check(params.MCP_RESOLUTIONS.join(',') === '480p,720p,1080p,1440p,2160p', 'MCP_RESOLUTIONS: пять тиров')
check(params.MCP_SIGMA_VARIANTS.join(',') === '3step,4step,5step,6step,7step', 'sigma_variant: все 5 профилей Pass 2')
check(params.MCP_TUNING_OPTIONS.samplers.includes('euler') && params.MCP_TUNING_OPTIONS.samplers.includes('res_multistep'),
  'tuning.samplers содержит допустимые KSampler-ы')
check(params.MCP_TUNING_OPTIONS.pass1_schedulers.includes('simple') && params.MCP_TUNING_OPTIONS.pass1_schedulers.includes('karras'),
  'tuning.pass1_schedulers содержит допустимые планировщики')
check(params.MCP_TUNING_OPTIONS.photo_quality.generation.presets.join(',') === '1-1,5-5,9-9,22-9,22-22',
  'photo_quality (генерация): пять пресетов')
check(params.MCP_TUNING_OPTIONS.photo_quality.refine.presets.join(',') === '1,5,9,13,22',
  'photo_quality (Refine фото): пять пресетов')
check(params.MCP_GENERATION_DEFAULTS.image.sigma_variant === '5step'
  && params.MCP_GENERATION_DEFAULTS.video.sigma_variant === '3step'
  && params.MCP_GENERATION_DEFAULTS.refine.steps === 3,
  'дефолты вкладок сохранены: видео 3step, изображения 5step, Refine 3 шага')
check(params.MCP_GENERATION_DEFAULTS.video.auto_context_windows === false,
  'MCP: авто-временные окна по умолчанию выключены (правка 1438)')
check(params.MCP_GENERATION_DEFAULTS.image.photo_quality === '22-22',
  'MCP: качество генерации изображений по умолчанию — Максимальный 22→22 (правка 1441)')

/* ── Полный набор полей-настроек генерации ── */
const generationFields = [
  'free_resolution_mp', 'low_res_mp', 'first_sampler_steps', 'draft_steps', 'sigma_variant',
  'pass1_sampler', 'pass1_scheduler', 'pass2_sampler', 'refiner_detail', 'reference_detail',
  'ref_mod_hint', 'output_subfolder', 'low_vram_attention', 'low_vram_head_chunks',
  'chunk_feed_forward', 'chunk_ff_chunks', 'chunk_ff_threshold', 'bounded_attention',
  'bounded_token_chunk', 'h3_splitting', 'auto_context_windows', 'sparse_attention', 'sparse_tau',
  'sparse_start_percent', 'sparse_end_percent', 'sparse_min_tokens', 'sparse_extra_tokens',
  'veda_attention', 'veda_generated_sparsity', 'veda_reference_sparsity',
  'veda_full_attention_layers', 'veda_full_attention_steps', 'veda_verbose',
  'latent_upscaler', 'latent_upscaler_backend', 'latent_upscaler_sharpness',
]
const missingGen = generationFields.filter((k) => !(k in params.generationTunablesShape))
check(missingGen.length === 0, `все ${generationFields.length} настроек генерации есть в схеме${missingGen.length ? ': нет ' + missingGen.join(', ') : ''}`)
check(generationFields.every((k) => params.refineTunablesShape[k] !== undefined || ['auto_context_windows', 'free_resolution_mp', 'low_res_mp', 'first_sampler_steps', 'draft_steps', 'sigma_variant', 'pass1_sampler', 'pass1_scheduler', 'pass2_sampler', 'refiner_detail'].includes(k)),
  'общие настройки внимания/памяти/апскейлера присутствуют и в схеме Refine')

/* ── Маппинг snake_case → camelCase API ── */
const fullTunables = {
  free_resolution_mp: 1.25, low_res_mp: 0.5, first_sampler_steps: 8, draft_steps: 5,
  sigma_variant: '5step', pass1_sampler: 'heun', pass1_scheduler: 'karras', pass2_sampler: 'lcm',
  refiner_detail: 0.75, reference_detail: 'max', ref_mod_hint: false, output_subfolder: 'proj/a',
  low_vram_attention: false, low_vram_head_chunks: 8, chunk_feed_forward: false, chunk_ff_chunks: 4,
  chunk_ff_threshold: 2048, bounded_attention: 'on', bounded_token_chunk: 4096, h3_splitting: 'off',
  auto_context_windows: false, sparse_attention: true, sparse_tau: 2.2, sparse_start_percent: 30,
  sparse_end_percent: 80, sparse_min_tokens: 4096, sparse_extra_tokens: 512, veda_attention: true,
  veda_generated_sparsity: 75, veda_reference_sparsity: 50, veda_full_attention_layers: '0,47-49',
  veda_full_attention_steps: '0,1', veda_verbose: true, latent_upscaler: false,
  latent_upscaler_backend: '3d', latent_upscaler_sharpness: 4,
}
const body = {}
params.applyGenerationTunables(body, fullTunables)
const expectBody = {
  finalResolution: 1.25, lowResMP: 0.5, firstSamplerSteps: 8, draftSteps: 5, sigmaVariant: '5step',
  pass1Sampler: 'heun', pass1Scheduler: 'karras', pass2Sampler: 'lcm', refinerDetail: 0.75,
  refImageSize: 'max', refModHint: false, outputSubfolder: 'proj/a', lowVramAttention: false,
  lowVramHeadChunks: 8, chunkFeedForward: false, chunkFFChunks: 4, chunkFFThreshold: 2048,
  boundedAttentionMode: 'on', boundedTokenChunk: 4096, h3Splitting: 'off', autoContextWindows: false,
  sparseAttention: true, sparseTau: 2.2, sparseStartPercent: 0.3, sparseEndPercent: 0.8,
  sparseMinTokens: 4096, sparseExtraTokens: 512, vedaAttention: true, vedaGeneratedSparsity: '75%',
  vedaReferenceSparsity: '50%', vedaFullAttentionLayers: '0,47-49', vedaFullAttentionSteps: '0,1',
  vedaVerbose: true, latentUpscaler3D: false, latentUpscalerBackend: '3d', latentUpscalerSharpness: 4,
}
const wrong = Object.entries(expectBody).filter(([k, v]) => body[k] !== v)
check(wrong.length === 0, `applyGenerationTunables: все ${Object.keys(expectBody).length} полей доезжают до API${wrong.length ? ': ' + JSON.stringify(wrong) : ''}`)
check(Object.keys(body).length === Object.keys(expectBody).length, 'applyGenerationTunables не добавляет лишних полей')
const emptyBody = {}
params.applyGenerationTunables(emptyBody, {})
check(Object.keys(emptyBody).length === 0, 'незаданные настройки не попадают в тело (дефолты остаются за маршрутом)')

/* ── Референсы: строка или объект с галочками ── */
check(params.referenceInputSchema.safeParse('clip.mp4').success, 'references: строка по-прежнему валидна')
const refObj = params.referenceInputSchema.parse({
  source: 'clip.mp4', include_audio: false, compress: true, trim_start: 1.5, trim_end: 8,
})
const ro = params.readReferenceInput(refObj)
check(ro.source === 'clip.mp4' && ro.includeAudio === false && ro.compress === true && ro.trimStart === 1.5 && ro.trimEnd === 8,
  'references-объект: source/include_audio/compress/trim_start/trim_end разобраны')
check(params.readReferenceInput('pic.png').source === 'pic.png', 'readReferenceInput: простая строка')

/* ── Refine-схема ── */
const rDefault = params.refineSchema.parse({ source: 'clip.mp4' })
const chunksCtx = { photo: false, sourceFilename: 'clip.mp4', sourceSubfolder: '' }
check(params.buildRefineBody({ ...rDefault, mode: 'chunks' }, chunksCtx).sigmaStart === 0.7,
  'Refine частями: тот же старт σ, что в интерфейсе')
check(params.buildRefineBody({ ...rDefault, steps: 5 }, chunksCtx).sigmaStart === 0.9035,
  'Refine целиком: сила Pass 2 сохранена при смене числа шагов')
check(params.buildRefineBody({ ...rDefault, mode: 'chunks', tessera: true, sigma_start: 0.55 }, chunksCtx).sigmaStart === 0.55,
  'Refine по тайлам: явный старт σ сохранён')
check(rDefault.target === 'same' && rDefault.steps === 3 && rDefault.mode === 'whole' && rDefault.chunk_seconds === 5,
  'studio_refine defaults: same, 3 шага, whole, 5 с')
const rChunks = params.refineSchema.parse({
  source: 'clip.mp4', mode: 'chunks', chunk_seconds: 3, target: 'free', target_mp: 3.5,
  steps: 5, sigma_start: 0.7, refiner_detail: 1.2, seed: 0, prompt: '  keep  ',
  tessera: true, tessera_params: { seamOverlap: 64, motionAdapt: true, temporalTile: '124' },
  references: ['ref.png'], assets: [{ id: 'hero', strength: 0.5 }], ref_mod_hint: false,
  output_subfolder: 'out', sparse_attention: true, sparse_start_percent: 40, bounded_attention: 'off',
  latent_upscaler_backend: '3d', reference_detail: 'max',
})
const rb = params.buildRefineBody(rChunks, {
  photo: false, sourceFilename: 'clip.mp4', sourceSubfolder: 'sub', refImages: ['ref.png'],
  refMods: [{ id: 'hero', strength: 0.5 }],
})
const rbOk = rb.sourceFilename === 'clip.mp4' && rb.sourceSubfolder === 'sub' && rb.windowed === true
  && rb.tessera === true && rb.tesseraParams?.seamOverlap === 64 && rb.tesseraParams?.motionAdapt === true
  && rb.tesseraParams?.temporalTile === '124' && rb.target === 'free' && rb.targetMp === 3.5
  && rb.steps === 5 && rb.sigmaStart === 0.7 && rb.refinerDetail === 1.2 && rb.seed === 0
  && rb.prompt === 'keep' && rb.chunkSeconds === 3 && rb.refImageSize === 'max'
  && rb.refMods?.length === 1 && rb.refMods[0].strength === 0.5 && rb.refModHint === false
  && rb.refImages?.length === 1 && rb.outputSubfolder === 'out' && rb.sparseAttention === true
  && rb.sparseStartPercent === 0.4 && rb.boundedAttentionMode === 'off' && rb.latentUpscalerBackend === '3d'
check(rbOk, 'buildRefineBody: видео-«Частями» с Tessera — все поля доезжают до /api/comfy/refine')
check(!('photoMode' in rb) && !('photoQuality' in rb), 'buildRefineBody: видео-Refine не шлёт фото-поля')
const rbWhole = params.buildRefineBody(params.refineSchema.parse({ source: 'clip.mp4' }), {
  photo: false, sourceFilename: 'clip.mp4', sourceSubfolder: '',
})
check(rbWhole.windowed === false && !('tessera' in rbWhole) && rbWhole.seed === -1 && rbWhole.target === 'same',
  'buildRefineBody: «Целиком» — windowed=false, без Tessera, seed=-1')

const rPhoto = params.refineSchema.parse({
  source: 'pic.png', target: 'x2', steps: 4, sigma_start: 0.6, photo_quality: '9', references: ['r.png'],
})
const rpb = params.buildRefineBody(rPhoto, { photo: true, sourceFilename: 'pic.png', sourceSubfolder: '', inputSource: 'up_pic.png' })
check(rpb.photoMode === true && rpb.target === 'x2' && rpb.photoRefineQuality === '9'
  && rpb.inputSource === 'up_pic.png' && !('windowed' in rpb) && !('tessera' in rpb),
  'buildRefineBody: Refine фото — photoMode, photoRefineQuality, inputSource; без окон/Tessera')
const rPhotoFree = params.refineSchema.parse({ source: 'pic.png', target: 'free' })
check(params.buildRefineBody(rPhotoFree, { photo: true, sourceFilename: 'pic.png', sourceSubfolder: '' }).targetMp === 2.0,
  'Refine фото: target="free" по умолчанию даёт target_mp 2.0')
const throws = (fn) => { try { fn(); return false } catch { return true } }
check(throws(() => params.buildRefineBody({ ...rDefault, mode: 'chunks' }, { photo: true, sourceFilename: 'pic.png', sourceSubfolder: '' })),
  'Refine фото: mode="chunks" отклонён с понятной ошибкой')
check(throws(() => params.buildRefineBody({ ...rDefault, tessera: true }, { photo: false, sourceFilename: 'clip.mp4', sourceSubfolder: '' })),
  'Refine видео: tessera без mode="chunks" отклонён')
const videoWithPhotoQuality = params.refineSchema.parse({ source: 'clip.mp4', photo_quality: '1' })
check(throws(() => params.buildRefineBody(videoWithPhotoQuality, { photo: false, sourceFilename: 'clip.mp4', sourceSubfolder: '' })),
  'buildRefineBody: photo_quality для видео отклонён')

/* ── Продление видео (studio_extend_video) ── */
const extendPrompt = loadTs(path.join(ROOT, 'src/lib/comfy/extend-prompt.ts')).exports
const lockedPrompt = extendPrompt.lockExtendPrompt('the cat walks forward', true)
check(lockedPrompt.startsWith('<Video 1> the cat walks forward') && lockedPrompt.includes(extendPrompt.EXTEND_CAMERA_LOCK),
  'продление: промпт клипа получает <Video 1> и директиву удержания камеры, как в UI')
check(extendPrompt.lockExtendPrompt('<Video 1> same scene continues', true) === '<Video 1> same scene continues',
  'продление: уже оформленный промпт (есть <Video 1> и same scene) не дублирует директиву')
check(extendPrompt.lockExtendPrompt('  cat  ', false) === 'cat', 'lockExtendPrompt без исходника не трогает промпт')
check(toolNames.STUDIO_MCP_TOOL_NAMES.includes('studio_extend_video'), 'studio_extend_video добавлен в общий список имён MCP')

const extendInput = params.extendSchema.parse({
  source: 'clip.mp4',
  clips: [
    { prompt: 'the cat walks forward' },
    { prompt: 'then it jumps', duration: 12, seed: 7 },
  ],
  references: ['ref1.png'],
  seed: 99,
  output_subfolder: 'ext/out', reference_detail: 'max', low_res_mp: 1.1,
  first_sampler_steps: 7, pass1_sampler: 'heun', pass1_scheduler: 'karras',
  pass2_sampler: 'lcm', sigma_variant: '4step', bounded_attention: 'on',
  sparse_attention: true, sparse_start_percent: 30, h3_splitting: 'off',
  latent_upscaler_backend: '3d', extend_clip_steps: undefined,
})
check(extendInput.clips.length === 2 && extendInput.clips[0].duration === 5
  && extendInput.clips[1].duration === 12 && extendInput.clips[1].seed === 7
  && extendInput.clips[0].seed === undefined,
  'extendSchema: клипы с дефолтной длительностью 5 с; длительность/сид сохраняются')
check(!params.extendSchema.safeParse({ source: 'clip.mp4', clips: [{ prompt: 'x', duration: 2 }] }).success
  && !params.extendSchema.safeParse({ source: 'clip.mp4', clips: [{ prompt: 'x', duration: 151 }] }).success
  && !params.extendSchema.safeParse({ source: 'clip.mp4', clips: [] }).success,
  'extendSchema: длительность клипа 3–150 с, клипов от 1')

const eb = params.buildExtendBody(extendInput, {
  sourceVideo: 'imported-from-gallery.mp4', sourceName: 'clip.mp4', sourceSubfolder: 'proj',
  refImages: ['ref1.png', 'inherited.png'], autoClipSteps: 9,
})
const ebChecks = [
  eb.mode === 'extend',
  eb.extendSourceVideo === 'imported-from-gallery.mp4',
  eb.extendSourceName === 'clip.mp4',
  eb.extendSourceSubfolder === 'proj',
  eb.extendTwoPass === false,
  eb.extendClipSteps === 9,
  eb.seed === 99,
  eb.duration === 12,
  eb.prompt === 'the cat walks forward',
  eb.extendClips?.length === 2,
  String(eb.extendClips?.[0]?.prompt || '').startsWith('<Video 1> the cat walks forward') && String(eb.extendClips?.[0]?.prompt || '').includes(extendPrompt.EXTEND_CAMERA_LOCK),
  eb.extendClips?.[0]?.seed === -1,
  eb.extendClips?.[1]?.seed === 7,
  eb.extendClips?.[1]?.duration === 12,
  eb.extendRefs?.join(',') === 'ref1.png,inherited.png',
  eb.firstSamplerSteps === 7,
  eb.pass1Sampler === 'heun',
  eb.pass1Scheduler === 'karras',
  eb.pass2Sampler === 'lcm',
  eb.sigmaVariant === '4step',
  eb.lowResMP === 1.1,
  eb.refImageSize === 'max',
  eb.outputSubfolder === 'ext/out',
  eb.boundedAttentionMode === 'on',
  eb.sparseAttention === true,
  eb.sparseStartPercent === 0.3,
  eb.h3Splitting === 'off',
  eb.latentUpscalerBackend === '3d',
]
check(ebChecks.every(Boolean), `buildExtendBody: ${ebChecks.filter(Boolean).length}/${ebChecks.length} полей продления доезжают до /api/comfy/generate`)
const ebExplicit = params.buildExtendBody({ ...extendInput, extend_clip_steps: 11 }, {
  sourceVideo: 'x.mp4', sourceSubfolder: '', autoClipSteps: 9,
})
check(ebExplicit.extendClipSteps === 11 && ebExplicit.extendSourceSubfolder === '', 'buildExtendBody: явные extend_clip_steps важнее авто; пустая подпапка галереи передаётся как ""')
const ebDisk = params.buildExtendBody(params.extendSchema.parse({ source: 'clip.mp4', clips: [{ prompt: 'go' }] }), {
  sourceVideo: 'uploaded.mp4',
})
check(!('extendSourceName' in ebDisk) && !('extendSourceSubfolder' in ebDisk) && !('extendRefs' in ebDisk)
  && !('extendClipSteps' in ebDisk),
  'buildExtendBody: файл с диска без метаданных — без sourceName/Subfolder, рефов и авто-шагов')
check(params.extendClipStepsFromMeta({ params: { pass1_steps: 9 } }) === 9
  && params.extendClipStepsFromMeta({ params: { draft_steps: 2 } }) === 4
  && params.extendClipStepsFromMeta({}) === null,
  'extendClipStepsFromMeta: pass1/draft из метаданных, пол 4, иначе null')
const metaRefs = params.inheritedExtendRefsFromMeta({
  references: [{ type: 'image', path: 'a.png' }, { type: 'video', path: 'v.mp4' }, { type: 'image', path: 'b.png' }],
  generation_mode: 'flf', first_frame: 'f.png',
})
check(metaRefs.join(',') === 'f.png,a.png,b.png', 'inheritedExtendRefsFromMeta: только картинки + первый кадр flf, без дублей')

/* ── (правка 1422) Действия агента видны в интерфейсе ── */
check(params.describeMcpExplicitSettings({ a: 1, b: 'x', c: undefined, d: true }, ['b']) === 'a=1; d=да',
  'describeMcpExplicitSettings: сводка только переданных настроек, bool → да/нет')
const queueIndicatorSrc = read('src/components/queue-indicator.tsx')
check(queueIndicatorSrc.includes('pushNotification') && queueIndicatorSrc.includes('notifyMcpJob')
  && queueIndicatorSrc.includes('notifyMcpEvent') && queueIndicatorSrc.includes('event_ack')
  && queueIndicatorSrc.includes('mcpTabAction') && queueIndicatorSrc.includes('item.mcpSettings'),
  'queue-indicator: уведомления агенту, переход на вкладку, event_ack и сводка настроек в очереди')
check(read('src/lib/gen-queue-store.ts').includes('mcpSettings') && read('src/lib/gen-queue-store.ts').includes('mcpTool')
  && read('src/components/h3/notification-center.tsx').includes('whitespace-pre-line')
  && read('src/app/api/mcp/jobs/route.ts').includes('listMcpActivityEvents'),
  'UI получает сводку настроек и события; описания уведомлений многострочные')

/* ── (правка 1430) Монтаж, доска, кинотека, обучение ── */
const newToolNames = [
  'studio_get_montage',
  'studio_add_montage_shot',
  'studio_update_montage_shot',
  'studio_add_montage_layer',
  'studio_update_montage_layer',
  'studio_add_montage_audio',
  'studio_update_montage_audio',
  'studio_split_montage_clip',
  'studio_move_montage_clip',
  'studio_duplicate_montage_clip',
  'studio_preview_montage',
  'studio_remove_montage_clip',
  'studio_set_montage_sequence',
  'studio_render_montage',
  'studio_get_board',
  'studio_add_board_item',
  'studio_update_board_item',
  'studio_remove_board_items',
  'studio_duplicate_board_items',
  'studio_move_board_items',
  'studio_order_board_items',
  'studio_select_board_items',
  'studio_set_board_view',
  'studio_set_board_settings',
  'studio_clear_board',
  'studio_list_films',
  'studio_get_film',
  'studio_get_learn',
  'studio_read_learn',
]
check(
  newToolNames.every((n) => toolNames.STUDIO_MCP_TOOL_NAMES.includes(n)),
  `все ${newToolNames.length} новых инструментов в общем списке имён MCP`,
)
check(toolNames.STUDIO_MCP_TOOL_NAMES.length === 12 + newToolNames.length + 7,
  `список имён MCP ровно ${12 + newToolNames.length + 7} инструментов`)
const montageSrc = read('src/lib/mcp/montage-tools.ts')
const boardSrc = read('src/lib/mcp/board-tools.ts')
const filmLearnSrc = read('src/lib/mcp/film-learn-tools.ts')
check(
  newToolNames.slice(0, 14).every((n) => montageSrc.includes(`'${n}'`)),
  'montage-tools.ts регистрирует все 14 инструментов монтажа',
)
check(
  newToolNames.slice(14, 25).every((n) => boardSrc.includes(`'${n}'`)),
  'board-tools.ts регистрирует все 11 инструментов доски',
)
check(
  newToolNames.slice(25).every((n) => filmLearnSrc.includes(`'${n}'`)),
  'film-learn-tools.ts регистрирует кинотеку и обучение',
)
check(mcpRouteSrc.includes('registerMontageTools(server)') && mcpRouteSrc.includes('registerBoardTools(server)')
  && mcpRouteSrc.includes('registerFilmLearnTools(server)'),
  'MCP-маршрут подключает три новых модуля инструментов')
check(mcpRouteSrc.includes('studio_get_montage') && mcpRouteSrc.includes('studio_get_board')
  && mcpRouteSrc.includes('studio_read_learn'),
  'server instructions рассказывают про монтаж, доску и обучение')
check(mcpDocsSrc.includes('## Монтаж') && mcpDocsSrc.includes('## Доска') && mcpDocsSrc.includes('## Кинотека и обучение'),
  'docs/mcp.md: разделы монтажа, доски и кинотеки/обучения')
check(
  newToolNames.every((n) => mcpDocsSrc.includes(`\`${n}\``)),
  'docs/mcp.md: таблица содержит все новые инструменты',
)
// Фраза про дефолты осталась ровно в 4 описаниях генерации — новые описания её не дублируют.
const allDescriptions = [toolsSrc, montageSrc, boardSrc, filmLearnSrc].join('\n')
check(
  allDescriptions.split('По умолчанию не передавай необязательные параметры: используй значения по умолчанию студии').length - 1 === 4,
  'фраза про дефолты студии встречается ровно 4 раза (только в генерационных описаниях)',
)

/* ── Модели монтажа и доски: нормализация и чистые операции ── */
const montageModel = loadTs(path.join(ROOT, 'src/lib/montage-model.ts')).exports
const doc = montageModel.normalizeMontageDoc({
  shots: [{ key: 'shot-1', filename: 'a.mp4', subfolder: 'proj', duration: 6, trimStart: '1', trimEnd: '4' }],
  layers: [{ key: 'lay-1', filename: 'b.mp4', at: 2, track: 3, duration: 5 }],
  audios: [{ key: 'aud-1', file: 'm.mp3', url: '/api/montage/audio?f=m.mp3', duration: 7, vol: 120 }],
})
check(
  doc.shots.length === 1 && doc.layers.length === 1 && doc.audios.length === 1
    && doc.shots[0].trimStart === '1' && doc.audios[0].vol === 120 && doc.layerTracks >= 3,
  'normalizeMontageDoc: клипы и поля проходят нормализацию',
)
check(
  Math.abs(montageModel.shotTimelineLen(doc.shots[0]) - 3) < 0.01,
  'shotTimelineLen: (4−1)/1× = 3 секунды на шкале',
)
check(montageModel.buildMontageRenderBody(doc).inputs[0].trimStart === 1
  && montageModel.buildMontageRenderBody(doc).layers[0].track === 2,
  'buildMontageRenderBody: подрезка шота и дорожка слоя (track−1) доезжают до /api/montage/render')

const boardDoc = loadTs(path.join(ROOT, 'src/lib/board-doc.ts')).exports
const boardOps = loadTs(path.join(ROOT, 'src/lib/board-ops.ts')).exports
const emptyBoard = boardDoc.normalizeBoardDoc(null)
const added = boardOps.addBoardItem(emptyBoard, { type: 'note', x: 10, y: 20, width: 384, height: 253, text: 'идея', tone: 'a' })
check(added.id && added.doc.items[added.id]?.type === 'note' && added.doc.selected.includes(added.id),
  'addBoardItem: заметка добавляется и выделяется')
const moved = boardOps.moveBoardItems(added.doc, [added.id], 30, -10)
check(moved.items[added.id].x === 40 && moved.items[added.id].y === 10, 'moveBoardItems: сдвиг по dx/dy')
const dup = boardOps.duplicateBoardItems(moved, [added.id], 24, 24)
check(dup.created.length === 1 && dup.doc.items[dup.created[0]].x === 64, 'duplicateBoardItems: копия со сдвигом')
const removedRes = boardOps.removeBoardItems(dup.doc, [added.id, dup.created[0]])
check(removedRes.removed.length === 2 && Object.keys(removedRes.doc.items).length === 0,
  'removeBoardItems: оба элемента удалены')
const arrowAdded = boardOps.addBoardItem(emptyBoard, {
  type: 'arrow', x1: 0, y1: 0, x2: 200, y2: 100, fromId: null, toId: null,
  tone: 'accent', strokeWidth: 2, dashed: false, head: true,
})
check(arrowAdded.doc.items[arrowAdded.id]?.type === 'arrow', 'addBoardItem: стрелка создаётся')
const shapeAdded = boardOps.addBoardItem(emptyBoard, {
  type: 'shape', x: 10, y: 20, width: 160, height: 90, shape: 'rounded', tone: 'c',
  strokeWidth: 2, filled: true, opacity: 55,
})
const shapeItem = shapeAdded.doc.items[shapeAdded.id]
check(shapeItem?.type === 'shape' && shapeItem.filled === true && shapeItem.opacity === 55,
  'addBoardItem: фигура хранит заливку и непрозрачность (правка 1439)')
const shapeListed = boardOps.boardSummary(shapeAdded.doc).items.find((it) => it.id === shapeAdded.id)
check(shapeListed?.filled === true && shapeListed?.opacity === 55,
  'boardSummary: MCP-сводка отдаёт filled/opacity фигуры')
const shapePatched = boardOps.patchBoardItem(shapeAdded.doc, shapeAdded.id, { opacity: 25 })
check(shapePatched?.items[shapeAdded.id]?.opacity === 25,
  'patchBoardItem: opacity фигуры меняется через MCP-правку')
const shapeNoOpacity = boardDoc.normalizeBoardDoc({
  ...shapeAdded.doc,
  items: { ...shapeAdded.doc.items, [shapeAdded.id]: { ...shapeItem, opacity: undefined } },
})
check(shapeNoOpacity.items[shapeAdded.id]?.opacity === 100,
  'normalizeBoardDoc: старая фигура без opacity получает 100 (вид не меняется)')
const shapeClamped = boardDoc.normalizeBoardDoc({
  ...shapeAdded.doc,
  items: { ...shapeAdded.doc.items, [shapeAdded.id]: { ...shapeItem, opacity: 700 } },
})
check(shapeClamped.items[shapeAdded.id]?.opacity === 100,
  'normalizeBoardDoc: opacity зажат в 0–100')
check((boardSrc.match(/opacity: z\.number\(\)\.min\(0\)\.max\(100\)/g) || []).length === 2
  && boardSrc.includes("copy('opacity', args.opacity)")
  && boardSrc.includes('opacity: args.opacity ?? 100'),
  'MCP board tools: opacity в add/update и patch')
const viewDoc = boardOps.setBoardView(emptyBoard, { action: 'reset' }, { w: 1440, h: 900 })
check(viewDoc.viewport.zoom === 1 && viewDoc.viewport.x === 0, 'setBoardView reset: 100% в начало')

/* ── Контент обучения ── */
const learnData = loadTs(path.join(ROOT, 'src/lib/learn-content-data.ts')).exports
check(
  Array.isArray(learnData.LEARN_CONTENT.quickstart.tabs) && learnData.LEARN_CONTENT.quickstart.tabs.length > 0
    && learnData.LEARN_CONTENT.basics.length > 0 && learnData.LEARN_CONTENT.recipes.length > 0
    && typeof learnData.LEARN_CONTENT.prompts.guide_md === 'string' && learnData.LEARN_CONTENT.prompts.guide_md.length > 0,
  'LEARN_CONTENT: все разделы обучения непустые',
)

const jobsMod = loadTs(path.join(ROOT, 'src/lib/mcp/jobs.ts')).exports
jobsMod.clearMcpExternalJobs()
jobsMod.recordMcpExternalJob({
  promptId: 'mcp-test-visibility', kind: 'extend', title: 'Продлить сцену', createdAt: Date.now(),
  tool: 'studio_extend_video', settings: 'клипов 1\nНастройки: seed=42', tab: 'extend',
})
const listedJob = jobsMod.listMcpExternalJobs().find((j) => j.promptId === 'mcp-test-visibility')
check(!!listedJob && listedJob.tool === 'studio_extend_video' && listedJob.tab === 'extend'
  && listedJob.settings.includes('seed=42'),
  'recordMcpExternalJob: инструмент, настройки и вкладка сохраняются для UI')
jobsMod.recordMcpExternalJob({ promptId: 'mcp-test-bad-tab', kind: 'video', title: 'x', tab: 'no-such-tab' })
check(jobsMod.listMcpExternalJobs().find((j) => j.promptId === 'mcp-test-bad-tab')?.tab === undefined,
  'recordMcpExternalJob: неизвестная вкладка не попадает в объявление')
const eventId = jobsMod.recordMcpActivity({ message: 'Агент отменил задачу', description: 'job_id: x', tab: 'refine' })
check(!!eventId && jobsMod.listMcpActivityEvents().some((e) => e.id === eventId && e.tab === 'refine'),
  'recordMcpActivity: событие отмены сохраняется и отдаётся UI')
check(jobsMod.ackMcpExternalJobs(['mcp-test-visibility', 'mcp-test-bad-tab']) === 2
  && jobsMod.ackMcpActivityEvents([eventId]) === 1
  && jobsMod.listMcpExternalJobs().length === 0 && jobsMod.listMcpActivityEvents().length === 0,
  'ack задач и событий: после подтверждения UI объявления больше не отдаются')
jobsMod.clearMcpExternalJobs()

/* ── (правка 1451) Реальный клиент → MCP → /api/comfy/preview, без запуска студии. ── */
const { testMcpPreview } = await import('./mcp-preview-test.mjs')
await testMcpPreview({ ROOT, cache, loadTs, check })

const { testMcpFiles } = await import('./mcp-files-test.mjs')
await testMcpFiles({ ROOT, cache, loadTs, check, names: toolNames.STUDIO_MCP_TOOL_NAMES })

const { testMcpMontage } = await import('./mcp-montage-test.mjs')
await testMcpMontage({ ROOT, cache, loadTs, check })

const { testMontageProjects } = await import('./montage-projects-test.mjs')
await testMontageProjects({ ROOT, cache, loadTs, check })

const { testBoardStory } = await import('./board-story-test.mjs')
testBoardStory({ ROOT, loadTs, check })

console.log('')
console.log(`[mcp-tools] PASS=${pass} FAIL=${fail}`)
if (fail > 0) process.exit(1)
