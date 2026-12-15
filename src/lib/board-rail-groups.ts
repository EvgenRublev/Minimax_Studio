/**
 * (правка 1259) Порядок работ в рейке «Источники» на Доске.
 *
 * Рейка раньше показывала ОДИН плоский список — самый свежий сверху. Пока
 * работы лежали в общей папке, это было терпимо. С правкой 1257–1258 картина
 * изменилась: и картинки, и видео пишутся в папку проекта, у человека их
 * десятки, и в плоском списке за 60 карточек (таков лимит рейки) нужная работа
 * просто не попадает — видно только самое свежее.
 *
 * Здесь чистая логика без React и без DOM: фильтр по папке, сортировка
 * «по папкам» (внутри папки — свежие раньше) и разбивка на группы для
 * заголовков. Модуль намеренно без `@/`-импортов — его исполняет
 * `scripts/check-comfy-sync.mjs` и проверяет поведение, а не текст.
 */

/** Минимальный профиль элемента рейки: его дают оба списка — картинки и видео. */
export interface RailItemLike {
  filename: string
  subfolder?: string
  mtime?: number
}

/** Папка элемента: '' = общая папка (корень output). */
export function railFolderPath(f: RailItemLike): string {
  return f.subfolder || ''
}

/** Общий порядок папок: сначала общая, дальше по имени (с учётом регистра). */
export function railFolderCompare(a: string, b: string): number {
  if (a === b) return 0
  if (a === '') return -1
  if (b === '') return 1
  return a.localeCompare(b, 'ru', { sensitivity: 'base', numeric: true })
}

/**
 * Фильтр по папке. '' = все папки. Выбор папки включает её подпапки — ровно
 * как в «Галерее» (правка 495): человек жмёт «проект» и видит всё, что в нём.
 */
export function railFilterFolder<T extends RailItemLike>(items: T[], folder: string): T[] {
  if (!folder) return items
  return items.filter((f) => {
    const p = railFolderPath(f)
    return p === folder || p.startsWith(folder + '/')
  })
}

/** Свежесть: новые работы выше. mtime может не прийти — считаем 0. */
function byNewest(a: RailItemLike, b: RailItemLike): number {
  return (b.mtime ?? 0) - (a.mtime ?? 0)
}

/**
 * Сортировка «по папкам»: группы идут в алфавитном порядке папок (общая —
 * первая), внутри группы — по свежести. Это и есть ответ на жалобу «не найти
 * свою работу»: всё, что лежит рядом, стоит рядом и в рейке.
 */
export function railSortByFolder<T extends RailItemLike>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    const d = railFolderCompare(railFolderPath(a), railFolderPath(b))
    return d !== 0 ? d : byNewest(a, b)
  })
}

/** Сортировка «по дате» — прежнее поведение рейки (свежее сверху). */
export function railSortByDate<T extends RailItemLike>(items: T[]): T[] {
  return [...items].sort(byNewest)
}

export interface RailGroup<T> {
  folder: string
  items: T[]
}

/**
 * Разбивка уже отсортированного «по папкам» списка на группы — для заголовков.
 * Список, где все элементы в одной папке, даёт ОДНУ группу: заголовок тогда
 * не рисуем (в этом случае его решает фильтр-селектор).
 */
export function railGroups<T extends RailItemLike>(sorted: T[]): RailGroup<T>[] {
  const out: RailGroup<T>[] = []
  for (const f of sorted) {
    const p = railFolderPath(f)
    const last = out[out.length - 1]
    if (last && last.folder === p) last.items.push(f)
    else out.push({ folder: p, items: [f] })
  }
  return out
}

/**
 * (правка 1348) Лимит — на КАЖДУЮ группу, а не на весь список.
 *
 * Старый код резал `sorted.slice(0, limit)` целиком: в порядке «по папкам»
 * первая идёт общая папка, и при limit+ работах в корне она занимала все
 * слоты — группы папок отсекались ПОЛНОСТЬЮ. Человек выбирал «Все папки» и
 * не видел работы своих папок (реальный кейс: 78 картинок в корне, папка с
 * 8 — невидима; 47+5 видео — впритык, тоже без запаса).
 *
 * Здесь каждая группа получает свои `limit` самых свежих работ, порядок
 * групп сохраняется. Рейка скроллится, превью ленивые — лимит теперь на
 * папку, а не на всю рейку.
 */
export function railCapGroups<T extends RailItemLike>(sorted: T[], limit: number): RailGroup<T>[] {
  return railGroups(sorted).map((g) => ({ folder: g.folder, items: g.items.slice(0, limit) }))
}

/**
 * Список папок для селектора: непустые (общая папка в списке не нужна —
 * это «все работы» или «только общая»), отсортированные. `extra` — папки из
 * внешнего списка (например, folders из /api/comfy/files): они добавляются,
 * даже когда в текущем типе работ в них пусто, чтобы дерево не «прыгало» при
 * переключении Картинки/Видео.
 */
export function railFolders<T extends RailItemLike>(items: T[], extra: string[] = []): string[] {
  const set = new Set<string>()
  for (const f of items) {
    const p = railFolderPath(f)
    if (p) set.add(p)
  }
  for (const p of extra) {
    if (p) set.add(p)
  }
  return [...set].sort(railFolderCompare)
}

/** Сколько элементов списка лежит в папке (с подпапками) — для подписи опции. */
export function railCountInFolder<T extends RailItemLike>(items: T[], folder: string): number {
  if (!folder) return items.length
  return railFilterFolder(items, folder).length
}
