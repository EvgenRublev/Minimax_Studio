#!/usr/bin/env node
/**
 * (правка 1269) Регресс-тест подмены аудиодорожки: окно аудио-рефа обязано
 * ограничивать ТОЛЬКО звук, но не видео.
 *
 * Так было в обращении юзера: «Референсы» + качество «Полное», заказано 19 с,
 * на выходе 5 с. В логе видно, что кадры посчитаны верно (план 447 кадров ≈
 * 18.6 с), а режется позже — серверным муксом оригинального звука: `-ss`/`-t`
 * с окном рефа (трим 1.99с → конец от 7-секундного файла ≈ 5 с) стояли в
 * ВЫХОДЕ вместе с `-shortest`, поэтому ffmpeg обрезал и видеопоток.
 *
 * По образцу .ps1-тестов установщика здесь берётся НАСТОЯЩИЙ блок аргументов
 * ffmpeg из src/lib/replace-video-audio.ts и прогоняется на реальном ffmpeg:
 *   видео 18 с (без звука) + аудио-реф 7 с, трим 1.99с → конец.
 *
 * Проверки:
 *   1) текстовые: нет `-shortest`, есть `-af apad`, выходной `-t` = videoDur,
 *      `-t` окна стоит ДО `-i` аудио (значит это опция ВХОДА);
 *   2) поведенческие: новые аргументы дают ролик ≈18 с и аудиодорожку ≈18 с;
 *   3) самопроверка: старый набор аргументов (min + `-shortest`) обрезает до
 *      <12 с — тест реально ловит баг, а не вечно зелёный.
 *
 * ffmpeg ищется в FFMPEG → upscale/bin/ffmpeg/bin/ffmpeg.exe → PATH. Без
 * ffmpeg тест печатает SKIP и не валит релиз (текстовые проверки всё равно
 * выполняются).
 */
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SRC = path.join(ROOT, 'src', 'lib', 'replace-video-audio.ts')

let pass = 0
let fail = 0
const ok = (label) => {
  pass++
  console.log(`  OK   ${label}`)
}
const bad = (label, hint) => {
  fail++
  console.log(`  FAIL ${label}${hint ? ` — ${hint}` : ''}`)
}
const check = (cond, label, hint) => (cond ? ok(label) : bad(label, hint))

// ─────────────────────────────────────────────────────────── текст исходника
const src = fs.readFileSync(SRC, 'utf8')

const start = src.indexOf('const args = [')
check(start >= 0, 'в replace-video-audio.ts найден блок `const args = [`')
if (start < 0) {
  console.log(`\n[audio-swap] PASS ${pass}  FAIL ${fail}`)
  process.exit(1)
}
// Массив аргументов: считаем вложенность скобок, строки/комментарии внутри
// массива скобок нет (значения — пути и флаги ffmpeg).
let depth = 0
let end = -1
for (let i = start + 'const args = '.length; i < src.length; i++) {
  const c = src[i]
  if (c === '[') depth++
  else if (c === ']') {
    depth--
    if (depth === 0) {
      end = i
      break
    }
  }
}
check(end > start, 'блок аргументов читается до закрывающей скобки')
if (end < 0) {
  console.log(`\n[audio-swap] PASS ${pass}  FAIL ${fail}`)
  process.exit(1)
}
const body = src.slice(start + 'const args = ['.length, end)

