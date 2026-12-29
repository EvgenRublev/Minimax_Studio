#!/usr/bin/env node
/**
 * (правка 1335) Офлайн-тест: чистая логика проекта фоторедактора.
 *
 * Ловим регрессию переноса мини-фотошопа: разбор проекта должен переживать
 * битые записи (чужой blend → Normal, кривые opacity/scale → клампы,
 * отсутствующий png → слой отбрасывается), а если все слои битые — null
 * (студия начинает с чистого холста, а не падает). (правки 1389, 1391, 1395, 1396)
 * Глубина истории считается по фактическим байтам снимка (с учётом всех слоёв
 * документа): маленький холст — до 30 шагов, 4K/8K — 1 шаг, без пола в 10.
 * Вид редактора (zoom/pan) проверяется на разбор, клампы и round-trip.
 *
 * .ts грузится тем же swc-загрузчиком, что у preset-thumbs-test (правка 1331).
 *
 * Запуск: runtime\node.exe scripts\photo-editor-project-test.mjs
 */
import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)
const ROOT = path.resolve(import.meta.dirname, '..')
const { transformSync } = require(path.join(ROOT, 'node_modules/next/dist/build/swc'))

function loadTs(absFile) {
  const mod = { exports: {} }
  const out = transformSync(fs.readFileSync(absFile, 'utf-8'), {
    filename: absFile,
    jsc: { parser: { syntax: 'typescript', tsx: false }, target: 'es2022' },
    module: { type: 'commonjs' },
    sourceMaps: 'inline',
  })
  const code = typeof out === 'string' ? out : out.code
  new Function('exports', 'require', 'module', '__filename', '__dirname', code)(
    mod.exports, require, mod, absFile, path.dirname(absFile),
  )
  return mod.exports
}

const pe = loadTs(path.join(ROOT, 'src/lib/comfy/photo-editor-project.ts'))

// (правка 1396) минимальный localStorage для проверки вида редактора
const lsStore = new Map()
globalThis.localStorage = {
  getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
  setItem: (k, v) => { lsStore.set(k, String(v)) },
  removeItem: (k) => { lsStore.delete(k) },
}

let failed = 0
const ok = (cond, name) => {
  if (cond) console.log(`  OK   ${name}`)
  else { failed++; console.error(`  FAIL ${name}`) }
}

const PNG = 'data:image/png;base64,iVBORw0KGgo='

// 1. Пустой/битый JSON → null
ok(pe.parseProject(null) === null, 'parseProject: null → null')
ok(pe.parseProject('') === null, 'parseProject: пустая строка → null')
ok(pe.parseProject('{не json') === null, 'parseProject: битый JSON → null')
ok(pe.parseProject(JSON.stringify({ w: 100, h: 100, layers: [] })) === null,
  'parseProject: пустой список слоёв → null (чистый холст)')

// 2. Холст вне разумных границ → null
ok(pe.parseProject(JSON.stringify({ w: 4, h: 4, layers: [{ meta: { id: 'a' }, png: PNG }] })) === null,
  'parseProject: крошечный холст → null')
ok(pe.parseProject(JSON.stringify({ w: 20000, h: 20000, layers: [{ meta: { id: 'a' }, png: PNG }] })) === null,
  'parseProject: холст 20000² → null')

// 3. Нормализация слоя: чужой blend → Normal, кривые числа → клампы
const meta = pe.normalizeLayer({
  meta: { id: 'x', name: '  Мой слой  ', visible: false, opacity: 500, blendMode: 'кристалл', offsetX: 'много', offsetY: -3, scale: 99 },
  png: PNG,
})
ok(meta && meta.blendMode === 'source-over', 'normalizeLayer: чужой blend → Normal')
ok(meta && meta.opacity === 100, 'normalizeLayer: opacity 500 → кламп 100')
ok(meta && meta.scale === 5, 'normalizeLayer: scale 99 → кламп 5')
ok(meta && meta.offsetX === 0, 'normalizeLayer: не-число offsetX → 0')
ok(meta && meta.offsetY === -3, 'normalizeLayer: минус сохраняется')
ok(meta && meta.name === 'Мой слой', 'normalizeLayer: имяtrimmed')
ok(meta && meta.visible === false, 'normalizeLayer: visible:false сохраняется')
ok(pe.normalizeLayer({ meta: { name: 'без id' }, png: PNG }) === null, 'normalizeLayer: слой без id → null')
ok(pe.normalizeLayer(null) === null, 'normalizeLayer: null → null')

