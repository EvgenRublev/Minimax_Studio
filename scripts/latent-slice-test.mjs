/**
 * (правка 1300) Офлайн-тест нарезки AV-латента при обрезке.
 *
 * Проверка WITHOUT GPU/ComfyUI: математика сетки 17k+5 ↔ 5k+2, снап границ
 * planLatentTrim, и байтовый round-trip sliceAvLatentSync на синтетическом
 * safetensors (шапка, смещения, содержимое совпадают со срезом источника).
 *
 * Запуск: runtime\node.exe --experimental-strip-types scripts\latent-slice-test.mjs
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  latentFramesFor,
  videoLatentT,
  planLatentTrim,
  sliceAvLatentSync,
} from '../src/lib/latent-slice.ts'

let failed = 0
const ok = (cond, name) => {
  if (cond) console.log(`  OK   ${name}`)
  else { failed++; console.error(`  FAIL ${name}`) }
}

/* ── 1. сетка ── */
ok(latentFramesFor(32) === 107, 'latentFramesFor(32) = 107')
ok(latentFramesFor(2) === 5, 'latentFramesFor(2) = 5')
ok(latentFramesFor(33) === -1, 'off-grid (33) отклонён')
ok(videoLatentT(107) === 32, 'videoLatentT(107) = 32')
ok(videoLatentT(5) === 2, 'videoLatentT(5) = 2')

/* ── 2. план ── */
const SRC = 107, TOK = 32, AST = Math.round(SRC * 5 / 3) // 178
const full = planLatentTrim({ srcFrames: SRC, latentTokens: TOK, audioSteps: AST, fps: 24, startSec: 0, endSec: SRC / 24 })
ok(full && full.startFrame === 0 && full.frames === 107 && full.tokens === 32 && full.tokenStart === 0 && !full.snapped,
  'полный диапазон → план без снапа, 107 кадров')

const mid = planLatentTrim({ srcFrames: SRC, latentTokens: TOK, audioSteps: AST, fps: 24, startSec: 2, endSec: 5 })
// a0=48 → j=3 (51); b0=clamp(120→107) = точный сеточный конец → снап только старта.
ok(mid && mid.startFrame === 51 && mid.frames === 56 && mid.endFrame === 107 && mid.snapped,
  'конец за границей: клампится в 107, старт снапнут на 51')

const snap = planLatentTrim({ srcFrames: SRC, latentTokens: TOK, audioSteps: AST, fps: 24, startSec: 2, endSec: 4.4 })
// a0=48 → j=3 (51, сдвиг 3 ✓); b0=106 → m=round((106-51-5)/17)=3 → end=51+56=107, сдвиг 1 ✓
ok(snap && snap.startFrame === 51 && snap.frames === 56 && snap.endFrame === 107 && snap.tokens === 17
  && snap.tokenStart === 15 && snap.audioStart === 85 && snap.audioLen === Math.round(107 * 5 / 3) - 85 && snap.snapped,
  'снап внутрь: 51→107 кадров, токены 15..32, аудио 85..178')

const headCut = planLatentTrim({ srcFrames: SRC, latentTokens: TOK, audioSteps: AST, fps: 24, startSec: 0.7, endSec: SRC / 24 })
// a0=17 → j=1 (17, сдвиг 0 ✓), m=5 → 17+90=107 ✓, tokens=27, tokenStart=5
ok(headCut && headCut.startFrame === 17 && headCut.frames === 90 && headCut.endFrame === 107 && headCut.tokens === 27 && headCut.tokenStart === 5,
  'подрезка головы на такт: 17→107')

ok(planLatentTrim({ srcFrames: 100, latentTokens: TOK, audioSteps: AST, fps: 24, startSec: 0, endSec: 4 }) === null,
  'mp4 не совпадает с латентом (100≠107) → отказ')
ok(planLatentTrim({ srcFrames: SRC, latentTokens: 33, audioSteps: AST, fps: 24, startSec: 0, endSec: 4 }) === null,
  'латент вне сетки 5k+2 → отказ')
ok(planLatentTrim({ srcFrames: SRC, latentTokens: TOK, audioSteps: 100, fps: 24, startSec: 0, endSec: SRC / 24 }) === null,
  'аудио-шагов меньше, чем нужно → отказ')