// 1) Текстовые инварианты.
check(!body.includes("'-shortest'"), 'нет `-shortest` (он обрывает вывод по короткому аудио)')
check(body.includes("'-af', 'apad'"), 'есть `-af apad` (короткий реф допивается тишиной)')
check(
  /'-t',\s*String\(Number\(videoDur\.toFixed/.test(body),
  'длительность вывода берётся из videoDur, а не из окна аудио',
)
check(
  !/Math\.min\(videoDur,\s*windowSec\)/.test(src),
  'нет min(длина видео, окно рефа) — оно резало видео',
)
const windowIdx = body.search(/\.\.\.\(windowSec\s*!==\s*null\s*\?\s*\['-t'/)
const audioInputIdx = body.indexOf("'-i', audioPath")
check(windowIdx >= 0, 'окно рефа задаётся через `-t` рядом с `-ss`')
check(
  windowIdx >= 0 && windowIdx < audioInputIdx,
  'это `-t` ДО `-i` аудио, значит ограничивает ВХОД (только звук)',
)

// 2) Собираем аргументы из исходника (те же строки, что видит приложение).
function buildArgs({ trimStart, windowSec, videoDur, videoPath, audioPath, tmpPath }) {
  // eslint-disable-next-line no-new-func
  return new Function(
    'trimStart',
    'windowSec',
    'videoDur',
    'videoPath',
    'audioPath',
    'tmpPath',
    `return [${body}]`,
  )(trimStart, windowSec, videoDur, videoPath, audioPath, tmpPath)
}

// ─────────────────────────────────────────────────────────────────── ffmpeg
function findBin(name) {
  const candidates = [
    process.env.FFMPEG,
    path.join(ROOT, 'upscale', 'bin', 'ffmpeg', 'bin', `${name}.exe`),
    `${name}.exe`,
    name,
  ].filter(Boolean)
  for (const c of candidates) {
    try {
      const r = spawnSync(c, ['-hide_banner', '-version'], { stdio: 'pipe', timeout: 30_000 })
      if (!r.error && r.status === 0) return c
    } catch {
      /* пробуем следующий */
    }
  }
  return null
}

const ffmpeg = findBin('ffmpeg')
const ffprobe = findBin('ffprobe')

function probeDuration(file) {
  if (ffprobe) {
    const out = execFileSync(
      ffprobe,
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file],
      { encoding: 'utf8', timeout: 60_000 },
    )
    const n = Number(String(out).trim())
    if (Number.isFinite(n)) return n
  }
  // Запасной вариант: Duration из stderr обычного ffmpeg.
  const r = spawnSync(ffmpeg, ['-hide_banner', '-i', file], { encoding: 'utf8', timeout: 60_000 })
  const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(String(r.stderr || ''))
  if (!m) return NaN
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
}

function probeAudioDuration(file) {
  if (!ffprobe) return null
  const out = execFileSync(
    ffprobe,
    [
      '-v',
      'error',
      '-select_streams',
      'a:0',
      '-show_entries',
      'stream=duration',
      '-of',
      'csv=p=0',
      file,
    ],
    { encoding: 'utf8', timeout: 60_000 },
  )
  const n = Number(String(out).trim())
  return Number.isFinite(n) ? n : null
}

console.log('')
if (!ffmpeg) {
  console.log('[audio-swap] SKIP поведенческая часть: ffmpeg не найден (FFMPEG / upscale/bin/ffmpeg/bin)')
} else {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-audioswap-'))
  const VIDEO = path.join(tmp, 'v18.mp4')
  const AUDIO = path.join(tmp, 'ref.wav')
  const VIDEO_DUR = 18
  const TRIM_START = 1.99
  const REF_LEN = 7

  try {
    // 18-секундное видео без звука + 7-секундный тон — как в логе юзера
    // («Audio Ref 1: обрезка 1.99с → конец»).
    execFileSync(
      ffmpeg,
      ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=24',
        '-t', String(VIDEO_DUR), '-an', VIDEO],
      { stdio: 'pipe', timeout: 180_000 },
    )
    execFileSync(
      ffmpeg,
      ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=440:duration=${REF_LEN}`, AUDIO],
      { stdio: 'pipe', timeout: 180_000 },
    )
    check(Math.abs(probeDuration(VIDEO) - VIDEO_DUR) < 0.5, `фикстуры готовы: видео ${VIDEO_DUR} с, реф ${REF_LEN} с`)

    const windowSec = REF_LEN - TRIM_START // ≈ 5.01 с — те самые «5 секунд»
    const args = buildArgs({
      trimStart: TRIM_START,
      windowSec,
      videoDur: probeDuration(VIDEO),
      videoPath: VIDEO,
      audioPath: AUDIO,
      tmpPath: path.join(tmp, 'new.mp4'),
    })
    check(
      args.filter((a) => a === '-t').length === 2,
      'в команде ровно два `-t`: окно (вход) и длина видео (выход)',
    )
    execFileSync(ffmpeg, [...args], { stdio: 'pipe', timeout: 180_000 })
    const newDur = probeDuration(path.join(tmp, 'new.mp4'))
    check(
      Math.abs(newDur - VIDEO_DUR) < 0.6,
      `видео осталось полной длины: ${newDur.toFixed(2)} с (план ${VIDEO_DUR} с)`,
      `получено ${newDur.toFixed(2)} с — окно аудио-рефа снова режет видео`,
    )
    const newAudio = probeAudioDuration(path.join(tmp, 'new.mp4'))
    check(
      newAudio === null || newAudio >= VIDEO_DUR - 0.6,
      `аудиодорожка покрывает всё видео (apad): ${newAudio === null ? '?' : newAudio.toFixed(2)} с`,
      newAudio !== null ? `дорожка оборвалась на ${newAudio.toFixed(2)} с` : undefined,
    )

    // Самопроверка: набор аргументов ДО правки 1269 резал видео. Если это
    // перестанет быть правдой — тест ничего не ловит.
    const legacy = path.join(tmp, 'old.mp4')
    execFileSync(
      ffmpeg,
      ['-hide_banner', '-loglevel', 'error', '-i', VIDEO, '-ss', String(TRIM_START), '-i', AUDIO,
        '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k',
        '-t', String(Math.min(VIDEO_DUR, windowSec)), '-shortest', '-movflags', '+faststart', '-y', legacy],
      { stdio: 'pipe', timeout: 180_000 },
    )
    const oldDur = probeDuration(legacy)
    check(
      oldDur < VIDEO_DUR - 6,
      `самопроверка: старый набор аргументов действительно обрезал до ${oldDur.toFixed(2)} с`,
      `старый набор дал ${oldDur.toFixed(2)} с — тест не ловит баг`,
    )
  } catch (err) {
    bad('прогон ffmpeg', String(err?.stderr || err?.message || err).slice(0, 400))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

console.log(`\n[audio-swap] PASS ${pass}  FAIL ${fail}`)
process.exit(fail ? 1 : 0)