// 4. Битый png → слой отбрасывается, живой остаётся
const mixed = pe.parseProject(JSON.stringify({
  w: 1024, h: 768,
  layers: [
    { meta: { id: 'a', name: 'Фон', opacity: 100, blendMode: 'source-over', scale: 1 }, png: 'http://не-data-url' },
    { meta: { id: 'b', name: 'Рисунок', opacity: 80, blendMode: 'multiply', scale: 1.5 }, png: PNG },
  ],
}))
ok(mixed && mixed.layers.length === 1 && mixed.layers[0].meta.id === 'b',
  'parseProject: слой без data-URL отброшен, живой пережил разбор')
ok(mixed && mixed.layers[0].meta.blendMode === 'multiply' && mixed.layers[0].meta.scale === 1.5,
  'parseProject: blend и scale живого слоя сохранились')

// 5. Круговой проход: serialize → JSON → parse возвращает те же метаданные
const layers = [
  { id: 'l1', name: 'Фон', visible: true, opacity: 100, blendMode: 'source-over', offsetX: 0, offsetY: 0, scale: 1 },
  { id: 'l2', name: 'Слой 2', turns: 1, locked: true, visible: false, opacity: 55, blendMode: 'screen', offsetX: -12, offsetY: 7.5, scale: 0.8 },
]
const project = pe.serializeProject(1280, 720, layers, (id) => PNG + id)
ok(project && project.layers.length === 2 && project.w === 1280,
  'serializeProject: оба слоя и размер холста собраны')
const round = pe.parseProject(JSON.stringify(project))
ok(round.layers[0].meta.turns === 0 && round.layers[1].meta.turns === 1, 'Поворот хранится, старые проекты открываются без поворота')
for (let i=0; i<=4; i++) {
  const t = pe.layerTransform({...layers[1], turns:i%4},1280,720)
  const center = t.project(640,360)
  const point = t.project(108,92)
  const back = t.inverse(point.x,point.y)
  ok(center.x === 500 && center.y === 295.5 && t.bounds.width === (i%2?576:1024) && t.bounds.height === (i%2?1024:576), `Поворот ${i*90}°: центр и размер`)
  ok(Math.abs(back.x-108)<1e-8 && Math.abs(back.y-92)<1e-8, `Поворот ${i*90}°: позиция кисти`)
}
ok(round && !round.layers[0].meta.locked && round.layers[1].meta.locked === true,
  'round-trip: старый слой доступен, блокировка нового сохранена')
ok(round && round.layers.length === 2
  && round.layers[1].meta.opacity === 55
  && round.layers[1].meta.offsetX === -12
  && round.layers[1].meta.offsetY === 7.5
  && round.layers[1].meta.scale === 0.8
  && round.layers[1].meta.visible === false,
  'round-trip: метаданные вернулись без потерь')
ok(pe.serializeProject(100, 100, [], () => PNG) === null,
  'serializeProject: пустой список слоёв → null')

// 5b. (правки 1395) Дубли id и неизвестная версия формата
const dup = pe.parseProject(JSON.stringify({
  w: 1024, h: 768,
  layers: [
    { meta: { id: 'same', name: 'A', opacity: 100, blendMode: 'source-over', scale: 1 }, png: PNG },
    { meta: { id: 'same', name: 'B', opacity: 100, blendMode: 'source-over', scale: 1 }, png: PNG },
  ],
}))
ok(dup && dup.layers.length === 2 && dup.layers[0].meta.id !== dup.layers[1].meta.id,
  'parseProject: дубли id слоёв разводятся на уникальные')
ok(pe.parseProject(JSON.stringify({
  version: 99, w: 1024, h: 768,
  layers: [{ meta: { id: 'a' }, png: PNG }],
})) === null, 'parseProject: неизвестная версия → null, а не чтение как v1')

// 6. Глубина истории по бюджету памяти
const snap1024 = 1024 * 768 * 4 // ≈ 3,1 МБ
const snapFhd = 1920 * 1080 * 4 // ≈ 8,3 МБ
ok(pe.historyDepthFor(snap1024) === 21, 'historyDepthFor: 1024×768 → 21 шаг (64 МБ / 3,1 МБ)')
ok(pe.historyDepthFor(snapFhd) === 8, 'historyDepthFor: 1920×1080 → 8 шагов (без пола в 10)')
ok(pe.historyDepthFor(snapFhd * 5) === 1,
  'historyDepthFor: документ из 5 слоёв 1920×1080 → 1 шаг (все слои посчитаны)')
