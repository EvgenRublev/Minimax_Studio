'use client'
/**
 * (правка 1221) Рейка «Источники» вкладки «Доска».
 *
 * Доска принимает не только перетаскивание с других вкладок (его нельзя
 * протащить через переключение вкладок — drag живёт внутри одного окна): здесь
 * те же списки, что в галерее «Изображений» и в видеогалерее, прямо внутри
 * вкладки. Источник данных — существующие сторы студии, ничего не дублируем:
 *  • картинки — `usePhotoGallery` (все папки output, правка 1258),
 *  • видео — `useVideoGallery` (output, все папки проектов),
 *  • файлы с ПК — общий `/api/comfy/upload` → ComfyUI input/.
 *
 * Карточка отдаёт на канвас ТОТ ЖЕ MIME и тот же payload, что и карточка
 * галереи (`PHOTO_DND_MIME` / `H3_VIDEO_DND_MIME`), поэтому доска не различает
 * «свой» drag и drag из другой вкладки — один путь приёма.
 *
 * (правка 1240) Рейка сворачивается в узкую полоску по образцу панели
 * ассистента (там — `assistant-panel.tsx`: 46 px, шеврон и вертикальная
 * подпись). По умолчанию свёрнута — на доске главное поле важнее списка
 * источников; выбор пользователя запоминается в сторе доски. Плюс масштаб
 * превьюшек — общий с галереями переключатель (`preview-size.ts`, одна
 * настройка на все вкладки): рейка рисует сетку помельче/покрупнее тем же
 * выбором, что и «Галерея» с «Изображениями».
 *
 * (правка 1243) Списки живые: как только генерация завершилась, рейка
 * перечитывает их сама, по общему сигналу `useGalleryRefresh` (его шлёт
 * каждый завершённый джоб студии). Без этого человек видел старый список и
 * жал «Обновить» руками.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronLeftIcon, ChevronRightIcon, FilmIcon, ImageIcon, PlusIcon, UploadIcon } from 'lucide-react'
import { GalleryRefreshButton, PreviewSizeSegment } from '../preview-size-segment'
import { previewGridRowHeight, readPreviewSize, savePreviewSize, type PreviewSize } from '@/lib/preview-size'
import { Segmented } from '../kit/view'
import { PHOTO_DND_MIME } from '../photo-view'
import { H3_VIDEO_DND_MIME } from '../video-gallery-grid'
import { useVideoGallery } from '../use-video-gallery'
import { usePhotoGallery } from '@/lib/photo-store'
// (правка 1243) сигнал «джоб завершился» — общий для всех галерей студии
import { useGalleryRefresh } from '@/lib/gallery-refresh-store'
import { useBoardStore } from '@/lib/board-store'
import { boardMediaUrl, mediaFromGallery, mediaLabel, type GalleryMediaLike } from './board-media'
import type { BoardMediaRef } from '@/lib/board-store'

type SourceKind = 'photo' | 'video'

const RAIL_LIMIT = 60

/* (правка 1240) ступени масштаба: рейка уже галерей, поэтому числа свои,
   но ВЫБОР общий (localStorage minimax.gallery.preview-size) — переключил
   в галерее «мелкие», здесь тоже стали мельче, и наоборот. */
const RAIL_MIN_COL: Record<PreviewSize, number> = { small: 84, medium: 126, large: 168 }
const RAIL_THUMB_W: Record<PreviewSize, number> = { small: 168, medium: 252, large: 336 }

