/**
 * (правка 1198) Теги референсов в промпте — общий модуль.
 *
 * Раньше эти три функции жили приватной копией внутри generate-view.tsx, и
 * вкладка «Изображения» их не видела: при удалении или перестановке референса
 * теги `<Picture N>` в промпте оставались старыми (промпт продолыл ссылаться на
 * `<Picture 2>`, хотя в списке осталась одна картинка). Теперь модуль общий,
 * и поведение одинаковое на всех вкладках.
 */

export type RefKind = 'image' | 'video' | 'audio'

/** Тег референса в промпте: <Picture N> / <Video N> / <Audio N>. */
export function refTag(kind: RefKind, n: number): string {
  const tag = kind === 'image' ? 'Picture' : kind === 'video' ? 'Video' : 'Audio'
  return `<${tag} ${n}>`
}

/** refId → текущий тег, нумерация по типу в порядке списка (как в mentions). */
export function tagsForRefs(refs: Array<{ id: string; kind: RefKind }>): Map<string, string> {
  const counters: Record<RefKind, number> = { image: 0, video: 0, audio: 0 }
  const map = new Map<string, string>()
  for (const r of refs) map.set(r.id, refTag(r.kind, ++counters[r.kind]))
  return map
}

/**
 * Переписывает теги референсов в промпте под новый порядок списка:
 * теги удалённых референсов вырезаются, остальные перенумеровываются.
 * Промежуточные плейсхолдеры исключают коллизии при перенумерации
 * (например, swap <Video 1> ↔ <Video 2>).
 */
export function rewritePromptTags(
  prompt: string,
  oldTags: Map<string, string>,
  newTags: Map<string, string>,
): string {
  let any = false
  for (const t of oldTags.values()) {
    if (prompt.includes(t)) { any = true; break }
  }
  if (!any) return prompt
  let text = prompt
  for (const [id, oldTag] of oldTags) {
    const next = newTags.get(id)
    // Удалённый референс: его тег вырезается из промпта целиком
    text = text.split(oldTag).join(next ? `\x00${id}\x00` : '')
  }
  for (const [id, tag] of newTags) {
    text = text.split(`\x00${id}\x00`).join(tag)
  }
  return text
}
