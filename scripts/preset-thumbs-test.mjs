#!/usr/bin/env node
/**
 * (правка 1331/1332) Офлайн-тест: превью пресетов и свои пресеты.
 *
 * Ловим регрессию: до правки пресеты были только подписями в выпадающих
 * списках. Теперь у каждого встроенного пресета должна быть валидная
 * палитра (иначе карточка рисует пустоту), у своих пресетов — детерминированная
 * палитра из хэша названия (одно название — одна палитра навсегда), а сервер
 * обязан доклеивать фрагмент своего пресета по карте id → текст.
 *
 * .ts грузится тем же swc-загрузчиком, что у board-media-size-test (правка 1316).
 *
 * Запуск: runtime\node.exe scripts\preset-thumbs-test.mjs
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

const pt = loadTs(path.join(ROOT, 'src/lib/comfy/preset-thumbs.ts'))
const pc = loadTs(path.join(ROOT, 'src/lib/comfy/preset-custom.ts'))
const pp = loadTs(path.join(ROOT, 'src/lib/comfy/prompt-presets.ts'))

let failed = 0
const ok = (cond, name) => {
  if (cond) console.log(`  OK   ${name}`)
  else { failed++; console.error(`  FAIL ${name}`) }
}

// ── Превью всех встроенных пресетов ──
const CATS = ['style', 'grade', 'film', 'camera', 'motion']
let missing = 0
let badPalette = 0
for (const cat of CATS) {
  for (const p of pp.PROMPT_PRESETS[cat]) {
    const spec = pt.thumbFor(cat, p.id)
    if (!spec) { missing++; continue }
    if (spec.palette.length < 2 || !spec.palette.every((c) => pt.HEX_RE.test(c))) badPalette++
  }
}
ok(missing === 0, `каждому встроенному пресету есть превью (пропущено: ${missing})`)
ok(badPalette === 0, `палитра валидна: ≥ 2 hex-цвета (битых: ${badPalette})`)
ok(pt.PRESET_NONE_THUMB.palette.every((c) => pt.HEX_RE.test(c)), 'превью «Не применять» валидно')

// ── Детерминированность превью своих пресетов ──
const a = pt.customThumb('Тёплый рассвет')
const b = pt.customThumb('Тёплый рассвет')
const c = pt.customThumb('Холодный полдень')
ok(
  a.palette.join() === b.palette.join() && a.motif === b.motif,
  'одно название — одна палитра (детерминировано)',
)
ok(a.palette.every((x) => pt.HEX_RE.test(x)) && c.palette.every((x) => pt.HEX_RE.test(x)),
  'палитры своих пресетов — валидный hex')
ok(a.palette.join() !== c.palette.join(), 'разные названия — разные палитры')
ok(pt.hslHex(0, 100, 50) === '#ff0000' && pt.hslHex(120, 100, 50) === '#00ff00',
  'hslHex: красный и зелёный — эталонные значения')

// ── Нормализация и id своих пресетов ──
ok(pc.normalizeCustom('  Мой   пресет ', ' Warm light, brushed look ').label === 'Мой пресет',
  'нормализация: пробелы схлопываются, края срезаются')
ok(pc.normalizeCustom('Мой пресет', 'ab') === null, 'слишком короткий фрагмент — не проходит')
ok(pc.normalizeCustom('', 'Warm light') === null, 'пустое название — не проходит')
ok(pc.normalizeCustom('Мой пресет', 'x'.repeat(401)) === null, 'фрагмент длиннее 400 — не проходит')
ok(pc.normalizeCustom('x'.repeat(61), 'Warm light') === null, 'название длиннее 60 — не проходит')
ok(pc.newCustomId() !== pc.newCustomId(), 'id новых пресетов уникальны')
ok(pc.newCustomId().startsWith('custom-'), 'id своих пресетов помечены «custom-»')

// ── Карта «id → фрагмент» для отправки ──
const items = [
  { id: 'custom-1', fragment: 'Warm light, brushed look' },
  { id: 'custom-2', fragment: 'Second fragment' },
]
const map = pc.customFragmentMap(items, {
  style: 'custom-1',
  grade: 'tealorange', // встроенный — сервер знает сам
  film: 'none',
  camera: undefined,
})
ok(map['custom-1'] === 'Warm light, brushed look', 'выбранный свой пресет попадает в карту')
ok(map['custom-2'] === undefined, 'невыбранный свой пресет в карту не попадает')
ok(map['tealorange'] === undefined && map['none'] === undefined,
  'встроенные id и «none» в карту своих фрагментов не попадают')

// ── Серверный разбор выбора с своей картой ──
const withCustom = pp.resolvePresetFragments({ style: 'custom-1' }, { 'custom-1': 'Warm light, brushed look' })
ok(withCustom.length === 1 && withCustom[0].fragment === 'Warm light, brushed look',
  'свой пресет доклеивается по карте фрагментов')
ok(pp.resolvePresetFragments({ style: 'custom-1' }).length === 0,
  'без карты свой id молча пропускается (старое поведение)')
const order = pp.resolvePresetFragments(
  { camera: 'closeup', motion: pp.PROMPT_PRESETS.motion[0].id, style: 'cinematic', grade: 'tealorange', film: 'portra' },
  {},
)
ok(order.map((x) => x.category).join() === 'camera,motion,style,grade,film',
  'порядок доклейки не изменился: ракурс→движение→стиль→грейд→плёнка')

if (failed) { console.error(`\npreset-thumbs-test: ПРОВАЛЕНО ${failed}`); process.exit(1) }
console.log('preset-thumbs-test: всё сошлось')