/* ── 3. байтовый round-trip ── */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lat-slice-'))
const src = path.join(dir, 'src.latent')
const dst = path.join(dir, 'dst.latent')

// video [1,2,32,2,2] F32: значение = токен*1000 + канал*10 + h*4 + w
// audio [1,1,178] F32: значение = шаг
const T = 32, HW = 2 * 2, C = 2
const vData = Buffer.alloc(1 * C * T * HW * 4)
{
  // порядок как у Comfy-латента [B,C,T,H,W]: канал вне, токен внутри
  let o = 0
  for (let c = 0; c < C; c++) for (let t = 0; t < T; t++) for (let h = 0; h < 2; h++) for (let w = 0; w < 2; w++) {
    vData.writeFloatLE(t * 1000 + c * 10 + h * 4 + w, o); o += 4
  }
}
const A = Math.round(SRC * 5 / 3)
const aData = Buffer.alloc(A * 4)
for (let s = 0; s < A; s++) aData.writeFloatLE(s, s * 4)

let header = {
  __metadata__: { minimax_av_latent: JSON.stringify({ fps: 24, vae: 'minimax_h3_video_vae_int8_convrot.safetensors', version: 1 }) },
  audio_samples: { dtype: 'F32', shape: [1, 1, A], data_offsets: [0, aData.length] },
  video_samples: { dtype: 'F32', shape: [1, C, T, 2, 2], data_offsets: [aData.length, aData.length + vData.length] },
}
let headBuf = Buffer.from(JSON.stringify(header), 'utf-8')
const lenBuf = Buffer.alloc(8); lenBuf.writeBigUInt64LE(BigInt(headBuf.length))
fs.writeFileSync(src, Buffer.concat([lenBuf, headBuf, aData, vData]))

// режем [t0=5, T'=22) и [s0=28, S=122)
const r = sliceAvLatentSync(src, dst, { tokenStart: 5, tokens: 22, audioStart: 28, audioLen: 122 })
ok(r.ok, `срез выполнен (${r.reason ?? ''})`)
if (r.ok) {
  const out = fs.readFileSync(dst)
  const n = Number(out.readBigUInt64LE(0))
  const h2 = JSON.parse(out.subarray(8, 8 + n).toString('utf-8'))
  ok(h2.video_samples.shape.join(',') === '1,2,22,2,2', `video shape срезан: ${h2.video_samples.shape}`)
  ok(h2.audio_samples.shape.join(',') === '1,1,122', `audio shape срезан: ${h2.audio_samples.shape}`)
  ok(h2.__metadata__.minimax_av_latent === header.__metadata__.minimax_av_latent, '__metadata__ сохранена')
  const ds = 8 + n
  const [va0, va1] = h2.audio_samples.data_offsets
  const [vv0, vv1] = h2.video_samples.data_offsets
  ok(va0 >= 0 && va1 <= out.length - ds && vv0 >= 0 && vv1 <= out.length - ds && va0 !== vv0, 'смещения валидны и не пересекаются')
  // содержимое: видео — токены 5..26 на местах, аудио — шаги 28..149
  let good = true
  for (let t = 0; t < 22 && good; t++) for (let c = 0; c < C; c++) {
    const val = out.readFloatLE(ds + vv0 + (c * 22 + t) * HW * 4)
    if (val !== (t + 5) * 1000 + c * 10) { good = false; break }
  }
  ok(good, 'байты видео-среза совпадают с источником (токены 5..26)')
  let goodA = true
  for (let s = 0; s < 122; s++) if (out.readFloatLE(ds + va0 + s * 4) !== s + 28) { goodA = false; break }
  ok(goodA, 'байты аудио-среза совпадают с источником (шаги 28..149)')
  ok(latentFramesFor(h2.video_samples.shape[2]) === 73, 'срез на сетке: 22 токена = 73 кадра')
}
fs.rmSync(dir, { recursive: true, force: true })

if (failed) { console.error(`\nlatent-slice-test: ПРОВАЛЕНО ${failed}`); process.exit(1) }
console.log('\nlatent-slice-test: всё сошлось')
