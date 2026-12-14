#!/usr/bin/env node
/**
 * (правка 1318) Регресс-тест ускорения видео-референсов CodecOPSD.
 *
 * Функция по определению НЕ должна менять то, что уже работает: она выключена
 * по умолчанию и подменяет узлы только когда включена, когда у задачи есть
 * видео-референс и когда ноды реально зарегистрированы в ComfyUI. Значит
 * проверяем обе стороны: выключено — граф байт-в-байт прежний, включено —
 * подмена на месте и цепочка модели не порвана.
 *
 * Класс поломки, который тут дороже всего: `unknown_node_type` (исторические
 * правки 866 и 1175) — граф с узлом, которого в ядре нет, ComfyUI отклоняет
 * целиком, и пользователь не может генерировать вообще.
 *
 * Тест компилирует настоящие модули (swc из Next), ничего не рендерит, GPU и
 * ComfyUI не нужны.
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

const ref = loadTs(path.join(ROOT, 'src/lib/comfy/codec-refs.ts')).exports
const tpl = loadTs(path.join(ROOT, 'src/lib/comfy/minimax-h3-template.ts')).exports
const cnet = loadTs(path.join(ROOT, 'src/lib/comfy/controlnet-template.ts')).exports

let fails = 0
const check = (cond, msg) => {
  console.log((cond ? 'PASS  ' : 'FAIL  ') + msg)
  if (!cond) fails++
}

/* ── 1. правила выбора: включённая галочка сама по себе ничего не включает ── */
{
  const d = ref.decideCodecRefs
  check(d({}).use === false, 'настройка не включена → обычный граф')
  check(d({ enabled: true, videoRefs: 0 }).use === false,
    'нет видео-референса → не подменяем (прореживать видеотокены нечего)')
  check(d({ enabled: true, videoRefs: 1 }).use === false,
    'ноды не проверены (нет в ComfyUI) → не подменяем')
  check(d({ enabled: true, videoRefs: 1, nodesReady: true }).code === 'noReader',
    'ноды есть, а пакета-читателя кодека нет → не подменяем (иначе прогон упадёт внутри запуска)')
  /* (правка 1326) Версия FFmpeg-читателя больше НЕ блокирует: живой лог
   * 14.12.2026 показал, что на 0.6.0 прореживание проходит, а единственное
   * падение (`hostbuf_file_reader_read failed`) пришло из comfy-aimdo — из
   * выгрузки весов текстового энкодера, а не из читателя кодека. */
  check(d({ enabled: true, videoRefs: 1, nodesReady: true, readerReady: true }).code === 'noLora',
    'читатель кодека есть, FFmpeg не пин-версии, весов нет → отказ по весам (версия FFmpeg не мешает)')
  check(d({
    enabled: true, videoRefs: 1, nodesReady: true, readerReady: true, imageioReady: true,
  }).code === 'noLora',
    'нет файла LoRA → не подменяем')
  const warnCase = d({
    enabled: true, videoRefs: 1, nodesReady: true, readerReady: true, loraReady: true,
  })
  check(warnCase.use === true && warnCase.code === 'on',
    'FFmpeg не пин-версии, всё остальное готово → ускорение ВСЁ РАВНО включается (правка 1326)')
  check(typeof warnCase.warn === 'string' && /imageio-ffmpeg/.test(warnCase.warn),
    'но предупреждение о версии FFmpeg есть (уходит в лог прогона и в Настройки)')
  check(d({
    enabled: true, videoRefs: 1, nodesReady: true, readerReady: true, imageioReady: true, loraReady: true,
  }).warn === undefined,
    'когда версия FFmpeg как у автора — предупреждения нет')
  const ok = d({
    enabled: true, videoRefs: 1, nodesReady: true, readerReady: true, imageioReady: true, loraReady: true,
  })
  check(ok.use === true, 'всё готово + видео-референс → ускорение включается')
  check(ok.code === 'on', 'состояние «готово» имеет машинный код (UI переводит сам)')
  check(d({ enabled: true, videoRefs: 0 }).code === 'noVideoRef',
    'код состояния: нет видео-референса')
  check(d({ enabled: true, videoRefs: 1, nodesReady: false, readerReady: true, loraReady: true }).code === 'noNodes',
    'код состояния: нет нод пакета')
  check(d({ enabled: true, videoRefs: 1, nodesReady: true, readerReady: true, imageioReady: true, loraReady: false }).code === 'noLora',
    'код состояния: нет весов')
  check(/читателя|codecopsd/.test(d({ enabled: true, videoRefs: 1, nodesReady: true }).why),
    'отказ «нет читателя кодека» назван по имени пакета (его и просит pip)')
  check(/ноды|LoRA/i.test(d({ enabled: true, videoRefs: 1, nodesReady: false, readerReady: true, loraReady: true }).why),
    'причина отказа формулируется явно (её видно в логе и в Настройках)')
  check(d({ enabled: false, videoRefs: 3, nodesReady: true, readerReady: true, loraReady: true }).use === false,
    'выключенная настройка не включается даже при полной готовности')
}

