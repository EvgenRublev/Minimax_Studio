#!/usr/bin/env node
/**
 * (правка 1324) Поведенческий тест списка «не ехать пользователю».
 *
 * `AGENTS.md` — внутренний файл: правила для разработчиков и агентов (порядок
 * релизов, пути тестовых машин, их железо). Он нужен в git, но до 7.4.6 попадал
 * и в `Minimax_Studio_update.zip`, то есть лежал в папке установленной студии у
 * каждого пользователя. Здесь проверяется вся связка: один список, две упаковки
 * и чистка остатка апдейтером.
 *
 * Сеть, GPU и админ не нужны. Запуск: `node scripts/pack-excludes-test.mjs`
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { findInternalInListing, INTERNAL_PACK_FILES, stripInternalFiles } from './pack-excludes.mjs'

let fails = 0
const check = (cond, msg) => {
  console.log((cond ? 'PASS  ' : 'FAIL  ') + msg)
  if (!cond) fails++
}

/* ── 1. сам список ── */
check(INTERNAL_PACK_FILES.includes('AGENTS.md'),
  'внутренний файл разработки стоит в списке исключений')
check(INTERNAL_PACK_FILES.every((p) => !p.startsWith('/') && !p.includes('..') && !/^[a-zA-Z]:/.test(p)),
  'пути списка относительные: ошибка в списке не должна дать право удалять что угодно')
check(!INTERNAL_PACK_FILES.some((p) => /^config[\\/]/i.test(p) || /config\.ini$/i.test(p)),
  'пользовательский config не в списке исключений — апдейтер обязан беречь его')

/* ── 2. вырезание из staging-дерева ── */
{
  const dir = mkdtempSync(join(tmpdir(), 'pack-excl-'))
  try {
    writeFileSync(join(dir, 'AGENTS.md'), '# внутренние правила\n')
    writeFileSync(join(dir, 'README.md'), 'публичный файл\n')
    writeFileSync(join(dir, 'config.ini'), 'не должен быть тронут\n')
    const removed = stripInternalFiles(dir, { join, existsSync, rmSync })
    check(removed.includes('AGENTS.md') && !existsSync(join(dir, 'AGENTS.md')),
      'файл удалён из staging и об этом сообщено в лог сборки')
    check(existsSync(join(dir, 'README.md')) && existsSync(join(dir, 'config.ini')),
      'ничего лишнего не вырезается — только позиции списка')
    const again = stripInternalFiles(dir, { join, existsSync, rmSync })
    check(again.length === 0,
      'повторный вызов не падает и ничего не удаляет (синк может пройти дважды)')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/* ── 3. контроль готового архива по листингу ── */
{
  // tar -tf пишет пути с «./» и через «/», 7z l — таблицу с обратными слэшами
  const listings = [
    './AGENTS.md\n./src/app/page.tsx\n',
    'AGENTS.md\n.next/BUILD_ID\n',
    '.\\AGENTS.md\ninstall\\install.ps1\n',
    '  2 A....D   AGENTS.MD\n  12345  src\\lib\\app-config.ts\n',
  ]
  for (const [i, l] of listings.entries()) {
    check(findInternalInListing(l).includes('AGENTS.md'),
      `листинг №${i + 1}: внутренний файл заметен (разные написи путей, разный регистр)`)
  }
  check(findInternalInListing('./src/app/page.tsx\ninstall/install.ps1\n').length === 0,
    'чистый архив не даёт ложного срабатывания')
  check(findInternalInListing('').length === 0, 'пустой листинг не роняет проверку')
}

/* ── 4. скрипты правда пользуются списком, а не помнят его на слово ── */
{
  const zip = readFileSync(join(process.cwd(), 'scripts/make-update-zip.mjs'), 'utf8')
  const setup = readFileSync(join(process.cwd(), 'scripts/build-setup.mjs'), 'utf8')
  check(/stripInternalFiles\(/.test(zip) && /findInternalInListing\(/.test(zip),
    'update.zip: список применён к staging И проверен по готовому архиву')
  check(/stripInternalFiles\(/.test(setup) && /findInternalInListing\(/.test(setup),
    'setup.exe: то же для payload установщика и листинга NSIS-архива')
  check(setup.indexOf('stripInternalFiles(SRC') > setup.indexOf("cpSync(join(ROOT, 'upscale', 'bin')"),
    'вырезание в payload идёт ПОСЛЕ копирования шагами сборки — иначе файл вернулся бы обратно')
}

/* ── 5. апдейтер снимает остаток у уже обновлённых пользователей ── */
{
  const ps1 = readFileSync(join(process.cwd(), 'install/apply_update.ps1'), 'utf8')
  check(/Remove-IfExists \(Join-Path \$Root 'AGENTS\.md'\)/.test(ps1),
    'apply_update: leftover AGENTS.md удаляется при обновлении — у тех, кто получил его в 7.4.6 и раньше')
  for (const rel of INTERNAL_PACK_FILES) {
    check(ps1.includes(`'${rel}'`), `апдейтер знает про каждую позицию списка: ${rel}`)
  }
}

console.log(fails === 0
  ? `\n[pack-excludes] OK — внутренние файлы не едут ни в update.zip, ни в setup.exe (${INTERNAL_PACK_FILES.length} позиция).`
  : `\n[pack-excludes] ПРОВАЛ: ${fails}`)
process.exit(fails === 0 ? 0 : 1)
