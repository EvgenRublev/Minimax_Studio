#!/usr/bin/env node
/**
 * (правка 1175) Сборка апдейт-зипа ИЗ РАБОЧЕГО КАТАЛОГА — для тестов на другом
 * железе без релиза и без коммита.
 *
 * Причина: scripts/make-update-zip.mjs берёт дерево из `git archive <ref>`,
 * то есть только закоммиченное. Правки 1174/1175 и вендорный пак RefMod (его в
 * git ещё нет) в такое дерево не попали бы, а коммитить и релизить без команды
 * пользователя нельзя.
 *
 * Что делает скрипт:
 *   1. собирает дерево рабочего каталога во ВРЕМЕННОМ индексе
 *      (GIT_INDEX_FILE → git read-tree HEAD → git add -A → git write-tree).
 *      HEAD, ветки и теги не двигаются: в .git/objects кладутся только блобы,
 *      их потом собирает git gc;
 *   2. config/config.ini берёт из HEAD — локально он изменён прогонами, на
 *      другой машине свой;
 *   3. проверяет, что в дереве есть пак RefMod, роуты и компоненты «Ассетов»,
 *      и что нет upscale/bin (DLSS ездит только в setup.exe — правило 1053);
 *   4. зовёт make-update-zip.mjs <tree> — тот добавляет .next, ставит
 *      .next\H3_APP_VERSION и пишет Minimax_Studio_update.zip.
 *
 * Запуск (из корня студии):
 *   node scripts/prune-build.mjs          ← иначе .next не проходит лимит 150 МБ
 *   node scripts/make-test-update-zip.mjs
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = process.cwd()
// Индекс ОБЯЗАНО жить вне рабочего каталога: файл индекса внутри репозитория
// сам попадает в `git add -A` (в дереве появляются .update-build-index[.lock]).
const TMP_INDEX = join(tmpdir(), `h3-test-index-${process.pid}-${Date.now()}`)
const OUT = join(ROOT, 'Minimax_Studio_update.zip')

function git(args, opts = {}) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf-8', ...opts })
  if (r.status !== 0) {
    if (r.stderr) process.stderr.write(String(r.stderr))
    throw new Error(`git ${args.join(' ')} → статус ${r.status}`)
  }
  return String(r.stdout || '').trim()
}

/** В дереве обязаны быть эти пути (иначе апдейт глушит фичу на клиенте). */
const MUST_HAVE = [
  'custom nodes/ComfyUI-MiniMaxH3Mod/__init__.py',
  'custom nodes/ComfyUI-MiniMaxH3Mod/nodes.py',
  'custom nodes/ComfyUI-MiniMaxH3Mod/VENDORED.txt',
  'src/app/api/refmods/route.ts',
  'src/app/api/refmods/create/route.ts',
  'src/components/h3/assets-view.tsx',
  'src/components/h3/asset-create-dialog.tsx',
  'src/components/h3/refmod-strip.tsx',
  'src/lib/refmod-config.ts',
  'src/lib/refmod-select.ts',
  'src/lib/refmod-selection-store.ts',
  'src/lib/refmods-store.ts',
  'src/lib/comfy/refmod-graph.ts',
  'src/lib/comfy/refmod-nodes.ts',
  // (правка 1230) полный сброс обязан доезжать целиком: роут чистит библиотеку
  // ассетов, а instrumentation.ts доудаляет то, что держал запущенный ComfyUI
  'src/app/api/reset/full/route.ts',
  'src/instrumentation.ts',
  'src/lib/i18n/messages/en/views.json',
  'src/lib/i18n/messages/en/api.json',
  // (правка 1262) обновлённая 2D-нода апскейлера обязана доезжать: апдейт-зип
  // папку ComfyUI не трогает, её везёт синк при запуске — но только если файл
  // есть в дереве апдейта.
  'custom nodes/Comfyui_Minimax_h3_latent_Upscaler/nodes/minimax_h3_latent_upscaler_2d.py',
  'custom nodes/Comfyui_Minimax_h3_latent_Upscaler/OVERRIDE.txt',
]

if (!existsSync(join(ROOT, '.next', 'BUILD_ID'))) {
  console.error('[test-zip] .next не собран — сначала сборка (node scripts/build.mjs)')
  process.exit(1)
}

if (existsSync(TMP_INDEX)) rmSync(TMP_INDEX, { force: true })
process.env.GIT_INDEX_FILE = TMP_INDEX

