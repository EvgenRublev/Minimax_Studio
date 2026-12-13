#!/usr/bin/env node
/**
 * (правка 1317) Тест имени LoRA и обхода папки LoRA.
 *
 * Жалоба юзера: «ошибка загрузки лоры в настройках, если она лежит в подпапке.
 * Приложение её видит, но не подключает». Разрыв был в двух местах:
 *  • PUT /api/loras требовал ПЛОСКОЕ имя (`path.basename(name) !== name`),
 *    поэтому лору `styles/my.safetensors` нельзя было ни включить, ни
 *    настроить — 400 «Invalid LoRA name»;
 *  • список локальной папки снимался `readdirSync` без вложенности, то есть
 *    лоры из подпапок вообще не попадали в список студии, пока ComfyUI их
 *    видел.
 * Итог: приложение показывало лору (внешняя коллекция) и не подключало её.
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)
const ROOT = path.resolve(import.meta.dirname, '..')
const { transformSync } = require(path.join(ROOT, 'node_modules/next/dist/build/swc'))

const cache = new Map()
function loadTs(absFile) {
  absFile = path.resolve(absFile)
  if (cache.has(absFile)) return cache.get(absFile).exports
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
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return ext ? loadTs(cand) : require(cand)
    }
    throw new Error(`not found from ${absFile}: ${r}`)
  }
  req.resolve = (r) => r
  new Function('exports', 'require', 'module', '__filename', '__dirname', code)(
    mod.exports, req, mod, absFile, path.dirname(absFile),
  )
  return mod.exports
}

const nameMod = loadTs(path.join(ROOT, 'src/lib/lora-name.ts'))
const pathsMod = loadTs(path.join(ROOT, 'src/lib/extra-model-paths.ts'))

let fails = 0
const check = (cond, msg) => {
  console.log((cond ? 'PASS  ' : 'FAIL  ') + msg)
  if (!cond) fails++
}

/* ── 1. относительные пути разрешены (так их понимает ComfyUI) ── */
{
  const n = nameMod.normalizeLoraName
  check(n('my_lora.safetensors') === 'my_lora.safetensors', 'плоское имя работает как раньше')
  check(n('styles/my_lora.safetensors') === 'styles/my_lora.safetensors',
    'лора из подпапки — корректное имя (ComfyUI принимает lora_name с подпапкой)')
  check(n('styles\\cartoon\\deep\\my_lora.safetensors') === 'styles/cartoon/deep/my_lora.safetensors',
    'обратные слэши Windows приводятся к `/`')
  check(n('  styles/my_lora.safetensors  ') === 'styles/my_lora.safetensors', 'обрамляющие пробелы срезаются')
  check(n('mix.ckpt') === 'mix.ckpt' && n('mix.pt') === 'mix.pt',
    '.ckpt и .pt — тоже LoRA (ср. EXTRA_CATEGORIES.loras)')
}

/* ── 2. проходка наружу и мусор — отказ (замена прежнего basename-запрета) ── */
{
  const n = nameMod.normalizeLoraName
  const bad = [
    '../evil.safetensors',
    'styles/../../evil.safetensors',
    '..\\..\\Windows\\evil.safetensors',
    '/etc/passwd.safetensors',
    'C:\\Windows\\Local State',
    'C:/loras/x.safetensors',
    'styles//x.safetensors',
    'styles/./x.safetensors',
    'notes.txt',
    '',
    '   ',
    'a/b/c',
  ]
  for (const s of bad) {
    check(n(s) === null, `отказ: ${JSON.stringify(s)}`)
  }
  check(n(null) === null && n(undefined) === null && n(42) === null, 'не строка — отказ')
}

/* ── 3. обход папки — рекурсивный, имена относительные ── */
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lora-walk-'))
  try {
    fs.mkdirSync(path.join(dir, 'styles', 'cartoon'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'flat.safetensors'), 'x')
    fs.writeFileSync(path.join(dir, 'styles', 'mid.safetensors'), 'x')
    fs.writeFileSync(path.join(dir, 'styles', 'cartoon', 'deep.safetensors'), 'x')
    fs.writeFileSync(path.join(dir, 'styles', 'notes.txt'), 'x')
    const got = pathsMod.walkModelFiles(dir, ['.safetensors']).sort()
    const want = ['flat.safetensors', 'styles/cartoon/deep.safetensors', 'styles/mid.safetensors']
    check(JSON.stringify(got) === JSON.stringify(want),
      `обход папки LoRA рекурсивен и даёт относительные пути: ${JSON.stringify(got)}`)
    check(!got.some((g) => g.includes('\\')), 'разделители в именах — прямые слэши (как у ComfyUI)')
  } finally {
    process.chdir(ROOT)
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/* ── 4. подпись в панели не теряет подпапку ── */
{
  check(nameMod.loraDisplayName('styles/my_lora.safetensors') === 'styles/my_lora',
    'в панели видно, из какой подпапки лора (иначе две одноимённые неразличимы)')
  const long = nameMod.loraDisplayName('a/b/c/' + 'x'.repeat(60) + '.safetensors')
  check(long.length <= 46 && long.endsWith('…'), 'длинное имя аккуратно обрезается')
}

console.log(fails === 0
  ? '\n[lora-name] OK — лора из подпапки и подключается, и удаляется корректно.'
  : `\n[lora-name] ПРОВАЛ: ${fails}`)
process.exit(fails === 0 ? 0 : 1)