export function BoardRail({ onAdd, onPickFiles }: { onAdd: (media: BoardMediaRef) => void; onPickFiles: (kind: 'image' | 'video') => void }) {
  const { t: tt } = useTranslation()
  const [kind, setKind] = useState<SourceKind>('photo')

  // (правка 1240) свёрнута/развёрнута — настройка стора доски (персистится);
  // SSR-первый рендер не должен прыгать: читаем стор после монтирования
  const railOpen = useBoardStore((s) => s.railOpen)
  const setRailOpen = useBoardStore((s) => s.setRailOpen)
  const [mounted, setMounted] = useState(false)
  useEffect(() => setMounted(true), [])

  // масштаб превью — общий с галереями
  const [previewSize, setPreviewSize] = useState<PreviewSize>('medium')
  useEffect(() => {
    setPreviewSize(readPreviewSize())
  }, [])
  const changePreviewSize = (size: PreviewSize) => {
    setPreviewSize(size)
    savePreviewSize(size)
  }

  /* (правка 1253) высота ряда сетки — ЯВНАЯ, а не auto. Auto-строка грида
     считается по содержимому ячейки, а карточка держит пропорцию через
     aspect-ratio: замер в браузере дал строку 68 px при карточке 160 px, и
     превью налазили друг на друга (тем сильнее, чем крупнее масштаб).
     Считаем как auto-fill: сколько колонок влезает → такая ширина → ряд =
     ширина × 10/16. Пересчёт на ResizeObserver, если рейка станет шире. */
  const listRef = useRef<HTMLDivElement>(null)
  const [rowHeight, setRowHeight] = useState(0)
  useEffect(() => {
    const el = listRef.current
    if (!el) return
    const measure = () => {
      const cs = getComputedStyle(el)
      const gap = parseFloat(cs.rowGap) || 8
      const w = el.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0)
      setRowHeight(previewGridRowHeight(w, RAIL_MIN_COL[previewSize], gap))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [previewSize, railOpen])

  const photos = usePhotoGallery((s) => s.photos)
  const loadPhotos = usePhotoGallery((s) => s.load)
  const videos = useVideoGallery()
  const loadedOnce = useRef(false)

  useEffect(() => {
    if (loadedOnce.current) return
    loadedOnce.current = true
    void loadPhotos()
    void videos.load()
  }, [loadPhotos, videos])

  /* (правка 1243) Рейка обновляется САМА, сразу как только генерация
     закончилась — кнопку «Обновить» нажимать не нужно. Механизм уже есть в
     студии: каждый завершённый джоб (генерация, Refine, апскейлы, FPS, Face
     Refine, склейка монтажа, перегенерация карточки) зовёт
     `useGalleryRefresh.getState().bump()`. Видео список к нему подключён
     внутри `useVideoGallery` (bump + фаза + fast-track «горячих» файлов), а
     картинки — стор без самослежения, поэтому здесь своя подписка.
     Серия задержек не случайна: в момент bump файл ещё мог дописываться на
     диск (PNG закрывается после прогона, у видео — муксинг FFmpeg). */
  const refreshVersion = useGalleryRefresh((s) => s.version)
  useEffect(() => {
    if (refreshVersion === 0) return
    const timers = [0, 1500, 4000, 8000].map((d) => setTimeout(() => void loadPhotos(), d))
    return () => timers.forEach(clearTimeout)
  }, [refreshVersion, loadPhotos])

  const items: GalleryMediaLike[] = useMemo(() => {
    const list = kind === 'photo' ? photos : videos.files
    return list.slice(0, RAIL_LIMIT)
  }, [kind, photos, videos.files])

  const onDragStart = useCallback(
    (e: React.DragEvent, f: GalleryMediaLike) => {
      const payload = JSON.stringify({ filename: f.filename, subfolder: f.subfolder ?? '' })
      e.dataTransfer.setData(kind === 'photo' ? PHOTO_DND_MIME : H3_VIDEO_DND_MIME, payload)
      e.dataTransfer.setData('text/plain', f.filename)
      // copyMove: сам канвас объявляет dropEffect 'copy', но дублировать
      // поведение галерей безопаснее (правило effectAllowed/'copy' из правки 93)
      e.dataTransfer.effectAllowed = 'copy'
    },
    [kind],
  )

  /* (правка 1240) свёрнутая рейка — полоска 46 px, как у ассистента: шеврон
     разворота и вертикальная подпись. До гидратации стора рисуем её всегда:
     дефолт — свёрнута, так что прыжка при монтировании не будет */
  if (!mounted || !railOpen) {
    return (
      <div className="board-rail board-rail--collapsed">
        <button
          type="button"
          onClick={() => setRailOpen(true)}
          title={tt('Развернуть рейку источников')}
          aria-label={tt('Развернуть рейку источников')}
          className="board-rail__toggle"
        >
          <ChevronLeftIcon className="h-4 w-4" />
        </button>
        <span className="board-rail__vlabel">{tt('Источники')}</span>
      </div>
    )
  }

  const thumbWidth = RAIL_THUMB_W[previewSize]

  return (
    <aside className="board-rail">
      <div className="flex items-center gap-2 px-3 py-2.5 border-b border-border">
        <span className="ui-label min-w-0 flex-1">{tt('Источники')}</span>
        <button
          type="button"
          onClick={() => setRailOpen(false)}
          title={tt('Свернуть рейку источников')}
          aria-label={tt('Свернуть рейку источников')}
          className="board-rail__toggle"
        >
          <ChevronRightIcon className="h-4 w-4" />
        </button>
      </div>

      <div className="px-3 pt-2.5">
        <Segmented<SourceKind>
          value={kind}
          mode="board"
          label={tt('Источник')}
          options={[
            { value: 'photo', label: tt('Картинки'), title: tt('Галерея вкладки «Изображения»') },
            { value: 'video', label: tt('Видео'), title: tt('Галерея видеоработ') },
          ]}
          onChange={setKind}
        />
      </div>

      {/* (правка 1240) масштаб превью — общий с галереями сегмент — своим рядом,
          чтобы не толкаться с заголовком; «Обновить» переехал сюда же */}
      <div className="flex items-center gap-2 px-3 pt-2">
        <PreviewSizeSegment value={previewSize} onChange={changePreviewSize} />
        <span className="flex-1" />
        <GalleryRefreshButton
          onClick={() => {
            void loadPhotos()
            void videos.load()
          }}
        />
      </div>

      {/* (правка 1240) число колонок — от выбранного масштаба (свои числа для
          узкой рейки, общий выбор с галереями).
          (правка 1253) grid-auto-rows — явная высота карточки: без неё строка
          короче карточки, и превью налазят друг на друга */}
      <div
        ref={listRef}
        className="board-rail__list"
        style={{
          gridTemplateColumns: `repeat(auto-fill, minmax(${RAIL_MIN_COL[previewSize]}px, 1fr))`,
          ...(rowHeight ? { gridAutoRows: `${rowHeight}px` } : null),
        }}
      >
        {items.length === 0 ? (
          <p className="col-span-full ui-hint">
            {kind === 'photo' ? tt('Картинки ещё не генерировались') : tt('Видео ещё не генерировались')}
          </p>
        ) : null}
        {items.map((f) => {
          const media = mediaFromGallery(f, 'output')
          const label = mediaLabel(f.filename)
          return (
            <button
              key={`${f.subfolder ?? ''}/${f.filename}`}
              type="button"
              className="board-rail__item"
              draggable
              title={`${label} — ${tt('клик добавит на доску, перетаскивание — в точку')}`}
              onDragStart={(e) => onDragStart(e, f)}
              onClick={() => onAdd(media)}
            >
              {/* картинку и видео показываем постером: видеоплеер в рейке был бы
                  лишней нагрузкой на список из 60 карточек */}
              <img src={boardMediaUrl(media, thumbWidth)} alt={label} loading="lazy" />
              <span className="board-rail__badge">
                {kind === 'photo' ? <ImageIcon className="inline h-3 w-3" /> : <FilmIcon className="inline h-3 w-3" />}
              </span>
            </button>
          )
        })}
      </div>

      <div className="border-t border-border p-3 space-y-2">
        <button type="button" className="ui-btn w-full gap-2" onClick={() => onPickFiles(kind === 'photo' ? 'image' : 'video')}>
          <UploadIcon className="h-4 w-4" />
          {tt('Загрузить с ПК')}
        </button>
        <p className="ui-hint flex items-start gap-2">
          <PlusIcon className="mt-0.5 h-3 w-3 shrink-0" />
          <span>
            {tt(
              'Файл уходит в ComfyUI input/ и остаётся на доске после перезапуска: карточка хранит ссылку на файл, а не временный адрес.',
            )}
          </span>
        </p>
      </div>
    </aside>
  )
}
