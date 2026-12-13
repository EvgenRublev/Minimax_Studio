#!/usr/bin/env node
/**
 * (правка 1312) Регресс-тест авто-профиля дробления DiT.
 *
 * Жалоба, из-за которой сделана правка: на RTX 3050 8 ГБ тот же промпт, что в
 * 7.1.17 считался 10 минут, в новой версии считается 25+ и через раз падает.
 * Причина не в модели, а в том, что на картах 8–12 ГБ bounded attention,
 * 8–16 групп голов и 8 чанков FFN ставились ВСЕГДА — то есть задача платила за
 * защиту, которая ей не нужна (прогноз пика без дробления 3.3 ГБ на 480p/6.5 с).
 *
 * Тест компилирует настоящие модули (swc из Next) и проверяет матрицу решений:
 * проблемный случай обязан уйти в неблокирующий профиль, а большие канвы —
 * остаться в «надёжном» и получить временные окна. Ничего не рендерит, GPU не
 * нужен.
 */
import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)
const ROOT = path.resolve(import.meta.dirname, '..')
const { transformSync } = require(path.join(ROOT, 'node_modules/next/dist/build/swc'))

const cache = new Map()
function loadTs(absFile) {
  absFile = path.resolve(absFile)
  if (cache.has(absFile)) return cache.get(absFile)
  const mod = { exports: {} }
  cache.set(absFile, mod)
  const out = transformSync(fs.readFileSync(absFile, 'utf-8'), {
    filename: absFile,
    jsc: { parser: { syntax: 'typescript', tsx: absFile.endsWith('.tsx') }, target: 'es2022' },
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
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return ext ? loadTs(cand).exports : require(cand)
    }
    throw new Error(`not found from ${absFile}: ${r}`)
  }
  req.resolve = (r) => r
  new Function('exports', 'require', 'module', '__filename', '__dirname', code)(
    mod.exports, req, mod, absFile, path.dirname(absFile),
  )
  return mod
}

const tpl = loadTs(path.join(ROOT, 'src/lib/comfy/minimax-h3-template.ts')).exports
const plan = loadTs(path.join(ROOT, 'src/lib/comfy/h3-vram-plan.ts')).exports
const gpu = loadTs(path.join(ROOT, 'src/lib/comfy/gpu-vram.ts')).exports
const tune = loadTs(path.join(ROOT, 'src/lib/comfy/h3-attention-autotune.ts')).exports

let fails = 0
const check = (cond, msg) => {
  console.log((cond ? 'PASS  ' : 'FAIL  ') + msg)
  if (!cond) fails++
}

/** Полная последовательность прогона — как её считают роуты. */
const seqOf = (w, h, frames) => tpl.h3TransientGB(w, h, frames).seq

/* ── 1. случай из жалобы: 3050 8 ГБ, 854×480, 158 кадров, 1 LoRA, reserve 2 + headroom 1 ── */
{
  const frames = 158
  const seq = seqOf(854, 480, frames)
  const a = tune.autotuneH3Chunks({ seqTokens: seq, vramGb: 8, reserveGb: 2, headroomGb: 1, loraPatches: 1 })
  console.log(`\n[854x480 · ${frames} кадров · seq ${seq}] профиль «${a.profile}», `
    + `пик ${a.peakGb.toFixed(2)} из ${a.budgetGb.toFixed(2)} ГБ, bounded=${a.bounded}, `
    + `голов ${a.headChunks}, чанков FFN ${a.ffChunks}`)
  check(a.profile !== 'safe', `жалоба 3050 8 ГБ: 480p/6.5 с НЕ обязан входить в поблочный attention (${a.profile})`)
  check(a.bounded === false, `bounded для этого прогона выключен`)
  check(a.headChunks === 4 || a.headChunks === 8, `групп голов не 16, а ${a.headChunks}`)
  const boundedNow = gpu.resolveBoundedAttention('auto', 8, { seqTokens: seq, fitsWithoutBounded: a.profile !== 'safe' })
  const boundedOld = gpu.resolveBoundedAttention('auto', 8, { seqTokens: seq })
  check(boundedNow === false && boundedOld === true,
    'новый вызов выключает узел, прежний (без подсказки) — как раньше, то есть включал')
  check(tpl.autoHeadChunks(8, seq, true) === 4 && tpl.autoHeadChunks(8, seq, false) === 16,
    'autoHeadChunks: с флагом «влезает» — 4 группы, без — прежние 16 на 8 ГБ')
}

