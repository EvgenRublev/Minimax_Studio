#!/usr/bin/env node
/**
 * (правка 1271) Аудит цепочек генерации: графы студии против СХЕМ нод.
 *
 * Повод — обращение юзера (правка 1270): у него в custom_nodes лежала вторая
 * копия пака апскейлера, ComfyUI зарегистрировал класс MinimaxH3LatentUpscalerNode2D
 * из СТАРОЙ ревизии, где `scale` — обязательный плоский вход, а студия шлёт
 * V3-схему (`mode` + `mode.width`/`mode.height`). Итог — HTTP 400
 * required_input_missing, генерация не стартует вообще. Такой класс ошибок
 * (имя входа живёт в python-паке, а его копия — в TS-шаблоне) ничем не
 * проверялся: шаблоны собирают граф, ComfyUI проверяет его только в рантайме.
 *
 * Что делает скрипт:
 *   1) парсит схемы нод из python-исходников — ядро (comfy_extras, nodes.py),
 *      установленные паки (ComfyUI/custom_nodes) и наш бандл (custom nodes);
 *      поддерживаются оба стиля: V3 (io.Schema + io.*.Input) и legacy INPUT_TYPES;
 *   2) СТРОИТ настоящие графы: параметрами из сайдкаров реальных прогонов
 *      (ComfyUI/output/**.json → params) плюс синтетической матрицей режимов,
 *      которых среди сайдкаров нет;
 *   3) сверяет каждый узел: класс зарегистрирован; обязательные входы переданы
 *      (значением или линком); неизвестные имена входов; значение DynamicCombo
 *      совпало с ключом опции и опция получила свои входы (тот самый scale);
 *      ссылки указывают на существующий узел и существующий выход;
 *      (правка 1387) литералы проверяются на тип/combo/min-max, ссылки — на
 *      совместимость типов по слотам, граф — на циклы зависимостей.
 *
 * Запуск: node scripts/audit-gen-graphs.mjs [--json] [--verbose]
 * Код выхода 0 — расхождений нет.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import Module, { createRequire } from 'node:module'

const ROOT = resolve(process.cwd())
const asJson = process.argv.includes('--json')

/* ───────────────────────────── 1. чтение python-схем ─────────────────────── */

/** Балансированный срез от открывающего символа до парного закрывающего. */
function sliceBalanced(src, openIdx) {
  const open = src[openIdx]
  const close = { '(': ')', '[': ']', '{': '}' }[open]
  if (!close) return ''
  let depth = 0
  let inStr = null
  for (let i = openIdx; i < src.length; i++) {
    const c = src[i]
    if (inStr) {
      if (c === '\\') { i++; continue }
      if (c === inStr) inStr = null
      continue
    }
    // python-комментарий: апостроф в нём — не начало строки
    if (c === '#') {
      const nl = src.indexOf('\n', i)
      i = nl < 0 ? src.length : nl - 1
      continue
    }
    if (c === '"' || c === "'") { inStr = c; continue }
    if (c === open) depth++
    else if (c === close) {
      depth--
      if (depth === 0) return src.slice(openIdx + 1, i)
    }
  }
  return ''
}

const IO_INPUT_RE = /\bio\.([A-Za-z0-9_.]+)\.Input\(\s*'([^']+)'/g
const IO_INPUT_RE2 = /\bio\.([A-Za-z0-9_.]+)\.Input\(\s*"([^"]+)"/g

