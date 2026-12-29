#!/usr/bin/env node
// (правка 1411) Проверка POST и реального FFmpeg без запуска студии и ComfyUI.
// runtime\node.exe scripts\montage-render-test.mjs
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
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'montage-test-'))
const run = (...args) => execFileSync(ffmpeg, ['-nostdin', '-v', 'error', ...args], { cwd: dir, timeout: 15000 })

function loadTs(file) {
  const filename = path.join(root, 'src', file + '.ts')
  const out = transformSync(fs.readFileSync(filename, 'utf8'), {
    filename, jsc: { parser: { syntax: 'typescript' }, target: 'es2022' }, module: { type: 'commonjs' },
  })
  const mod = { exports: {} }
  const resolve = (name) => {
    if (name === '@/lib/app-config') return { getAppConfig: () => ({ outputDir: dir }) }
    if (name === '@/lib/thumb') return { resolveFfmpeg: async () => ffmpeg }
    if (name === '@/lib/gallery-folders') return { sanitizeFolderPath: () => '' }
    if (name === '@/lib/i18n/server') return { st: (msg, params) => msg.replace('{{p1}}', params?.p1 ?? '') }
    if (name.startsWith('@/lib/montage-')) return loadTs(name.slice(2))
    return require(name)
  }
  new Function('exports', 'require', 'module', out.code ?? out)(mod.exports, resolve, mod)
  return mod.exports
}

try {
  process.env.MONTAGE_AUDIO_DIR = dir
  const { POST } = loadTs('app/api/montage/render/route')
  const post = (params) => POST(new Request('http://localhost/api/montage/render', {
    method: 'POST', body: JSON.stringify({ seq: { codec: 'cpu', fps: 24 }, ...params }),
  }))
  async function render(params, count) {
    const response = await post(params)
    const body = await response.json()
    assert.equal(response.status, 200, body.error)
    const frames = run('-i', body.filename, '-vf', 'scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-')
    assert.equal(frames.length / 3, count, `ожидалось ${count} кадров`)
    const pcm = run('-i', body.filename, '-ac', '1', '-ar', '8000', '-f', 's16le', '-')
    assert.ok(Math.abs(pcm.length / 16000 - count / 24) < 0.05, 'длина звуковой дорожки')
    return { rgb: (i) => [...frames.subarray(i * 3, i * 3 + 3)], pcm }
  }
  for (const color of ['red', 'blue']) {
    run('-f', 'lavfi', '-i', `color=c=${color}:s=64x48:r=24:d=1`, '-c:v', 'libx264', `${color}.mp4`)
  }
  run('-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', 'tone.wav')
  const inputs = [{ name: 'red.mp4' }]
  const layers = [{ name: 'blue.mp4', at: 1.25, speed: 2 }]
  const audios = [{ file: 'tone.wav', at: 1.5, trimStart: 0.25, trimEnd: 0.75 }]
  assert.equal((await post({ audios })).status, 400)
  const base = await render({ inputs }, 24)
  assert.ok(base.rgb(10)[0] > 200)
  const curves = { master: [[1, .4]], r: [[.5, .5]] }
  const corrected = await render({ inputs: [{ ...inputs[0], fx: { curves } }] }, 24)
  assert.ok(corrected.rgb(10)[0] < 150, 'нейтральная опора R не отменяет общую кривую RGB')
  const before = await render({ inputs: [{ ...inputs[0], fx: { curves, bypassed: { curves: true } } }] }, 24)
  assert.deepEqual(before.rgb(10), base.rgb(10), 'отключённые кривые не меняют цвет')
  const mixed = await render({ inputs, layers, audios }, 48)
  assert.ok(mixed.rgb(10)[0] > 200, 'V1')
  assert.ok(mixed.rgb(27).every(c => c < 10), 'чёрный промежуток')
  assert.ok(mixed.rgb(37)[2] > 200, 'V2 за концом V1')
  assert.ok(mixed.rgb(45).every(c => c < 10), 'после V2 остался только звук')
  const sound = new Int16Array(mixed.pcm.buffer, mixed.pcm.byteOffset, mixed.pcm.length / 2)
  assert.ok(sound.slice(14400, 15200).some(v => Math.abs(v) > 500), 'тон на 1.8–1.9 с')
  const upper = await render({ inputs: [], layers }, 42)
  assert.ok(upper.rgb(5).every(c => c < 10) && upper.rgb(36)[2] > 200, 'пустая V1')
  const extended = await render({ inputs, layers }, 42)
  assert.ok(extended.rgb(36)[2] > 200, 'слой без звука продлевает обе дорожки')
  const tr = { type: 'fade', dur: 0.25 }
  const chain = await render({ inputs: [{ name: 'red.mp4', tr }, { name: 'blue.mp4', tr }, ...inputs] }, 60)
  assert.ok(chain.rgb(30)[2] > 200 && chain.rgb(52)[0] > 200, 'два последовательных перехода')
  console.log('OK: монтаж — V1, V2, кривые, паузы, скорость, подрезка, звук, пустая V1, переходы, проверка входов')
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}
