/**
 * (правка 1230) Полная очистка библиотеки ассетов (RefMod) — чистый модуль.
 *
 * Нужен он потому, что полный сброс студии вычищает `ComfyUI/input`, а превью
 * ассета живёт именно там. Файл `.safetensors` и запись индекса при этом
 * оставались — и во вкладке «Ассеты» после сброса стояли пустые карточки: ни
 * картинки, ни описания. Отдельный класс той же беды — запись со статусом
 * «создаётся» от джоба, который так и не доехал до диска: карточка висела
 * навечно.
 *
 * Второе неудобство — Windows: загруженный RefMod ComfyUI держит как
 * mmap-секцию, и такой файл нельзя удалить, пока ядро работает. Поэтому
 * неудачники уходят в очередь `data/refmods-pending-purge.json`: интерфейс их
 * больше не показывает, а при следующем запуске студии (когда ComfyUI ещё
 * ничего не грузил) файлы доудаляются.
 *
 * Сюда же вынесен и потолок статуса «создаётся» (`BUILDING_TTL_MS`): он
 * считается от `buildingAt`, который пишет роут создания.
 *
 * Модуль намеренно не знает ни про config.ini, ни про стору: только `fs`
 * и `path` — без «node:»-префикса (см. next.config.ts: в браузерных
 * компиляциях dev схема «node:» не резолвится, а обычный 'fs'/'path'
 * заглушается fallback'ом), а пути ему передаёт вызывающий. Так его могут импортировать
 * и серверный роут, и точка старта, и регресс-тест
 * scripts/check-comfy-sync.mjs (тот не умеет тянуть модули с импортами без
 * расширения — см. src/lib/refmod-recipe.ts, правка 1204).
 */
import fs from 'fs'
import path from 'path'

export interface PendingPurgeRow {
  /** относительный путь внутри models/refmods (через «/», как в walkRefmodFiles) */
  file: string
  /** mtime на момент пометки — чтобы не спутать с ассетом, созданным заново */
  mtimeMs: number
}

/**
 * (правка 1230) Потолок статуса «создаётся», мс. Извлечение RefMod идёт
 * минуты; если прошло полгода — джоб мёртв (его оборвал перезапуск ComfyUI или
 * сброс), и карточка-пустышка больше никому не нужна.
 */
export const BUILDING_TTL_MS = 6 * 60 * 60 * 1000

/** Жив ли ещё статус «создаётся», отсчитанный от `buildingAt`. */
export function buildingAlive(buildingAt: unknown, now = Date.now()): boolean {
  const born = Number(buildingAt) || 0
  if (!born) return false // возраста нет — откуда пришла запись, неизвестно
  return now - born <= BUILDING_TTL_MS
}

export function readPendingPurge(pendingFile: string): Map<string, number> {
  try {
    // BOM снимаем: файл мог достаться от ручного редактирования в Notepad,
    // а JSON.parse его не переваривает
    const raw = fs.readFileSync(pendingFile, 'utf-8').replace(/^\uFEFF/, '')
    const arr = JSON.parse(raw)
    if (Array.isArray(arr)) {
      const m = new Map<string, number>()
      for (const r of arr as PendingPurgeRow[]) {
        if (r && typeof r.file === 'string') m.set(r.file, Number(r.mtimeMs) || 0)
      }
      return m
    }
  } catch { /* нет файла — очереди нет */ }
  return new Map()
}

/** Пустая очередь = файла не должно оставаться: иначе «мусор» виден вечно. */
export function writePendingPurge(pendingFile: string, rows: Map<string, number>): void {
  try {
    if (rows.size === 0) {
      fs.rmSync(pendingFile, { force: true })
      return
    }
    fs.mkdirSync(path.dirname(pendingFile), { recursive: true })
    const body: PendingPurgeRow[] = [...rows].map(([file, mtimeMs]) => ({ file, mtimeMs }))
    fs.writeFileSync(pendingFile, JSON.stringify(body, null, 2), 'utf-8')
  } catch { /* очередь — не данные: потеряется только попытка дозачистки */ }
}

/**
 * Удаляет ВСЁ содержимое каталога ассетов, оставляя сам каталог (вендорный пак
 * регистрирует свою папку и обязан её найти). Возвращает относительные пути
 * того, что не отдалось (файл держит ComfyUI).
 */
export function purgeDir(dir: string, rel = ''): PendingPurgeRow[] {
  const failed: PendingPurgeRow[] = []
  let names: string[]
  try { names = fs.readdirSync(dir) } catch { return failed }
  for (const n of names) {
    if (!n || n === '.' || n === '..') continue
    const abs = path.join(dir, n)
    const r = rel ? `${rel}/${n}` : n
    try {
      fs.rmSync(abs, { recursive: true, force: true })
      continue
    } catch { /* EBUSY/EPERM — файл держит mmap ComfyUI */ }
    let st: fs.Stats
    try { st = fs.statSync(abs) } catch { continue } // уже успели удалить
    if (st.isDirectory()) failed.push(...purgeDir(abs, r))
    else failed.push({ file: r, mtimeMs: Math.round(st.mtimeMs) })
  }
  return failed
}

/**
 * Дозачистка очереди. Возвращает число удалённых и сколько осталось занятым.
 * Файл с изменившимся mtime — это уже другой ассет (его создали заново под тем
 * же именем), такой удалять нельзя.
 */
export function retryPurge(pendingFile: string, dir: string): { deleted: number; left: number } {
  const rows = readPendingPurge(pendingFile)
  if (rows.size === 0) {
    // файл есть, но пустой или битый — снимаем его, иначе он будет
    // перечитываться на каждом старте
    if (fs.existsSync(pendingFile)) writePendingPurge(pendingFile, new Map())
    return { deleted: 0, left: 0 }
  }
  const root = path.resolve(dir)
  const still = new Map<string, number>()
  let deleted = 0
  for (const [file, mtimeMs] of rows) {
    const abs = path.resolve(root, file)
    // очередь писали мы, но путь обязан остаться внутри models/refmods
    if (abs !== root && !abs.startsWith(root + path.sep)) continue
    let st: fs.Stats
    try { st = fs.statSync(abs) } catch { continue } // уже удалён
    if (mtimeMs && Math.round(st.mtimeMs) !== mtimeMs) continue
    try {
      fs.rmSync(abs, { force: true })
      deleted++
    } catch {
      still.set(file, mtimeMs)
    }
  }
  writePendingPurge(pendingFile, still)
  return { deleted, left: still.size }
}

/**
 * Помечен ли файл на диске к удалению. Мtime узнаёт перезаписанный файл:
 * ассет с тем же именем создали заново — он живой.
 */
export function isPendingPurge(pending: Map<string, number>, relPath: string, mtimeMs: number): boolean {
  const want = pending.get(relPath)
  if (want === undefined) return false
  if (!want) return true
  return Math.round(mtimeMs) === want
}