let tree = ''
try {
  git(['read-tree', 'HEAD'])
  git(['add', '-A', '--'])
  // (правка 1175) `.env` и `config\config.ini` из тестового архива убираем
  // вовсе: штатный апдейтер (apply_update.ps1) копирует их только если их нет,
  // а ручной «распаковать поверх» затёр бы настройки другой машины.
  git(['update-index', '--force-remove', '--', '.env'])
  git(['update-index', '--force-remove', '--', 'config/config.ini'])
  // (правка 1178) data/refmods.json — локальный индекс библиотеки ассетов:
  // имена и описания этого пользователя плюс флаг building. На другой машине
  // из него растёт фантомная карточка «Собирается из референсов…» для файла,
  // которого там нет. В git он теперь в .gitignore, но рабочее дерево всё равно
  // мог притащить сюда другой неигнорируемый сосед — снимаем явно.
  git(['update-index', '--force-remove', '--', 'data/refmods.json'])
  tree = git(['write-tree'])
} finally {
  delete process.env.GIT_INDEX_FILE
  if (existsSync(TMP_INDEX)) rmSync(TMP_INDEX, { force: true })
}

console.log(`[test-zip] дерево рабочего каталога: ${tree}`)

const listing = git(['ls-tree', '-r', '--name-only', tree], { maxBuffer: 64 * 1024 * 1024 })
  .split('\n')
  .filter(Boolean)

for (const p of MUST_HAVE) {
  if (!listing.includes(p)) throw new Error(`в дереве нет ${p} — фича не доедет`)
}
// Мусор рабочего каталога в апдейт не пускаем: `git add -A` берёт только
// НЕигнорируемое, но лиший state-файл в zip раздувает апдейт и оставляет на
// машине клиента чужие файлы.
const FORBIDDEN = [
  'Minimax_Studio_update.zip',
  '.update-build-index',
  '.update-build-index.lock',
  'start_error.log',
  'setup.exe',
  // настройки чужой машины не должны приехать из тестового архива
  '.env',
  'config/config.ini',
  // (правка 1178) индекс библиотеки ассетов этого пользователя
  'data/refmods.json',
  // (правка 1230) очередь недоеденных удалений RefMod — состояние этой машины
  'data/refmods-pending-purge.json',
]
for (const p of FORBIDDEN) {
  if (listing.includes(p)) throw new Error(`в дереве есть ${p} — рабочее дерево мусорит в апдейт`)
}
const big = []
for (const line of git(['ls-tree', '-r', '-l', tree], { maxBuffer: 64 * 1024 * 1024 }).split('\n')) {
  const cols = line.split('\t')
  const path = cols[cols.length - 1]
  const sizeField = cols[0].split(/\s+/).pop()
  if (path && /^\d+$/.test(sizeField) && Number(sizeField) > 8 * 1024 * 1024) {
    big.push(`${path} ${(Number(sizeField) / 1024 / 1024).toFixed(1)} МБ`)
  }
}
if (big.length) console.log('[test-zip] крупные файлы (>8 МБ): ' + big.join(', '))
const packFiles = listing.filter((f) => f.startsWith('custom nodes/ComfyUI-MiniMaxH3Mod/'))
if (listing.some((f) => f.startsWith('upscale/bin/'))) {
  throw new Error('в дереве есть upscale/bin (DLSS) — в апдейт-зипе его быть не должно (правило 1053)')
}
// (правка 1178) data/ — пользовательское состояние этой машины (индекс
// библиотеки ассетов, чаты, loras). Приложения на другой машине создают его
// сами; привезённый индекс показывает чужие карточки и статусы.
const userData = listing.filter((f) => f === 'data' || f.startsWith('data/'))
if (userData.length) {
  throw new Error(`в дереве есть пользовательские файлы: ${userData.slice(0, 6).join(', ')} — в апдейт-зип их класть нельзя`)
}
console.log(`[test-zip] файлов в дереве: ${listing.length}, RefMod-пака: ${packFiles.length}`)
console.log('[test-zip] .env, config/config.ini и data/ из архива исключены — ручной перенос не затрёт настройки и библиотеку другой машины')

// Версия в дереве = версия рабочего каталога (иначе упаковщик валит сборку).
const ver = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8')).version
console.log(`[test-zip] версия: ${ver}`)

const r = spawnSync(process.execPath, [join(ROOT, 'scripts', 'make-update-zip.mjs'), tree], {
  cwd: ROOT,
  stdio: 'inherit',
})
if (r.status !== 0) {
  console.error(`[test-zip] make-update-zip.mjs завершился со статусом ${r.status}`)
  process.exit(r.status || 1)
}

const buf = readFileSync(OUT)
const sha = createHash('sha256').update(buf).digest('hex')
console.log(
  `[test-zip] ГОТОВО: ${OUT}\n  версия ${ver}, размер ${(statSync(OUT).size / 1024 / 1024).toFixed(1)} МБ\n` +
  `  sha256 ${sha}\n  дерево ${tree} (коммита нет — HEAD не двигался)`,
)
