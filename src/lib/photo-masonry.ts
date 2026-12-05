/**
 * (правка 1192) Раскладка галереи картинок с сохранением порядка.
 *
 * CSS-мультиколонки (`columns`) заполняются ВЕРТИКАЛЬНО: первая колонка
 * получает первые N штук, вторая — следующие. Для галереи, отсортированной по
 * дате генерации, это выглядит как «картинки перемешались»: свежие размазаны
 * по колонкам, а чтение слева направо ломается.
 *
 * Поэтому колонки считаются здесь: раскладка «в самую короткую колонку»
 * (классический masonry). Инварианты, за ними следит check-comfy-sync:
 *  • внутри каждой колонки карточки идут в порядке входа, т.е. по дате
 *    генерации (свежие выше);
 *  • ни одна карточка не теряется и не задваивается;
 *  • первые N карточек (N = число колонок) занимают разные колонки — то есть
 *    самые свежие читаются строкой слева направо, а не размазаны по колонкам,
 *    как при CSS `columns`;
 *  • heights колонок сбалансированы, дырок нет.
 */

/** Высота подписи/панели карточки в долях ширины колонки (для баланса). */
export const MASONRY_CAPTION_UNITS = 0.16

/**
 * @param items      элементы в исходном порядке (у галереи — по mtime убыв.)
 * @param columns    число колонок (>= 1)
 * @param ratioOf    высота элемента на единицу ширины колонки (h/w, у картинок
 *                   — из настоящих размеров файла) + подпись
 * @returns          массив колонок; flatten() == исходный массив
 */
export function distributeIntoColumns<T>(
  items: T[],
  columns: number,
  ratioOf: (item: T) => number,
): T[][] {
  const n = Math.max(1, Math.floor(columns) || 1)
  const buckets: T[][] = Array.from({ length: n }, () => [])
  const height = new Array(n).fill(0)
  for (const item of items) {
    // среди равных берём левей — иначе порядок «прыгает» при одинаковых высотах
    let best = 0
    for (let i = 1; i < n; i++) if (height[i] < height[best] - 1e-9) best = i
    buckets[best].push(item)
    const r = ratioOf(item)
    height[best] += Number.isFinite(r) && r > 0 ? r : 1
  }
  return buckets
}

/** Пропорция карточки: h/w из пикселей файла; 1 — если размеры неизвестны. */
export function aspectFromSize(width: number | null | undefined, height: number | null | undefined): number {
  return width && height ? height / width : 1
}
