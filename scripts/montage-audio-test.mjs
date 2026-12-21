#!/usr/bin/env node
// (правка 1423) Регресс: аудио, отделённое от видео монтажки, должно длиться
// ровно столько же, сколько видео. Иначе на стыке двух клипов — провал.
// Гоняет настоящий POST /api/montage/audio и ffmpeg, без студии и ComfyUI.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { transformSync } = require('next/dist/build/swc')
const root = path.resolve(import.meta.dirname, '..')
const ffmpeg = path.join(root, 'runtime', 'ffmpeg', 'ffmpeg.exe')
const ffprobe = path.join(root, 'runtime', 'ffmpeg', 'ffprobe.exe')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'montage-audio-test-'))
process.env.MONTAGE_AUDIO_DIR = path.join(dir, 'audio')
fs.mkdirSync(process.env.MONTAGE_AUDIO_DIR, { recursive: true })

const run = (...args) => execFileSync(ffmpeg, ['-nostdin', '-v', 'error', ...args], { cwd: dir, timeout: 30000 })
const probe = (file) => JSON.parse(execFileSync(ffprobe, [
  '-v', 'error', '-show_entries', 'format=duration:stream=codec_type,duration', '-of', 'json',
  path.isAbsolute(file) ? file : path.join(dir, file),
], { encoding: 'utf8' }))

function loadTs(file) {
  const filename = path.join(root, 'src', file + '.ts')
  const out = transformSync(fs.readFileSync(filename, 'utf8'), {
    filename, jsc: { parser: { syntax: 'typescript' }, target: 'es2022' }, module: { type: 'commonjs' },
  })
  const mod = { exports: {} }
  const resolve = (name) => {
    if (name === '@/lib/app-config') return { getAppConfig: () => ({ outputDir: dir }) }
    if (name === '@/lib/thumb') return { resolveFfmpeg: async () => ffmpeg }
    if (name === '@/lib/gallery-folders') return { sanitizeFolderPath: (v) => String(v || '').replace(/^\/+|\/+$/g, '') }
    if (name === '@/lib/i18n/server') return { st: (msg, params) => msg.replace(/\{\{p\d+\}\}/g, (m) => params?.[m.slice(2, -2)] ?? '') }
    if (name === '@/lib/video-probe') return {
      resolveFfprobe: async () => ffprobe,
      probeHasAudio: async (f) => probe(f).streams?.some((s) => s.codec_type === 'audio') ?? false,
    }
    if (name === '@/lib/local-request-guard') return { localRequestGuard: () => null }
    if (name === '@/lib/multipart-stream') return {
      readFirstMultipartPart: async () => null,
      MultipartParseError: class MultipartParseError extends Error {},
    }
    if (name.startsWith('@/lib/')) return loadTs(name.slice(2))
    return require(name)
  }
  new Function('exports', 'require', 'module', out.code ?? out)(mod.exports, resolve, mod)
  return mod.exports
}

const pcmOf = (file) => execFileSync(ffmpeg, [
  '-nostdin', '-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', '48000', '-f', 's16le', '-',
], { maxBuffer: 64 * 1024 * 1024 })
const tailRms = (pcm, seconds = 0.03) => {
  const s = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.length / 2))
  const n = Math.min(s.length, Math.round(48000 * seconds))
  let sum = 0
  for (let i = s.length - n; i < s.length; i++) sum += s[i] * s[i]
  return Math.sqrt(sum / n)
}

