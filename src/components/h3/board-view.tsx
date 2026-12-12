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
import { mediaKindOf } from './board/board-media'
import { addMediaToBoard } from '@/lib/board-send'
import { useBoardStore, type BoardMediaRef } from '@/lib/board-store'
import { uploadInputFile } from '@/lib/upload'
import { BoardCanvas } from './board/board-canvas'
import { BoardRail } from './board/board-rail'
import { BoardToolbar } from './board/board-toolbar'

export function BoardView() {
  const { t: tt } = useTranslation()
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
    // (правка 1239) приём на доске и «Отправить на доску» из галерей — одна и та
    // же функция (src/lib/board-send.ts), иначе две копии разъедутся по размеру,
    // пропорции и каскаду. Здесь тихо: пользователь уже смотрит на доску.
    (media: BoardMediaRef, at?: BoardPoint) => {
      addMediaToBoard(media, at, { silent: true })
    },
    [],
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

        {/* (правка 1302) строка информации о доске (элементы/зум/горячие
           клавиши) перенесена ВВЕРХ: внизу она перекрывала нижний край
           холста и обрезки карточек, а читать её нужно до начала работы. */}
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
            {tt('колесо — зум к курсору · Shift + колесо — пан по горизонтали · средняя кнопка, Alt или пробел — пан, где бы курсор ни был · двойной клик по пустому месту — заметка · двойной клик по надписи или заметке — правка текста · Delete — убрать выделенное · Ctrl+C/X/V — копировать/вырезать/вставить · Ctrl при переносе — привязка по краям, центрам и равным отступам · G — точки фона')}
          </span>
        </div>

        <div className="flex-1 flex min-h-0">
          {/* обёртка канваса — relative: плавающий тулбар центрируется над самим
              холстом, а не над холстом вместе с рейкой источников */}
          <div className="relative flex-1 min-w-0 min-h-0 flex">
            <BoardCanvas onDropMedia={(media, at) => addMedia(media, at)} onDropFiles={(files, at) => void addFiles(files, at)} />
            <BoardToolbar onPickFiles={pickFiles} itemCount={Object.keys(items).length} />
          </div>
          <BoardRail onAdd={(media) => addMedia(media)} onPickFiles={pickFiles} />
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
