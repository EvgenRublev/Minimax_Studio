'use client'

/**
 * (правка 1279) Общая галерея картинок — ОДИН дизайн на «Изображения →
 * Генерация» и «Изображения → Refine».
 *
 * Причина: Refine получил собственную сетку карточек (мелкие плитки со своим
 * заголовком и без звёздочки/номеров), и в одном разделе появились два разных
 * галерейных вида. Разные дизайны плодить нельзя, поэтому сюда перенесён тот же
 * блок, что рисовал `photo-view.tsx`: шапка со счётом, чип «Только избранные»,
 * `PreviewSizeSegment`, `GalleryRefreshButton`, пустое состояние и карточка
 * 16:9 с номером прогона и действиями (правки 1206, 1210, 1213, 1228).
 *
 * (правка 1297) ВНЕШНИЙ ВИД КАРТОЧКИ — как у видеогалереи (правка 272/522/793):
 *  • оболочка `group relative aspect-video rounded-lg bg-[var(--surface-2)]`
 *    без рамки; картинка целиком (object-contain), без hover-зума;
 *  • справа сверху — звёздочка «избранное» (держится видимой, когда отмечена)
 *    и кнопка «⋮»: действия открываются менюшкой «иконка + подпись» через
 *    portal (тот же приём, что у видео, — меню не режется панелью настроек);
 *  • снизу — полоска без градиента: номер прогона слева, время генерации
 *    справа (как в видеокарточке);
 *  • слева сверху — метка источника (Pill), если имя файла маркерное
 *    (результаты Refine/обрезки помечаются и в галерее картинок).
 * Функции кнопок прежние — набор действий хоста не менялся (правки 1281/1289):
 * Метаданные, На Доску, Скачать, Повторить, Править, палочка Refine/источник,
 * «В референсы „Генерации“», Удалить.
 *
 * Поведение, которое различается между хостами:
 *  • клик по кадру открывает просмотр (`onOpen`, host рисует RefViewerDialog)
 *    — одинаково в обеих подвкладках (правка 1289);
 *  • «Refine»: картинка-источник помечена кольцом цвета режима, назначают её
 *    палочкой из меню (`pick.onPick`).
 * Действий, которых в данном хосте нет, просто не рисуется: обработчик
 * передаётся опционально.
 */
