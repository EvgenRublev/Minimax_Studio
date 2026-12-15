#!/usr/bin/env node
/**
 * (правка 1378) Офлайн-тест установки STT-рантайма из студии.
 *
 * Проверяем:
 *   1. Пины (версия, архив, sha256, URL) совпадают с install/install.ps1 —
 *      установщик и кнопка в настройках не разъедутся.
 *   2. Настоящий performSttRuntimeInstall скачивает синтетический tar.gz с
 *      локального HTTP-сервера, сверяет sha256, распаковывает tar.exe и кладёт
 *      в stt/: DLL (кроме ggml-vulkan.dll), contract.json и licenses; models/
 *      из архива не копируется, пользовательская папка models создаётся.
 *      transcribe.dll (финальный маркер) появляется только при успехе.
 *   3. Неверная sha256 и HTTP 404 дают errorCode checksum/http и не оставляют
 *      transcribe.dll и временный `.runtime-install`.
 *
 * Живой stt/ и сеть не трогаются: всё в os.tmpdir и на 127.0.0.1.
 * Без tar.exe поведенческая часть печатает SKIP (пины всё равно проверяются).
 *
 * Запуск: runtime\node.exe scripts\stt-runtime-test.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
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

const m = loadTs(path.join(ROOT, 'src/lib/stt-runtime-install.ts'))
let pass = 0
let failed = 0
const ok = (cond, name) => {
  if (cond) { pass++; console.log(`  OK   ${name}`) }
  else { failed++; console.error(`  FAIL ${name}`) }
}

// ── 1. Пины против установщика ─────────────────────────────────────────────
const inst = fs.readFileSync(path.join(ROOT, 'install/install.ps1'), 'utf-8')
const expUrl = 'https://github.com/handy-computer/transcribe.cpp/releases/download/v' +
  m.STT_RUNTIME_VERSION + '/' + m.STT_RUNTIME_ASSET
ok(m.STT_RUNTIME_VERSION === '0.1.3', `версия рантайма ${m.STT_RUNTIME_VERSION}`)
ok(m.STT_RUNTIME_ASSET === 'transcribe-native-0.1.3-windows-x86_64-cpu-vulkan.tar.gz',
  'имя архива transcribe.cpp закреплено')
ok(/^[0-9a-f]{64}$/.test(m.STT_RUNTIME_SHA256), 'sha256 — 64 hex-символа')
ok(m.STT_RUNTIME_URL === expUrl, 'URL собирается из версии и имени архива')
ok(inst.includes(`$sttVersion = '${m.STT_RUNTIME_VERSION}'`),
  'install.ps1: та же версия STT')
ok(inst.includes(`$sttAsset = '${m.STT_RUNTIME_ASSET}'`),
  'install.ps1: тот же архив STT')
ok(inst.includes(`$sttSha = '${m.STT_RUNTIME_SHA256}'`),
  'install.ps1: та же sha256 STT')
ok(inst.includes("https://github.com/handy-computer/transcribe.cpp/releases/download/v"),
  'install.ps1: тот же репозиторий/релиз transcribe.cpp')

// ── 2/3. Поведенческая часть ───────────────────────────────────────────────
function findTar() {
  if (process.platform === 'win32') {
    const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    if (fs.existsSync(exe)) return exe
  }
  return 'tar'
}
const tar = findTar()
let tarOk = false
try {
  const v = spawnSync(tar, ['--version'], { encoding: 'utf8', timeout: 15_000 })
  tarOk = v.status === 0
} catch { /* нет tar */ }

