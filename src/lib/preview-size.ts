/**
 * (правка 1193) Режимы размера превью в галереях — ОДНА настройка на все вкладки.
 *
 * Правка 981 завела три размера превью в видеогалерее, но держала их внутри
 * компонента: галерея «Изображений» (правка 1181) их не наследовала, и там
 * масштаб карточек считался только из ширины окна. Теперь числа и ключ
 * хранилища живут здесь, поэтому переключатель «Крупные / Средние / Мелкие»
 * ведёт себя одинаково и в видео, и в картинках.
 *
 * Минимум 270 px (как в правке 981): в карточку гарантированно влезают номер,
 * длительность и бейджи; мельче делать нельзя — текст на превью не читается.
 */
export type PreviewSize = 'large' | 'medium' | 'small'

/** Ключ localStorage — общий для всех галерей студии. */
export const PREVIEW_SIZE_KEY = 'minimax.gallery.preview-size'

export const PREVIEW_SIZE_ORDER: readonly PreviewSize[] = ['large', 'medium', 'small']

/** Минимальная ширина карточки (CSS px) для каждого режима. */
export const PREVIEW_MIN_WIDTH_PX: Record<PreviewSize, number> = {
  large: 450,
  medium: 330,
  small: 270,
}

/**
 * Классы сетки видеогалереи (auto-fill сам решает число колонок).
 * ВАЖНО (правка 1194): строки обязаны быть ЛИТРАЛАМИ в исходнике — Tailwind
 * сканирует текст файлов и не генерирует утилиту, если имя класса собирается
 * из переменной (подстановка числа внутрь minmax(...)). Именно так и сломался размер
 * превьюшек в видеогалерее после выноса чисел в этот модуль: класса нет в
 * CSS → grid-cols нет → одна колонка на всю ширину.
 */
export const PREVIEW_COLUMN_CLASS: Record<PreviewSize, string> = {
  large: 'grid-cols-[repeat(auto-fill,minmax(450px,1fr))]',
  medium: 'grid-cols-[repeat(auto-fill,minmax(330px,1fr))]',
  small: 'grid-cols-[repeat(auto-fill,minmax(270px,1fr))]',
}

export function previewColumnClass(size: PreviewSize): string {
  return PREVIEW_COLUMN_CLASS[size]
}

export function normalizePreviewSize(value: unknown): PreviewSize | null {
  return typeof value === 'string' && (PREVIEW_SIZE_ORDER as readonly string[]).includes(value)
    ? (value as PreviewSize)
    : null
}

/** Чтение сохранённого режима; SSR/закрытый localStorage → 'medium'. */
export function readPreviewSize(): PreviewSize {
  try {
    if (typeof localStorage === 'undefined') return 'medium'
    return normalizePreviewSize(localStorage.getItem(PREVIEW_SIZE_KEY)) ?? 'medium'
  } catch {
    return 'medium'
  }
}

export function savePreviewSize(size: PreviewSize): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(PREVIEW_SIZE_KEY, size)
  } catch { /* localStorage недоступен (приватный режим) — только сессия */ }
}