/* ── 2. панель LoRA: веса CodecOPSD не должны попасть в пользовательский список ── */
{
  check(ref.isCodecRefsLoraName('codecopsd_minimax_h3_ref2va.safetensors'),
    'файл CodecOPSD опознан и будет исключён из панели LoRA')
  check(ref.isCodecRefsLoraName('styles/codecopsd_minimax_h3_ref2va.safetensors'),
    'исключение работает и для подпапки (правка 1317)')
  check(!ref.isCodecRefsLoraName('my_style.safetensors'),
    'обычная лора остаётся в панели')
  check(!ref.isCodecRefsLoraName('codec_notes.txt'),
    'не safetensors — не считается лорой CodecOPSD')
}

/* ── 3. сам граф: выключено = как раньше, включено = подмена + цепочка цела ── */
const base = {
  prompt: 't', refImages: ['a.png'], aspectRatio: '16:9', duration: 5, seed: 7,
  finalResolution: 1080, diffusionModel: 'model.safetensors', outputSubfolder: '',
  latentUpscalerBackend: '2d', latentUpscalerSharpness: 1, previewEnabled: false,
  vramTotalGb: 24, lowVramAttention: true, chunkFeedForward: true, boundedAttention: true,
  customLoras: [{ name: 'user_a.safetensors', strength: 1 }, { name: 'user_b.safetensors', strength: 0.7 }],
}
const videoRef = [{ path: 'input/ref.mp4', includeAudio: false }]

const hasCls = (g, cls) => Object.values(g).some((n) => n && n.class_type === cls)
const condNode = (g) => g['46:11']
const loraChainTail = (g) => {
  const shift = g['46:38']
  return shift && shift.inputs ? shift.inputs.model : null
}