ok(pe.historyDepthFor(4096 * 4096 * 4) === 1, 'historyDepthFor: 4K → 1 шаг, а не 10 копий по 64 МБ')
ok(pe.historyDepthFor(64) === 30, 'historyDepthFor: крихкий снапшот → 30 шагов (кламп сверху)')
ok(pe.historyDepthFor(0) === 30, 'historyDepthFor: нулевой размер → максимум')
ok(pe.HISTORY_BUDGET_BYTES === 64 * 1024 * 1024, 'historyDepthFor: бюджет — 64 МБ')
ok(pe.HISTORY_MIN_STEPS === 1, 'historyDepthFor: нижний пол — 1 шаг, а не 10')
ok(pe.HISTORY_SINGLE_SNAPSHOT_MAX_BYTES === 128 * 1024 * 1024,
  'historyDepthFor: потолок одного снимка — 128 МБ (8K-слой не создаётся)')

// 6b. (правка 1389) Размер холста из картинки
ok(JSON.stringify(pe.canvasSizeForImage(1000, 800)) === JSON.stringify({ w: 1000, h: 800 }),
  'canvasSizeForImage: обычная картинка → свои пиксели')
ok(JSON.stringify(pe.canvasSizeForImage(12000, 6000)) === JSON.stringify({ w: 8192, h: 4096 }),
  'canvasSizeForImage: гигантская пропорционально ограничена 8192')
ok(JSON.stringify(pe.canvasSizeForImage(10, 20)) === JSON.stringify({ w: 16, h: 32 }),
  'canvasSizeForImage: крошечная поднята до минимума 16 с сохранением пропорций')
ok(pe.canvasSizeForImage(0, 100) === null && pe.canvasSizeForImage(NaN, 100) === null,
  'canvasSizeForImage: некорректные размеры → null')

// 7. Дефолтный холст и пресеты
ok(pe.DEFAULT_CANVAS.w === 1024 && pe.DEFAULT_CANVAS.h === 768, 'DEFAULT_CANVAS — 1024×768, как у демо')
ok(pe.CANVAS_PRESETS.length === 5 && pe.CANVAS_PRESETS.every((p) => p.w >= 640 && p.h >= 640),
  'CANVAS_PRESETS: пять пресетов, все в разумных пределах')
ok(pe.PROJECT_STORAGE_KEY === 'h3-photo-editor-v1', 'ключ хранилища в конвенции h3-*')
ok(pe.BLEND_MODE_VALUES.length === 16, 'BLEND_MODE_VALUES: все 16 режимов на месте')

// 7a. (правка 1396) Вид редактора: zoom/pan между заходами
ok(pe.EDITOR_VIEW_STORAGE_KEY === 'h3-photo-editor-view-v1',
  'VIEW: ключ вида в конвенции h3-*')
const viewRaw = pe.parseEditorView(JSON.stringify({
  zoom: 1.25, panX: 120, panY: -40, canvasW: 1280, canvasH: 720,
}))
ok(viewRaw && viewRaw.zoom === 1.25 && viewRaw.panX === 120 && viewRaw.panY === -40
  && viewRaw.canvasW === 1280 && viewRaw.canvasH === 720,
  'parseEditorView: валидный вид разобран')
ok(pe.parseEditorView('{битый') === null
  && pe.parseEditorView(JSON.stringify({ zoom: 'x', panX: 0, panY: 0, canvasW: 100, canvasH: 100 })) === null
  && pe.parseEditorView(JSON.stringify({ zoom: 1, panX: 0, panY: 0, canvasW: 0, canvasH: 100 })) === null,
  'parseEditorView: битые/неполные записи → null')
ok(pe.parseEditorView(JSON.stringify({ zoom: 99, panX: 0, panY: 0, canvasW: 100, canvasH: 100 }))?.zoom === 8
  && pe.parseEditorView(JSON.stringify({ zoom: 0.001, panX: 0, panY: 0, canvasW: 100, canvasH: 100 }))?.zoom === 0.05,
  'parseEditorView: zoom кламп 0.05–8')
ok(pe.viewForCanvas(viewRaw, 1280, 720) === viewRaw
  && pe.viewForCanvas(viewRaw, 1024, 768) === null
  && pe.viewForCanvas(null, 1280, 720) === null,
  'viewForCanvas: вид применяется только к тому же размеру холста')
ok(pe.saveEditorView(viewRaw) === true
  && pe.loadEditorView()?.zoom === 1.25
  && pe.loadEditorView()?.panX === 120
  && lsStore.has('h3-photo-editor-view-v1'),
  'saveEditorView/loadEditorView: вид переживает запись и чтение')

