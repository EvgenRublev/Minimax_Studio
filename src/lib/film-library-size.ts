/**
 * (правка 1355, по скриншоту юзера) Два независимых размера:
 *  • карточка фильма — сетка на экране списка фильмов;
 *  • кадр — сетка кадров на экране фильма.
 *
 * По умолчанию — 400 px и там, и там; максимум в 3 раза больше дефолта
 * (1200 px). Ключи — v2: дефолты сменились с изначальных 230/150, поэтому
 * старые записи хранилища брошены (фича ещё не релизная, терять нечего);
 * значение переживает перезапуск студии (localStorage, тот же способ, что
 * у `minimax.gallery.preview-size` в галереях).
 *
 * Размер хранится как МИНИМАЛЬНАЯ ширина колонки сетки (`repeat(auto-fill,
 * minmax(px, 1fr))`): сколько колонок влезает — столько и рисуется, браузер
 * сам раскладывает. Числа и ключи живут здесь, а не внутри компонента —
 * вкладки перемонтируются при открытии/закрытии фильма.
 *
 * ВАЖНО (урок правки 1194): значение minmax подставляется в inline-style, а
 * не в tailwind-класс — Tailwind сканирует исходник и не генерирует утилиту,
 * если имя класса собирается из переменной, поэтому сетка обязана получать
 * число через style, а не через класс.
 */

export const CARD_SIZE_KEY = 'minimax.films.card-size-v2'
export const FRAME_SIZE_KEY = 'minimax.films.frame-size-v2'

/** Минимальная ширина карточки фильма, px. */
export const CARD_SIZE_MIN = 160
/** Максимум — в 3 раза больше дефолта (запрос юзера). */
export const CARD_SIZE_MAX = 1200
/** Дефолт по запросу юзера: карточки фильмов — 400 px. */
export const CARD_SIZE_DEFAULT = 400

/** Минимальная ширина кадра (стилошота) внутри фильма, px. */
export const FRAME_SIZE_MIN = 80
/** Максимум — в 3 раза больше дефолта (запрос юзера). */
export const FRAME_SIZE_MAX = 1200
/** Дефолт по запросу юзера: карточки стилшотов — 400 px. */
export const FRAME_SIZE_DEFAULT = 400

/** Шаг ползунка: мельче 10 px сетка всё равно округляет колонки. */
export const SIZE_STEP = 10

function readSize(key: string, min: number, max: number, def: number): number {
  try {
    if (typeof localStorage === 'undefined') return def
    const n = Number.parseInt(localStorage.getItem(key) ?? '', 10)
    if (!Number.isFinite(n)) return def
    return Math.min(Math.max(n, min), max)
  } catch {
    /* localStorage недоступен (приватный режим) — дефолт на сессию */
    return def
  }
}

function saveSize(key: string, value: number): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, String(Math.round(value)))
  } catch { /* недоступен — только сессия */ }
}

export function readCardSize(): number {
  return readSize(CARD_SIZE_KEY, CARD_SIZE_MIN, CARD_SIZE_MAX, CARD_SIZE_DEFAULT)
}

export function readFrameSize(): number {
  return readSize(FRAME_SIZE_KEY, FRAME_SIZE_MIN, FRAME_SIZE_MAX, FRAME_SIZE_DEFAULT)
}

export function saveCardSize(value: number): void {
  saveSize(CARD_SIZE_KEY, value)
}

export function saveFrameSize(value: number): void {
  saveSize(FRAME_SIZE_KEY, value)
}