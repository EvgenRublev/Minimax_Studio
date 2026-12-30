#!/usr/bin/env node
/**
 * (правка 1316) Регресс-тест выбора источника для карточек «Доски».
 *
 * Жалоба: «на доске как будто всё равно отображаются сжатые картинки при
 * приближении, хотя правили уже раза два». Прежние правки (1292 — считать в
 * реальных пикселях экрана, 1308 — опустить порог оригинала до 480 px) делались
 * без теста, поэтому арифметика снова уезжала. Здесь проверяются три вещи:
 *
 *  1. таблица выбора из src/lib/board-media-size.ts (оригинал vs превью и
 *     ширина запроса), включая фактор интерфейса и dpr;
 *  2. правило «запоминать только ТОЧНУЮ ширину файла» — иначе потолок запроса
 *     замораживается на первом же превью и качество уже не вырастет;
 *  3. что ffmpeg-фильтр постера НЕ растягивает кадр выше ширины файла — фильтр
 *     берётся из src/lib/thumb.ts и исполняется настоящим ffmpeg из runtime/.
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { createRequire } from 'module'
import { execFileSync } from 'child_process'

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

const m = loadTs(path.join(ROOT, 'src/lib/board-media-size.ts'))

let fails = 0
const check = (cond, msg) => {
  console.log((cond ? 'PASS  ' : 'FAIL  ') + msg)
  if (!cond) fails++
}

/* ── 1. таблица выбора ── */
{
  const pick = (o) => m.pickBoardMediaSource({ dpr: 1, uiScale: 1, natural: null, zoom: 1, ...o })

  const small = pick({ kind: 'image', worldWidth: 320, zoom: 1 })
  check(small.original === false && small.width === 640,
    `картинка 320 px при зуме 1 → превью с 2× запасом (${small.width})`)

  const mid = pick({ kind: 'image', worldWidth: 320, zoom: 2 })
  check(mid.original === true, 'картинка 640 экранных px → берётся оригинал файла')

  const capped = pick({ kind: 'image', worldWidth: 320, zoom: 1, natural: { width: 500, height: 280 } })
  check(capped.original === true,
    'файл 500 px шириной: превью просили бы 640 — перекодировать «в 1-в-1» смысла нет, берём оригинал')

  const under = pick({ kind: 'image', worldWidth: 320, zoom: 1, natural: { width: 1280, height: 720 } })
  check(under.original === false && under.width === 640,
    'файл 1280 px: превью 640 законно меньше файла — оставляем превью')

  const big = pick({ kind: 'image', worldWidth: 1200, zoom: 4 })
  check(big.original === true, 'крупная карточка на максимальном зуме — всегда оригинал')

  const video = pick({ kind: 'video', worldWidth: 640, zoom: 3, natural: { width: 854, height: 480 } })
  check(video.original === false && video.width === 854,
    `видео: постер не запрашивается шире самого ролика (запросили бы ${Math.round(640 * 3 * 2)}, просим ${video.width})`)

  const videoNoNat = pick({ kind: 'video', worldWidth: 1200, zoom: 4 })
  check(videoNoNat.width <= m.BOARD_THUMB_MAX_W,
    `без известных размеров запрос всё равно в потолке сервера (${videoNoNat.width} ≤ ${m.BOARD_THUMB_MAX_W})`)
  check(m.BOARD_VIDEO_PLAY_MIN_PX === 128,
    'порог живого видео в обзоре — 128 экранных px (1457)')
}

/* ── 2. фактор интерфейса и dpr участвуют ── */
{
  const webPrev = m.pickBoardMediaSource({ kind: 'image', worldWidth: 400, zoom: 1, dpr: 1, uiScale: 0.8, natural: null })
  const electron = m.pickBoardMediaSource({ kind: 'image', worldWidth: 400, zoom: 1, dpr: 1, uiScale: 1, natural: null })
  check(webPrev.original === false && electron.original === false
    && webPrev.width < electron.width,
    `CSS-zoom 0.8 в веб-превью учитывается: превью ${webPrev.width} px против ${electron.width} px в Electron`)
  const hidpi = m.pickBoardMediaSource({ kind: 'image', worldWidth: 240, zoom: 1, dpr: 2, uiScale: 1, natural: null })
  check(hidpi.original === true,
    'HiDPI (dpr 2): мелкая карточка всё равно получает оригинал — экранных-то пикселей вдвое больше')
}

