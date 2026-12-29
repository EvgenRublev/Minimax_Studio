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
 *
 * (правка 1259) Порядок в списке — по папкам, и папку можно выбрать. Пока
 * работы лежали в общей папке, плоского «свежее сверху» хватало; с правками
 * 1257–1258 и картинки, и видео пишутся в папку проекта, их десятки, и за
 * лимит рейки (60 карточек) нужная работа просто не попадала. Логика порядка
 * — в `board-rail-groups.ts` (её исполняет гейт связки), здесь обвязка:
 * селектор папки (берёт и подпапки, как «Галерея»), переключатель порядка
 * «по папкам / по дате» и заголовки групп.
 *
 * (правка 1260) Рейку можно растянуть за левый край — ровно вдвое против
 * заводских 292 px: на широком окне в два столбца превью читаются плохо.
 * Приём тот же, что у панели ассистента; ширина — настройка стора доски.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronLeftIcon, ChevronRightIcon, ClockIcon, FilmIcon, FolderTreeIcon, ImageIcon, PlusIcon, UploadIcon } from 'lucide-react'
import { GalleryRefreshButton, PreviewSizeSegment } from '../preview-size-segment'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { previewGridRowHeight, readPreviewSize, savePreviewSize, type PreviewSize } from '@/lib/preview-size'
import { Segmented } from '../kit/view'
import { PHOTO_DND_MIME } from '../photo-view'
import { H3_VIDEO_DND_MIME } from '../video-gallery-grid'
import { useVideoGallery } from '../use-video-gallery'
import { usePhotoGallery } from '@/lib/photo-store'
/* (правка 1259) порядок и фильтр по папкам — чистая логика из board-rail-groups
   (её исполняет гейт связки), здесь только обвязка */