if (!tarOk) {
  console.log('  SKIP поведенческая часть: tar недоступен (Windows 10 1803+ нужен System32\\tar.exe)')
} else {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stt-runtime-test-'))
  let server = null
  try {
    const stage = path.join(tmp, 'stage')
    const bundleName = 'transcribe-native-0.1.3-windows-x86_64-cpu-vulkan'
    const bundle = path.join(stage, bundleName)
    fs.mkdirSync(path.join(bundle, 'licenses'), { recursive: true })
    fs.mkdirSync(path.join(bundle, 'models'), { recursive: true })
    fs.writeFileSync(path.join(bundle, 'transcribe.dll'), 'TRANSCRIBE-DLL')
    fs.writeFileSync(path.join(bundle, 'ggml.dll'), 'GGML')
    fs.writeFileSync(path.join(bundle, 'ggml-cpu-test.dll'), 'CPU')
    fs.writeFileSync(path.join(bundle, 'ggml-vulkan.dll'), 'VULKAN')
    fs.writeFileSync(path.join(bundle, 'contract.json'), '{"ok":true}')
    fs.writeFileSync(path.join(bundle, 'licenses', 'LICENSE.txt'), 'MIT')
    fs.writeFileSync(path.join(bundle, 'models', 'should-not-copy.bin'), 'MODEL')

    const archive = path.join(tmp, 'runtime-test.tar.gz')
    const made = spawnSync(tar, ['-czf', archive, '-C', stage, bundleName], { encoding: 'utf8', timeout: 60_000 })
    ok(made.status === 0 && fs.existsSync(archive), 'синтетический tar.gz собран')
    const archiveBuf = fs.readFileSync(archive)
    const sha = crypto.createHash('sha256').update(archiveBuf).digest('hex')

    server = http.createServer((req, res) => {
      if (req.url === '/runtime-test.tar.gz') {
        res.writeHead(200, {
          'Content-Type': 'application/gzip',
          'Content-Length': archiveBuf.length,
          'Connection': 'close',
        })
        res.end(archiveBuf)
      } else {
        res.writeHead(404, { 'Connection': 'close' })
        res.end('not found')
      }
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}`
    const freshState = () => ({ running: false, step: 'idle', percent: 0, downloaded: 0, total: 0, version: '' })

    // 2) Успешная установка
    const okDir = path.join(tmp, 'stt-ok')
    const stOk = freshState()
    const okRes = await m.performSttRuntimeInstall(okDir, stOk, {
      url: `${base}/runtime-test.tar.gz`, sha256: sha, version: '0.1.3', asset: 'runtime-test.tar.gz',
    })
    ok(okRes === true, 'скачивание + проверка sha256 + распаковка + установка = true')
    ok(stOk.running === false && stOk.step === 'done' && stOk.percent === 100, 'состояние: done, 100%, не running')
    ok(stOk.total === archiveBuf.length && stOk.downloaded === archiveBuf.length, 'прогресс: total/downloaded = размер архива')
    ok(m.sttRuntimeInstalled(okDir) === true, 'sttRuntimeInstalled видит transcribe.dll')
    ok(fs.readFileSync(path.join(okDir, 'transcribe.dll'), 'utf-8') === 'TRANSCRIBE-DLL',
      'transcribe.dll установлен с содержимым из архива')
    ok(fs.existsSync(path.join(okDir, 'ggml.dll')) && fs.existsSync(path.join(okDir, 'ggml-cpu-test.dll')),
      'остальные DLL из архива установлены')
    ok(!fs.existsSync(path.join(okDir, 'ggml-vulkan.dll')), 'ggml-vulkan.dll (74 МБ) не установлен — CPU-бэкенд')
    ok(fs.existsSync(path.join(okDir, 'contract.json')) && fs.existsSync(path.join(okDir, 'licenses', 'LICENSE.txt')),
      'contract.json и licenses перенесены')
    ok(fs.existsSync(path.join(okDir, 'models')) && !fs.existsSync(path.join(okDir, 'models', 'should-not-copy.bin')),
      'stt/models создан, models из архива НЕ скопирован')
    ok(!fs.existsSync(path.join(okDir, '.runtime-install')), 'временный .runtime-install удалён')

    // 3) Неверная sha256
    const badDir = path.join(tmp, 'stt-bad-sha')
    const stBad = freshState()
    const badRes = await m.performSttRuntimeInstall(badDir, stBad, {
      url: `${base}/runtime-test.tar.gz`, sha256: '0'.repeat(64), version: '0.1.3', asset: 'runtime-test.tar.gz',
    })
    ok(badRes === false && stBad.step === 'error' && stBad.errorCode === 'checksum',
      'неверная sha256 → errorCode=checksum')
    ok(!fs.existsSync(path.join(badDir, 'transcribe.dll')), 'при ошибке sha256 transcribe.dll НЕ установлен')
    ok(!fs.existsSync(path.join(badDir, '.runtime-install')), 'при ошибке временный каталог удалён')

    // 3b) HTTP 404
    const httpDir = path.join(tmp, 'stt-404')
    const stHttp = freshState()
    const httpRes = await m.performSttRuntimeInstall(httpDir, stHttp, {
      url: `${base}/missing.tar.gz`, sha256: sha, version: '0.1.3', asset: 'runtime-test.tar.gz',
    })
    ok(httpRes === false && stHttp.errorCode === 'http', 'HTTP 404 → errorCode=http')
    ok(!fs.existsSync(path.join(httpDir, 'transcribe.dll')), 'при 404 transcribe.dll НЕ установлен')
  } finally {
    if (server) {
      try { server.closeAllConnections?.() } catch { /* ignore */ }
      await new Promise((resolve) => server.close(() => resolve()))
    }
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

if (failed) {
  console.error(`\nstt-runtime-test: ПРОВАЛЕНО ${failed} из ${pass + failed}`)
  process.exit(1)
}
console.log(`\nstt-runtime-test: PASS=${pass} FAIL=0`)
