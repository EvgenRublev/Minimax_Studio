'use client'

/**
 * (правка 1221) Вкладка «Доска».
 *
 * Рабочее пространство поверх уже готовых работ: картинки из галереи
 * «Изображений», видео из видеогалерей и файлы с ПК. Это НЕ генерация и не
 * правка — доска ничего не отправляет в ComfyUI: она раскладывает, подписывает
 * и связывает стрелками то, что уже лежит в output/ и input/, и персистует
 * раскладку (ключ `h3-board`).
 *
 * Из демо перенесена СУТЬ (мир + viewport + culling + привязанные стрелки),
 * но одето в студийный каркас: шапка `ViewHeader`, цвет вкладки `--mode`
 * (кодировка сайдбара), палитра стикеров из токенов темы, i18n через `t()`.
 *
 * Приём контента:
 *  • drop на канвас — MIME галерей (`PHOTO_DND_MIME` / `H3_VIDEO_DND_MIME`)
 *    → карточка ссылается на файл в output/;
 *  • drop файлов из Проводника → `/api/comfy/upload` (ComfyUI input/, staged-копия
 *    если ядро не запущено) → карточка ссылается на input/;
 *  • клик по карточке в рейке «Источники» → элемент в центр текущего вида.
 */
import { useCallback, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { LayersIcon } from 'lucide-react'
import { toast } from 'sonner'
import { MODE_COLOR } from '@/lib/mode-colors'
import { colorVar } from '@/components/h3/kit/mode'
import { ViewHeader } from '@/components/h3/kit/view'
import { type BoardPoint } from '@/lib/board-geometry'
import { usePhotoGallery } from '@/lib/photo-store'
import { mediaKindOf } from './board/board-media'
import { useBoardStore, type BoardMediaRef } from '@/lib/board-store'
import { uploadInputFile } from '@/lib/upload'
import { BoardCanvas } from './board/board-canvas'
import { BoardRail } from './board/board-rail'
import { BoardToolbar } from './board/board-toolbar'

/** Стартовый размер карточки считается ОТ ВИДА, а не константой: 42 % ширины
 *  холста с поправкой на текущий зум (в world-px), в границах 320–1100.
 *  Пропорция картинки — из её настоящих пикселей, если они уже известны
 *  (галерея картинок отдаёт width/height), иначе — из загрузки файла. */
const START_MIN_W = 320
const START_MAX_W = 1100
const START_SHARE = 0.42

export function BoardView() {
  const { t: tt } = useTranslation()
  const addItem = useBoardStore((s) => s.addItem)
  const container = useBoardStore((s) => s.container)
  const viewport = useBoardStore((s) => s.viewport)
  const items = useBoardStore((s) => s.items)
  const selected = useBoardStore((s) => s.selected)
  const zoom = useBoardStore((s) => s.targetViewport.zoom)

  const imageInputRef = useRef<HTMLInputElement | null>(null)
  const videoInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    // доска встретит пользователя вписанным содержимым, если на ней уже что-то
    // лежит из прошлой сессии, а окно изменилось
    if (Object.keys(items).length > 0 && container.w > 0 && container.h > 0 && viewport.zoom === 1 && viewport.x === 0 && viewport.y === 0) {
      useBoardStore.getState().fitToContent()
    }
    // только на первый монтаж: дальше пользователю не мешаем
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [container.w, container.h])

  const addMedia = useCallback(
    (media: BoardMediaRef, at?: BoardPoint) => {
      const kind = mediaKindOf(media.filename) ?? 'image'
      const st = useBoardStore.getState()
      const zoom = st.viewport.zoom > 0 ? st.viewport.zoom : 1
      let ratio = kind === 'video' ? 9 / 16 : 1
      if (kind === 'image') {
        const ph = usePhotoGallery
          .getState()
          .photos.find((p) => p.filename === media.filename && (p.subfolder || '') === (media.subfolder || ''))
        if (ph && ph.width && ph.height) ratio = ph.height / ph.width
      }
      // размер — от текущего вида, иначе на 2K карточка выглядит визиткой
      const w = Math.round(Math.min(START_MAX_W, Math.max(START_MIN_W, (st.container.w * START_SHARE) / zoom)))
      const size = { width: w, height: Math.round(w * ratio) }
      // каскад: несколько добавлений подряд не должны ложиться одна на другую
      const cascade = (Object.keys(st.items).length % 4) * 28
      const pos = at
        ? { x: Math.round(at.x - size.width / 2), y: Math.round(at.y - size.height / 2) }
        : {
            // в центр текущего вида
            x: Math.round((st.container.w / 2 - st.viewport.x) / zoom - size.width / 2 + cascade),
            y: Math.round((st.container.h / 2 - st.viewport.y) / zoom - size.height / 2 + cascade),
          }
      addItem({
        type: kind,
        media,
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
        label: media.filename.replace(/\.[a-z0-9]+$/i, ''),
      })
    },
    // состояние читаем через getState: карточка должна считаться от ВИДА на
    // момент добавления, а не от snapshot-а замыкания
    [addItem],
  )

  /** Файлы из Проводника: грузим в ComfyUI input/ и кладём на доску в точку drop'а. */
  const addFiles = useCallback(
    async (files: File[], at?: BoardPoint) => {
      let ok = 0
      for (const file of files) {
        if (mediaKindOf(file.name) === null) continue
        try {
          const { path } = await uploadInputFile(file)
          addMedia({ filename: path, subfolder: '', source: 'input' }, at)
          ok += 1
        } catch (e) {
          toast.error(`${tt('Не удалось добавить файл')}: ${file.name}`, {
            description: e instanceof Error ? e.message : undefined,
          })
        }
      }
      if (ok) toast.success(tt('Добавлено на доску') + ': ' + ok)
    },
    [addMedia, tt],
  )

  const pickFiles = useCallback((kind: 'image' | 'video') => {
    const el = kind === 'image' ? imageInputRef.current : videoInputRef.current
    el?.click()
  }, [])

  const onFileInputChange = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files ?? [])
      e.target.value = ''
      if (files.length) await addFiles(files)
    },
    [addFiles],
  )

  return (
    <div className="flex-1 flex min-h-0" style={colorVar(MODE_COLOR.board)}>
      <div className="flex-1 flex flex-col min-w-0">
        <ViewHeader
          mode="board"
          icon={LayersIcon}
          title={tt('Доска')}
          sub={tt('Раскладка готовых работ: картинки, видео, заметки и связывающие стрелки')}
        />

        <div className="flex-1 flex min-h-0">
          {/* обёртка канваса — relative: плавающий тулбар центрируется над самим
              холстом, а не над холстом вместе с рейкой источников */}
          <div className="relative flex-1 min-w-0 min-h-0 flex">
            <BoardCanvas onDropMedia={(media, at) => addMedia(media, at)} onDropFiles={(files, at) => void addFiles(files, at)} />
            <BoardToolbar onPickFiles={pickFiles} itemCount={Object.keys(items).length} />
          </div>
          <BoardRail onAdd={(media) => addMedia(media)} onPickFiles={pickFiles} />
        </div>

        <div className="board-status">
          <span className="ui-num">
            {tt('Элементов')}: {Object.keys(items).length}
          </span>
          {selected.length ? (
            <span className="ui-num">
              {tt('Выделено')}: {selected.length}
            </span>
          ) : null}
          <span className="ui-num">{Math.round(zoom * 100)}%</span>
          <span className="min-w-0 flex-1 truncate opacity-70">
            {tt('колесо — зум к курсору · Shift + колесо — пан по горизонтали · средняя кнопка, Alt или пробел — пан, где бы курсор ни был · двойной клик по пустому месту — заметка · двойной клик по надписи или заметке — правка текста · Delete — убрать выделенное · Ctrl+C/X/V — копировать/вырезать/вставить · G — точки фона')}
          </span>
        </div>
      </div>

      <input
        ref={imageInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/bmp,image/gif"
        multiple
        className="hidden"
        onChange={(e) => void onFileInputChange(e)}
      />
      <input
        ref={videoInputRef}
        type="file"
        accept="video/mp4,video/webm,video/quicktime,.mp4,.webm,.mov,.m4v"
        multiple
        className="hidden"
        onChange={(e) => void onFileInputChange(e)}
      />
    </div>
  )
}