import {
  railCapGroups,
  railCountInFolder,
  railFilterFolder,
  railFolders,
  railSortByDate,
  railSortByFolder,
} from '@/lib/board-rail-groups'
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
  /* (правка 1260) ширина рейки — настройка стора (персистится), пределы знает
     сам стор (RAIL_WIDTH_MIN/MAX = заводская и вдвое больше) */
  const railWidth = useBoardStore((s) => s.railWidth)
  const setRailWidth = useBoardStore((s) => s.setRailWidth)
  /* (правка 1259) порядок работ и выбранная папка — тоже настройки стора */
  const railSort = useBoardStore((s) => s.railSort)
  const setRailSort = useBoardStore((s) => s.setRailSort)
  const railFolder = useBoardStore((s) => s.railFolder)
  const setRailFolder = useBoardStore((s) => s.setRailFolder)
  const [mounted, setMounted] = useState(false)
  useEffect(() => setMounted(true), [])

  /* (правка 1260) ручка по левому краю — приём тот же, что у панели ассистента,
     НО ширина считается ПРИБАВОЙ к текущей, а не «innerWidth − clientX».
     Причина: масштаб UI (правка 579) — это CSS-zoom на documentElement, поэтому
     координаты мыши (clientX, innerWidth) живут в экранных пикселях, а значение
     `width` — в layout-пикселях. На типичных 80 % «innerWidth − clientX» даёт
     234 вместо 292, и clamp тут же возвращает минимум: рейка не двигалась вообще
     (живой прогон это и показал). Отношение rect.width к CSS-width и есть
     множитель зума — делим перемещение мыши на него. */
  const railRef = useRef<HTMLElement>(null)
  const onResizeStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    const host = railRef.current
    if (!host) return
    const cssW = parseFloat(getComputedStyle(host).width) || 0
    const rectW = host.getBoundingClientRect().width
    const factor = cssW > 0 && rectW > 0 ? rectW / cssW : 1
    const startX = e.clientX
    const onMove = (ev: MouseEvent) => {
      // холсту оставляем не меньше 460 экранных px — на узком окне рейка не
      // должна съедать всё; переводим в layout-пиксели тем же множителем
      const room = (window.innerWidth - 460) / factor
      setRailWidth(Math.min(Math.max(320, room), cssW + (startX - ev.clientX) / factor))
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      document.body.style.userSelect = ''
      document.body.style.cursor = ''
    }
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'col-resize'
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }, [setRailWidth])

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
     ширина × 10/16. Пересчёт на ResizeObserver, если рейка станет шире —
     теперь её ещё и можно растянуть (правка 1260), так что наблюдатель тут
     обязателен.
     (правка 1259) в зависимостях `mounted`: до гидратации стора рейка
     свёрнута и её списка в DOM нет, а когда он появляется, замер обязан
     повториться — иначе grid-auto-rows остаётся нулевым и ряд снова
     считается по содержимому (тот самый баг правки 1253). */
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
  }, [previewSize, railOpen, mounted])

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

  /* ── (правка 1259) список рейки: папка → порядок → лимит ──
     Раньше было плоское «свежее сверху» и срез по 60 карточек: работы из
     папок проекта в него просто не попадали. Теперь сначала фильтр по папке
     (с подпапками, как в «Галерее»), затем порядок — по папкам (внутри папки
     свежие выше) или по дате, и только потом лимит. */
  const allOfKind: GalleryMediaLike[] = kind === 'photo' ? photos : videos.files
  const filtered = useMemo(() => railFilterFolder(allOfKind, railFolder), [allOfKind, railFolder])
  const sorted = useMemo(
    () => (railSort === 'folder' ? railSortByFolder(filtered) : railSortByDate(filtered)),
    [filtered, railSort],
  )
  /* (правка 1348) Лимит — на КАЖДУЮ группу папок, а не на весь список: в
     порядке «по папкам» общая папка идёт первой, и при 60+ работах в корне
     она съедала все слоты — группы папок отсекались ЦЕЛИКОМ (человек выбирал
     «Все папки» и не видел работы своих папок). Порядок «по дате» сохраняет
     глобальный лимит: свежее сверху — это и есть смысл режима. */
  const cappedGroups = useMemo(() => railCapGroups(sorted, RAIL_LIMIT), [sorted])
  const items: GalleryMediaLike[] = useMemo(
    () => (railSort === 'folder' ? cappedGroups.flatMap((g) => g.items) : sorted.slice(0, RAIL_LIMIT)),
    [cappedGroups, sorted, railSort],
  )
  const groups = cappedGroups
  /* Папки для селектора — из ОБЕИХ списков плюс список папок сервера: выбор
     не «прыгает», когда в картинках папка пуста, а в видео — нет. */
  const folderOptions = useMemo(
    () => railFolders([...photos, ...videos.files], videos.folders),
    [photos, videos.files, videos.folders],
  )
  /* Папку удалили / переименовали — фильтр снимаем сами, иначе рейка показывает
     пустоту без подсказки, как её вернуть. */
  useEffect(() => {
    if (railFolder && !folderOptions.includes(railFolder)) setRailFolder('')
  }, [railFolder, folderOptions, setRailFolder])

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

  /* (правка 1259) карточка рейки — одна на оба режима вывода (плоский список и
     группы по папкам), поэтому вынесена из JSX */
  const renderItem = (f: GalleryMediaLike) => {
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
  }

  /* (правка 1253/1259) сетка — та же формула колонок и явная высота ряда;
     группы лежат КАЖДАЯ в своей сетке: заголовок группы не должен занимать
     строку высотой с карточку. */
  const gridStyle = {
    gridTemplateColumns: `repeat(auto-fill, minmax(${RAIL_MIN_COL[previewSize]}px, 1fr))`,
    ...(rowHeight ? { gridAutoRows: `${rowHeight}px` } : null),
  } as const
  const showGroups = railSort === 'folder' && groups.length > 1

  return (
    <aside ref={railRef} className="board-rail" style={{ width: railWidth }}>
      {/* (правка 1260) ручка изменения ширины — по левому краю рейки, как у
          панели ассистента; подсвечивается на ховере и во время тяги */}
      <div
        onMouseDown={onResizeStart}
        title={tt('Тяните, чтобы изменить ширину рейки (до двух заводских)')}
        className="board-rail__resizer"
      >
        <span className="board-rail__resizer-line" />
      </div>
      <div className="flex items-center gap-2 px-4 py-2.5 border-b border-border">
        <span className="ui-label min-w-0 flex-1">{tt('Источники')}</span>
        <span className="shrink-0 text-[10px] text-muted-foreground/60 tabular-nums">{items.length}</span>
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

      <div className="px-4 pt-2.5">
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

      {/* (правка 1259) папка и порядок. Селектор режет список по папке
          (подпапки входят), кнопка меняет порядок: группами по папкам или
          «свежее сверху», как было раньше. */}
      <div className="flex items-center gap-2 px-4 pt-2">
        <Select
          value={railFolder || '__all__'}
          onValueChange={(v) => setRailFolder(v === '__all__' ? '' : v)}
        >
          <SelectTrigger
            className="h-8 min-w-0 flex-1 text-xs"
            title={tt('Показывать работы только этой папки, вместе с подпапками')}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="__all__">{tt('Все папки')}</SelectItem>
            {folderOptions.map((f) => (
              <SelectItem key={f} value={f}>
                {f} · {railCountInFolder(allOfKind, f)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <button
          type="button"
          onClick={() => setRailSort(railSort === 'folder' ? 'date' : 'folder')}
          title={railSort === 'folder'
            ? tt('Порядок: по папкам. Нажмите — по дате')
            : tt('Порядок: по дате. Нажмите — по папкам')}
          aria-label={railSort === 'folder' ? tt('Порядок: по папкам') : tt('Порядок: по дате')}
          className="board-rail__toggle shrink-0"
        >
          {railSort === 'folder'
            ? <FolderTreeIcon className="h-4 w-4" />
            : <ClockIcon className="h-4 w-4" />}
        </button>
      </div>
      {/* (правка 1240) масштаб превью — общий с галереями сегмент — своим рядом,
          чтобы не толкаться с заголовком; «Обновить» переехал сюда же */}
      <div className="flex items-center gap-2 px-4 pt-2">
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
      {/* (правка 1240) число колонок — от выбранного масштаба (свои числа для
          узкой рейки, общий выбор с галереями).
          (правка 1253) grid-auto-rows — явная высота карточки: без неё строка
          короче карточки, и превью налазят друг на друга.
          (правка 1259) внутри — одна сетка на группу папок; заголовок группы
          отдельной строкой, чтобы не съедать ряд карточек */}
      <div ref={listRef} className="board-rail__list">
        {items.length === 0 ? (
          <p role="status" className="text-xs text-muted-foreground">
            {allOfKind.length === 0
              ? (kind === 'photo' ? tt('Картинки ещё не генерировались') : tt('Видео ещё не генерировались'))
              : tt('В выбранной папке нет ни одной работы')}
          </p>
        ) : null}
        {showGroups
          ? groups.map((g) => (
              <div key={`grp:${g.folder}`} className="board-rail__section">
                <span className="board-rail__group" title={g.folder || tt('Общая папка')}>
                  {g.folder || tt('Общая папка')}
                  <em>{g.items.length}</em>
                </span>
                <div className="board-rail__grid" style={gridStyle}>
                  {g.items.map(renderItem)}
                </div>
              </div>
            ))
          : (
            <div className="board-rail__grid" style={gridStyle}>
              {items.map(renderItem)}
            </div>
          )}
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
