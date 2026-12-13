#!/usr/bin/env node
/**
 * (правка 1309) Регресс-тест папок библиотеки «Ассеты» (RefMod).
 *
 * Папка — это подкаталог models/refmods, а id ассета — его относительный путь.
 * Значит перенос или переименование папки меняет id, и любое ослабленное звено
 * (нормализация пути, переезд записи data/refmods.json, чистка «..», снятие
 * каталога) стоит пользователю либо потерянного ассета, либо битой карточки.
 *
 * Тест компилирует настоящие src/lib/refmod-config.ts и src/lib/app-config.ts
 * через swc из Next (plain Node не тянет импорт «./app-config» без расширения)
 * и прогоняет весь набор операций на ВРЕМЕННОМ ядре ComfyUI: живая установка,
 * config.ini и data/refmods.json машины не трогаются — рабочий каталог подменяется
 * на временный, там же свой config.ini с comfy_dir на фейковый core.
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)
const ROOT = path.resolve(import.meta.dirname, '..')
const TMP = path.join(os.tmpdir(), 'h3-refmod-folders-test')

fs.rmSync(TMP, { recursive: true, force: true })
fs.mkdirSync(path.join(TMP, 'config'), { recursive: true })
const CORE = path.join(TMP, 'ComfyUI')
const REF = path.join(CORE, 'models', 'refmods')
fs.mkdirSync(REF, { recursive: true })
fs.writeFileSync(
  path.join(TMP, 'config', 'config.ini'),
  `[comfy]\ncomfy_dir=${CORE}\n`,
  'utf-8',
)
// индекс и конфиг читаются от process.cwd() в момент вызова — уводим cwd в песочницу
process.chdir(TMP)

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
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        return ext ? loadTs(cand).exports : require(cand)
      }
    }
    throw new Error(`not found from ${absFile}: ${r}`)
  }
  req.resolve = (r) => r
  new Function('exports', 'require', 'module', '__filename', '__dirname', code)(
    mod.exports, req, mod, absFile, path.dirname(absFile),
  )
  return mod
}

const cfg = loadTs(path.join(ROOT, 'src/lib/refmod-config.ts')).exports

let fails = 0
const check = (cond, msg) => {
  console.log((cond ? 'PASS  ' : 'FAIL  ') + msg)
  if (!cond) fails++
}

/** safetensors с метой пака: 8-байтная длина заголовка + JSON + «тела» тензоров нет. */
function seed(name, meta) {
  const hb = Buffer.from(JSON.stringify({ __meta__: { refmod_meta: JSON.stringify(meta) } }), 'utf-8')
  const len = Buffer.alloc(8)
  len.writeBigUInt64LE(BigInt(hb.length))
  fs.writeFileSync(name, Buffer.concat([len, hb, Buffer.from('junk')]))
}

seed(path.join(REF, 'hero_a.safetensors'), { name: 'hero_a', tokens: 128, members: 1, mode: 'compressed' })
seed(path.join(REF, 'hero_b.safetensors'), { name: 'hero_b', tokens: 256, members: 2, mode: 'full' })
cfg.upsertAssetIndex('hero_a', { id: 'hero_a', title: 'Герой А', kind: 'person', copies: 2 })
cfg.upsertAssetIndex('hero_b', { id: 'hero_b', title: 'Герой Б' })

