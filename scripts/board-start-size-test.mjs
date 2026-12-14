#!/usr/bin/env node
/**
 * (правка 1327) Офлайн-тест: стартовый размер карточки «Доски» при импорте ФИКСИРОВАН.
 *
 * Регрессия, которую ловим: до правки мировая ширина делилась на текущий зум
 * доски (`base / zoom`), поэтому импорт на 200 % давал карточку вдвое меньше
 * по миру, чем импорт на 100 % — на доске лежали карточки разного размера.
 * Модуль board-start-size.ts зум вообще не принимает; тест закрепляет значения,
 * границы, фолбэк и пропорции и отдельно показывает, что СТАРАЯ формула дала бы
 * другое число (то есть она действительно ушла).
 *
 * .ts грузится тем же swc-загрузчиком, что у board-media-size-test (правка
 * 1316): без флагов Node, CommonJS-обёртка.
 *
 * Запуск: runtime\node.exe scripts\board-start-size-test.mjs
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

const m = loadTs(path.join(ROOT, 'src/lib/board-start-size.ts'))

let failed = 0
const ok = (cond, name) => {
  if (cond) console.log(`  OK   ${name}`)
  else { failed++; console.error(`  FAIL ${name}`) }
}

const CANVAS = 1600
const fixed = m.boardStartSize({ containerW: CANVAS, ratio: 1 })
ok(fixed.width === Math.round(CANVAS * m.START_SHARE),
  `фиксированная ширина: холст ${CANVAS} px → ${Math.round(CANVAS * m.START_SHARE)} world-px`)

// независимость от зума: в сигнатуре зума нет; лишнее поле на результат не влияет
const withZoomField = m.boardStartSize({ containerW: CANVAS, ratio: 1, zoom: 0.5 })
ok(withZoomField.width === fixed.width, 'лишнее поле zoom не меняет размер')
const oldFormula = Math.round(
  Math.min(m.START_MAX_W, Math.max(m.START_MIN_W, (CANVAS * m.START_SHARE) / 2)),
)
ok(fixed.width !== oldFormula,
  `старая формула /zoom на 200 % дала бы ${oldFormula} — она больше не используется`)

// границы и фолбэк
ok(m.boardStartWidth(500) === m.START_MIN_W, `малый холст → граница ${m.START_MIN_W}`)
ok(m.boardStartWidth(4000) === m.START_MAX_W, `большой холст → граница ${m.START_MAX_W}`)
ok(m.boardStartWidth(0) === m.START_FALLBACK_W, 'доска не монтировалась → фолбэк 600')
ok(m.boardStartWidth(-100) === m.START_FALLBACK_W, 'отрицательный контейнер → фолбэк')

// пропорции
const vid = m.boardStartSize({ containerW: CANVAS, ratio: 9 / 16 })
ok(vid.height === Math.max(1, Math.round(fixed.width * 9 / 16)), `видео 16:9 → высота ${vid.height}`)
const tall = m.boardStartSize({ containerW: CANVAS, ratio: 2 })
ok(tall.height === Math.round(fixed.width * 2), 'вертикальная пропорция сохраняется')

if (failed) { console.error(`\nboard-start-size-test: ПРОВАЛЕНО ${failed}`); process.exit(1) }
console.log('board-start-size-test: всё сошлось')
