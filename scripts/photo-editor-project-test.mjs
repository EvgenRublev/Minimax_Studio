#!/usr/bin/env node
/**
 * (правка 1335) Офлайн-тест: чистая логика проекта фоторедактора.
 *
 * Ловим регрессию переноса мини-фотошопа: разбор проекта из localStorage
 * должен переживать битые записи (чужой blend → Normal, кривые opacity/scale →
 * клампы, отсутствующий png → слой отбрасывается), а если все слои битые —
 * null (студия начинает с чистого холста, а не падает). Глубина истории
 * считается по бюджету памяти, а не константой: маленький холст — до 30
 * шагов, большой — не ниже 10.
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
  { id: 'l2', name: 'Слой 2', visible: false, opacity: 55, blendMode: 'screen', offsetX: -12, offsetY: 7.5, scale: 0.8 },
]
const project = pe.serializeProject(1280, 720, layers, (id) => PNG + id)
ok(project && project.layers.length === 2 && project.w === 1280,
  'serializeProject: оба слоя и размер холста собраны')
const round = pe.parseProject(JSON.stringify(project))
ok(round && round.layers.length === 2
  && round.layers[1].meta.opacity === 55
  && round.layers[1].meta.offsetX === -12
  && round.layers[1].meta.offsetY === 7.5
  && round.layers[1].meta.scale === 0.8
  && round.layers[1].meta.visible === false,
  'round-trip: метаданные вернулись без потерь')
ok(pe.serializeProject(100, 100, [], () => PNG) === null,
  'serializeProject: пустой список слоёв → null')

// 6. Глубина истории по бюджету памяти
const snap1024 = 1024 * 768 * 4 // ≈ 3,1 МБ
const snapFhd = 1920 * 1080 * 4 // ≈ 8,3 МБ
ok(pe.historyDepthFor(snap1024) === 21, 'historyDepthFor: 1024×768 → 21 шаг (64 МБ / 3,1 МБ)')
ok(pe.historyDepthFor(snapFhd) === 10, 'historyDepthFor: 1920×1080 → 10 шагов (кламп снизу)')
ok(pe.historyDepthFor(64) === 30, 'historyDepthFor: крихкий снапшот → 30 шагов (кламп сверху)')
ok(pe.historyDepthFor(0) === 30, 'historyDepthFor: нулевой размер → максимум')
ok(pe.HISTORY_BUDGET_BYTES === 64 * 1024 * 1024, 'historyDepthFor: бюджет — 64 МБ')

// 7. Дефолтный холст и пресеты
ok(pe.DEFAULT_CANVAS.w === 1024 && pe.DEFAULT_CANVAS.h === 768, 'DEFAULT_CANVAS — 1024×768, как у демо')
ok(pe.CANVAS_PRESETS.length === 5 && pe.CANVAS_PRESETS.every((p) => p.w >= 640 && p.h >= 640),
  'CANVAS_PRESETS: пять пресетов, все в разумных пределах')
ok(pe.PROJECT_STORAGE_KEY === 'h3-photo-editor-v1', 'ключ хранилища в конвенции h3-*')
ok(pe.BLEND_MODE_VALUES.length === 16, 'BLEND_MODE_VALUES: все 16 режимов на месте')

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