try {
  const gOff = tpl.buildMiniMaxH3Workflow({ ...base, refVideos: videoRef })
  const gOn = tpl.buildMiniMaxH3Workflow({ ...base, refVideos: videoRef, codecRefs: true })

  check(condNode(gOff).class_type === 'MiniMaxH3ReferenceToVideo',
    'выключенная настройка: узел encode остался штатным')
  check(condNode(gOff).inputs.ref_image_size !== undefined,
    'выключенная настройка: наш ref_image_size на месте')
  check(!hasCls(gOff, ref.CODEC_REFS_ENCODE_NODE) && !hasCls(gOff, ref.CODEC_REFS_LORA_NODE),
    'выключенная настройка: нод CodecOPSD в графе нет вообще')
  check(JSON.stringify(loraChainTail(gOff)) === JSON.stringify(['46:36_2', 0]),
    'выключенная настройка: SigmaShift по-прежнему берёт хвост цепочки пользовательских LoRA')

  check(condNode(gOn).class_type === ref.CODEC_REFS_ENCODE_NODE,
    'включено + видео-референс: encode заменён на ноду CodecOPSD')
  check(condNode(gOn).inputs.ref_image_size === undefined,
    'у ноды CodecOPSD нет входа ref_image_size — его быть не должно')
  check(condNode(gOn).inputs.codec_pruning === 'default' && condNode(gOn).inputs.vlm_drop === true,
    'прореживание по порогу кодека + VLM читает только оставшиеся токены')
  check(condNode(gOn).inputs.picture_size === ref.CODEC_REFS_SIZE_ADJUSTED
    && condNode(gOn).inputs.video_size === ref.CODEC_REFS_SIZE_ADJUSTED,
    'размеры референсов — «Adjusted»: в этой раскладке LoRA обучена')
  check(condNode(gOn).inputs['ref_videos.ref_video_0'] !== undefined
    && condNode(gOn).inputs['ref_images.ref_image_0'] !== undefined,
    'линки референсов переехали в новый узел без изменений')

  const loraNode = gOn[ref.CODEC_REFS_LORA_NODE_ID]
  check(!!loraNode && loraNode.class_type === ref.CODEC_REFS_LORA_NODE,
    'нода LoRA CodecOPSD добавлена')
  check(loraNode && JSON.stringify(loraNode.inputs.model) === JSON.stringify(['46:36_2', 0]),
    'LoRA CodecOPSD идёт ПОСЛЕ пользовательских LoRA (как в графах автора)')
  check(loraNode && loraNode.inputs.lora_name === ref.CODEC_REFS_LORA_FILE,
    'LoRA берёт файл автора по имени из папки LoRA')
  check(JSON.stringify(loraChainTail(gOn)) === JSON.stringify([ref.CODEC_REFS_LORA_NODE_ID, 0]),
    'SigmaShift подключён к хвосту цепочки, то есть после LoRA CodecOPSD — обрывов нет')

  /* ручки из Настроек должны доехать до графа, а не остаться в конфиге */
  const gTune = tpl.buildMiniMaxH3Workflow({
    ...base, refVideos: videoRef, codecRefs: true,
    codecRefsTuning: { mode: 'priority', drop: 40, size: 'official', vlmPrec: 'fp32', vlmDrop: false, strength: 0.6, sage: false },
  })
  check(condNode(gTune).inputs.codec_pruning === 'priority' && condNode(gTune).inputs.drop_rate === 40,
    'граф с настройкой «ровно 40 %» несёт именно эти значения')
  check(condNode(gTune).inputs.picture_size === 'Official setting'
    && condNode(gTune).inputs.vlm_precision === 'fp32' && condNode(gTune).inputs.vlm_drop === false,
    'размер референсов, точность энкодера и «читает только оставшиеся» применяются в графе')
  const tuneLora = gTune[ref.CODEC_REFS_LORA_NODE_ID]
  check(!!tuneLora && tuneLora.inputs.strength === 0.6 && tuneLora.inputs.sage_attention === false,
    'выбранная сила адаптера уходит в ноду CodecOPSDLoRA')

  /* ссылки whole-graph: каждая ссылка ведёт на существующий узел */
  const ids = new Set(Object.keys(gOn))
  const dangling = []
  for (const [id, node] of Object.entries(gOn)) {
    const inputs = (node && node.inputs) || {}
    for (const [k, v] of Object.entries(inputs)) {
      if (Array.isArray(v) && typeof v[0] === 'string' && Number.isInteger(v[1]) && !ids.has(v[0])) {
        dangling.push(`${id}.${k} → ${v[0]}`)
      }
    }
  }
  check(dangling.length === 0, `в графе с ускорением нет висячих ссылок${dangling.length ? ': ' + dangling.join(', ') : ''}`)

  /* видеореференса нет → подмены нет, даже когда настройка включена и роут
     по какой-то причине послал флаг */
  const gNoVideo = tpl.buildMiniMaxH3Workflow({ ...base, refVideos: [], codecRefs: true })
  check(condNode(gNoVideo).class_type === 'MiniMaxH3ReferenceToVideo',
    'флаг включён, но видео-референса нет → граф штатный (картинки не прореживаем)')

  /* режимы без видео-референсов (t2v) подмену не получают вовсе */
  const gT2v = tpl.buildMiniMaxH3Workflow({ ...base, mode: 't2v', refVideos: videoRef, codecRefs: true })
  check(condNode(gT2v) === undefined || condNode(gT2v).class_type !== ref.CODEC_REFS_ENCODE_NODE,
    't2v: узел CodecOPSD не ставится (у этого режима нет видео-рефов)')
} catch (err) {
  check(false, `построение графа не удалось: ${String(err && err.message).slice(0, 200)}`)
}

