'use client'

import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { galleryAnchor, galleryLayout, galleryScrollTop, galleryWindow, type GalleryLayout } from '@/lib/gallery-window'

type GalleryFile = { subfolder: string; filename: string }
type GalleryMenu = { key: string; button: HTMLButtonElement }
export interface GalleryCellState {
  selected: boolean
  selIndex: number
  button: HTMLButtonElement | null
}
type RenderCard<T> = (file: T, index: number, state: GalleryCellState) => ReactNode

// При прокрутке меняется только окно. Строки, общие для двух соседних
// положений, сохраняют своё дерево, включая текущий кадр видео и фокус.
function GalleryCell<T>({ file, index, render, ...state }: GalleryCellState & {
  file: T; index: number; render: RenderCard<T>
}) {
  return render(file, index, state)
}
const Cell = memo(GalleryCell) as typeof GalleryCell

type Range = ReturnType<typeof galleryWindow>

export function GalleryWindow<T extends GalleryFile>({ items, live, className, compareKeys, sourceKey, menu, children }: {
  items: readonly T[]
  live: ReactNode
  className: string
  compareKeys: readonly string[]
  sourceKey?: string | null
  menu: GalleryMenu | null
  children: RenderCard<T>
}) {
  const grid = useRef<HTMLDivElement>(null)
  const layout = useRef<GalleryLayout | null>(null)
  const anchor = useRef<ReturnType<typeof galleryAnchor> | null>(null)
  const restoreTop = useRef<number | null>(null)
  const restored = useRef<number | null>(null)
  const [range, setRange] = useState<Range | null>(null)
  const count = items.length
  const hasLive = !!live

  useLayoutEffect(() => { anchor.current = null }, [items, hasLive])

  useLayoutEffect(() => {
    const node = grid.current!
    // На всех вкладках сама сетка и sticky-панель — соседи в одном скроллере.
    const scroller = node.parentElement!
    let viewport = 0
    let current: Range | null = null
    const update = () => {
      if (!layout.current || !viewport) return
      const top = restoreTop.current ?? scroller.scrollTop
      if (restoreTop.current === null && top !== restored.current) anchor.current = null
      const next = galleryWindow(layout.current, count, hasLive, top, viewport)
      if (current && current.start === next.start && current.end === next.end &&
          current.paddingTop === next.paddingTop && current.height === next.height) return
      current = next
      setRange(next)
    }
    const measure = () => {
      viewport = scroller.clientHeight
      if (!viewport || !node.clientWidth) return
      const css = getComputedStyle(node)
      const next = galleryLayout(css.gridTemplateColumns, parseFloat(css.rowGap) || 0)
      if (!next) return
      const prev = layout.current
      if (prev && (prev.columns !== next.columns || prev.step !== next.step)) {
        anchor.current ??= galleryAnchor(scroller.scrollTop, prev)
        restoreTop.current = galleryScrollTop(anchor.current, next)
      }
      layout.current = next
      update()
    }
    measure()
    const observer = new ResizeObserver(measure)
    // При прокрутке меняется padding-top. У border-box размер от этого
    // не меняется, поэтому наблюдатель не перечитывает стили на каждом ряду.
    observer.observe(node, { box: 'border-box' })
    observer.observe(scroller)
    scroller.addEventListener('scroll', update, { passive: true })
    return () => {
      observer.disconnect()
      scroller.removeEventListener('scroll', update)
    }
  }, [className, count, hasLive])

  useLayoutEffect(() => {
    // Меняем позицию только после установки новой высоты всей папки.
    if (restoreTop.current !== null) {
      const scroller = grid.current!.parentElement!
      scroller.scrollTop = restoreTop.current
      restored.current = scroller.scrollTop
      restoreTop.current = null
    }
  }, [range])

  const cells: ReactNode[] = []
  const end = Math.min(count, range?.end ?? 0)
  for (let i = range?.start ?? 0; i < end; i++) {
    const file = items[i]
    const key = `${file.subfolder}/${file.filename}`
    cells.push(<Cell key={key} file={file} index={i} render={children}
      selected={sourceKey === key} selIndex={compareKeys.indexOf(key)} button={menu?.key === key ? menu.button : null} />)
  }
  return (
    <div ref={grid} className={className} style={{
      height: range?.height, paddingTop: range?.paddingTop, alignContent: 'start', overflowAnchor: 'none',
    }}>
      {range?.showLive && live}
      {cells}
    </div>
  )
}

/** Единственная ссылка на якорь вместо массива всех посещённых кнопок.
 * Портал закрывается при прокрутке галереи, но не при прокрутке самого меню. */
export function useGalleryMenu(items: readonly GalleryFile[]) {
  const [menu, setMenu] = useState<GalleryMenu | null>(null)
  useEffect(() => {
    if (!menu) return
    const close = () => setMenu(null)
    if (!menu.button.isConnected) return close()
    const outside = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest('[data-video-actions-menu], [data-photo-actions-menu]')) return
      close()
    }
    const scroll = (event: Event) => {
      if (event.target instanceof Node && event.target.contains(menu.button)) close()
    }
    document.addEventListener('mousedown', outside)
    document.addEventListener('scroll', scroll, true)
    window.addEventListener('resize', close)
    return () => {
      document.removeEventListener('mousedown', outside)
      document.removeEventListener('scroll', scroll, true)
      window.removeEventListener('resize', close)
    }
  }, [menu, items])
  return { menu, setMenu }
}
