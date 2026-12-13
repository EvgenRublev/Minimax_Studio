#!/usr/bin/env node
/**
 * (правки 1042, 1053) Проверка DLSS runtime перед релизом.
 *
 * Инварианты правила 1053:
 *  • полный setup.exe ОБЯЗАН содержать upscale/bin/runtime целиком;
 *  • в Minimax_Studio_update.zip и в git-репозитории GitHub этих файлов
 *    быть НЕ должно (проверяются здесь и в make-update-zip.mjs).
 * Проверка ловит случай, когда upscale/bin не скопирован в payload или
 * частично потерян при пересборке — и наоборот, когда runtime случайно
 * закоммитили в репозиторий.
 */
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { REQUIRED_DLSS_RUNTIME, checkDlssRuntime } from './dlss-runtime.mjs'

const root = resolve(process.argv[2] || process.cwd())
const missing = checkDlssRuntime(root)

if (missing.length > 0) {
  console.error('[dlss] ОШИБКА: в upscale/bin/runtime нет обязательных файлов:')
  for (const rel of missing) console.error(`  - ${rel}`)
  process.exit(1)
}

// (правка 1053) git обязан оставаться чистым: десятки МБ вендорных dll в
// репозитории ломают и клонирование, и update-зипы (git archive берёт
// трекнутые файлы). .gitignore закрывает /upscale/bin/ — ловим обход.
const tracked = spawnSync('git', ['ls-files', '--', 'upscale/bin'], { cwd: root, encoding: 'utf8' })
if (tracked.error) {
  console.error(`[dlss] не удалось спросить git ls-files: ${tracked.error.message}`)
  process.exit(1)
}
const inGit = String(tracked.stdout || '').split(/\r?\n/).filter(Boolean)
if (inGit.length > 0) {
  console.error('[dlss] ОШИБКА: DLSS runtime закоммичен в git (так нельзя, см. AGENTS.md):')
  for (const rel of inGit.slice(0, 10)) console.error(`  - ${rel}`)
  console.error(`  ... всего ${inGit.length} файлов; удалите их из индекса/истории коммита.`)
  process.exit(1)
}

/* (правка 1314) Тот же класс аварии шире: в индекс попадают большие артефакты.
 * 846 МБ setup.exe от 7.4.5 оказались закоммичены через `git add -A`, и тогда
 * Minimax_Studio_update.zip весит 882 МБ вместо 36 (git archive берёт трекнутые
 * файлы), а пуш на GitHub вообще отбивается — у него лимит 100 МБ на файл.
 * Ревизия по размерам в дереве HEAD: дешёвая (один вызов git) и ловит любой
 * мусорный бинарь, а не только setup.exe. */
const tree = spawnSync('git', ['ls-tree', '-r', '-l', 'HEAD'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 })
if (tree.error) {
  console.error(`[dlss] не удалось спросить git ls-tree: ${tree.error.message}`)
  process.exit(1)
}
const LIMIT_MB = 90
const heavy = []
for (const line of String(tree.stdout || '').split(/\r?\n/)) {
  // <mode> blob <sha> <size>\t<path>
  const m = line.match(/^\d+ blob [0-9a-f]+ (\d+)\t(.+)$/)
  if (!m) continue
  const sizeMb = Number(m[1]) / (1024 * 1024)
  const isInstaller = /(^|\/)[^/]*_setup\.exe$/i.test(m[2])
  if (isInstaller) heavy.push([sizeMb, m[2], 'собранный установщик (артефакт релиза, не исходник)'])
  else if (sizeMb > LIMIT_MB) heavy.push([sizeMb, m[2], `больше ${LIMIT_MB} МБ`])
}
if (heavy.length > 0) {
  console.error('[dlss] ОШИБКА: в git-дереве лежат тяжёлые артефакты — update.zip раздуется, а пуш упрётся в лимит GitHub:')
  for (const [mb, rel, why] of heavy.slice(0, 10)) console.error(`  - ${rel} (${mb.toFixed(1)} МБ; ${why})`)
  console.error('  Снимите их из индекса (git rm --cached) и добавьте в .gitignore; если файл уже был в')
  console.error('  незапушенном коммите — переписать историю этого диапазона (git filter-branch --index-filter).')
  process.exit(1)
}

console.log(`[dlss] OK — все ${REQUIRED_DLSS_RUNTIME.length} ключевых DLSS-файлов на месте; git чист (upscale/bin не трекнется).`)