/* ── 4. ControlNet: контрольное видео подключают ПОСЛЕ сборки, подмена всё равно ставится ── */
try {
  const cnBase = {
    sourceVideo: 'input/src.mp4',
    diffusionModel: 'model.safetensors',
    sourceWidth: 854, sourceHeight: 480, sourceFrames: 121,
    controlType: 'depth', duration: 5, targetShortSide: 480,
    prompt: 't', seed: 3, outputSubfolder: '', cnRefPrefix: 'cn_test',
    latentUpscalerBackend: '2d', latentUpscalerSharpness: 1, previewEnabled: false,
    vramTotalGb: 24,
  }
  const cnOff = cnet.buildControlNetWorkflow({ ...cnBase })
  const cnOn = cnet.buildControlNetWorkflow({ ...cnBase, codecRefs: true })
  const encode = (g) => g['46:11']
  check(encode(cnOff) && encode(cnOff).class_type === 'MiniMaxH3ReferenceToVideo',
    'ControlNet, настройка выключена: штатный encode')
  check(encode(cnOn) && encode(cnOn).class_type === ref.CODEC_REFS_ENCODE_NODE,
    'ControlNet, настройка включена: encode заменён (он же и есть «video to video»)')
  check(!!cnOn[ref.CODEC_REFS_LORA_NODE_ID],
    'ControlNet: LoRA CodecOPSD в цепочке модели тоже стоит')
  const cnRefs = (g) => (g['46:11'] || {}).inputs || {}
  check(cnRefs(cnOn)['ref_videos.ref_video_0'] === undefined
    || Array.isArray(cnRefs(cnOn)['ref_videos.ref_video_0']),
    'ControlNet: ref_video_0 подключается после сборки и остаётся ссылкой')
} catch (err) {
  check(false, `построение ControlNet-графа не удалось: ${String(err && err.message).slice(0, 200)}`)
}

/* ── 5. план автоустановки: что и в каком порядке ставит программа ── */
{
  const steps = ref.codecRefsNeededSteps
  check(JSON.stringify(steps({})) === JSON.stringify(['weights', 'pack', 'reader', 'imageio']),
    'ничего нет → ставим всё, и веса ПЕРВЫМИ (длинная часть сразу видна пользователю)')
  check(JSON.stringify(steps({
    nodesReady: true, readerReady: true, imageioReady: true, loraReady: true,
  })) === '[]', 'всё на месте → установка ничего не делает')
  check(JSON.stringify(steps({ nodesReady: true, readerReady: false, imageioReady: true, loraReady: true }))
    === JSON.stringify(['reader']),
    'не хватает только читателя → чиним только его (идемпотентность)')
  check(JSON.stringify(steps({ nodesReady: true, readerReady: true, imageioReady: false, loraReady: false }))
    === JSON.stringify(['weights', 'imageio']),
    'не хватает весов и FFmpeg → докачиваем веса раньше мелких пакетов')
  check(JSON.stringify(ref.CODEC_REFS_STEP_ORDER) === JSON.stringify(['weights', 'pack', 'reader', 'imageio']),
    'порядок шагов зафиксирован (UI и установщик идут по нему)')
}

/* ── 5b. версия imageio-ffmpeg: «импортируется» ≠ «то, на чём учили метод» ── */
{
  const g = ref.imageioIsGood
  check(g({ importable: true, version: ref.CODEC_REFS_IMAGEIO_VERSION }) === true,
    `imageio-ffmpeg ${ref.CODEC_REFS_IMAGEIO_VERSION} годен`)
  check(g({ importable: true, version: '0.6.0' }) === false,
    'imageio-ffmpeg 0.6.0 НЕ годен: он уже лежит в окружении ComfyUI, и проверка «импортируется» его пропускала (тестовый ПК, 13.12.2026)')
  check(g({ importable: false, version: null }) === false,
    'модуля нет — не годен')
  check(ref.CODEC_REFS_IMAGEIO_PIN === `${ref.CODEC_REFS_IMAGEIO_DIST}==${ref.CODEC_REFS_IMAGEIO_VERSION}`,
    'pip-пин собран из имени дистрибутива и версии (расойтись не могут)')
}

/* ── 5c. ручки ускорения: что пользователь выбирает в Настройках ── */
{
  const n = ref.normalizeCodecRefsTuning
  check(n(null).mode === 'default' && n(undefined).strength === 1,
    'без настроек — заводской рецепт автора (авто, сила 1.0)')
  check(n({ mode: 'что-то-не-то' }).mode === 'default',
    'непонятный режим становится «Авто»: нода отвергает неподходящий Combo-вход всем промптом')
  check(n({ size: 'bogus' }).size === 'adjusted' && n({ vlmPrec: 'fp16' }).vlmPrec === 'bf16',
    'непонятные размеры и точность тоже возвращаются к заводским')
  check(n({ drop: 200 }).drop === 95 && n({ drop: 0 }).drop === 5 && n({ drop: 'abc' }).drop === 66,
    'доля прореживания зажимается в 5…95 %')
  check(n({ strength: 3 }).strength === 1.5 && n({ strength: 0.05 }).strength === 0.2
    && n({ strength: '0.85' }).strength === 0.85,
    'сила LoRA зажимается в 0.2…1.5 и понимает строки из config.ini')
  const enc = ref.codecRefsEncodeInputs({ mode: 'priority', drop: 40, size: 'official', vlmPrec: 'fp32', vlmDrop: false })
  check(enc.codec_pruning === 'priority' && enc.drop_rate === 40,
    'режим «ровно %» и доля уходят в ноду')
  check(enc.picture_size === 'Official setting' && enc.video_size === 'Official setting',
    'выбор размера референсов переводится в литерал ноды')
  check(enc.vlm_precision === 'fp32' && enc.vlm_drop === false,
    'точность энкодера и «VLM читает только оставшиеся» передаются')
  check(ref.codecRefsLoRAInputs({ strength: 0.6, sage: true }).sage_attention === true
    && ref.codecRefsLoRAInputs({ strength: 0.6 }).strength === 0.6,
    'сила LoRA и SageAttention уходят в ноду адаптера')
  const off = ref.decideCodecRefs({ enabled: true, videoRefs: 1, nodesReady: true, readerReady: true, loraReady: true, mode: 'off' })
  check(off.use === false && off.code === 'off',
    'режим «Не прореживать» = штатный граф (подмена без прореживания только портит размеры референсов)')
}

