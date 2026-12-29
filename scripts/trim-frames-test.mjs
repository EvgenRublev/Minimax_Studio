#!/usr/bin/env node
/**
 * (правка 1434) Офлайн-тест точной обрезки видео по номерам кадров.
 *
 * Проверяет:
 *  1) кадровую арифметику [startFrame, endFrame) и зажимы полей;
 *  2) поведение на настоящем ffmpeg: синтетический 60-кадровый ролик
 *     (lossless x264 + звук), рез фильтрами из src/lib/trim-frames.ts даёт
 *     ровно кадры 10..34 (сверка framemd5 с исходником), в т.ч. без звука.
 *
 * Запуск: runtime\node.exe scripts\trim-frames-test.mjs
 */
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  clampTrimEndFrame,
  clampTrimStartFrame,
  exactTrimFilters,
  exactTrimPlan,
} from '../src/lib/trim-frames.ts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let pass = 0
let fail = 0
const check = (cond, label, hint) => {
  if (cond) {
    pass++
    console.log(`  OK   ${label}`)
  } else {
    fail++
    console.log(`  FAIL ${label}${hint ? ` — ${hint}` : ''}`)
  }
}

/* ───────────── 1. чистая кадровая арифметика ───────────── */
const p = exactTrimPlan(10, 35, 24)
check(!!p && p.frames === 25 && p.startSec === 10 / 24 && p.endSec === 35 / 24,
  'exactTrimPlan(10, 35, 24): 25 кадров, секунды = f/24')
check(exactTrimPlan(0, 124, 24)?.frames === 124, 'полный ролик = 124 кадра')
check(exactTrimPlan(10, 10, 24) === null, 'пустой диапазон отклонён')
check(exactTrimPlan(5, 10, 0) === null, 'fps=0 отклонён')
check(exactTrimPlan(1.5, 10, 24) === null, 'дробный номер кадра отклонён')
check(exactTrimPlan(-1, 10, 24) === null, 'отрицательный старт отклонён')
check(exactTrimPlan(10, 11, 24)?.frames === 1, 'диапазон в 1 кадр допустим')

check(clampTrimStartFrame(200, 100, 124) === 99, 'старт не перепрыгивает последний включённый кадр')
check(clampTrimStartFrame(-5, 100, 124) === 0, 'старт не уходит ниже нуля')
check(clampTrimStartFrame(10.6, 100, 124) === 11, 'старт округляется к ближайшему кадру')
check(clampTrimEndFrame(0, 10, 124) === 11, 'конец не становится раньше старта+1')
check(clampTrimEndFrame(999, 10, 124) === 124, 'конец не выходит за число кадров')

const exactFilters = exactTrimFilters(p)
check(exactFilters.vf === 'trim=start_frame=10:end_frame=35,setpts=PTS-STARTPTS',
  'видео-фильтр режет по НОМЕРАМ кадров start_frame/end_frame')
check(exactFilters.af === 'atrim=start=0.416667:end=1.458333,asetpts=PTS-STARTPTS',
  'аудио-фильтр режется по тем же границам и начинается с нуля')

/* ───────────── 2. настоящий ffmpeg: сверка кадров по хешам ───────────── */
function findFfmpeg() {
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
  const cands = [
    process.env.FFMPEG,
    path.join(ROOT, 'runtime', 'ffmpeg', exe),
    path.join(ROOT, 'upscale', 'bin', 'ffmpeg', 'bin', exe),
  ].filter(Boolean)
  for (const c of cands) if (fs.existsSync(c)) return c
  const probe = spawnSync(exe, ['-version'], { stdio: 'ignore' })
  return probe.status === 0 ? exe : null
}

const ffmpeg = findFfmpeg()
if (!ffmpeg) {
  console.log('  SKIP ffmpeg не найден — поведенческая часть пропущена (математика проверена)')
} else {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-frames-'))
  const src = path.join(dir, 'src.mkv')
  const noAudio = path.join(dir, 'noaudio.mkv')
  const out = path.join(dir, 'out.mp4')
  const outNa = path.join(dir, 'out-noaudio.mp4')
  let ffOk = true

  const run = (args) => {
    const r = spawnSync(ffmpeg, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
    if (r.status !== 0) {
      console.log(`  ffmpeg ошибка (${r.status}): ${(r.stderr || '').trim().split(/\r?\n/).slice(-3).join(' / ')}`)
      ffOk = false
    }
    return r
  }
  const hashes = (file) => execFileSync(ffmpeg, [
    '-v', 'error', '-i', file, '-map', '0:v:0', '-f', 'framemd5', '-',
  ], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
    .split(/\r?\n/)
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => l.trim().split(',').pop().trim())

  // 60 кадров 24 fps, lossless x264 + звук; содержимое кадров различается.
  let r = run([
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=24:duration=2.5',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2.5',
    '-frames:v', '60', '-shortest',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '0', '-pix_fmt', 'yuv420p',
    '-c:a', 'pcm_s16le', src,
  ])
  ffOk = ffOk && r.status === 0
  const srcHashes = ffOk ? hashes(src) : []
  check(srcHashes.length === 60, 'синтетический исходник: 60 кадров')

  // Тот же набор опций, что и в trim-роуте (кроме кодека — тут lossless,
  // чтобы сравнить хеши декодированных кадров с исходником).
  r = run([
    '-v', 'error', '-y', '-i', src,
    '-vf', exactFilters.vf, '-af', exactFilters.af,
    '-frames:v', String(p.frames),
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '0', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', out,
  ])
  ffOk = ffOk && r.status === 0
  const outHashes = ffOk ? hashes(out) : []
  check(outHashes.length === 25, 'результат: ровно 25 кадров (-frames:v + trim по номерам)')
  check(outHashes.join(',') === srcHashes.slice(10, 35).join(','),
    'кадры результата — ровно исходные 10..34, не соседние и не сдвинутые')

  // Видео без звука: тот же аудио-фильтр не должен ронять команду.
  r = run(['-v', 'error', '-y', '-i', src, '-an', '-c:v', 'copy', noAudio])
  ffOk = ffOk && r.status === 0
  r = run([
    '-v', 'error', '-y', '-i', noAudio,
    '-vf', exactFilters.vf, '-af', exactFilters.af,
    '-frames:v', String(p.frames),
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '0', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', outNa,
  ])
  ffOk = ffOk && r.status === 0
  const outNaHashes = ffOk ? hashes(outNa) : []
  check(outNaHashes.length === 25 && outNaHashes.join(',') === srcHashes.slice(10, 35).join(','),
    'видео без звука режется теми же кадрами 10..34')

  try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* временная папка */ }
}

console.log(`\n[trim-frames] ${fail ? 'FAIL' : 'PASS'}: ${pass} прошли, ${fail} провалились`)
process.exit(fail ? 1 : 0)
