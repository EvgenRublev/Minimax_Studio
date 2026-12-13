#!/usr/bin/env node
/**
 * (правка 1315) Регресс-тест решения о залипшем держателе хода в FIFO-шлюзе.
 *
 * Жалоба, из-за которой сделана правка: «после окончания генерации нажимаю
 * генерацию опять, через 2 секунды срабатывает сигнал окончания и ничего не
 * происходит — так до полной перезагрузки студии». Элемент очереди, у которого
 * умер поллер, продолжал держать ход: все новые прогоны висели «В очереди», а
 * POST в ComfyUI не уходил. Разблокировка была только через сторож «нет
 * прогресса» = 3 часа (правка 962).
 *
 * Таблица решений живёт в src/lib/comfy-turn-verdict.ts (импорт-фри), поэтому
 * исполняется здесь напрямую, без браузера и без ComfyUI. Главный инвариант:
 * живой задаче (вердикт 'alive') ход НЕ снимается НИ ПРИ КАКОМ молчании —
 * иначе тест превратился бы в разрешение убивать долгие прогоны.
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

const v = loadTs(path.join(ROOT, 'src/lib/comfy-turn-verdict.ts'))

let fails = 0
const check = (cond, msg) => {
  console.log((cond ? 'PASS  ' : 'FAIL  ') + msg)
  if (!cond) fails++
}

const NOW = 1_000_000_000
const MIN = 60_000

/* ── 1. дышащая задача текущей сессии не проверяется и не снимается ── */
{
  const breathing = { hasPromptId: true, stalledMs: 5_000, fromPreviousSession: false }
  check(v.shouldVerifyHolder(breathing, NOW, 0) === false,
    'задача, у которой прогресс менялся 5 с назад, вообще не проверяется')
  const d = v.holderVerifyDelayMs(breathing, NOW, 0)
  check(d > 60_000 && d <= v.HOLDER_VERIFY_STALL_MS,
    `до проверки остаётся ровно остаток порога (${Math.round(d / 1000)} с)`)
}

/* ── 2. молчащая задача проверяется, и решение берётся по вердикту ComfyUI ── */
{
  const stalled = { hasPromptId: true, stalledMs: 3 * MIN, fromPreviousSession: false }
  check(v.shouldVerifyHolder(stalled, NOW, 0) === true, 'молчание 3 минуты — пора сверяться с ComfyUI')
  check(v.decideHolderAction('gone', 3 * MIN).action === 'error',
    'нет ни в очереди, ни в истории → элемент снимается с ошибкой (ход освобождается)')
  check(v.decideHolderAction('done', 6 * MIN).action === 'release',
    'ComfyUI её давно завершил, молчание длинное → отпускаем ход, статус не трогаем')
  check(v.decideHolderAction('unknown', 6 * MIN).action === 'none',
    'ComfyUI не ответил → ничего не снимаем')
}

/* ── 2б. пауза между окнами многопрогонного режима НЕ считается смертью ── */
{
  // Refine «Частями» / временные окна идут несколькими prompt_id подряд:
  // хранимый prompt только что завершился, следующий ещё не поставлен.
  for (const stalledMs of [30_000, 2 * MIN, 3 * MIN, v.HOLDER_DONE_RELEASE_MS - 1_000]) {
    const d = v.decideHolderAction('done', stalledMs)
    check(d.action === 'none',
      `вердикт «done» при молчании ${Math.round(stalledMs / 1000)} с — ход НЕ отпускается (это может быть окно)`)
  }
  check(v.decideHolderAction('gone', 30_000).action === 'error',
    'а «gone» работает сразу: у ComfyUI про такую задачу нет вообще никаких записей')
  check(v.HOLDER_DONE_RELEASE_MS > v.HOLDER_VERIFY_STALL_MS,
    'порог для «done» строже порога сверки — иначе многопрогонные режимы роняются на первом окне')
}

/* ── 3. ГЛАВНЫЙ инвариант: живую задачу шлюз не убивает никогда ── */
{
  for (const stalledMs of [2 * MIN, 30 * MIN, 3 * 60 * MIN, 10 * 60 * MIN]) {
    const f = { hasPromptId: true, stalledMs, fromPreviousSession: false }
    const a = v.decideHolderAction('alive', stalledMs)
    check(a.action === 'none' && v.shouldVerifyHolder(f, NOW, 0) === true,
      `молчание ${Math.round(stalledMs / MIN)} мин: вердикт «alive» → ход не снимается`)
  }
}

/* ── 4. задача из прошлого запуска проверяется сразу ── */
{
  const restored = { hasPromptId: true, stalledMs: 0, fromPreviousSession: true }
  check(v.shouldVerifyHolder(restored, NOW, 0) === true,
    'пришла из прошлого запуска — сверяем сразу, порог «молчит 2 минуты» не ждём')
  check(v.holderVerifyDelayMs(restored, NOW, 0) <= 0,
    'задержка до проверки — нулевая')
}

/* ── 5. без prompt_id к ComfyUI не идём (у шлюза свой путь для такого случая) ── */
{
  const noPrompt = { hasPromptId: false, stalledMs: 10 * MIN, fromPreviousSession: false }
  check(Number.isFinite(v.holderVerifyDelayMs(noPrompt, NOW, 0)) === false,
    'у задачи нет prompt_id — спрашивать ComfyUI не о чем')
  check(v.shouldVerifyHolder(noPrompt, NOW, 0) === false,
    'и сверка не запускается')
}

/* ── 6. ComfyUI не дёргают чаще порога ── */
{
  const stalled = { hasPromptId: true, stalledMs: 10 * MIN, fromPreviousSession: false }
  check(v.shouldVerifyHolder(stalled, NOW, NOW - 5_000) === false,
    'спрашивали 5 с назад — второй раз не идём')
  check(v.shouldVerifyHolder(stalled, NOW, NOW - v.HOLDER_VERIFY_RETRY_MS - 1_000) === true,
    'порог интервала пройден — спрашиваем снова')
}

/* ── 7. пороги не уехали в опасную сторону ── */
check(v.HOLDER_VERIFY_STALL_MS >= 90_000,
  `порог молчания не меньше 90 с (сейчас ${v.HOLDER_VERIFY_STALL_MS / 1000} с): иначе снимаем легитимные долгие прогоны`)
check(v.HOLDER_VERIFY_STALL_MS <= 5 * 60_000,
  `порог молчания не больше 5 мин (сейчас ${v.HOLDER_VERIFY_STALL_MS / 1000} с): иначе очередь стоит до сторожа в 3 часа`)
check(v.HOLDER_DONE_RELEASE_MS >= 5 * 60_000,
  `порог «done» не меньше 5 мин (сейчас ${v.HOLDER_DONE_RELEASE_MS / 1000} с): пауза между окнами Refine/Tessera бывает длинной`)
check(v.HOLDER_DONE_RELEASE_MS <= 15 * 60_000,
  `порог «done» не больше 15 мин (сейчас ${v.HOLDER_DONE_RELEASE_MS / 1000} с): иначе фантом снова держит очередь почти до сторожа`)

console.log(fails === 0
  ? '\n[comfy-turn-verdict] OK — ход снимается только по фактам ComfyUI и никогда у живой задачи.'
  : `\n[comfy-turn-verdict] ПРОВАЛ: ${fails}`)
process.exit(fails === 0 ? 0 : 1)
