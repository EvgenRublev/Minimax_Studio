/**
 * (правка 1001, обобщена правкой 1266) Правило «галерея показывает работы
 * выбранной папки» — ОДНА функция на все вкладки.
 *
 * Смысл (из правки 1001): «Общая папка» (`''`) — ВСЕ работы, включая лежащие в
 * папках проектов; конкретная папка — только её работы и её подпапки. Папка
 * выбирается там же, куда пишется результат (поле «Папка:» на вкладке), поэтому
 * человек видит ровно то, что получится в этом прогоне.
 *
 * Модуль без импортов: его тянут и видеогриде (`video-gallery-grid.tsx`), и
 * грид картинок (`photo-view.tsx`), и офлайн-проверка
 * `scripts/check-comfy-sync.mjs`, которая исполняет правило поведением.
 * Разъезд этих двух мест и был багом: в «Генерации» список сужался выбранной
 * папкой, а в «Изображениях» — всегда показывал всё.
 */

/** Попадает ли работа из `subfolder` в выбранную папку `folder`. */
export function inSelectedFolder(
  subfolder: string | undefined,
  folder: string | undefined,
): boolean {
  if (!folder) return true // «Общая папка» = всё
  const sub = subfolder || ''
  // Сравнение точное И префикс со слэшем: папка «pro» не должна затягивать
  // «projects» — только настоящие подпапки.
  return sub === folder || sub.startsWith(folder + '/')
}

/** Список работ для выбранной папки (пустая папка = список без изменений). */
export function filterBySelectedFolder<T extends { subfolder?: string }>(
  files: readonly T[],
  folder: string | undefined,
): T[] {
  if (!folder) return files as T[]
  return files.filter((f) => inSelectedFolder(f.subfolder, folder))
}