/* 1. нормализация: путь обязан остаться внутри models/refmods */
check(cfg.normalizeFolderPath('Heroes') === 'Heroes', 'normalize: простое имя')
check(cfg.normalizeFolderPath(' a / b ') === 'a/b', 'normalize: пробелы и слэши')
check(cfg.normalizeFolderPath('a\\b') === 'a/b', 'normalize: backslash')
check(cfg.normalizeFolderPath('../escape') === 'escape', 'normalize: ../ вырезается')
check(cfg.normalizeFolderPath('a/b/c/d') === 'a/b/c/d', 'normalize: 4 уровня — потолок, но он разрешён')
check(cfg.normalizeFolderPath('a/b/c/d/e') === null, 'normalize: глубина >4 отклонена (потолок осознанный, см. CHANGELOG 1309)')
check(cfg.normalizeFolderPath('') === '', 'normalize: пустая строка = корень')
check(cfg.sanitizeFolderName('  ...спам.  ') === 'спам', 'sanitize: точки и пробелы по краям')
check(!/[\\/:*?"<>|]/.test(cfg.sanitizeFolderName('Герои: "Миф"')), 'sanitize: запрещённые символы сняты')

/* 2. список обязан сообщать, где лежит ассет */
check(cfg.listRefMods().some((a) => a.id === 'hero_a' && a.folder === ''),
  'list: folder=корень для корневого ассета')

/* 3. перенос одной карточки (drag&drop) */
fs.mkdirSync(path.join(REF, 'Герои'), { recursive: true })
let r = cfg.moveRefModToFolder('hero_a', 'Герои')
check(r.ok && r.newId === 'Герои/hero_a', `move: id стал «${r.newId}»`)
check(fs.existsSync(path.join(REF, 'Герои', 'hero_a.safetensors'))
  && !fs.existsSync(path.join(REF, 'hero_a.safetensors')), 'move: файл переехал на диске')
let list = cfg.listRefMods()
const moved = list.find((x) => x.id === 'Герои/hero_a')
check(!!moved && moved.folder === 'Герои' && moved.title === 'Герой А' && moved.copies === 2,
  'move: запись индекса переехала (title/kind/copies сохранены)')
check(!list.some((x) => x.id === 'hero_a'), 'move: старого id больше нет')

/* 4. переименование папки — за ней идут и файлы, и индекс */
r = cfg.renameRefModFolder('Герои', 'Heroes')
check(r.ok && r.moved === 1, `rename: переехал 1 ассет (moved=${r.moved})`)
list = cfg.listRefMods()
check(list.some((x) => x.id === 'Heroes/hero_a' && x.title === 'Герой А'),
  'rename: id и индекс переехали за папкой')
check(!cfg.getAssetIndexEntry('Герои/hero_a'), 'rename: старая запись индекса снята')

/* 5. вложенность */
r = cfg.moveRefModToFolder('hero_b', 'Heroes/sub')
check(r.ok && r.newId === 'Heroes/sub/hero_b', `move в подпапку: ${r.newId}`)
r = cfg.renameRefModFolder('Heroes', 'Герои2')
check(r.ok && r.moved === 2, `rename родителя: переехали обе ветки (moved=${r.moved})`)
list = cfg.listRefMods()
check(list.some((x) => x.id === 'Герои2/sub/hero_b') && list.some((x) => x.id === 'Герои2/hero_a'),
  'rename родителя: вложенные id переехали целиком')

/* 6. защиты */
check(!cfg.renameRefModFolder('Герои2', 'Герои2/sub').ok, 'rename: вложить папку в саму себя нельзя')
check(!cfg.moveRefModToFolder('../../evil', 'x').ok, 'move: id с выходом за каталог отклонён')
check(!cfg.moveRefModToFolder('hero_a', '../../../evil').ok, 'move: папка с выходом за каталог отклонена')
check(!cfg.deleteRefModFolder('', true).ok, 'delete: корень библиотеки не удаляется')

/* 7. «только папку»: содержимое (включая подпапки) переезжает в корень */
for (const rel of cfg.walkRefmodFiles(path.join(REF, 'Герои2'))) {
  const id = `Герои2/${rel.replace(/\.safetensors$/i, '')}`
  const mv = cfg.moveRefModToFolder(id, '')
  if (!mv.ok) check(false, `delete-only: предварительный move ${id}: ${mv.error}`)
}
r = cfg.deleteRefModFolder('Герои2', false)
check(r.ok, `delete пустой папки: ${r.error ?? 'ok'}`)
check(!fs.existsSync(path.join(REF, 'Герои2')), 'delete: каталог снят с диска целиком')
list = cfg.listRefMods()
check(list.some((x) => x.id === 'hero_a' && x.folder === '' && x.title === 'Герой А')
  && list.some((x) => x.id === 'hero_b' && x.folder === ''),
  'delete-only: ассеты живы в корне с прежней метой')

/* 8. «с ассетами»: файлы, карточки и индекс уходят вместе */
fs.mkdirSync(path.join(REF, 'trash'), { recursive: true })
check(cfg.moveRefModToFolder('hero_b', 'trash').ok, 'move в подпапку для проверки удаления')
r = cfg.deleteRefModFolder('trash', true)
check(r.ok && r.deleted === 1, `delete с ассетами: удалён 1 ассет (deleted=${r.deleted})`)
check(!fs.existsSync(path.join(REF, 'trash')), 'delete с ассетами: каталог снят')
check(!cfg.listRefMods().some((x) => x.id === 'trash/hero_b'), 'delete с ассетами: карточка ушла из списка')
check(!cfg.getAssetIndexEntry('trash/hero_b'), 'delete с ассетами: индекс почищен')

/* 9. коллизия имён в целевой папке — молча перезаписывать нельзя */
seed(path.join(REF, 'hero_c.safetensors'), { name: 'hero_c', tokens: 64, members: 1, mode: 'full' })
check(cfg.moveRefModToFolder('hero_c', 'sub').ok, 'move: первый перенос hero_c в sub')
seed(path.join(REF, 'hero_c.safetensors'), { name: 'hero_c', tokens: 64, members: 1, mode: 'full' })
r = cfg.moveRefModToFolder('hero_c', 'sub')
check(!r.ok && /уже есть/.test(r.error ?? ''), `move: коллизия отклонена (${r.error})`)

// TMP — текущий рабочий каталог процесса, на Windows его нельзя снять, стоя внутри
process.chdir(ROOT)
fs.rmSync(TMP, { recursive: true, force: true })
console.log(fails === 0
  ? '\n[refmod-folders] OK — папки «Ассетов»: перенос, переименование и удаление держат файлы, индекс и id.'
  : `\n[refmod-folders] ПРОВАЛ: ${fails}`)
process.exit(fails === 0 ? 0 : 1)
