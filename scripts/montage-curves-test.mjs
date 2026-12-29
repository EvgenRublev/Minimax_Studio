#!/usr/bin/env node
// Правка 1445: геометрия редактора, таблицы предпросмотра и сохранение в проекте.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { transformSync } = require('next/dist/build/swc')
function load(name) {
  const filename = path.resolve(import.meta.dirname, '../src/lib', name + '.ts')
  const { code } = transformSync(fs.readFileSync(filename, 'utf8'), {
    filename, jsc: { parser: { syntax: 'typescript' }, target: 'es2022' }, module: { type: 'commonjs' },
  })
  const exports = {}
  new Function('exports', 'require', code)(exports, id => id === './montage-model' ? model : require(id))
  return exports
}
const model = load('montage-model')
const curves = load('montage-curves')
const { curveHandles, insertCurvePoint, moveCurvePoint, curveEvaluator, buildChannelTable } = curves

const line = curveHandles()
assert.deepEqual(line, [[0, 0], [1, 1]])
assert.deepEqual(curveHandles([.2, .5, .8]), [[0, 0], [.25, .2], [.5, .5], [.75, .8], [1, 1]])
const mid = insertCurvePoint(line, .5, .5)
assert.equal(mid.index, 1)
assert.equal(mid.pts.length, 3)
assert.equal(line.length, 2, 'не мутируем исходный снимок истории')
assert.equal(insertCurvePoint(mid.pts, .51, .1).pts, mid.pts)
assert.equal(insertCurvePoint(mid.pts, .516, .1).index, 2)
assert.deepEqual(moveCurvePoint(mid.pts, 0, .5, .2)[0], [0, .2])
assert.deepEqual(moveCurvePoint(mid.pts, 2, .5, .8)[2], [1, .8])
assert.deepEqual(moveCurvePoint(mid.pts, 1, -1, 2)[1], [.016, 1])
assert.deepEqual(moveCurvePoint(mid.pts, 1, 2, -1)[1], [.984, 0])
assert.equal(model.isMontageCurveActive(moveCurvePoint(line, 0, 0, 1 / 255)), true)
assert.equal(model.isMontageCurveActive(moveCurvePoint(line, 1, 1, 254 / 255)), true)
assert.equal(model.isMontageCurveActive(mid.pts), false)
assert.equal(buildChannelTable(mid.pts), buildChannelTable())
const full = Array.from({length:32}, (_, i) => [i / 31, i / 31])
assert.equal(insertCurvePoint(full, .5, .2).index, -1)

const fx = { curves: { master: [[.5, .5]] } }
const ref = { key: 'v1', filename: 'clip.mp4', duration: 1, fx }
const doc = model.normalizeMontageDoc({ shots: [ref], layers: [{...ref, key:'v2', track: 1}] })
const restored = model.normalizeMontageDoc(JSON.parse(model.montageJson(doc)))
for (const item of [restored.shots[0], restored.layers[0]]) {
  assert.deepEqual(item.fx, fx, 'при сохранении проекта опора остаётся на месте')
  assert.equal(model.hasMontageFx(item.fx), false)
  assert.equal(model.hasMontageFxSettings(item.fx), true)
  assert.deepEqual(model.cloneMontageFx(item.fx), fx)
}
const body = model.buildMontageRenderBody(restored)
assert.equal(body.inputs[0].fx, undefined)
assert.equal(body.layers[0].fx, undefined)
const anchored = insertCurvePoint(mid.pts, .25, .12).pts
assert.equal(curveEvaluator(anchored)(.5), .5)
assert.equal(curveEvaluator(anchored)(.25), .12)
assert.ok(curves.curvePath(anchored).includes('250.0,880.0'))

assert.equal(curves.CURVE_PRESETS.length, 4)
for (const [name, preset] of curves.CURVE_PRESETS) {
  const saved = model.normalizeMontageFx({ curves: preset }).curves
  for (const key of ['master','r','g','b']) {
    const points = saved[key]
    const evaluate = curveEvaluator(points)
    const table = buildChannelTable(saved.master, key === 'master' ? undefined : points).split(' ').map(Number)
    assert.equal(table.length, 65)
    assert.ok(table.every((v,i) => v >= 0 && v <= 1 && (!i || v >= table[i-1])), name)
    for (const [x,y] of curveHandles(points)) assert.ok(Math.abs(evaluate(x) - y) < 1e-8, name)
    assert.equal(buildChannelTable(saved.master, points), buildChannelTable(preset.master, preset[key]))
  }
}
console.log('OK: монтаж — кривые RGB, опоры, края, соседние точки, старый формат, V1/V2, 4 пресета и таблицы предпросмотра')
