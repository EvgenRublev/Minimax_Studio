#!/usr/bin/env node
/**
 * (правка 790) make-update-zip.mjs — сборка архива для автосредства обновления.
 *
 * Состав архива (ровно то, что подменяет install/apply_update.ps1):
 *   • дерево TRACKED-ных файлов репозитория (git archive — LF, без мусора
 *     рабочего дерева и без untracked файлов);
 *   • сжатая production-сборка .next из рабочего дерева (после
 *     `npm run release`, т.е. scripts/prune-build.mjs уже отработал).
 *
 * Чего в архиве НЕТ (и апдейтер их не трогает): node_modules, ComfyUI,
 * модели, install/cache, runtime, данные пользователя. Если package-lock.json
 * отличается от пользовательского, apply_update.ps1 сам запустит окно
 * установки зависимостей.
 *
 * (правка 1053) Запрет: в обнову НЕ должен попадать upscale/bin — вендорный
 * DLSS/RenoDX/RTX Video runtime. DLSS доезжает только с полным setup.exe:
 * на машинах юзера он уже лежит, а перенос его в каждом обновлении раздул
 * бы архив на ~270 МБ. В git-репозитории этих файлов тоже быть не должно
 * (см. AGENTS.md). Ниже — принудительная проверка staging-дерева.
 *
 * Имя актива — Minimax_Studio_update.zip (строго как ASSET_NAME в
 * src/lib/app-update.ts, иначе приложение его не найдёт в релизе).
 *
 * Использование:
 *   node scripts/make-update-zip.mjs [ref]   (по умолчанию HEAD)
 *
 * Архив берёт git-дерево из REF, а .next — из рабочего дерева: перед выпуском
 * коммитьте, собирайте (npm run release) и только потом запускайте скрипт.
 * Версия в архиве (package.json из REF) сверяется с релизным тегом на стороне
 * фида; здесь дополнительно сверяем её с рабочим деревом — защита от «собрал из
 * старой головы».
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
// (правка 1324) внутренние файлы разработки не должны ехать пользователю
import { findInternalInListing, INTERNAL_PACK_FILES, stripInternalFiles } from './pack-excludes.mjs'

const ROOT = process.cwd()
const REF = process.argv[2] || 'HEAD'
const TMP = join(ROOT, '.update-build')
const TMP_ZIP = join(ROOT, '.update-build', 'tree.zip')
const OUT = join(ROOT, 'Minimax_Studio_update.zip')
const TAR = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')

function run(label, cmd, args) {
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit', shell: false })
  if (r.status !== 0) {
    console.error(`[update-zip] ПРОВАЛ: ${label}`)
    process.exit(1)
  }
}

/** (правка 1000) Защита от гигантского update.zip: без prune .next весит ~1.5 ГБ. */
function dirSize(dir) {
  let total = 0
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    total += e.isDirectory() ? dirSize(p) : statSync(p).size
  }
  return total
}

// .next обязан быть собранным и ужатым.
if (!existsSync(join(ROOT, '.next', 'BUILD_ID'))) {
  console.error('[update-zip] .next не собран — сначала выполните `npm run release`')
  process.exit(1)
}

// (правка 1000) Не даём случайно опубликовать 170+ МБ архив: старый путь
// забывал prune-build, хотя для обновления хватает ~10 МБ .next.
const nextBytes = dirSize(join(ROOT, '.next'))
if (nextBytes > 150 * 1024 * 1024) {
  console.error(
    `[update-zip] .next весит ${(nextBytes / 1024 / 1024).toFixed(0)} МБ — ` +
    'сначала выполните `node scripts/prune-build.mjs` (без prune архив раздувается до ~175 МБ)',
  )
  process.exit(1)
}

const pkgVer = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8')).version

rmSync(TMP, { recursive: true, force: true })
mkdirSync(TMP, { recursive: true })