/* ── 2. безопасность: большие канвы обязаны остаться в «надёжном» профиле ── */
{
  const cases = [
    { w: 1920, h: 1080, frames: 128, label: '1080p / 5 с' },
    { w: 1920, h: 1080, frames: 256, label: '1080p / 10 с' },
    { w: 2560, h: 1440, frames: 128, label: '1440p / 5 с' },
  ]
  for (const c of cases) {
    const seq = seqOf(c.w, c.h, c.frames)
    const a = tune.autotuneH3Chunks({ seqTokens: seq, vramGb: 8, reserveGb: 2, headroomGb: 1, loraPatches: 1 })
    const p = plan.planH3Vram({
      width: c.w, height: c.h, seconds: c.frames / 24, vramGb: 8, reserveGb: 2, headroomGb: 1,
      bounded: a.bounded, loraPatches: 1, autoWindow: true, fitsFull: a.profile !== 'safe',
    })
    console.log(`[${c.label}] профиль «${a.profile}», пик ${a.peakGb.toFixed(2)} из ${a.budgetGb.toFixed(2)} ГБ, `
      + `окно: ${p.window ? `${p.window.length} кадров` : 'нет'}, overBudget=${p.overBudget}`)
    check(a.profile === 'safe' && a.bounded === true, `${c.label} на 8 ГБ остаётся в «надёжном» профиле`)
    check(!!p.window || p.overBudget, `${c.label}: план либо даёт окна, либо честно говорит «не влезает»`)
  }
}

/* ── 3. карты побольше: 12 ГБ и 16 ГБ ── */
{
  for (const vram of [12, 16, 24]) {
    const seq = seqOf(1280, 720, 128)
    const a = tune.autotuneH3Chunks({ seqTokens: seq, vramGb: vram, reserveGb: 2, headroomGb: 1, loraPatches: 1 })
    console.log(`720p/5 с на ${vram} ГБ → «${a.profile}», bounded=${a.bounded}, голов ${a.headChunks || 'авто'}`)
    check(vram >= 16 ? a.bounded === false : true, `${vram} ГБ: bounded не включается там, где он не нужен`)
  }
}

/* ── 4. ручной выбор пользователя перекрывает авто ── */
{
  const seq = seqOf(854, 480, 158)
  const forced = gpu.resolveBoundedAttention('on', 8, { seqTokens: seq, fitsWithoutBounded: true })
  const off = gpu.resolveBoundedAttention('off', 8, { seqTokens: seq, fitsWithoutBounded: false })
  check(forced === true, 'режим «вкл» остаётся принудительным даже когда всё влезает')
  check(off === false, 'режим «выкл» остаётся принудительным')
  const userHead = tune.autotuneH3Chunks({ seqTokens: seq, vramGb: 8, headChunks: 12, ffChunks: 6 })
  check(userHead.headChunks === 12 && userHead.ffChunks >= 6,
    `ручные значения (12 групп, 6 чанков) не затираются: ${userHead.headChunks}/${userHead.ffChunks}`)
}