/* ── 3. запоминаем только точную ширину файла ── */
{
  const key = 'output||clip.png'
  check(m.noteMediaSize(key, 512, 288, 800) === true,
    'просили 800, пришёл кадр 512 — значит файл и есть 512, записываем')
  check(m.noteMediaSize('output||other.png', 800, 450, 800) === false,
    'просили 800, пришёл кадр 800 — файл может быть шире, потолок не замораживаем')
  check(m.noteMediaSize('output||wide.png', 2560, 1440, 0) === true,
    'просили оригинал (0) — naturalWidth это настоящий размер файла')
  const known = m.getMediaSize(key)
  check(!!known && known.width === 512, 'кэш отдаёт записанный размер')
}

/* ── 4. ffmpeg-постер не растягивается (исполняем настоящий бинарь) ── */
{
  const src = fs.readFileSync(path.join(ROOT, 'src/lib/thumb.ts'), 'utf-8')
  const line = src.split(/\r?\n/).find((l) => l.includes('scale=trunc(min(iw'))
  if (!line) {
    check(false, 'thumb.ts: фильтр постера не найден — правка 1316 потеряна')
  } else {
    // берём ФИЛЬТР ИЗ КОДА: текст между бэктиками, «\\» схлопываем в «\»,
    // подставляем ширину — ровно то, что уйдёт в ffmpeg аргументом
    const tmpl = line.slice(line.indexOf('`') + 1, line.lastIndexOf('`'))
    const mkFilter = (w) => tmpl.replace(/\\\\/g, '\\').replace(/\$\{width\}/g, String(w))
    const bin = path.join(ROOT, 'runtime', 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
    const probe = path.join(ROOT, 'runtime', 'ffmpeg', process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe')
    if (!fs.existsSync(bin) || !fs.existsSync(probe)) {
      console.log('SKIP  ffmpeg в runtime/ не найден — проверку фильтра пропускаю')
    } else {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-poster-'))
      const clip = path.join(dir, 'clip.mp4')
      try {
        execFileSync(bin, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi',
          '-i', 'testsrc=size=854x480:rate=8:duration=1', '-frames:v', '8', '-pix_fmt', 'yuv420p', clip],
        { timeout: 60_000 })
        const posterWidth = (requested) => {
          const jpg = path.join(dir, `p${requested}.jpg`)
          execFileSync(bin, ['-hide_banner', '-loglevel', 'error', '-ss', '0', '-i', clip,
            '-frames:v', '1', '-vf', mkFilter(requested), '-f', 'image2', '-vcodec', 'mjpeg', '-q:v', '4', jpg],
          { timeout: 60_000 })
          const out = execFileSync(probe, ['-v', 'error', '-select_streams', 'v:0',
            '-show_entries', 'stream=width', '-of', 'csv=p=0', jpg], { encoding: 'utf8' })
          return Number(String(out).trim())
        }
        console.log(`  фильтр из thumb.ts: ${mkFilter(1920)}`)
        check(posterWidth(1920) === 854, 'запрос 1920 для ролика 854 px → кадр остаётся 854, без серверного апскейла')
        check(posterWidth(640) === 640, 'запрос 640 → законное уменьшение до 640')
      } catch (err) {
        check(false, `проверка ffmpeg-фильтра не выполнена: ${String(err && err.message).slice(0, 140)}`)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }
  }
}

console.log(fails === 0
  ? '\n[board-media-size] OK — карточка просит ровно столько пикселей, сколько может показать.'
  : `\n[board-media-size] ПРОВАЛ: ${fails}`)
process.exit(fails === 0 ? 0 : 1)