console.log(`[update-zip] git-дерево из ${REF}...`)
run('git archive', 'git', ['archive', '--format=zip', '-o', TMP_ZIP, REF])
run('tree.zip -> tree/', TAR, ['-xf', TMP_ZIP, '-C', TMP])
rmSync(TMP_ZIP, { force: true })

const stagedPkg = join(TMP, 'package.json')
if (!existsSync(stagedPkg)) {
  console.error('[update-zip] в дереве нет package.json — странное HEAD')
  process.exit(1)
}
const refVer = JSON.parse(readFileSync(stagedPkg, 'utf-8')).version
if (refVer !== pkgVer) {
  console.error(`[update-zip] версия в ${REF} (${refVer}) != версия рабочего дерева (${pkgVer}) — закоммитьте изменения перед сборкой архива`)
  process.exit(1)
}

console.log('[update-zip] копирование .next в дерево...')
cpSync(join(ROOT, '.next'), join(TMP, '.next'), { recursive: true })

/* (правка 1324) Чистим staging от файлов внутренней разработки (AGENTS.md):
   в git они остаются — в папке установленной студии им делать нечего. */
const stripped = stripInternalFiles(TMP, { join, existsSync, rmSync })
if (stripped.length) console.log(`[update-zip] исключено из архива: ${stripped.join(', ')}`)

// (правка 1053) staging = то, что упакуется: git-дерево + .next. upscale/bin
// (DLSS) в апдейт-зипе быть не должно — проваливаем сборку, если он там
// появился (например, runtime случайно закоммитили в HEAD).
const stagedBin = join(TMP, 'upscale', 'bin')
if (existsSync(stagedBin)) {
  console.error('[update-zip] ПРОВАЛ: в дерево обновы попал upscale/bin (DLSS). ' +
    'Правило: DLSS носит только setup.exe; в git и в update.zip его быть не должно. ' +
    'Проверьте `git ls-files upscale/bin` и откатите коммит с рантаймом.')
  rmSync(TMP, { recursive: true, force: true })
  process.exit(1)
}

// (правка 955) Штамп версии для install.ps1: без .next\H3_APP_VERSION установщик
// считает собранную из архива сборку «устаревшей», сносит её и пересобирает из
// исходников на машине юзера — а там npm-зависимостей может не быть (update-zip
// их не тащит), сборка падает и приложение остаётся без .next. Пишем штамп —
// установщик увидит совпадение с package.json и оставит нашу сборку в покое.
writeFileSync(join(TMP, '.next', 'H3_APP_VERSION'), refVer, 'utf-8')
console.log(`[update-zip] штамп .next\\H3_APP_VERSION = ${refVer}`)

if (existsSync(OUT)) rmSync(OUT, { force: true })
console.log('[update-zip] упаковка...')
run('tar', TAR, ['-a', '-c', '-f', OUT, '-C', TMP, '.'])

const size = statSync(OUT).size
const hash = createHash('sha256').update(readFileSync(OUT)).digest('hex')

/* (правка 1324) Контроль по факту: листаем уже готовый архив и падаем, если
   внутренний файл всё-таки в него попал (например, его добавили в staging
   другим шагом или список исключений испортили). */
const listing = spawnSync(TAR, ['-tf', OUT], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
if (listing.status === 0) {
  const bad = findInternalInListing(listing.stdout)
  if (bad.length) {
    console.error(`[update-zip] ПРОВАЛ: в готовом архиве есть внутренние файлы: ${bad.join(', ')}`)
    process.exit(1)
  }
  console.log(`[update-zip] внутренних файлов в архиве нет: ${INTERNAL_PACK_FILES.join(', ')}`)
} else {
  console.warn('[update-zip] ВНИМАНИЕ: не удалось прочитать листинг архива — проверка состава пропущена')
}

rmSync(TMP, { recursive: true, force: true })

console.log(
  `[update-zip] OK: ${OUT}\n  версия ${refVer}, размер ${(size / 1024 / 1024).toFixed(1)} МБ\n  sha256 ${hash}`,
)