/* ── 6. «не дробить ничего» (правка 1313): явный отказ от защиты ── */
{
  const seq = seqOf(1920, 1080, 128)
  const off = tune.autotuneH3Chunks({ seqTokens: seq, vramGb: 8, reserveGb: 2, headroomGb: 1, loraPatches: 1, noSplitting: true })
  const safe = tune.autotuneH3Chunks({ seqTokens: seq, vramGb: 8, reserveGb: 2, headroomGb: 1, loraPatches: 1 })
  console.log(`\n[1080p / 5 с, «не дробить ничего»] профиль «${off.profile}», пик ${off.peakGb.toFixed(2)} `
    + `из ${off.budgetGb.toFixed(2)} ГБ (обычный выбор — «${safe.profile}»)`)
  check(off.profile === 'off' && off.bounded === false, 'явный отказ от дробления даёт профиль «off» без bounded')
  check(
    /дробление выключено вручную/.test(off.notes.join(' ')) && /не ставятся/.test(tune.formatH3Autotune(off, seq)),
    'в логе прямо сказано, что узлы не ставятся и почему',
  )
  const pNoSplit = plan.planH3Vram({
    width: 1920, height: 1080, seconds: 128 / 24, vramGb: 8, reserveGb: 2, headroomGb: 1,
    bounded: false, loraPatches: 1, autoWindow: true, noSplitting: true,
  })
  const pNormal = plan.planH3Vram({
    width: 1920, height: 1080, seconds: 128 / 24, vramGb: 8, reserveGb: 2, headroomGb: 1,
    bounded: true, loraPatches: 1, autoWindow: true,
  })
  check(pNoSplit.window === null && pNormal.window !== null,
    'окна: обычный план нарезает, «не дробить ничего» — нет')
  check(pNoSplit.overBudget === true,
    'при этом план честно говорит «прогноз выше бюджета» (возможен OOM), а не молчит')

  // Настоящий граф: при «off» в нём не должно быть ни одного узла-ограничителя.
  const base = {
    prompt: 't', refImages: [], aspectRatio: '16:9', duration: 5, seed: 7,
    finalResolution: 1080, diffusionModel: 'model.safetensors', outputSubfolder: '',
    latentUpscalerBackend: '2d', latentUpscalerSharpness: 1, previewEnabled: false,
    vramTotalGb: 8, lowVramAttention: true, chunkFeedForward: true, boundedAttention: true,
  }
  const LIMITERS = ['MiniMaxLowVRAMAttention', 'MiniMaxStudioBoundedAttention', 'MiniMaxChunkFeedForward']
  const hasCls = (g, cls) => Object.values(g).some((n) => n && n.class_type === cls)
  try {
    const gAuto = tpl.buildMiniMaxH3Workflow(base)
    const gOff = tpl.buildMiniMaxH3Workflow({ ...base, h3Splitting: 'off' })
    for (const cls of LIMITERS) {
      check(hasCls(gAuto, cls), `граф «авто»: узел ${cls} на месте`)
      check(!hasCls(gOff, cls), `граф «не дробить ничего»: узла ${cls} нет`)
    }
  } catch (err) {
    check(false, `построение графа не удалось: ${String(err && err.message).slice(0, 140)}`)
  }
}

/* ── 5. таблица для лога: как менялся профиль по канвам на 8 ГБ ── */
console.log('\n--- матрица на 8 ГБ (reserve 2, headroom 1, 1 LoRA) ---')
for (const [w, h, seconds] of [[854, 480, 5], [854, 480, 15], [1280, 720, 5], [1280, 720, 15], [1920, 1080, 5], [1920, 1080, 15]]) {
  const frames = 17 * Math.round((seconds * 24 - 5) / 17) + 5
  const seq = seqOf(w, h, frames)
  const a = tune.autotuneH3Chunks({ seqTokens: seq, vramGb: 8, reserveGb: 2, headroomGb: 1, loraPatches: 1 })
  console.log(`  ${w}x${h} · ${seconds} c → «${a.profile}» bounded=${a.bounded} пик=${a.peakGb.toFixed(2)} бюджет=${a.budgetGb.toFixed(2)}`)
}

console.log(fails === 0
  ? '\n[attention-autotune] OK — дробление DiT выбирается по бюджету задачи, а не по объёму карты.'
  : `\n[attention-autotune] ПРОВАЛ: ${fails}`)
process.exit(fails === 0 ? 0 : 1)