// 8. (правка 1346) Коррекция и резкость — чистая логика
ok(pe.isAdjustmentNeutral(pe.ADJUSTMENT_NEUTRAL) === true, 'isAdjustmentNeutral: нейтральные значения → true')
ok(pe.isAdjustmentNeutral({ ...pe.ADJUSTMENT_NEUTRAL, contrast: 120 }) === false,
  'isAdjustmentNeutral: сдвиг контраста → false')
const adjStr = pe.adjustmentFilterString({ exposure: 110, contrast: 100, saturation: 90, hue: -30 })
ok(adjStr.includes('brightness(110%)') && adjStr.includes('saturate(90%)') && adjStr.includes('hue-rotate(-30deg)'),
  'adjustmentFilterString: CSS-строка собирается из значений')

const flat = new Uint8ClampedArray(4 * 16)
for (let i = 0; i < flat.length; i += 4) { flat[i] = 128; flat[i + 1] = 128; flat[i + 2] = 128; flat[i + 3] = 255 }
const flatOut = pe.unsharpPixels(flat, 4, 4, 0.6, 2)
let flatSame = true
for (let i = 0; i < flat.length; i++) if (flatOut[i] !== flat[i]) flatSame = false
ok(flatSame, 'unsharpPixels: плоское поле не меняется (detail = 0)')

// Светлая полоса на сером фоне: around-ореол затемняет фон (halo)
const bar = new Uint8ClampedArray(4 * 5)
const vals = [128, 128, 128, 255, 128]
for (let i = 0; i < 5; i++) {
  bar[i * 4] = vals[i]; bar[i * 4 + 1] = vals[i]; bar[i * 4 + 2] = vals[i]; bar[i * 4 + 3] = 255
}
const barOut = pe.unsharpPixels(bar, 5, 1, 0.6, 1)
ok(barOut[4 * 2] < 128 && barOut[4 * 4] < 128, 'unsharpPixels: ореол затемняет фон вокруг светлой полосы')
ok(barOut[4 * 3 + 3] === 255, 'unsharpPixels: альфа не тронута')

// 7b. (правка 1395) Scanline-заливка не заходит за барьер
const fw = 3
const fh = 3
const fdata = new Uint8ClampedArray(fw * fh * 4)
for (let y = 0; y < fh; y++) {
  for (let x = 0; x < fw; x++) {
    const i = (y * fw + x) * 4
    const barrier = x === 1
    fdata[i] = barrier ? 255 : 0
    fdata[i + 1] = barrier ? 255 : 0
    fdata[i + 2] = barrier ? 255 : 0
    fdata[i + 3] = 255
  }
}
pe.floodFill({ width: fw, height: fh, data: fdata }, 0, 0, '#ff0000')
let fillOk = true
for (let y = 0; y < fh; y++) {
  for (let x = 0; x < fw; x++) {
    const i = (y * fw + x) * 4
    if (x === 0) {
      if (fdata[i] !== 255 || fdata[i + 1] !== 0 || fdata[i + 2] !== 0) fillOk = false
    } else if (x === 1) {
      if (fdata[i] !== 255 || fdata[i + 1] !== 255 || fdata[i + 2] !== 255) fillOk = false
    } else if (fdata[i] !== 0 || fdata[i + 1] !== 0 || fdata[i + 2] !== 0) {
      fillOk = false
    }
  }
}
ok(fillOk, 'floodFill: залит только связный участок слева от белого барьера')

// ── Правка 1349: zoomAroundPoint — якорь зума под курсором ──
const z1 = pe.zoomAroundPoint({ x: 0, y: 0 }, 1, 2, { x: 100, y: 50 })
ok(z1.zoom === 2 && z1.pan.x === -100 && z1.pan.y === -50,
  'zoomAroundPoint: зум ×2 вокруг точки (100,50) → пан (−100,−50)')
ok(Math.abs((100 - z1.pan.x) / z1.zoom - 100) < 1e-9 && Math.abs((50 - z1.pan.y) / z1.zoom - 50) < 1e-9,
  'zoomAroundPoint: мировая точка возвращается под курсор')
const z2 = pe.zoomAroundPoint({ x: -40, y: 10 }, 0.5, 0.25, { x: 200, y: 120 })
ok(Math.abs((200 - z2.pan.x) / z2.zoom - 480) < 1e-9 && Math.abs((120 - z2.pan.y) / z2.zoom - 220) < 1e-9,
  'zoomAroundPoint: произвольные пан/зум — якорь точен')

console.log(failed === 0 ? '\n  ВСЕ ПРОВЕРКИ ПРОШЛИ' : `\n  ПРОВАЛ: ${failed}`)
process.exit(failed === 0 ? 0 : 1)