import * as React from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import {
  ArrowLeftRightIcon,
  DownloadIcon,
  ImageIcon,
  InfoIcon,
  LayersIcon,
  MoreVerticalIcon,
  PencilIcon,
  RotateCcwIcon,
  SparklesIcon,
  StarIcon,
  Trash2Icon,
  Wand2Icon,
  XIcon,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button' // (правка 1306)
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog' // (правка 1306)
import {
  PHOTO_DND_MIME,
  type PhotoFile,
} from '@/lib/photo-store'
import { type PreviewSize, previewColumnClass } from '@/lib/preview-size'
import { GalleryRefreshButton, PreviewSizeSegment } from './preview-size-segment'
import { LiveGenerationCard, videoGalleryBadge, GALLERY_BADGES } from './video-gallery-grid'
import { PhotoCompareDialog, type ComparePhoto } from './photo-compare-dialog' // (правка 1305)
import { useGenQueue } from '@/lib/gen-queue-store' // (правка 1296)
import { formatSeconds } from '@/lib/gen-duration-store' // (правка 1301) время на карточке — как в видеогалерее
import { Pill } from '@/components/h3/kit/view'
import { MODE_COLOR } from '@/lib/mode-colors'

/** Ширина миниатюры по ступени превью (та же таблица, что у фото-галереи). */
export const PHOTO_THUMB_WIDTH: Record<PreviewSize, number> = { large: 600, medium: 480, small: 320 }

/** PNG/JPEG результата — тот же вывод, что у ноды SaveImage. */
export function photoOutputUrl(f: PhotoFile, width?: number): string {
  const base = `/api/comfy/file?filename=${encodeURIComponent(f.filename)}&subfolder=${encodeURIComponent(f.subfolder)}&type=output&_t=${f.mtime}`
  return width ? `${base}&width=${width}` : base
}

export interface PhotoGalleryActions {
  /** «Метаданные» — сайдкар той же формы, что у видео. */
  onMeta?: (f: PhotoFile) => void
  /** «Повторить генерацию» — возвращает параметры в «Генерацию». */
  onRepeat?: (f: PhotoFile) => void
  /** «Отправить на Доску». */
  onBoard?: (f: PhotoFile) => void
  /** «Править эту картинку» (PNG → input/ → референс с промптом из сайдкара). */
  onEdit?: (f: PhotoFile) => void
  /** «Улучшить (Refine)» — на хосте Refine вместо неё та же палочка берёт
   *  картинку источником через `pick.onPick` (правка 1289). */
  onRefine?: (f: PhotoFile) => void
  /** «Добавить референсом в „Генерацию“». */
  onAddRef?: (f: PhotoFile) => void
  onDelete?: (f: PhotoFile) => void
  onToggleLike?: (f: PhotoFile) => void
}

export interface PhotoGalleryProps {
  /** Тот же список, по которому хост листает просмотр: нумерация карточек и
   *  индексы `onOpen` считаются именно по нему. */
  photos: PhotoFile[]
  /** Всего картинок в текущей области видимости (для счёта «5/12»). */
  totalCount: number
  likedCount: number
  onlyLiked: boolean
  onToggleLiked: () => void
  previewSize: PreviewSize
  onPreviewSizeChange: (size: PreviewSize) => void
  onRefresh: () => void
  loading?: boolean
  /** (правка 1296) Живая карточка предпросмотра не привязана к хосту:
   *  `LiveGenerationCard` рисуется всегда и сам гасится, когда в общей очереди
   *  нет активной задачи — карточка видна и в «Генерации картинок», и в
   *  Refine, из любого режима запуска. Проп busy удалён. */
  /** Клик по кадру открывает просмотр (индекс в `photos`). (правка 1289)
   *  Есть в обеих подвкладках — поведение карточки одинаковое. */
  onOpen?: (index: number) => void
  /** Только для «Refine»: выбранная картинка-источник в кольце цвета режима,
   *  а назначают её палочкой из меню карточки (`pick.onPick`). */
  pick?: {
    selectedKey: string | null
    onPick: (f: PhotoFile) => void
  }
  actions: PhotoGalleryActions
  /** Пустое состояние — текст знает только хост (своя папка, свой запуск). */
  empty: React.ReactNode
  className?: string
}

export function PhotoGallery({
  photos,
  totalCount,
  likedCount,
  onlyLiked,
  onToggleLiked,
  previewSize,
  onPreviewSizeChange,
  onRefresh,
  loading,
  onOpen,
  pick,
  actions,
  empty,
  className,
}: PhotoGalleryProps) {
  const { t: tt } = useTranslation()
  const pickMode = !!pick
  // (правка 1296) идёт ли СЕЙЧАС любая задача (генерация/refine/апскейл…) —
  // берём из общей очереди, как видеогрид: карточка не должна зависеть от
  // того, в какой вкладке нажали «запустить».
  const queueActive = useGenQueue((s) =>
    s.items.some((i) => i.status === 'submitting' || i.status === 'queued' || i.status === 'running'),
  )
  /* (правка 1297) меню действий «⋮» — как в видеогриде (правка 272/379/692/700):
     открыто ровно у одной карточки; само меню — portal в body (fixed), иначе
     его обрезал/перекрывал стек галереи. */
  const [actionsOpenIdx, setActionsOpenIdx] = React.useState<number | null>(null)
  const actionBtnRefs = React.useRef<Array<HTMLButtonElement | null>>([])

  /* ── правка 1305: сравнение A/B — тот же механизм, что в видеогалерее
     (правка 729/730): Ctrl+клик по двум карточкам, Enter/«Сравнить» открывает
     полноэкранный диалог со шторкой, Esc снимает выбор. ── */
  const [selectedKeys, setSelectedKeys] = React.useState<string[]>([])
  const [compare, setCompare] = React.useState<{ a: ComparePhoto; b: ComparePhoto } | null>(null)
  /* (правка 1306) подтверждение удаления — то же окно, что у видеогалереи
     (правка 44/728): раньше onDelete у картинок летел в хост сразу, карточку
     можно было стереть одним промахом по меню «⋮». ── */
  const [pendingDelete, setPendingDelete] = React.useState<PhotoFile | null>(null)

  /** Ctrl+клик (⌘ на Mac): выбрать/снять; третий вытесняет первый (FIFO). */
  const toggleSelect = React.useCallback((f: PhotoFile) => {
    const key = `${f.subfolder}/${f.filename}`
    setSelectedKeys((prev) => {
      if (prev.includes(key)) return prev.filter((k) => k !== key)
      if (prev.length >= 2) return [prev[1], key]
      return [...prev, key]
    })
  }, [])

  /** Выбранные файлы могли исчезнуть (удаление/обновление списка) — чистим. */
  React.useEffect(() => {
    setSelectedKeys((prev) => {
      const next = prev.filter((k) => photos.some((f) => `${f.subfolder}/${f.filename}` === k))
      return next.length === prev.length ? prev : next
    })
  }, [photos])

  const toComparePhoto = (f: PhotoFile): ComparePhoto =>
    ({ url: photoOutputUrl(f), filename: f.filename, subfolder: f.subfolder })

  const openCompare = React.useCallback(() => {
    if (selectedKeys.length !== 2) return
    const a = photos.find((f) => `${f.subfolder}/${f.filename}` === selectedKeys[0])
    const b = photos.find((f) => `${f.subfolder}/${f.filename}` === selectedKeys[1])
    if (!a || !b) return
    setCompare({ a: toComparePhoto(a), b: toComparePhoto(b) })
  }, [selectedKeys, photos])

  /* (правка 1306) подтверждение удаления: сам файл стирает хост (actions.onDelete),
     окно — только привратник; Enter подтверждает, Esc/«Отмена» закрывают. */
  const confirmPendingDelete = React.useCallback(() => {
    if (!pendingDelete) return
    const f = pendingDelete
    setPendingDelete(null)
    actions.onDelete?.(f)
  }, [pendingDelete, actions])

  /* Esc — снять выделение, Enter (при двух выбранных) — сравнение. Открытый
     диалог сравнения/удаления перехватывает клавиши сам; ввод в полях не трогаем. */
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (compare || pendingDelete) return
      const ae = document.activeElement as HTMLElement | null
      if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable === true)) return
      if (e.key === 'Escape' && selectedKeys.length > 0) {
        e.preventDefault()
        setSelectedKeys([])
      } else if (e.key === 'Enter' && selectedKeys.length === 2) {
        e.preventDefault()
        openCompare()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [compare, pendingDelete, selectedKeys, openCompare])

  return (
    <div className={cn('flex-1 overflow-y-auto px-5 pb-5 min-h-0', className)}>
      <div className="sticky top-0 z-20 flex items-center justify-between gap-2 py-2 bg-[var(--background)]">
        <div className="text-xs text-muted-foreground">
          {/* (правка 1266) счёт — по картинкам выбранной папки, как в видеогалерее:
              «5/12» = 5 избранных из 12 в этой папке. */}
          {tt('Картинки')}: {onlyLiked ? `${photos.length}/${totalCount}` : totalCount}
          {loading && <span className="ml-2 text-muted-foreground/60">…</span>}
        </div>
        <div className="flex items-center gap-2">
          {/* (правка 1206) фильтр «только избранные» — тот же чип, что у
              видеогалереи (правка 793): счёт идёт по флагу liked в сайдкарах */}
          {likedCount > 0 && (
            <button
              type="button"
              onClick={onToggleLiked}
              aria-pressed={onlyLiked}
              title={tt('Только избранные')}
              className={cn(
                'inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] transition-colors',
                onlyLiked
                  ? 'border-warning/50 bg-warning/10 text-warning'
                  : 'border-border text-muted-foreground hover:border-warning/40 hover:text-foreground',
              )}
            >
              <StarIcon className={cn('h-3.5 w-3.5', onlyLiked && 'fill-[var(--warning)] text-[var(--warning)]')} />
              {tt('Только избранные')} ({likedCount})
            </button>
          )}
          {/* (правка 1305) сравнение A/B — подсказка и кнопки, как в видеогалерее */}
          <div className="flex items-center gap-1.5 shrink-0">
            {selectedKeys.length === 0 ? (
              <span className="hidden sm:inline text-[10px] text-muted-foreground/70 truncate">
                {tt('Ctrl+клик по двум картинкам — сравнить')}
              </span>
            ) : (
              <span className="text-[10px] text-muted-foreground truncate">
                {selectedKeys.length === 1
                  ? tt('Выбрано 1 из 2 — выберите ещё одно')
                  : tt('Можно сравнить')}
              </span>
            )}
            {selectedKeys.length === 2 && (
              <button
                type="button"
                onClick={openCompare}
                className="inline-flex h-7 items-center gap-1.5 rounded-[var(--r-ctl)] border border-border bg-[var(--surface-2)] px-2.5 text-xs font-semibold text-foreground transition-colors hover:bg-[var(--surface-3)]"
                title={tt('Открыть сравнение до/после (Enter)')}
              >
                <ArrowLeftRightIcon className="w-3.5 h-3.5" />
                {tt('Сравнить')}
              </button>
            )}
            {selectedKeys.length > 0 && (
              <button
                type="button"
                onClick={() => setSelectedKeys([])}
                className="p-1.5 rounded-[var(--r-ctl)] hover:bg-[var(--surface-3)] text-muted-foreground transition-colors"
                title={tt('Сбросить выбор (Esc)')}
              >
                <XIcon className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
          {/* (правки 1193, 1213) Масштаб превью и «Обновить» — те же
              компоненты, что в видеогалерее (preview-size-segment.tsx). */}
          <PreviewSizeSegment value={previewSize} onChange={onPreviewSizeChange} />
          <GalleryRefreshButton onClick={onRefresh} />
        </div>
      </div>

      {photos.length === 0 && !queueActive ? (
        <div className="flex h-64 flex-col items-center justify-center gap-2 text-center text-sm text-muted-foreground">
          <ImageIcon className="h-8 w-8 opacity-40" />
          {empty}
        </div>
      ) : (
        <div className={cn('grid gap-3', previewColumnClass(previewSize))}>
          {/* (правка 1228) та же сетка, что у видеогалереи: auto-fill по классу
              ступени превью и карточка 16:9; (правка 1296) живая карточка
              прогона — первой ячейкой ВСЕГДА (сама гасится без активной задачи,
              как в видеогриде), сетка не прыгает. */}
          <LiveGenerationCard />
          {photos.map((f, i) => {
            const key = `${f.subfolder}/${f.filename}`
            const selected = pick?.selectedKey === key
            const cmpSelected = selectedKeys.includes(key)
            return (
              <div
                key={key}
                /* (правка 1297) оболочка — как у карточки видеогалереи:
                   surface-2, скругление, без рамки; картинка НЕ зумится на
                   ховере. Клик по кадру — просмотр (правка 1289); элемент не
                   <button>, а div (как у видео) — поэтому и залипшего
                   :focus-visible кольца после просмотрщика больше нет
                   (правка 1291 решал то же для старой кнопки). */
                className={cn(
                  'group relative aspect-video overflow-hidden rounded-xl border border-border bg-[var(--surface-2)] cursor-pointer transition-shadow',
                  selected && 'ring-2 ring-mode/75',
                  // (правка 1305) кольцо выбранной для сравнения пары — как у видео
                  cmpSelected && 'ring-2 ring-[var(--ring)] border-[var(--ring)]',
                )}
                title={onOpen ? tt('Открыть; листать стрелками ← и →') : pickMode ? tt('Выбрать этой картинкой для Refine') : undefined}
                onClick={(e) => {
                  // (правка 1305) Ctrl/⌘+клик — выбор в пару для сравнения A/B
                  // (тот же жест, что в видеогалерее, правка 729); обычный
                  // клик — просмотр/выбор источника, как раньше.
                  if (e.ctrlKey || e.metaKey) {
                    e.preventDefault()
                    toggleSelect(f)
                    return
                  }
                  onOpen ? onOpen(i) : pickMode ? pick?.onPick(f) : undefined
                }}
                // (правка 1198) картинку можно утащить в зону референсов, на Доску
                // или в панель источника Refine
                draggable
                onDragStart={(ev) => {
                  ev.dataTransfer.setData(PHOTO_DND_MIME, JSON.stringify({ filename: f.filename, subfolder: f.subfolder }))
                  ev.dataTransfer.effectAllowed = 'copy'
                }}
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={photoOutputUrl(f, PHOTO_THUMB_WIDTH[previewSize])}
                  alt={f.filename}
                  loading="lazy"
                  draggable={false}
                  // (правка 1297) object-contain, как у картинки в видеогриде
                  // (правка 1258): сетка держит ряд 16:9, но портретную
                  // картинку резать «до головы» хуже, чем поля по краям.
                  className="w-full h-full object-contain pointer-events-none rounded-xl"
                />

                {/* (правка 1305) метка выбранного для сравнения: A — «до» (слева),
                    B — «после» (справа); порядок кликов задаёт сторону (как у
                    видео, правка 729). */}
                {cmpSelected && (() => {
                  const selIndex = selectedKeys.indexOf(key)
                  return (
                    <div className="absolute inset-0 z-[5] flex items-center justify-center pointer-events-none">
                      <span
                        className={cn(
                          'w-9 h-9 rounded-full flex items-center justify-center text-sm font-extrabold border-2 shadow-lg backdrop-blur-sm',
                          selIndex === 0
                            ? 'bg-mark-a/85 text-black border-white/55'
                            : 'bg-mark-b/85 text-black border-white/55',
                        )}
                        title={selIndex === 0 ? tt('A — «до» (слева)') : tt('B — «после» (справа)')}
                      >
                        {selIndex === 0 ? 'A' : 'B'}
                      </span>
                    </div>
                  )
                })()}

                {/* (правка 1297) метка источника — та же таблица, что у видео:
                    результаты Refine/обрезки помечены и в галерее картинок. */}
                {(() => {
                  const badge = videoGalleryBadge({ filename: f.filename })
                  const meta = badge ? GALLERY_BADGES[badge] : undefined
                  if (!meta) return null
                  return (
                    <Pill
                      color={meta.color}
                      icon={meta.icon}
                      className="absolute top-1.5 left-1.5 ui-pill--on-media"
                      title={tt(meta.title)}
                      // (правка 1297) Pill — кликабельный компонент; без stopPropagation
                      // клик по метке открывал бы просмотр
                      onClick={(e) => e.stopPropagation()}
                    >
                      {meta.label}
                    </Pill>
                  )
                })()}

                {/* (правка 1297) звёздочка + «⋮» — как в видеогриде: неотмеченная
                    звёздочка появляется на ховере, отмеченная и открытое меню —
                    всегда (правка 379). */}
                <div
                  data-photo-actions-menu
                  className={cn(
                    'absolute top-1.5 right-1.5 flex items-center gap-1 transition-opacity z-10',
                    actionsOpenIdx === i || f.liked ? 'opacity-100' : 'opacity-0 group-hover:opacity-100',
                  )}
                >
                  {actions.onToggleLike && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation()
                        actions.onToggleLike?.(f)
                      }}
                      title={f.liked ? tt('Убрать из избранного') : tt('В избранное')}
                      aria-pressed={f.liked}
                      className="p-1.5 rounded-lg bg-black/60 backdrop-blur-sm hover:bg-black/80 text-white/70 hover:text-warning transition-colors"
                    >
                      <StarIcon className={cn('w-4 h-4', f.liked && 'fill-[var(--warning)] text-warning')} />
                    </button>
                  )}
                  <button
                    ref={(el) => { actionBtnRefs.current[i] = el }}
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      setActionsOpenIdx((prev) => (prev === i ? null : i))
                    }}
                    className="p-1.5 rounded-lg bg-black/60 backdrop-blur-sm hover:bg-black/80 text-white transition-colors"
                    title={tt('Действия')}
                  >
                    <MoreVerticalIcon className="w-4 h-4" />
                  </button>
                  {actionsOpenIdx === i && actionBtnRefs.current[i] && (() => {
                    /* Тот же приём, что у видео (правка 692/700): portal + fixed;
                       меню anchored ВЛЕВО от кнопки «⋮» и клампится к вьюпорту —
                       так его не перекрывает левая панель настроек ни при каком
                       размере окна. */
                    const _btn = actionBtnRefs.current[i]!
                    const _rect = _btn.getBoundingClientRect()
                    const _gap = 4
                    const _spaceBelow = window.innerHeight - _rect.bottom - _gap * 2
                    const _spaceAbove = _rect.top - _gap * 2
                    const _openUp = _spaceBelow < 220 && _spaceAbove > _spaceBelow
                    const itemCls = 'flex items-center gap-2.5 px-2.5 py-1.5 rounded-md text-xs text-foreground hover:bg-[var(--surface-3)] transition-colors text-left'
                    return createPortal(
                      <div
                        data-photo-actions-menu
                        className="fixed z-[300] flex flex-col gap-0.5 p-1 rounded-lg border border-border bg-[var(--surface-1)] shadow-xl overflow-y-auto"
                        style={{
                          ...(_openUp
                            ? { bottom: window.innerHeight - _rect.top + _gap }
                            : { top: _rect.bottom + _gap }),
                          right: Math.max(4, window.innerWidth - _rect.right),
                          width: '14rem',
                          maxWidth: 'calc(100vw - 8px)',
                          maxHeight: Math.max(120, _openUp ? _spaceAbove : _spaceBelow),
                        }}
                        onClick={(e) => e.stopPropagation()}
                      >
                        {/* (правка 1181) «Скачать» — файл из галереи должен быть доступен и здесь */}
                        <a
                          href={photoOutputUrl(f)}
                          download={f.filename}
                          title={tt('Скачать')}
                          className="flex items-center gap-2.5 px-2.5 py-1.5 rounded-md text-xs text-foreground hover:bg-[var(--surface-3)] transition-colors"
                        >
                          <DownloadIcon className="w-4 h-4 shrink-0 text-muted-foreground" />
                          {' '}{tt('Скачать')}
                        </a>
                        {actions.onMeta && (
                          <button
                            onClick={() => { actions.onMeta?.(f); setActionsOpenIdx(null) }}
                            title={tt('Метаданные')}
                            className={itemCls}
                          >
                            <InfoIcon className="w-4 h-4 shrink-0 text-muted-foreground" />
                            {' '}{tt('Метаданные')}
                          </button>
                        )}
                        {actions.onBoard && (
                          <button
                            onClick={() => { actions.onBoard?.(f); setActionsOpenIdx(null) }}
                            title={tt('Отправить на Доску')}
                            className={itemCls}
                          >
                            <LayersIcon className="w-4 h-4 shrink-0" style={{ color: MODE_COLOR.board }} />
                            {' '}{tt('На Доску')}
                          </button>
                        )}
                        {actions.onRepeat && (
                          <button
                            onClick={() => { actions.onRepeat?.(f); setActionsOpenIdx(null) }}
                            title={tt('Повторить генерацию')}
                            className={itemCls}
                          >
                            <RotateCcwIcon className="w-4 h-4 shrink-0 text-mode" />
                            {' '}{tt('Повторить генерацию')}
                          </button>
                        )}
                        {actions.onEdit && (
                          <button
                            onClick={() => { actions.onEdit?.(f); setActionsOpenIdx(null) }}
                            title={tt('Править эту картинку')}
                            className={itemCls}
                          >
                            <PencilIcon className="w-4 h-4 shrink-0 text-muted-foreground" />
                            {' '}{tt('Править эту картинку')}
                          </button>
                        )}
                        {/* (правка 1278) «Улучшить (Refine)»; (правка 1289) на хосте
                            Refine та же палочка назначает источник (pick.onPick). */}
                        {(actions.onRefine || pick) && (
                          <button
                            onClick={() => { (actions.onRefine ?? pick?.onPick)?.(f); setActionsOpenIdx(null) }}
                            title={pickMode ? tt('Сделать эту картинку источником Refine') : tt('Улучшить эту картинку (Refine)')}
                            className={itemCls}
                          >
                            <Wand2Icon className="w-4 h-4 shrink-0 text-success" />
                            {' '}{pickMode ? tt('Сделать эту картинку источником Refine') : tt('Улучшить эту картинку (Refine)')}
                          </button>
                        )}
                        {actions.onAddRef && (
                          <button
                            onClick={() => { actions.onAddRef?.(f); setActionsOpenIdx(null) }}
                            title={tt('Добавить референсом в «Генерацию»')}
                            className={itemCls}
                          >
                            <SparklesIcon className="w-4 h-4 shrink-0 text-mode" />
                            {' '}{tt('Добавить референсом в «Генерацию»')}
                          </button>
                        )}
                        {actions.onDelete && (
                          <button
                            onClick={() => { setPendingDelete(f); setActionsOpenIdx(null) }}
                            title={tt('Удалить')}
                            className="flex items-center gap-2.5 px-2.5 py-1.5 rounded-md text-xs text-destructive hover:bg-destructive/10 transition-colors text-left"
                          >
                            <Trash2Icon className="w-4 h-4 shrink-0" />
                            {' '}{tt('Удалить')}
                          </button>
                        )}
                      </div>, document.body)
                  })()}
                </div>

                {/* (правка 1297) нижняя полоска как у видеокарточки (правка 522):
                    без градиента; слева номер прогона (правка 1210: имя всегда
                    `Minimax_Studio_NNNNN.png`, различает прогоны счётчик от конца
                    списка), справа — время генерации из сайдкара. */}
                <div className="absolute bottom-0 left-0 right-0 rounded-b-lg p-1.5 pointer-events-none">
                  <div className="flex items-center justify-between gap-1">
                    <p className="text-[10px] text-white/70 truncate font-mono" title={f.filename}>
                      {String(photos.length - i).padStart(3, '0')}
                    </p>
                    {f.generationTime != null && (
                      <span
                        className="text-[10px] text-mode/80 font-medium shrink-0 rounded-md bg-black/55 px-1.5 py-0.5 backdrop-blur-sm"
                        title={tt('Время генерации (из метаданных)')}
                      >
                        {formatSeconds(f.generationTime)}
                      </span>
                    )}
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {/* (правка 1305) полноэкранный диалог сравнения A/B (шторка) */}
      <PhotoCompareDialog a={compare?.a ?? null} b={compare?.b ?? null} onClose={() => setCompare(null)} />

      {/* (правка 1306) подтверждение удаления — окно один в один как у
          видеогалереи: Enter удаляет, Esc/«Отмена» отменяют. */}
      <Dialog open={!!pendingDelete} onOpenChange={(v) => !v && setPendingDelete(null)}>
        <DialogContent
          className="max-w-sm"
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              confirmPendingDelete()
            }
          }}
        >
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Trash2Icon className="w-4 h-4 text-destructive" />
              {' '}{tt('Удалить картинку?')}
            </DialogTitle>
            <DialogDescription>
              {tt('Файл «')}{pendingDelete?.filename}{tt('» и его метаданные будут удалены безвозвратно. Это действие нельзя отменить.')}
            </DialogDescription>
          </DialogHeader>
          <div className="flex justify-end gap-2 mt-1">
            <Button variant="outline" size="sm" onClick={() => setPendingDelete(null)}>
              {tt('Отмена')}
            </Button>
            <Button
              variant="destructive"
              size="sm"
              autoFocus
              onClick={() => confirmPendingDelete()}
            >
              <Trash2Icon className="w-3.5 h-3.5" />
              {' '}{tt('Удалить')}
            </Button>
          </div>
          <p className="text-[10px] text-muted-foreground/50 text-right -mt-1">
            {tt('Enter — удалить · Esc — отмена')}
          </p>
        </DialogContent>
      </Dialog>
    </div>
  )
}
