/**
 * (правка 1332) Свои пресеты пользователя: чистая логика без импортов.
 *
 * Стор (zustand + localStorage) — в preset-custom-store.ts; здесь только то,
 * что можно проверить офлайн: нормализация, генерация id, поиск и сборка
 * карты «id → фрагмент» для отправки на сервер.
 *
 * Модуль импорт-фри: его исполняют офлайн-тест scripts/preset-thumbs-test.mjs
 * и страж check:comfy-sync.
 */

export const CUSTOM_LABEL_MIN = 2
export const CUSTOM_LABEL_MAX = 60
export const CUSTOM_FRAGMENT_MIN = 3
export const CUSTOM_FRAGMENT_MAX = 400

/** Значение «ничего не выбирать» — как PRESET_NONE, но без импорта (фри-модуль). */
const NONE = 'none'

/**
 * Нормализация пары «название + фрагмент» из редактора: пробелы схлопываются,
 * границы проверяются. null — форма не Sending (короткое/длинное/пустое).
 */
export function normalizeCustom(
  label: string,
  fragment: string,
): { label: string; fragment: string } | null {
  const l = (label || '').trim().replace(/\s+/g, ' ')
  const f = (fragment || '').trim()
  if (l.length < CUSTOM_LABEL_MIN || l.length > CUSTOM_LABEL_MAX) return null
  if (f.length < CUSTOM_FRAGMENT_MIN || f.length > CUSTOM_FRAGMENT_MAX) return null
  return { label: l, fragment: f }
}

/** Уникальный id нового своего пресета. */
export function newCustomId(): string {
  return `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}

/** Поиск по id (null — не найден). */
export function findCustom<T extends { id: string }>(items: T[], id: string): T | null {
  return items.find((it) => it.id === id) ?? null
}

/**
 * Для отправки на сервер: карта «id → фрагмент» ТОЛЬКО по тем своим пресетам,
 * что реально выбраны в selection. Встроенные id и 'none' в карту не попадают —
 * сервер знает их фрагменты из своего справочника.
 */
export function customFragmentMap(
  items: Array<{ id: string; fragment: string }>,
  selection: Record<string, string | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const id of Object.values(selection)) {
    if (!id || id === NONE) continue
    const it = items.find((x) => x.id === id)
    if (it && typeof it.fragment === 'string' && it.fragment.trim()) {
      out[id] = it.fragment.trim()
    }
  }
  return out
}