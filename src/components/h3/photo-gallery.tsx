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
 * Единственное поведение, которое различается:
 *  • «Генерация» — клик по кадру открывает просмотр (host рисует RefViewerDialog),
 *  • «Refine» — выбранная картинка-источник помечена контуром цвета режима, а
 *    назначает её кнопка-волшебная палочка на карточке (`pick.onPick`).
 * (правка 1289) Клик по кадру ОТКРЫВАЕТ ПРОСМОТР в обеих подвкладках, если хост
 * даёт `onOpen`: раньше в Refine клик «выбирал источник», и галерея ощущалась
 * чужой. Кнопки на карточке тоже совпали: «Править», «Повторить» и «В
 * референсы „Генерации“» теперь есть и там (общий хук photo-card-actions).
 * Действий, которых в данном хосте нет, просто не рисуется: обработчик
 * передаётся опционально.
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import {
  DownloadIcon,
  ImageIcon,
  InfoIcon,
  LayersIcon,
  PencilIcon,
  RotateCcwIcon,
  SparklesIcon,
  StarIcon,
  Trash2Icon,
  Wand2Icon,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import {
  PHOTO_DND_MIME,
  type PhotoFile,
} from '@/lib/photo-store'
import { type PreviewSize, previewColumnClass } from '@/lib/preview-size'
import { GalleryRefreshButton, PreviewSizeSegment } from './preview-size-segment'
import { LiveGenerationCard } from './video-gallery-grid'
import { useGenQueue } from '@/lib/gen-queue-store' // (правка 1296)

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
  /** «Скачать» — ссылка на файл, отдельного обработчика нет. */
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
  /** (правка 1296) Живая карточка предпросмотра больше не привязана к хосту:
   *  `LiveGenerationCard` рисуется всегда и сам гасится, когда в общей очереди
   *  нет активной задачи. Так карточка видна и в «Генерации картинок», и в
   *  Refine, независимо от того, в какой вкладке/режиме запущен прогон
   *  (видеогалерея делает ровно так же). Проп busy удалён: он и был-то только
   *  для этого гейта. */
  /** Клик по кадру открывает просмотр (индекс в `photos`). (правка 1289)
   *  Есть в обеих подвкладках — поведение карточки одинаковое. */
  onOpen?: (index: number) => void
  /** Только для «Refine»: выбранная картинка-источник в контуре, а назначает
   *  её кнопка-палочка на карточке (клик по кадру — просмотр). */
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

  return (
    <div className={cn('flex-1 overflow-y-auto px-5 pb-5 min-h-0', className)}>
      <div className="flex items-center justify-between gap-2 py-2">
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
            const selected = pick?.selectedKey === `${f.subfolder}/${f.filename}`
            return (
              <figure
                key={`${f.subfolder}/${f.filename}`}
                className={cn(
                  'group relative overflow-hidden rounded-lg border bg-black/40',
                  selected ? 'border-mode ring-1 ring-mode/60' : 'border-border',
                )}
                // (правка 1198) картинку можно утащить в зону референсов, на Доску
                // или в панель источника Refine
                draggable
                onDragStart={(ev) => {
                  ev.dataTransfer.setData(PHOTO_DND_MIME, JSON.stringify({ filename: f.filename, subfolder: f.subfolder }))
                  ev.dataTransfer.effectAllowed = 'copy'
                }}
              >
                <button
                  type="button"
                  className="block aspect-video w-full overflow-hidden"
                  // (правка 1289) клик = просмотр, как в «Генерации» и видеогалерее;
                  // выбор источника Refine — кнопкой-палочкой на карточке, карточка
                  // кликабельна и во время прогона (источник для следующей задачи
                  // выбирают, пока считает предыдущая)
                  title={onOpen ? tt('Открыть; листать стрелками ← и →') : pickMode ? tt('Выбрать этой картинкой для Refine') : undefined}
                  onClick={(e) => {
                    // (правка 1291) снимаем фокус с кнопки кадра. Диалог просмотра —
                    // портал без возврата фокуса; после стрелок/Esc в просмотрщике
                    // Chromium считает модальность клавиатурной и зажигает
                    // :focus-visible обводку (цвет ring) на последней открытой
                    // карточке — выглядит как «выбранная», хотя выбор не делали.
                    // Tab-навигация не страдает: с клавиатуры кольцо остаётся.
                    e.currentTarget.blur()
                    if (onOpen) onOpen(i)
                    else if (pickMode) pick?.onPick(f)
                  }}
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={photoOutputUrl(f, PHOTO_THUMB_WIDTH[previewSize])}
                    alt={f.filename}
                    loading="lazy"
                    // (правка 1228) кадр карточки — 16:9, как в видеогалерее: картинка
                    // вписывается обрезкой, поэтому все карточки одинаковой высоты
                    className="block h-full w-full object-cover transition-transform group-hover:scale-[1.02]"
                  />
                </button>
                {f.generationTime != null && (
                  <span className="absolute right-1 top-1 rounded bg-black/70 px-1.5 py-0.5 text-[10px] text-mode">
                    {f.generationTime}{tt('с')}
                  </span>
                )}
                {/* (правка 1206) «Избранное» картинки — та же звёздочка и тот
                    же флаг liked в сайдкаре, что у видео (правка 793). */}
                {actions.onToggleLike && (
                  <button
                    type="button"
                    onClick={() => actions.onToggleLike?.(f)}
                    title={f.liked ? tt('Убрать из избранного') : tt('В избранное')}
                    aria-pressed={f.liked}
                    className="absolute left-1 top-1 rounded bg-black/60 p-1 text-muted-foreground backdrop-blur-sm transition-colors hover:text-warning"
                  >
                    <StarIcon className={cn('h-4 w-4', f.liked && 'fill-[var(--warning)] text-warning')} />
                  </button>
                )}
                <figcaption className="flex items-center justify-between gap-1 px-2 py-1.5">
                  {/* (правка 1210) порядковый номер прогона вместо имени файла:
                      имя всегда `Minimax_Studio_NNNNN.png`, а различает прогоны
                      именно счётчик. Номер считается от конца списка. */}
                  <span className="min-w-0 flex-1 font-mono text-[10px] text-muted-foreground" title={f.filename}>
                    {String(photos.length - i).padStart(3, '0')}
                  </span>
                  <span className="flex shrink-0 items-center gap-1">
                    {actions.onMeta && (
                      <button
                        type="button"
                        title={tt('Метаданные')}
                        onClick={() => actions.onMeta?.(f)}
                        className="rounded p-1 text-muted-foreground hover:text-mode"
                      >
                        <InfoIcon className="h-3.5 w-3.5" />
                      </button>
                    )}
                    {actions.onRepeat && (
                      <button
                        type="button"
                        title={tt('Повторить генерацию')}
                        onClick={() => actions.onRepeat?.(f)}
                        className="rounded p-1 text-muted-foreground hover:text-mode"
                      >
                        <RotateCcwIcon className="h-3.5 w-3.5" />
                      </button>
                    )}
                    {actions.onBoard && (
                      <button
                        type="button"
                        title={tt('Отправить на Доску')}
                        onClick={() => actions.onBoard?.(f)}
                        className="rounded p-1 text-muted-foreground hover:text-mode"
                      >
                        <LayersIcon className="h-3.5 w-3.5" />
                      </button>
                    )}
                    {/* (правка 1181) «Скачать» — файла в галерее раньше нельзя
                        было получить вообще: оставался только экран просмотра. */}
                    <a
                      href={photoOutputUrl(f)}
                      download={f.filename}
                      title={tt('Скачать')}
                      className="rounded p-1 text-muted-foreground hover:text-mode"
                    >
                      <DownloadIcon className="h-3.5 w-3.5" />
                    </a>
                    {actions.onEdit && (
                      <button
                        type="button"
                        title={tt('Править эту картинку')}
                        onClick={() => actions.onEdit?.(f)}
                        className="rounded p-1 text-muted-foreground hover:text-mode"
                      >
                        <PencilIcon className="h-3.5 w-3.5" />
                      </button>
                    )}
                    {/* (правка 1278) «Улучшить (Refine)» — картинка уходит в
                        подвкладку «Изображения → Refine». (правка 1289) на хосте
                        Refine та же кнопка назначает источник (pick.onPick). */}
                    {(actions.onRefine || pick) && (
                      <button
                        type="button"
                        title={pickMode ? tt('Сделать эту картинку источником Refine') : tt('Улучшить эту картинку (Refine)')}
                        onClick={() => (actions.onRefine ?? pick?.onPick)?.(f)}
                        className="rounded p-1 text-muted-foreground hover:text-mode"
                      >
                        <Wand2Icon className="h-3.5 w-3.5" />
                      </button>
                    )}
                    {actions.onAddRef && (
                      <button
                        type="button"
                        title={tt('Добавить референсом в «Генерацию»')}
                        onClick={() => actions.onAddRef?.(f)}
                        className="rounded p-1 text-muted-foreground hover:text-mode"
                      >
                        <SparklesIcon className="h-3.5 w-3.5" />
                      </button>
                    )}
                    {actions.onDelete && (
                      <button
                        type="button"
                        title={tt('Удалить')}
                        onClick={() => actions.onDelete?.(f)}
                        className="rounded p-1 text-muted-foreground hover:text-destructive"
                      >
                        <Trash2Icon className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </span>
                </figcaption>
              </figure>
            )
          })}
        </div>
      )}
    </div>
  )
}
