#!/usr/bin/env node
/**
 * (правка 1377) Офлайн-тест честного исхода загрузки модели/LoRA.
 *
 * Ловим регрессию: при ошибке/обрыве раннего 409 старый файл с тем же именем
 * нельзя засчитывать как только что загруженный. Таблица pickUploadOutcome
 * проверяется целиком, плюс:
 *   • checkLocalUploadExists спрашивает `?check=<имя>` и возвращает null при
 *     любой неопределённости, а не «успех»;
 *   • оба селектора используют новый модуль (старых isModelOnDisk/isLoraOnDisk
 *     нет), а оба GET-роута умеют локальную проверку `?check=`.
 *
 * Сеть/диск/Next не нужны: fetch подменяется, TS грузится swc-загрузчиком.
 *
 * Запуск: runtime\node.exe scripts\upload-outcome-test.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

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

const m = loadTs(path.join(ROOT, 'src/lib/upload-outcome.ts'))
let pass = 0
let failed = 0
const ok = (cond, name) => {
  if (cond) { pass++; console.log(`  OK   ${name}`) }
  else { failed++; console.error(`  FAIL ${name}`) }
}

// ── table: status × existedBefore × existsAfter ────────────────────────────
const pick = (status, existedBefore, existsAfter) =>
  m.pickUploadOutcome({ status, existedBefore, existsAfter })

ok(pick(0, false, true) === 'success', 'обрыв ответа после записи: файла не было → он появился = успех')
ok(pick(500, false, true) === 'success', '500 после записи нового файла = успех (файл на диске)')
ok(pick(0, true, true) === 'exists', 'обрыв, а файл с этим именем уже был → «уже есть», НЕ успех')
ok(pick(0, null, true) === 'exists', 'исходная проверка не удалась → «уже есть», успех не выдумываем')
ok(pick(0, false, false) === 'error', 'файла нет до и после = ошибка')
ok(pick(0, null, false) === 'error', 'проверка не удалась, файла нет = ошибка')
ok(pick(409, false, true) === 'exists', '409 = «уже есть» (а не успех)')
ok(pick(409, false, false) === 'exists', '409 остаётся «уже есть», даже если повторная проверка не нашла файл')
ok(pick(400, false, true) === 'error', 'явный 400-отказ сервера не превращается в успех')
ok(pick(403, true, true) === 'error', 'явный 403-отказ = ошибка')
ok(pick(500, true, true) === 'exists', '500, старый файл на месте = «уже есть»')

// ── checkLocalUploadExists: запрос и неопределённые ответы ─────────────────
const realFetch = globalThis.fetch
try {
  let seenUrl = ''
  globalThis.fetch = async (url) => {
    seenUrl = String(url)
    return { ok: true, json: async () => ({ exists: true }) }
  }
  ok(await m.checkLocalUploadExists('/api/loras', 'мой файл.safetensors') === true,
    'check: true из ответа сервера')
  ok(seenUrl === '/api/loras?check=' + encodeURIComponent('мой файл.safetensors'),
    'check: имя кодируется в query, путь роута не меняется')

  globalThis.fetch = async () => ({ ok: false, json: async () => ({ exists: true }) })
  ok(await m.checkLocalUploadExists('/api/loras', 'x') === null, 'check: не-2xx → null (не блокируем)')
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ exists: 'yes' }) })
  ok(await m.checkLocalUploadExists('/api/loras', 'x') === null, 'check: не булево exists → null')
  globalThis.fetch = async () => ({ ok: true, json: async () => { throw new Error('bad json') } })
  ok(await m.checkLocalUploadExists('/api/loras', 'x') === null, 'check: битый JSON → null')
  globalThis.fetch = async () => { throw new Error('offline') }
  ok(await m.checkLocalUploadExists('/api/loras', 'x') === null, 'check: сеть недоступна → null')
} finally {
  globalThis.fetch = realFetch
}

// ── статическая связка: компоненты и роуты используют новую механику ───────
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf-8')
const diffusion = read('src/components/h3/diffusion-model-selector.tsx')
const lora = read('src/components/h3/lora-settings-panel.tsx')
ok(diffusion.includes('checkLocalUploadExists') && diffusion.includes('pickUploadOutcome'),
  'панель моделей использует checkLocalUploadExists + pickUploadOutcome')
ok(lora.includes('checkLocalUploadExists') && lora.includes('pickUploadOutcome'),
  'панель LoRA использует checkLocalUploadExists + pickUploadOutcome')
ok(!diffusion.includes('isModelOnDisk') && !lora.includes('isLoraOnDisk'),
  'старых «есть в списке = успех» помощников больше нет')
ok(/checkLocalUploadExists\('\/api\/comfy\/diffusion-models'/.test(diffusion),
  'панель моделей спрашивает локальный роут моделей')
ok(/checkLocalUploadExists\('\/api\/loras'/.test(lora),
  'панель LoRA спрашивает локальный роут LoRA')
const dmRoute = read('src/app/api/comfy/diffusion-models/route.ts')
const loraRoute = read('src/app/api/loras/route.ts')
ok(dmRoute.includes("searchParams.get('check')") && dmRoute.includes("basename(checkName)"),
  'GET моделей умеет локальную проверку ?check= с той же санитизацией')
ok(loraRoute.includes("searchParams.get('check')") && loraRoute.includes("path.basename(checkName)"),
  'GET LoRA умеет локальную проверку ?check=')

if (failed) {
  console.error(`\nupload-outcome-test: ПРОВАЛЕНО ${failed} из ${pass + failed}`)
  process.exit(1)
}
console.log(`\nupload-outcome-test: PASS=${pass} FAIL=0`)
