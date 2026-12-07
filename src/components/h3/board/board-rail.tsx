'use client'

/**
 * (правка 1221) Рейка «Источники» вкладки «Доска».
 *
 * Доска принимает не только перетаскивание с других вкладок (его нельзя
 * протащить через переключение вкладок — drag живёт внутри одного окна): здесь
 * те же списки, что в галерее «Изображений» и в видеогалерее, прямо внутри
 * вкладки. Источник данных — существующие сторы студии, ничего не дублируем:
 *  • картинки — `usePhotoGallery` (output/photos),
 *  • видео — `useVideoGallery` (output, все папки проектов),
 *  • файлы с ПК — общий `/api/comfy/upload` → ComfyUI input/.
 *
 * Карточка отдаёт на канвас ТОТ ЖЕ MIME и тот же payload, что и карточка
 * галереи (`PHOTO_DND_MIME` / `H3_VIDEO_DND_MIME`), поэтому доска не различает
 * «свой» drag и drag из другой вкладки — один путь приёма.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { FilmIcon, ImageIcon, PlusIcon, UploadIcon } from 'lucide-react'
import { GalleryRefreshButton } from '../preview-size-segment'
import { Segmented } from '../kit/view'
import { PHOTO_DND_MIME } from '../photo-view'
import { H3_VIDEO_DND_MIME } from '../video-gallery-grid'
import { useVideoGallery } from '../use-video-gallery'
import { usePhotoGallery } from '@/lib/photo-store'
import { boardMediaUrl, mediaFromGallery, mediaLabel, type GalleryMediaLike } from './board-media'
import type { BoardMediaRef } from '@/lib/board-store'

type SourceKind = 'photo' | 'video'

const RAIL_LIMIT = 60

export function BoardRail({ onAdd, onPickFiles }: { onAdd: (media: BoardMediaRef) => void; onPickFiles: (kind: 'image' | 'video') => void }) {
  const { t: tt } = useTranslation()
  const [kind, setKind] = useState<SourceKind>('photo')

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

  const thumbWidth = 168

  return (
    <aside className="board-rail">
      <div className="flex items-center gap-2 px-3 py-2.5 border-b border-border">
        <span className="ui-label min-w-0 flex-1">{tt('Источники')}</span>
        <GalleryRefreshButton
          onClick={() => {
            void loadPhotos()
            void videos.load()
          }}
        />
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

      <div className="board-rail__list">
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
