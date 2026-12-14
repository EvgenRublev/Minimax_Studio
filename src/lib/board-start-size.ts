/**
 * (правка 1327) Стартовый размер карточки «Доски» при импорте — ФИКСИРОВАННЫЙ.
 *
 * До этой правки мировая ширина делилась на текущий зум доски (`base / zoom`),
 * поэтому импорт на 200 % давал карточку вдвое меньше по миру, чем импорт на
 * 100 %: на доске оказывались карточки разного размера в зависимости от того,
 * на каком зуме их бросили. Размер теперь один и тот же при любом зуме — доля
 * ширины холста с границами 320–1100 world-px. (Экранная видимая величина,
 * разумеется, умножается на зум при отрисовке холста — это нормальное поведение.)
 *
 * Позиция карточки по-прежнему зависит от вида (центр текущего вида / точка
 * drop'а) — это не размер, и его трогать не нужно.
 *
 * Модуль импорт-фри: его исполняют офлайн-тест
 * `scripts/board-start-size-test.mjs` и страж `check:comfy-sync`.
 */

export const START_MIN_W = 320
export const START_MAX_W = 1100
export const START_SHARE = 0.42

/** Доска ещё не монтировалась в этой сессии (container = 0) — разумная ширина. */
export const START_FALLBACK_W = 600

/** Мировая ширина новой карточки: одна и та же при любом зуме. */
export function boardStartWidth(containerW: number): number {
  const base = containerW > 0 ? containerW * START_SHARE : START_FALLBACK_W
  return Math.round(Math.min(START_MAX_W, Math.max(START_MIN_W, base)))
}

/** Стартовый габарит карточки: ширина фиксирована, высота — от пропорции файла. */
export function boardStartSize(opts: { containerW: number; ratio: number }): {
  width: number
  height: number
} {
  const width = boardStartWidth(opts.containerW)
  return { width, height: Math.max(1, Math.round(width * opts.ratio)) }
}