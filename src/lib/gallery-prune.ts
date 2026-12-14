/**
 * (правка 1330) «Удалить всё кроме избранного»: какие файлы работ хранятся.
 *
 * Роут /api/comfy/delete-keep-liked обходит output и каждое файл-работы
 * скармливает planPrune: файл остаётся, если отмечен звёздочкой (флаг liked
 * в сайдкаре .meta.json, тот же, что ставит /api/comfy/like) ИЛИ на него
 * лежит карточка «Доски» (список приходит с клиента — стор доски клиентский).
 * Всё остальное удаляется вместе с сайдкаром, .latent и кэшем превью.
 *
 * Модуль импорт-фри: его исполняет офлайн-тест
 * scripts/gallery-prune-test.mjs и страж check:comfy-sync.
 */

/** Ключ файла работы в списках: корень — '/name.mp4', подпапка — 'proj/name.mp4'. */
export function mediaKey(subfolder: string, filename: string): string {
  return `${subfolder || ''}/${filename}`
}

export interface PruneEntry {
  /** Ключ из mediaKey. */
  key: string
  /** Отмечен звёздочкой (liked в сайдкаре). */
  liked: boolean
  /** На него лежит карточка «Доски». */
  onBoard: boolean
}

export interface PrunePlan {
  deleteKeys: string[]
  keepKeys: string[]
}

/** Решение: хранятся звёздочки и работы «Доски», всё остальное — на удаление. */
export function planPrune(entries: PruneEntry[]): PrunePlan {
  const deleteKeys: string[] = []
  const keepKeys: string[] = []
  for (const e of entries) {
    if (e.liked || e.onBoard) keepKeys.push(e.key)
    else deleteKeys.push(e.key)
  }
  return { deleteKeys, keepKeys }
}