try {
  const { POST } = loadTs('app/api/montage/audio/route')
  const post = (body) => POST(new Request('http://localhost/api/montage/audio', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }))

  // Клип 1.0 с видео и ~0.98 с звука — как H3-ролик, где аудио чуть короче видео.
  run('-f', 'lavfi', '-i', 'color=c=green:s=64x48:r=24:d=1',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.98',
    '-map', '0:v', '-map', '1:a', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-t', '1', 'short.mp4')
  const before = probe('short.mp4')
  const vDur = Number(before.streams.find((s) => s.codec_type === 'video').duration)
  const aDur = Number(before.streams.find((s) => s.codec_type === 'audio').duration)
  assert.ok(vDur > 0.99 && aDur < vDur - 0.005 && aDur / vDur >= 0.9,
    `подготовка теста: видео ${vDur} с, аудио ${aDur} с`)

  const res = await post({ fromVideo: { name: 'short.mp4' } })
  const data = await res.json()
  assert.equal(res.status, 200, data.error)
  assert.ok(typeof data.file === 'string' && data.file.endsWith('.m4a'), 'получен m4a')
  const out = path.join(process.env.MONTAGE_AUDIO_DIR, data.file)
  const after = probe(out)
  const gotDur = Number(after.format.duration)
  assert.ok(Math.abs(gotDur - vDur) < 0.0005, `длина аудио ${gotDur} с должна совпасть с видео ${vDur} с`)
  assert.ok(Math.abs(Number(data.duration) - gotDur) < 0.0005, 'duration в ответе = реальной длительности файла')
  const pcm = pcmOf(out)
  const seconds = pcm.length / 2 / 48000
  assert.ok(Math.abs(seconds - vDur) < 0.01, `декодированное аудио ${seconds} с`)
  assert.ok(tailRms(pcm) > 500, `в последних 30 мс есть звук, а не тишина (RMS ${tailRms(pcm).toFixed(0)})`)

  // Два таких клипа встык через настоящий рендер: на стыке (около 1.0 с)
  // звук не должен пропадать — в старом варианте тут было ~20 мс тишины.
  const { POST: renderPOST } = loadTs('app/api/montage/render/route')
  const rr = await renderPOST(new Request('http://localhost/api/montage/render', {
    method: 'POST',
    body: JSON.stringify({
      seq: { codec: 'cpu', fps: 24 },
      inputs: [{ name: 'short.mp4', vol: 0 }, { name: 'short.mp4', vol: 0 }],
      audios: [{ file: data.file, at: 0, vol: 1 }, { file: data.file, at: 1, vol: 1 }],
    }),
  }))
  const rd = await rr.json()
  assert.equal(rr.status, 200, rd.error)
  const rpcm = pcmOf(path.join(dir, rd.filename))
  const rs = new Int16Array(rpcm.buffer, rpcm.byteOffset, Math.floor(rpcm.length / 2))
  const from = Math.round(48000 * 0.982)
  const to = Math.round(48000 * 0.998)
  let sum = 0
  for (let i = from; i < to; i++) sum += rs[i] * rs[i]
  const bridgeRms = Math.sqrt(sum / (to - from))
  assert.ok(bridgeRms > 500, `на стыке клипов 1.0 с есть звук (RMS ${bridgeRms.toFixed(0)})`)

  // Если звук сильно короче (здесь 0.5 с против 1 с), растягивать нельзя —
  // добиваем тишиной, но длина всё равно ровно по видео.
  run('-f', 'lavfi', '-i', 'color=c=blue:s=64x48:r=24:d=1',
    '-f', 'lavfi', '-i', 'sine=frequency=660:duration=0.5',
    '-map', '0:v', '-map', '1:a', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-t', '1', 'half.mp4')
  const resHalf = await post({ fromVideo: { name: 'half.mp4' } })
  const dataHalf = await resHalf.json()
  assert.equal(resHalf.status, 200, dataHalf.error)
  const gotHalf = probe(path.join(process.env.MONTAGE_AUDIO_DIR, dataHalf.file))
  assert.ok(Math.abs(Number(gotHalf.format.duration) - 1) < 0.0005, 'сильно короткое аудио добито тишиной до длины видео')

  console.log(`OK: аудио из видео — ${aDur.toFixed(3)} с → ${gotDur.toFixed(3)} с (видео ${vDur.toFixed(3)} с), хвост звучит; короткий звук добит тишиной`)
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}
