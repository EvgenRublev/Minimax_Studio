/**
 * (правка 1385) Единое правило seed для генераторов и маршрутов.
 *
 * Отрицательный/отсутствующий/нечисловой seed — случайный. Ноль — валидный
 * конкретный seed (раньше Refine/Tile считали его «пустым» и подменяли
 * случайным). Маршруты разрешают seed ДО сборки графа и пишут в сайдкар уже
 * фактическое число, поэтому «Повторить» воспроизводит прогон.
 */
export function resolveSeed(seed: unknown): number {
  if (typeof seed !== 'number' || !Number.isFinite(seed) || seed < 0) {
    return Math.floor(Math.random() * 2 ** 31)
  }
  return Math.min(Math.floor(seed), 2 ** 31 - 1)
}
