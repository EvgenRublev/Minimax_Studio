/**
 * (правка 1324) Что НЕ должно попадать в то, что получает пользователь.
 *
 * `AGENTS.md` — внутренний файл: правила для агентов и разработчиков (порядок
 * релизов, размолвки с дроблением, пути тестовых машин и их железо). Он нужен в
 * git, но в папке установленной студии он только мусоршит и показывает
 * внутреннюю кухню.
 *
 * list-файл живёт отдельно, чтобы обе упаковки — `Minimax_Studio_update.zip`
 * (scripts/make-update-zip.mjs) и `setup.exe` (scripts/build-setup.mjs) —
 * вырезали одно и то же и не разъезжались со временем.
 */

/** Относительные пути в git-дереве, которые не едут пользователю. */
export const INTERNAL_PACK_FILES = ['AGENTS.md']

/**
 * Убрать внутренние файлы из staging-дерева (то, что потом пакуется).
 * Возвращает список реально удалённого — скрипты печатируют это в лог, чтобы
 * «почему в архиве нет AGENTS.md» было видно, а не угадывалось.
 */
export function stripInternalFiles(rootDir, fs) {
  const removed = []
  for (const rel of INTERNAL_PACK_FILES) {
    const abs = fs.join(rootDir, ...rel.split('/'))
    if (fs.existsSync(abs)) {
      fs.rmSync(abs, { force: true })
      removed.push(rel)
    }
  }
  return removed
}

/**
 * Проверить готовый архив по его листингу: ни один внутренний файл не должен
 * там оказаться. Листинг — строки путей (`tar -tf` или `7z l`).
 */
export function findInternalInListing(listing) {
  const lines = String(listing || '').replace(/\//g, '\\').split(/\r?\n/)
  const bad = []
  for (const rel of INTERNAL_PACK_FILES) {
    const want = rel.replace(/\//g, '\\').toLowerCase()
    if (lines.some((l) => l.trim().replace(/^\.\\?/, '').toLowerCase().endsWith(want))) bad.push(rel)
  }
  return bad
}
