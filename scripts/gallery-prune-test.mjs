#!/usr/bin/env node
/**
 * (правка 1330) Офлайн-тест: «Удалить всё кроме избранного» — набор хранения.
 *
 * Ловим регрессию: до правки единственное массовое удаление (Настройки →
 * Сброс → «Удалить контент») стирало output ЦЛИКОМ, вместе со звёздочками и
 * с работами под карточками «Доски». Теперь решение живёт в импорт-фри
 * модуле src/lib/gallery-prune.ts — тест закрепляет: хранится и звёздочка,
 * и работа доски (оба — один раз), удаляется всё остальное; ключи строятся
 * для корня и подпапок одинаково.
 *
 * .ts грузится тем же swc-загрузчиком, что у board-media-size-test (правка
 * 1316): без флагов Node, CommonJS-обёртка.
 *
 * Запуск: runtime\node.exe scripts\gallery-prune-test.mjs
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

const m = loadTs(path.join(ROOT, 'src/lib/gallery-prune.ts'))

let failed = 0
const ok = (cond, name) => {
  if (cond) console.log(`  OK   ${name}`)
  else { failed++; console.error(`  FAIL ${name}`) }
}

// Ключи: корень и подпапка
ok(m.mediaKey('', 'a.mp4') === '/a.mp4', 'ключ файла в корне начинается с /')
ok(m.mediaKey('proj', 'a.mp4') === 'proj/a.mp4', 'ключ файла в подпапке — путь')
ok(m.mediaKey('proj/scenes', 'a.mp4') === 'proj/scenes/a.mp4', 'вложенная подпапка склеивается')

// Набор хранения: звёздочка и «Доска» остаются, остальное — на удаление
const plan = m.planPrune([
  { key: '/liked.mp4', liked: true, onBoard: false },
  { key: '/board.mp4', liked: false, onBoard: true },
  { key: '/both.mp4', liked: true, onBoard: true },
  { key: '/plain.mp4', liked: false, onBoard: false },
  { key: 'proj/plain2.mp4', liked: false, onBoard: false },
])
ok(
  plan.deleteKeys.length === 2
    && plan.deleteKeys.includes('/plain.mp4')
    && plan.deleteKeys.includes('proj/plain2.mp4'),
  'без звёздочки и не на доске — удаляется (корень и подпапка)',
)
ok(plan.keepKeys.length === 3, 'звёздочка / доска / и то и другое — хранятся (по одному разу)')
ok(plan.keepKeys.includes('/both.mp4'), 'файл «избранное + доска» хранится ровно один раз')

// Пустой output — делать нечего
const empty = m.planPrune([])
ok(empty.deleteKeys.length === 0 && empty.keepKeys.length === 0, 'пустой output — ни одного решения')

if (failed) { console.error(`\ngallery-prune-test: ПРОВАЛЕНО ${failed}`); process.exit(1) }
console.log('gallery-prune-test: всё сошлось')
