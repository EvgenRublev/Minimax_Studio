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
  // В узкой панели единственная колонка должна помещаться целиком (правка 1456).
  large: 'grid-cols-[repeat(auto-fill,minmax(min(100%,450px),1fr))]',
  medium: 'grid-cols-[repeat(auto-fill,minmax(min(100%,330px),1fr))]',
  small: 'grid-cols-[repeat(auto-fill,minmax(min(100%,270px),1fr))]',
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

/**
 * (правка 1253) Высота ряда сетки превью — для случаев, когда ячейка держит
 * пропорцию через `aspect-ratio` (узкая рейка «Источники» на «Доске»).
 *
 * Причина, по которой ряд задают явно: auto-строка грида считается по
 * СОДЕРЖИМОМУ ячейки, а не по её aspect-ratio. Замер в браузере: карточка
 * шириной 256 px по пропорции 16/10 имеет высоту 160 px, а строка вышла 68 px —
 * карточки налазили друг на друга на 84 px (тем сильнее, чем крупнее
 * масштаб превью).
 *
 * Формула повторяет `repeat(auto-fill, minmax(min, 1fr))`: сколько колонок
 * влезает — такая и ширина, а ряд = ширина × пропорция.
 */
export function previewGridRowHeight(containerW: number, minCol: number, gap: number, ratioH = 10 / 16): number {
  if (!(containerW > 0) || !(minCol > 0) || !(ratioH > 0)) return 0
  const cols = Math.max(1, Math.floor((containerW + gap) / (minCol + gap)))
  const colW = (containerW - (cols - 1) * gap) / cols
  return Math.max(1, Math.round(colW * ratioH))
}