/** Разбирает inputs=[...] стиля V3: возвращает {required, optional, dynamic}. */
function parseV3Inputs(listSrc) {
  const required = new Set()
  const optional = new Set()
  const dynamic = new Map()   // имя → [{key, inputs:[имена]}]
  // верхний уровень списка: на запятыхах глубины 0
  let depth = 0
  let start = -1
  const items = []
  for (let i = 0; i < listSrc.length; i++) {
    const c = listSrc[i]
    if (c === '(' || c === '[' || c === '{') { if (depth === 0 && start < 0) start = i; depth++; continue }
    if (c === ')' || c === ']' || c === '}') { depth--; continue }
    if (c === ',' && depth === 0) {
      if (start >= 0) items.push(listSrc.slice(start, i))
      start = -1
      continue
    }
    if (depth === 0 && /\S/.test(c) && start < 0) start = i
  }
  if (start >= 0) items.push(listSrc.slice(start))
  for (const it of items) {
    const m = /\bio\.([A-Za-z0-9_.]+)\.Input\(\s*['"]([^'"]+)['"]/.exec(it)
    if (!m) continue
    const name = m[2]
    const kind = m[1]
    const opt = /\boptional\s*=\s*True\b/.test(it)
    if (kind === 'DynamicCombo') {
      const opts = []
      const om = /options\s*=\s*\[/.exec(it)
      if (om) {
        const body = sliceBalanced(it, om.index + om[0].length - 1)
        for (const piece of body.split(/io\.DynamicCombo\.Option\(/).slice(1)) {
          const km = /^\s*([A-Za-z_][\w.]*)|^\s*['"]([^'"]+)['"]/.exec(piece.trim())
          const key = km ? (km[2] ?? km[1]) : ''
          const sub = []
          for (const re of [IO_INPUT_RE, IO_INPUT_RE2]) {
            re.lastIndex = 0
            let x
            while ((x = re.exec(piece))) sub.push(x[2])
          }
          opts.push({ key, inputs: [...new Set(sub)] })
        }
      }
      dynamic.set(name, opts)
      if (opt) { optional.add(name) } else { required.add(name) }
      continue
    }
    if (kind === 'Autogrow') {
      const pm = /prefix\s*=\s*['"]([^'"]+)['"]/.exec(it)
      if (pm) {
        // авто-растущие входы: prefix0..prefix(max-1); min>0 обязывает первые min
        const maxm = /max\s*=\s*(\d+)/.exec(it)
        const minm = /min\s*=\s*(\d+)/.exec(it)
        const max = maxm ? Number(maxm[1]) : 0
        const min = minm ? Number(minm[1]) : 0
        for (let i = 0; i < max; i++) {
          if (!opt && i < min) required.add(`${pm[1]}${i}`)
          else optional.add(`${pm[1]}${i}`)
        }
      }
      continue
    }
    (opt ? optional : required).add(name)
  }
  return { required, optional, dynamic }
}

/** Имена и значения членов enum: UpscaleMode.SCALE_BY → "scale by multiplier". */
function collectEnums(src) {
  const map = new Map()
  for (const m of src.matchAll(/^class\s+([A-Za-z_][\w]*)\s*\([^)]*Enum[^)]*\):\s*\n((?:[ \t]+\S[^\n]*\n?)+)/gm)) {
    const cls = m[1]
    for (const f of m[2].matchAll(/([A-Z_][A-Z0-9_]*)\s*=\s*['"]([^'"]+)['"]/g)) {
      map.set(`${cls}.${f[1]}`, f[2])
    }
  }
  return map
}

/** Конец строки-литерала, открывающейся в i (кавычки + экранирования). */
function findStrEnd(s, i) {
  const q = s[i]
  for (let k = i + 1; k < s.length; k++) {
    if (s[k] === '\\') { k++; continue }
    if (s[k] === q) return k
  }
  return s.length
}

/** Разбирает legacy INPUT_TYPES: required/optional словари. */
function parseLegacyInputs(body) {
  const required = new Set()
  const optional = new Set()
  for (const sect of ['required', 'optional']) {
    const m = new RegExp(`['"]${sect}['"]\\s*:\\s*\\{`).exec(body)
    if (!m) continue
    const dict = sliceBalanced(body, m.index + m[0].length - 1)
    const tgt = sect === 'required' ? required : optional
    let depth = 0
    let i = 0
    while (i < dict.length) {
      const c = dict[i]
      if (c === '#') {
        const nl = dict.indexOf('\n', i)
        i = nl < 0 ? dict.length : nl
        continue
      }
      if (c === '"' || c === "'") {
        const end = findStrEnd(dict, i)
        const key = dict.slice(i + 1, end)
        let j = end + 1
        while (j < dict.length && /\s/.test(dict[j])) j++
        if (depth === 0 && dict[j] === ':' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) tgt.add(key)
        i = end + 1
        continue
      }
      if (c === '{' || c === '(' || c === '[') depth++
      else if (c === '}' || c === ')' || c === ']') depth--
      i++
    }
  }
  return { required, optional, dynamic: new Map() }
}

/** Число выходов ноды (для проверки индексов ссылок); null — неизвестно. */
function countOutputs(src, idx) {
  const ret = /RETURN_TYPES\s*=\s*\(([^)]*)\)/.exec(src.slice(idx, idx + 4000))
  if (ret) return (ret[1].match(/['"][A-Z_a-z|.]+['"]/g) || []).length
  const om = /outputs\s*=\s*\[/.exec(src.slice(idx, idx + 6000))
  if (om) {
    const body = sliceBalanced(src.slice(idx, idx + 6000), om.index + om[0].length - 1)
    return (body.match(/\bio\.[A-Za-z0-9_.]+\.Output\(/g) || []).length || null
  }
  return null
}

/** Реестр схем: class_type → {file, required, optional, dynamic, outputs}. */
function buildSchemaRegistry(roots) {
  const reg = new Map()
  const pyFiles = []
  const walk = (dir, depth = 0) => {
    if (depth > 4) return
    let names = []
    try { names = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const d of names) {
      if (d.name === '__pycache__' || d.name.startsWith('.')) continue
      const p = join(dir, d.name)
      if (d.isDirectory()) walk(p, depth + 1)
      else if (d.name.endsWith('.py')) pyFiles.push(p)
    }
  }
  for (const r of roots) {
    if (!existsSync(r)) continue
    if (statSync(r).isFile()) pyFiles.push(r)
    else walk(r)
  }
  const known = new Set()
  for (const file of pyFiles) {
    let src
    try { src = readFileSync(file, 'utf8') } catch { continue }
    if (!/NODE_CLASS_MAPPINGS|node_id\s*=|INPUT_TYPES|define_schema/.test(src)) continue
    const enums = collectEnums(src)
    // что файл регистрирует — по этому множеству судим о missing_node_type
    const mappings = []
    for (const m of src.matchAll(/NODE_CLASS_MAPPINGS\s*=\s*\{([\s\S]*?)\n\}/g)) {
      for (const k of m[1].matchAll(/['"]([A-Za-z0-9_ ]+)['"]\s*:\s*([A-Za-z0-9_]+)/g)) {
        known.add(k[1].trim())
        mappings.push([k[1].trim(), k[2]])
      }
    }
    const resolveDynamic = (parsed) => {
      for (const [, opts] of parsed.dynamic) {
        for (const o of opts) { const v = enums.get(o.key); if (v) o.key = v }
      }
    }
    // V3: io.Schema(node_id="X", ..., inputs=[...])
    for (const m of src.matchAll(/node_id\s*=\s*['"]([A-Za-z0-9_]+)['"]/g)) {
      const cls = m[1]
      known.add(cls)
      // «schema.node_id = "X"» — наследование схемы у базового класса: вход
      // берётся из последующего schema.inputs = [...], а не из чужого io.Schema(
      if (src.slice(Math.max(0, m.index - 8), m.index).includes('schema.')) continue
      const schemaStart = src.lastIndexOf('io.Schema(', m.index)
      if (schemaStart < 0) continue
      const body = sliceBalanced(src, schemaStart + 'io.Schema'.length)
      const im = /inputs\s*=\s*\[/.exec(body)
      if (!im) continue
      const parsed = parseV3Inputs(sliceBalanced(body, im.index + im[0].length - 1))
      resolveDynamic(parsed)
      if (!parsed.required.size && !parsed.optional.size && !parsed.dynamic.size) continue
      reg.set(cls, { file, style: 'v3', ...parsed, outputs: countOutputs(src, m.index) })
    }
    // V3 без литерального node_id: class X(...ComfyNode) с define_schema
    for (const m of src.matchAll(/^class\s+([A-Za-z0-9_]+)\b[^\n]*\.ComfyNode[^\n]*:$/gim)) {
      const cls = m[1]
      known.add(cls)
      if (reg.has(cls)) continue
      const seg = src.slice(m.index, m.index + 12000)
      const im = /inputs\s*=\s*\[/.exec(seg)
      if (!im) continue
      const parsed = parseV3Inputs(sliceBalanced(seg, im.index + im[0].length - 1))
      resolveDynamic(parsed)
      if (!parsed.required.size && !parsed.optional.size && !parsed.dynamic.size) continue
      reg.set(cls, { file, style: 'v3', ...parsed, outputs: countOutputs(seg, 0) })
    }
    // V3-наследование схемы: schema.node_id = "X" … schema.inputs = [ … ]
    for (const m of src.matchAll(/^\s*schema\.node_id\s*=\s*['"]([A-Za-z0-9_]+)['"]/gm)) {
      const cls = m[1]
      known.add(cls)
      if (reg.has(cls)) continue
      const seg = src.slice(m.index, m.index + 6000)
      const im = /schema\.inputs\s*=\s*\[/.exec(seg)
      if (!im) continue
      const parsed = parseV3Inputs(sliceBalanced(seg, im.index + im[0].lastIndexOf('[')))
      resolveDynamic(parsed)
      if (!parsed.required.size && !parsed.optional.size && !parsed.dynamic.size) continue
      reg.set(cls, { file, style: 'v3', ...parsed, outputs: countOutputs(seg, 0) })
    }
    // legacy: класс с INPUT_TYPES
    for (const m of src.matchAll(/^class\s+([A-Za-z0-9_]+)\b/gm)) {
      const cls = m[1]
      // окно — до следующего класса, иначе INPUT_TYPES чужого класса припишется этому
      const nextCls = src.indexOf('\nclass ', m.index + 6)
      const body = src.slice(m.index, nextCls > 0 ? Math.min(nextCls, m.index + 14000) : m.index + 14000)
      const it = /def\s+INPUT_TYPES\s*\(/.exec(body)
      if (!it) continue
      // схема принадлежит тому имени, под которым файл её регистрирует:
      // у VHS python-класс называется LoadAudio, а нода — VHS_LoadAudio
      const alias = mappings.find(([, c]) => c === cls)
      const key = alias ? alias[0] : cls
      if (!alias) known.add(cls)
      const tail = body.slice(it.index)
      const ret = /return\s*\{/.exec(tail)
      if (!ret) continue
      const dict = sliceBalanced(tail, ret.index + ret[0].length - 1)
      const parsed = parseLegacyInputs(dict)
      if (!parsed.required.size && !parsed.optional.size) continue
      if (!reg.has(key)) {
        reg.set(key, { file, style: 'legacy', ...parsed, outputs: countOutputs(body, 0) })
      }
    }
    // узлы, зарегистрированные именем с пробелом («RIFE VFI»), а класс называется иначе
    for (const [key, cls] of mappings) {
      if (key !== cls && !reg.has(key) && reg.has(cls)) reg.set(key, reg.get(cls))
    }
  }
  return { reg, known, pyFiles }
}

/* ───────────────────────────── 2. сборка графов ─────────────────────────── */

async function loadTs(...rels) {
  const tsMod = await import('typescript')
  const ts = tsMod.default ?? tsMod
  const reqTs = createRequire(import.meta.url)
  const orig = Module._resolveFilename
  Module._resolveFilename = function (request, ...rest) {
    if (request.startsWith('@/')) request = join(ROOT, 'src', request.slice(2))
    return orig.call(this, request, ...rest)
  }
  reqTs.extensions['.ts'] = function (mod, filename) {
    const out = ts.transpileModule(readFileSync(filename, 'utf-8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
      fileName: filename,
    }).outputText
    mod._compile(out, filename)
  }
  reqTs.extensions['.md'] = function (mod, filename) {
    mod._compile(`module.exports = ${JSON.stringify(readFileSync(filename, 'utf-8'))}`, filename)
  }
  try { return rels.map((r) => reqTs(join(ROOT, r))) } finally {
    Module._resolveFilename = orig
    delete reqTs.extensions['.ts']
    delete reqTs.extensions['.md']
  }
}

/** Сайдкары реальных прогонов: params из ComfyUI/output/**.json. */
function collectRealParams() {
  const out = []
  const dir = join(ROOT, 'ComfyUI', 'output')
  const walk = (d) => {
    let names = []
    try { names = readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of names) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.name.endsWith('.json')) {
        try {
          const j = JSON.parse(readFileSync(p, 'utf8'))
          const params = j.params && typeof j.params === 'object' ? j.params : null
          if (params && params.generation_mode) out.push({ file: p, params })
        } catch { /* не наш json */ }
      }
    }
  }
  walk(dir)
  // Журнал незавершённыхjobs: там params реальных прогонов по всем режимам.
  try {
    const j = JSON.parse(readFileSync(join(dir, '.pending-meta.json'), 'utf8'))
    for (const e of Object.values(j)) {
      const params = e && typeof e === 'object' && e.params && typeof e.params === 'object' ? e.params : null
      if (params && params.generation_mode) out.push({ file: '.pending-meta.json', params })
    }
  } catch { /* журнала нет */ }
  return out
}

/* ───────────────────────────── 3. сверка графа со схемами ────────────────── */

const LINK = (v) => Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && typeof v[1] === 'number'

// (правка 1387) Имена, под которыми классы регистрируются в ComfyUI, но лежат
// в python-файлах под именами классов (VHS/VFI). В дампе схем это алиасы.
const SCHEMA_ALIAS = {
  'VHS_LoadVideo': 'LoadVideoUpload',
  'VHS_LoadVideoPath': 'LoadVideoPath',
  'RIFE VFI': 'RIFE_VFI',
  'FILM VFI': 'FILM_VFI',
}
const schemaFor = (reg, cls) => (cls ? (reg.get(cls) ?? reg.get(SCHEMA_ALIAS[cls])) : undefined)

const IO_LINK_TYPE = {
  Model: 'MODEL', Vae: 'VAE', Clip: 'CLIP', Conditioning: 'CONDITIONING', Latent: 'LATENT',
  Image: 'IMAGE', Mask: 'MASK', Audio: 'AUDIO', Sigmas: 'SIGMAS', Guider: 'GUIDER',
  Sampler: 'SAMPLER', Noise: 'NOISE', Video: 'VIDEO',
}
const SKIP_LINK_KIND = new Set(['Int', 'INT', 'Float', 'FLOAT', 'Boolean', 'BOOLEAN', 'String', 'STRING',
  'Combo', 'COMBO', 'DynamicCombo', 'floatOrInt', '?', 'Autogrow'])

function kindSet(kind) {
  if (!kind) return null
  if (kind === 'MatchType' || kind === 'AnyType') return ['*']
  if (kind === 'imageOrLatent') return ['IMAGE', 'LATENT']
  if (kind === 'floatOrInt') return null
  if (Object.prototype.hasOwnProperty.call(IO_LINK_TYPE, kind)) return [IO_LINK_TYPE[kind]]
  const low = kind.toLowerCase()
  if (['int', 'float', 'boolean', 'string', 'combo', 'dynamiccombo', 'autogrow', '?'].includes(low)) return null
  return kind.split(/[|,]/).map((s) => s.trim()).filter(Boolean)
}

function findSpec(schema, name, inputs) {
  if (schema.inputs && Object.prototype.hasOwnProperty.call(schema.inputs, name)) return schema.inputs[name]
  if (name.includes('.') && schema.dynamic) {
    const pre = name.slice(0, name.indexOf('.'))
    const sub = name.slice(name.indexOf('.') + 1)
    const opts = schema.dynamic.get(pre)
    const sel = inputs[pre]
    const opt = Array.isArray(opts) ? opts.find((o) => o.key === sel) : null
    const found = opt && Array.isArray(opt.inputs) ? opt.inputs.find((x) => (typeof x === 'string' ? x : x.name) === sub) : null
    if (found && typeof found === 'object') return found
  }
  return null
}

function checkLiteral(kind, spec, value) {
  const out = []
  if (!kind) return out
  // Неполные параметры сайдкаров — не повод считать граф сломанным: значение
  // могло не дойти до шаблона. Обязательность входа проверяется отдельно.
  if (value === null || value === undefined) return out
  if (kind === 'DynamicCombo' || kind === 'Autogrow') return out
  if (kind === 'Combo' || kind === 'COMBO') {
    if (Array.isArray(spec.options) && spec.options.length && !spec.options.includes(value)) {
      out.push({ kind: 'bad_combo_value', msg: `значение ${JSON.stringify(value)} не среди [${spec.options.join(', ')}]` })
    }
    return out
  }
  if (kind === 'INT' || kind === 'Int' || kind === 'floatOrInt') {
    if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
      out.push({ kind: 'bad_input_type', msg: `ожидается целое число, получено ${JSON.stringify(value)}` })
      return out
    }
  } else if (kind === 'FLOAT' || kind === 'Float') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      out.push({ kind: 'bad_input_type', msg: `ожидается число, получено ${JSON.stringify(value)}` })
      return out
    }
  } else if (kind === 'BOOLEAN' || kind === 'Boolean') {
    if (typeof value !== 'boolean') {
      out.push({ kind: 'bad_input_type', msg: `ожидается boolean, получено ${JSON.stringify(value)}` })
      return out
    }
  } else if (kind === 'STRING' || kind === 'String') {
    if (typeof value !== 'string') {
      out.push({ kind: 'bad_input_type', msg: `ожидается строка, получено ${JSON.stringify(value)}` })
      return out
    }
  } else if (!SKIP_LINK_KIND.has(kind) && kindSet(kind)) {
    // Ссылочный тип (MODEL/LATENT/IMAGE/...), а передан литерал.
    out.push({ kind: 'literal_for_link', msg: `для типа ${kind} передан литерал ${JSON.stringify(value).slice(0, 80)} вместо ссылки` })
    return out
  } else {
    return out
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (typeof spec.min === 'number' && value < spec.min) {
      out.push({ kind: 'below_min', msg: `${value} < min ${spec.min}` })
    }
    if (typeof spec.max === 'number' && value > spec.max) {
      out.push({ kind: 'above_max', msg: `${value} > max ${spec.max}` })
    }
  }
  return out
}

function checkGraph(name, graph, reg, known, findings, soft) {
  const nodes = graph && typeof graph === 'object' ? graph : {}
  for (const [id, node] of Object.entries(nodes)) {
    if (!node || typeof node !== 'object') continue
    const cls = node.class_type
    if (typeof cls !== 'string') {
      findings.push({ kind: 'no_class', graph: name, node: id, msg: 'у узла нет class_type' })
      continue
    }
    const schema = schemaFor(reg, cls)
    const inputs = node.inputs && typeof node.inputs === 'object' ? node.inputs : {}
    const given = new Set(Object.keys(inputs))
    if (!schema) {
      if (known.has(cls)) soft.push({ kind: 'schema_unparsed', graph: name, node: id, cls })
      else findings.push({ kind: 'unknown_class', graph: name, node: id, cls })
      continue
    }
    if (!schema.required.size && !schema.optional.size && !schema.dynamic.size) {
      soft.push({ kind: 'schema_unparsed', graph: name, node: id, cls })
      continue
    }
    // обязательные входы: значением или линком
    for (const req of schema.required) {
      const prefixPresent = [...given].some((k) => k.startsWith(`${req}.`))
      if (!given.has(req) && !prefixPresent) {
        findings.push({ kind: 'missing_required', graph: name, node: id, cls, input: req, where: schema.file })
      }
    }
    // DynamicCombo: значение должно совпасть с ключом опции, опция — получить входы
    for (const [dname, opts] of schema.dynamic) {
      if (!given.has(dname)) continue
      const val = inputs[dname]
      if (typeof val !== 'string') continue
      const opt = opts.find((o) => o.key === val || o.key.endsWith(`.${val}`) || val.endsWith(o.key.split('.').pop()))
      if (!opt) {
        findings.push({ kind: 'bad_combo_value', graph: name, node: id, cls, input: dname, msg: `значение «${val}» нет среди опций [${opts.map((o) => o.key).join(', ')}]` })
        continue
      }
      for (const sub of opt.inputs) {
        const subName = typeof sub === 'string' ? sub : sub.name
        const prefixed = `${dname}.${subName}`
        if (!given.has(prefixed) && !given.has(subName)) {
          findings.push({ kind: 'missing_combo_input', graph: name, node: id, cls, input: prefixed, where: schema.file })
        }
      }
    }
    // неизвестные имена (не в required/optional и не префиксы динамических)
    const declared = new Set([...schema.required, ...schema.optional])
    const dynamicNames = new Set(schema.dynamic.keys())
    for (const k of given) {
      if (declared.has(k)) continue
      const base = k.includes('.') ? k.slice(0, k.indexOf('.')) : k
      if (dynamicNames.has(base)) continue
      if (/^(ref_image|ref_video|ref_audio|image_\d|video_\d|audio_\d)/.test(k)) continue
      findings.push({ kind: 'unknown_input', graph: name, node: id, cls, input: k, where: schema.file })
    }
    // (правка 1387) значения литералов: тип, combo-список, min/max
    const fromSidecar = name.startsWith('sidecar:')
    for (const [k, v] of Object.entries(inputs)) {
      if (LINK(v)) continue
      // Сами сайдкары бывают неполными (старые/прерванные прогоны):
      // NaN/undefined там — пробел данных, а не ошибка шаблона.
      if (fromSidecar && (v === null || v === undefined || (typeof v === 'number' && !Number.isFinite(v)))) continue
      const spec = findSpec(schema, k, inputs)
      if (!spec) continue
      for (const issue of checkLiteral(spec.kind, spec, v)) {
        findings.push({ kind: issue.kind, graph: name, node: id, cls, input: k, msg: issue.msg, where: schema.file })
      }
    }
    // ссылки: узел существует, индекс выхода не вылезает, тип совместим
    for (const [k, v] of Object.entries(inputs)) {
      if (!LINK(v)) continue
      const [src, idx] = v
      if (!nodes[src]) {
        findings.push({ kind: 'dangling_link', graph: name, node: id, cls, input: k, msg: `нет узла ${src}` })
        continue
      }
      const srcSchema = schemaFor(reg, nodes[src].class_type)
      if (srcSchema && typeof srcSchema.outputs === 'number' && idx >= srcSchema.outputs) {
        findings.push({ kind: 'bad_output_index', graph: name, node: id, cls, input: k, msg: `${src} (${nodes[src].class_type}) имеет ${srcSchema.outputs} выходов, просим ${idx}` })
      }
      const spec = findSpec(schema, k, inputs)
      const expected = spec ? kindSet(spec.kind) : null
      const actualKind = srcSchema && Array.isArray(srcSchema.output_types) ? srcSchema.output_types[idx] : null
      const actual = kindSet(actualKind)
      if (expected && actual && !expected.includes('*') && !actual.includes('*')
        && !expected.some((t) => actual.includes(t))) {
        findings.push({
          kind: 'link_type_mismatch', graph: name, node: id, cls, input: k,
          msg: `вход ${spec.kind} (${expected.join('|')}) получает ${actualKind} (${actual.join('|')}) из ${src} (${nodes[src].class_type})[${idx}]`,
        })
      }
    }
  }
  // (правка 1387) циклы зависимостей ComfyUI отвергает на валидации
  const ids = Object.keys(nodes)
  const idset = new Set(ids)
  const indeg = new Map(ids.map((id) => [id, 0]))
  const adj = new Map(ids.map((id) => [id, []]))
  for (const [id, node] of Object.entries(nodes)) {
    for (const v of Object.values(node?.inputs && typeof node.inputs === 'object' ? node.inputs : {})) {
      if (!LINK(v) || !idset.has(v[0])) continue
      adj.get(v[0]).push(id)
      indeg.set(id, indeg.get(id) + 1)
    }
  }
  const queue = ids.filter((id) => indeg.get(id) === 0)
  let visited = 0
  while (queue.length) {
    const id = queue.shift()
    visited++
    for (const nxt of adj.get(id)) {
      indeg.set(nxt, indeg.get(nxt) - 1)
      if (indeg.get(nxt) === 0) queue.push(nxt)
    }
  }
  if (visited !== ids.length) {
    for (const id of ids.filter((x) => indeg.get(x) > 0)) {
      findings.push({ kind: 'dependency_cycle', graph: name, node: id, cls: nodes[id]?.class_type, msg: 'узел входит в цикл зависимостей' })
    }
  }
}

/* Точный разбор схем через python ast (torch не импортируется, только синтаксис).
   Регулярный разбор остаётся запасным: на машине без python_embeded аудит должен
   работать, просто с меньшей покрышкой. */
function findPython() {
  for (const p of [
    join(ROOT, 'ComfyUI', 'python_embeded', 'python.exe'),
    join(ROOT, 'ComfyUI-Easy-Install', 'python_embeded', 'python.exe'),
  ]) if (existsSync(p)) return p
  for (const name of ['python', 'python3']) {
    const r = spawnSync(name, ['-c', 'print(1)'], { encoding: 'utf8', timeout: 30_000 })
    if (r.status === 0) return name
  }
  return null
}

function toRegistry(dump) {
  const reg = new Map()
  for (const [cls, s] of Object.entries(dump.schemas || {})) {
    const dynamic = new Map()
    for (const [name, opts] of Object.entries(s.dynamic || {})) {
      dynamic.set(name, (opts || []).map((o) => ({ key: o.key, inputs: o.inputs || [] })))
    }
    reg.set(cls, {
      file: s.file,
      style: s.style,
      required: new Set(s.required || []),
      optional: new Set(s.optional || []),
      dynamic,
      outputs: s.outputs ?? null,
      // (правка 1387) типы и диапазоны для проверки значений и ссылок
      inputs: s.inputs || {},
      output_types: s.output_types ?? null,
    })
  }
  for (const [alias, target] of Object.entries(SCHEMA_ALIAS)) {
    if (!reg.has(alias) && reg.has(target)) reg.set(alias, reg.get(target))
  }
  return { reg, known: new Set(dump.registered || []) }
}

/* ───────────────────────────────────── main ──────────────────────────────── */

async function main() {
  const roots = [
    join(ROOT, 'ComfyUI', 'comfy_extras'),
    join(ROOT, 'ComfyUI', 'nodes.py'),
    join(ROOT, 'ComfyUI', 'custom_nodes'),
    join(ROOT, 'custom nodes'),
    join(ROOT, 'install', 'comfy-patches', 'comfy_extras'),
  ]
  const { reg: regRe, known: knownRe, pyFiles } = buildSchemaRegistry(roots)
  let reg = regRe
  let known = new Set(knownRe)
  let how = 'регулярки'
  const py = findPython()
  if (py) {
    const r = spawnSync(py, [join(ROOT, 'scripts', 'node-schemas.py'), ...roots],
      { encoding: 'utf8', maxBuffer: 96 * 1024 * 1024, timeout: 300_000 })
    if (r.status === 0 && r.stdout) {
      try {
        const t = toRegistry(JSON.parse(r.stdout))
        if (t.reg.size >= regRe.size) {
          reg = t.reg
          // имена регистрации берём объединением: ядро создаёт часть классов
          // фабрикой (PrimitiveFloat, ComfyMathExpression), их ast не видит
          known = new Set([...knownRe, ...t.known])
          how = `python ast (${py})`
        }
      } catch (err) {
        console.log(`python-дамп схем не разобрался: ${String(err && err.message).slice(0, 140)} — беру регулярки`)
      }
    } else {
      console.log(`python-дамп схем не удался: ${String(r.stderr || r.error || '').slice(0, 160)} — беру регулярки`)
    }
  } else {
    console.log('python для ast-разбора не найден — покрышка на регулярках')
  }
  console.log(`схем нод разобрано: ${reg.size} (${how}), классов зарегистрировано: ${known.size} (файлов просмотрено: ${pyFiles.length})`)

  const [h3, refine, tile, fps, face, cnet, refmod] = await loadTs(
    'src/lib/comfy/minimax-h3-template.ts',
    'src/lib/comfy/refine-template.ts',
    'src/lib/comfy/tile-upscale-template.ts',
    'src/lib/comfy/fps-template.ts',
    'src/lib/comfy/face-refine-template.ts',
    'src/lib/comfy/controlnet-template.ts',
    'src/lib/comfy/refmod-graph.ts',
  )

  const graphs = []
  const real = collectRealParams()
  console.log(`сайдкаров с params: ${real.length}`)
  for (const { file, params } of real) {
    const mode = params.generation_mode
    try {
      let g = null
      if (mode === 'refine' && params.chunked) g = refine.buildChunkedRefineWorkflow(params)
      else if (mode === 'refine') g = refine.buildRefineWorkflow(params)
      else if (mode === 'tileupscale') g = tile.buildTileUpscaleWorkflow(params)
      else if (mode === 'fps') g = fps.buildFpsWorkflow(params)
      else if (mode === 'facerefine') g = face.buildFaceRefineWorkflow(params)
      else if (mode === 'controlnet') g = cnet.buildControlNetWorkflow(params)
      else if (h3.buildMiniMaxH3Workflow) g = h3.buildMiniMaxH3Workflow(params)
      if (g) graphs.push({ name: `sidecar:${mode}:${file.split(/[\\/]/).pop()}`, g })
    } catch (err) {
      console.log(`  сайдкар ${mode}: построение не удалось — ${String(err && err.message).slice(0, 120)}`)
    }
  }

  // Синтетическая матрица: ВСЕ режимы вкладок (имена полей — из интерфейсов
  // построителей, вызов — как в роутах: построителю уходит тот же объект, что и
  // в бою). Сайдкары дают несколько реальных прогонов, матрица — полноту.
  const H3 = (p) => h3.buildMiniMaxH3Workflow(p)
  const h3base = {
    prompt: 't', refImages: [], aspectRatio: '16:9', duration: 5, seed: 7,
    // (правка 1387) реалистичное значение: 720 «Мп» уводило 2D-апскейлер за max 8192
    finalResolution: 0.7, diffusionModel: 'model.safetensors', outputSubfolder: '',
    latentUpscalerBackend: '2d', latentUpscalerSharpness: 1, previewEnabled: true,
  }
  const R = (p) => refine.buildRefineWorkflow(p)
  const refineBase = {
    sourceVideo: 'v.mp4', sourceWidth: 480, sourceHeight: 854, sourceFrames: 241,
    targetShortSide: 'same', latentUpscalerBackend: '2d', outputSubfolder: '',
  }
  const T = (p) => tile.buildTileUpscaleWorkflow(p)
  const tileBase = {
    sourceVideo: 'v.mp4', sourceWidth: 480, sourceHeight: 854, sourceFrames: 121,
    sourceAudioPath: 'v.mp4', targetResolution: 1080, tileSize: 1024, overlap: 128,
    upscaleModel: 'upscaler.safetensors', outputSubfolder: '',
  }
  const F = (p) => fps.buildFpsWorkflow(p)
  const FA = (p) => face.buildFaceRefineWorkflow(p)
  const faceBase = {
    sourceVideo: 'v.mp4', sourceFrames: 121, width: 512, height: 512, frames: 121,
    select: 'largest_face', identityModel: 'insightface', pasteRegion: 'face_ellipse',
    undetectedFrames: 'fade_out', canvas: 512, outputSubfolder: '',
  }
  const C = (p) => cnet.buildControlNetWorkflow(p)
  const cnBase = {
    sourceVideo: 'c.mp4', sourceWidth: 512, sourceHeight: 512, sourceFrames: 121,
    duration: 5, outputSubfolder: '',
  }

  const synth = [
    ['gen:t2v-full', H3, { ...h3base, mode: 't2v', pipeline: 'full' }],
    ['gen:t2v-draft', H3, { ...h3base, mode: 't2v', pipeline: 'draft', draftSteps: 4 }],
    ['gen:ref-images', H3, { ...h3base, mode: 'ref', refImages: ['a.png', 'b.png', 'c.png'], refImageSize: 'match' }],
    ['gen:ref-videos-audio', H3, {
      ...h3base, mode: 'ref',
      refVideos: [{ path: 'v.mp4', includeAudio: true }],
      refAudios: ['a.mp3'], refAudioTrims: [{ start: 1.5, end: null }], refAudioVolumes: [0.8],
      audioGuide: true, keepOriginalAudio: true,
    }],
    ['gen:flf', H3, { ...h3base, mode: 'flf', firstFrame: 'f.png', lastFrame: 'l.png', firstFrameWidth: 1280, firstFrameHeight: 720 }],
    ['gen:extend-latent', H3, {
      ...h3base, mode: 'extend', extendSourceVideo: 'v.mp4', extendSourceFrames: 241,
      extendSourceLatentFile: 'v.latent', extendSourceLatentWidth: 480, extendSourceLatentHeight: 854,
      extendSourceTokens: 1200, extendSourceAudioSteps: 6, extendOverlapFrames: 24,
      extendTwoPass: true, extendClipSteps: 6, extendClips: [{ prompt: 'p', duration: 5, seed: 1 }],
    }],
    ['gen:extend-mp4', H3, {
      ...h3base, mode: 'extend', extendSourceVideo: 'v.mp4', extendSourceFrames: 241,
      extendClips: [{ prompt: 'p', duration: 5, seed: 1 }],
    }],
    ['gen:photo', H3, { ...h3base, mode: 'ref', photoMode: true }],
    ['gen:loop', H3, { ...h3base, mode: 't2v', loop: true, loopPadClips: 2, loopViews: 1 }],
    ['gen:ctx-window', H3, {
      ...h3base, mode: 't2v', duration: 12, contextWindow: { length: 124, overlap: 39 },
      // (правка 1387) доли 0..1, а не проценты 10/80 (schema max = 1)
      sparseAttention: true, sparseTau: 0.11, sparseStartPercent: 0.1, sparseEndPercent: 0.8,
      sparseMinTokens: 1024, sparseExtraTokens: 256,
      boundedAttention: true, boundedTokenChunk: 3072, lowVramAttention: true, lowVramHeadChunks: 8,
      chunkFeedForward: true, chunkFFChunks: 8, chunkFFThreshold: 12288, vramTotalGb: 12,
    }],
    ['gen:veda', H3, {
      ...h3base, mode: 't2v', vedaAttention: true, vedaGeneratedSparsity: '0.1',
      vedaReferenceSparsity: '0.2', vedaFullAttentionLayers: '0,1', vedaFullAttentionSteps: '2',
    }],
    ['gen:upscaler-3d', H3, { ...h3base, mode: 't2v', latentUpscalerBackend: '3d' }],
    ['gen:loras-refiner', H3, {
      ...h3base, mode: 't2v', customLoras: [{ name: 'l.safetensors', strength: 0.7 }],
      refinerLoraStrength: 0.5, refinerDetail: 0.3, sigmaVariant: 'karras',
      pass1Sampler: undefined,
    }],
    ['gen:target-dims', H3, { ...h3base, mode: 't2v', targetDimensions: { width: 864, height: 480 }, lowResMP: 0.25, firstSamplerSteps: 6 }],
    ['refine:same', R, { ...refineBase }],
    ['refine:x2-windowed', R, { ...refineBase, targetShortSide: 'x2', windowed: true, chunkSeconds: 5, sigmaStart: 0.55, lowVram: true }],
    ['refine:tessera', R, { ...refineBase, tessera: true, tesseraParams: {} }],
    ['refine:latent', R, { ...refineBase, sourceLatent: 'v.latent' }],
    ['refine:loop-refs-loras', R, {
      ...refineBase, loop: true, loopPadClips: 1, loopViews: 2,
      refImages: [{ path: 'a.png', role: 'subject' }], refImageSize: 'max',
      customLoras: [{ name: 'l.safetensors', strength: 0.6 }],
    }],
    ['refine:3d-att', R, {
      ...refineBase, sparseAttention: true, boundedAttention: true, lowVramAttention: true,
      chunkFeedForward: true, vedaAttention: true, vramTotalGb: 16,
    }],
    ['refine:face-identity', R, { ...refineBase, latentUpscalerBackend: '3d' }],
    ['chunked-refine:x2', (p) => refine.buildChunkedRefineWorkflow(p), { ...refineBase, sourceFrames: 481, targetShortSide: 'x2', chunkSeconds: 5 }],
    ['chunked-refine:same', (p) => refine.buildChunkedRefineWorkflow(p), { ...refineBase, sourceFrames: 481, chunkSeconds: 4, latentUpscalerBackend: '3d' }],
    ['tile:same', T, { ...tileBase }],
    ['tile:latent', T, { ...tileBase, sourceLatent: 'v.latent', denoise: 0.4, steps: 4, boundedAttention: true }],
    ['tile:tiled-diffusion', T, { ...tileBase, tiledDiffusion: true }],
    ['tile:tiled-diffusion-uniform', T, { ...tileBase, tiledDiffusion: true, tiledDiffusionMethod: 'uniform', tileSize: 1024, overlap: 64 }],
    ['fps:rife', F, { sourceVideo: 'v.mp4', sourceFps: 24, mode: 'rife', multiplier: 2 }],
    ['fps:film', F, { sourceVideo: 'v.mp4', sourceFps: 30, mode: 'film', multiplier: 3 }],
    ['face:base', FA, { ...faceBase }],
    ['face:point-audio', FA, { ...faceBase, facePoint: { x: 100, y: 120, frame: 3 }, audioGuide: true, identityTrack: true, select: 'closest_to_xy' }],
    ['face:crop-variants', FA, { ...faceBase, select: 'detector_score', pasteRegion: 'full_crop', undetectedFrames: 'skip', canvasMode: 'auto_capped_768', refImages: ['a.png'] }],
    ['cn:depth-full', C, { ...cnBase, controlType: 'depth', pipeline: 'full' }],
    ['cn:canny-draft', C, { ...cnBase, controlType: 'canny', pipeline: 'draft', draftSteps: 4 }],
    ['cn:pose', C, { ...cnBase, controlType: 'pose', refImages: ['a.png'] }],
    ['cn:direct', C, { ...cnBase, controlType: 'direct', latentUpscalerBackend: '2d' }],
    ['cn:direct-3d', C, { ...cnBase, controlType: 'direct', latentUpscalerBackend: '3d', sparseAttention: true, vedaAttention: true }],
    ['cn:preprocess', (p) => cnet.buildControlNetPreprocessWorkflow(p), { sourceVideo: 'c.mp4', controlType: 'depth', sourceWidth: 512, sourceHeight: 512, sourceFrames: 121 }],
    ['refmod:create', (p) => refmod.buildRefModCreateWorkflow(p), {
      name: 'n', description: 'd', conceptType: 'object', mode: 'compressed',
      images: ['a.png'], videos: [], refResolution: 512, pool: 1, refineSteps: 4,
      latentFrames: 73, multiplier: 1, maxTokens: 4096, imageRefs: 'stack',
    }],
    ['refmod:create-full', (p) => refmod.buildRefModCreateWorkflow(p), {
      name: 'n', description: 'd', conceptType: 'style', mode: 'full',
      images: ['a.png', 'b.png'], videos: ['v.mp4'], refResolution: 512, pool: 2,
      refineSteps: 6, latentFrames: 124, multiplier: 2, maxTokens: 8192, imageRefs: 'separate', merge: true,
    }],
  ]

  const failed = []
  for (const [label, fn, params] of synth) {
    try { graphs.push({ name: `synth:${label}`, g: fn(params) }) } catch (err) {
      failed.push(`${label}: ${String(err && err.message).slice(0, 110)}`)
    }
  }
  for (const f of failed) console.log(`  НЕ ПОСТРОИЛСЯ ${f}`)

  const findings = []
  const soft = []
  let nodeCount = 0
  const classes = new Set()
  for (const { name, g } of graphs) {
    nodeCount += Object.keys(g).length
    for (const n of Object.values(g)) if (n && n.class_type) classes.add(n.class_type)
    checkGraph(name, g, reg, known, findings, soft)
  }

  const HARD = new Set(['missing_required', 'missing_combo_input', 'bad_combo_value',
    'unknown_class', 'dangling_link', 'bad_output_index', 'no_class',
    // (правка 1387) значения, типы ссылок и циклы
    'bad_input_type', 'literal_for_link', 'below_min', 'above_max', 'link_type_mismatch', 'dependency_cycle'])
  const uniqAll = new Map()
  for (const f of findings) {
    const key = `${f.kind}|${f.cls}|${f.node}|${f.input ?? f.msg ?? ''}`
    if (!uniqAll.has(key)) uniqAll.set(key, f)
  }
  const hard = [...uniqAll.values()].filter((f) => HARD.has(f.kind))
  const byKind = {}
  for (const f of hard) byKind[f.kind] = (byKind[f.kind] || 0) + 1
  const softKinds = {}
  for (const f of soft) softKinds[f.kind] = (softKinds[f.kind] || 0) + 1

  console.log(`\nграфов: ${graphs.length}, узлов: ${nodeCount}, уникальных классов: ${classes.size}`)
  console.log('жёстких расхождений:', hard.length, JSON.stringify(byKind))
  console.log('не разобрано схем (soft):', JSON.stringify(softKinds))

  if (asJson) console.log(JSON.stringify(hard, null, 1))
  else {
    for (const f of hard) {
      console.log(`  [${f.kind}] ${f.cls} ${f.node} ${f.input ?? ''} ${f.msg ?? ''} ${f.where ? `← ${f.where.replace(ROOT, '.')}` : ''}`)
    }
  }
  const unknown = [...uniqAll.values()].filter((f) => f.kind === 'unknown_input')
  if (unknown.length) {
    console.log(`имён входов нет в схеме (не ломает прогон, но частый признак переименования): ${unknown.length}`)
    for (const f of unknown) console.log(`      ? ${f.cls} → ${f.input}  ← ${f.where.replace(ROOT, '.')}`)
  }
  const unparsed = [...classes].filter((c) => !reg.get(c))
  if (unparsed.length) console.log(`классов без разобранной схемы: ${unparsed.length} — ${unparsed.join(', ')}`)

  // --why=Class: почему схема класса не разобранна (для отладки парсера)
  const whyArg = process.argv.find((a) => a.startsWith('--why='))
  if (whyArg) {
    const cls = whyArg.slice(6)
    console.log(`\n--- отладка ${cls} ---`)
    console.log('в reg:', !!reg.get(cls), '| в known:', known.has(cls))
    for (const file of pyFiles) {
      let src
      try { src = readFileSync(file, 'utf8') } catch { continue }
      const m = new RegExp(`^class\\s+${cls}\\b`, 'm').exec(src)
      if (!m) continue
      const nextCls = src.indexOf('\nclass ', m.index + 6)
      const bound = nextCls > 0 ? Math.min(nextCls, m.index + 14000) : m.index + 14000
      const body = src.slice(m.index, bound)
      const it = /def\s+INPUT_TYPES\s*\(/.exec(body)
      const nm = /node_id\s*=\s*['"]([^'"]+)['"]/.exec(body)
      console.log(`файл: ${file.replace(ROOT, '.')} | окно ${body.length} | INPUT_TYPES: ${!!it} | node_id: ${nm ? nm[1] : 'нет'}`)
      if (it) {
        const tail = body.slice(it.index)
        const ret = /return\s*\{/.exec(tail)
        console.log('   return { :', !!ret, ret ? JSON.stringify(tail.slice(ret.index, ret.index + 90)) : '')
        if (ret) {
          const dict = sliceBalanced(tail, ret.index + ret[0].length - 1)
          const p = parseLegacyInputs(dict)
          console.log('   dict len:', dict.length, '| required:', [...p.required].join(','), '| optional:', [...p.optional].join(','))
        }
      }
      console.log('   начало класса:', JSON.stringify(body.slice(0, 160)))
    }
  }
  process.exit(hard.length ? 1 : 0)
}

main().catch((e) => { console.error('СБОЙ АУДИТА:', e && e.message ? e.message : e); process.exit(2) })
