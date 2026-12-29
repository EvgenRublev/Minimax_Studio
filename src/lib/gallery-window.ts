/** Все карточки результатов — 16:9. Колонки и зазор берём из фактической
 * CSS-сетки: даже при дробном масштабе браузер сам решает, сколько их влезло. */
export interface GalleryLayout {
  columns: number
  step: number
  gap: number
}

export function galleryLayout(tracks: string, gap: number): GalleryLayout | null {
  const widths = tracks.split(' ').map(parseFloat)
  if (!widths.every(w => Number.isFinite(w) && w > 0)) return null
  return { columns: widths.length, step: Math.max(...widths) * 9 / 16 + gap, gap }
}

/** При повторных переключениях храним исходную ячейку: пересчёт от начала
 * каждого нового ряда сдвигал бы позицию к началу папки после каждой смены. */
export function galleryAnchor(top: number, layout: GalleryLayout) {
  const row = Math.max(0, top) / layout.step
  return { first: Math.floor(row) * layout.columns, fraction: row % 1 }
}

export function galleryScrollTop(anchor: ReturnType<typeof galleryAnchor>, next: GalleryLayout): number {
  return (Math.floor(anchor.first / next.columns) + anchor.fraction) * next.step
}

/** Границы [start, end) — индексы именно файлов. Живая карточка занимает
 * одно место в начале сетки, но в список файлов и в нумерацию не входит. */
export function galleryWindow(layout: GalleryLayout, count: number, live: boolean, top: number, viewport: number) {
  const { columns, step, gap } = layout
  const offset = live ? 1 : 0
  const rows = Math.ceil((count + offset) / columns)
  const height = Math.max(0, rows * step - gap)
  // В начале прокрутки часть окна занимает sticky-панель. Считаем с запасом
  // по всей высоте, чтобы не измерять панель и карточки при прокрутке.
  const y = Math.min(Math.max(0, top), Math.max(0, height - viewport))
  const first = Math.max(0, Math.floor(y / step) - 2)
  const last = Math.min(rows, Math.ceil((y + viewport) / step) + 2)
  return {
    height,
    paddingTop: first * step,
    showLive: live && first === 0,
    start: Math.max(0, first * columns - offset),
    end: Math.min(count, last * columns - offset),
  }
}