/* ── 6. пины: установка не должна подтянуть «что дадут» ── */{
  check(/^[0-9a-f]{40}$/.test(ref.CODEC_REFS_PACK_COMMIT),
    `коммит пакета запинен SHA (${ref.CODEC_REFS_PACK_COMMIT.slice(0, 12)}…)`)
  check(/^[0-9a-f]{64}$/.test(ref.CODEC_REFS_READER_WHEEL_SHA256),
    'у колеса читателя кодека есть запиненный sha256 (его сверяет установщик)')
  check(ref.CODEC_REFS_READER_WHEEL_BYTES > 100_000
    && /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\//.test(ref.CODEC_REFS_READER_WHEEL_URL),
    'колесо берётся из релиза автора и имеет ожидаемый размер')
  check(/imageio-ffmpeg==\d/.test(ref.CODEC_REFS_IMAGEIO_PIN),
    'версия imageio-ffmpeg зафиксирована (её требует метод прореживания)')
  const models = loadTs(path.join(ROOT, 'src/lib/models-config.ts')).exports.MODELS || []
  const entry = models.find((m) => m.id === ref.CODEC_REFS_MODEL_ID)
  check(!!entry, 'веса ускорения есть в реестре моделей (их качает штатный загрузчик студии)')
  check(!!entry && entry.optional === true, 'модель помечена опциональной — она не нужна для обычной работы')
  check(!!entry && /loras\//.test(entry.relPath) && entry.relPath.endsWith(ref.CODEC_REFS_LORA_FILE),
    'путь модели в реестре совпадает с именем, которое подставляет граф')
}

/* ── 7. установка не трогает чужое и требует согласия (проверка исходников) ── */
{
  const installSrc = fs.readFileSync(path.join(ROOT, 'src/lib/comfy/codec-refs-install.ts'), 'utf-8')
  check(/--no-deps/.test(installSrc),
    'pip ставится с --no-deps: окружение ComfyUI (torch, comfy-aimdo) не должно пересобираться')
  check(/CODEC_REFS_READER_WHEEL_SHA256/.test(installSrc) && /createHash\('sha256'\)/.test(installSrc),
    'установщик сверяет sha256 колеса, а не просто скачивает его')
  check(/\.staging/.test(installSrc),
    'пакет нод пишется в staging-папку и меняется целиком: оборванная сеть не оставляет полупакета')
  check(/CODEC_REFS_IMAGEIO_VERSION/.test(installSrc) && /imageioIsGood\(/.test(installSrc),
    'установщик снова проверяет imageio-ffmpeg только на импортируемость — старый 0.6.0 из окружения ComfyUI пройдёт и метод поедет на другой версии читателя')
  check(/'locked'/.test(installSrc),
    'нет отдельного кода ошибки «пакет держит запущенный ComfyUI» — замена зависимости объяснится как непонятный отказ pip')
  const routeSrc = fs.readFileSync(path.join(ROOT, 'src/app/api/config/codec-refs/install/route.ts'), 'utf-8')
  check(/accept === true/.test(routeSrc) && /consent_required/.test(routeSrc),
    'роут установки отказывает без явного согласия пользователя на сторонний код')
}

console.log(fails === 0
  ? '\n[codec-refs] OK — по умолчанию граф не меняется, ускорение ставится только для видео-референсов.'
  : `\n[codec-refs] ПРОВАЛ: ${fails}`)
process.exit(fails === 0 ? 0 : 1)
