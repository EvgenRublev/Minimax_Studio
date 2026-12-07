'use client'

/**
 * (правка 1221) Медиа «Доски»: чем рисовать карточку и что она принимает.
 *
 * Источника три, и все три уже существуют в студии:
 *  • картинка из галереи вкладки «Изображения» — MIME `PHOTO_DND_MIME`
 *    (его же принимает зона референсов), payload `{ filename, subfolder }`;
 *  • видео из видеогалерей («Генерация», «Галерея», Refine/FPS/…) —
 *    `H3_VIDEO_DND_MIME`, тот же payload;
 *  • файл с ПК — его НЕ превращаем в Object URL: тот живёт до перезагрузки
 *    страницы, а доска персистится. Файл уходит в `ComfyUI/input/` через
 *    существующий `/api/comfy/upload` и становится таким же `{filename,
 *    subfolder, source:'input'}`.
 *
 * URL всегда собирается из ссылки на файл, а не хранится: у `/api/comfy/file`
 * есть серверные миниатюры (`width=`) и локальная раздача staged-копий, когда
 * ComfyUI не запущен.
 */
import type { DragEvent } from 'react'
import { PHOTO_DND_MIME } from '../photo-view'
import { H3_VIDEO_DND_MIME } from '../video-gallery-grid'
import type { BoardMediaRef } from '@/lib/board-store'

/** Минимальная форма файла галереи — чтобы не тянуть в чужой модуль whole-store. */
export interface GalleryMediaLike {
  filename: string
  subfolder?: string
  mtime?: number
}

const IMAGE_EXT = /\.(png|jpe?g|webp|bmp|gif)$/i
const VIDEO_EXT = /\.(mp4|webm|mov|m4v|mkv|avi)$/i

export function mediaKindOf(name: string): 'image' | 'video' | null {
  if (IMAGE_EXT.test(name)) return 'image'
  if (VIDEO_EXT.test(name)) return 'video'
  return null
}

export function boardMediaUrl(media: BoardMediaRef, width?: number): string {
  const base =
    `/api/comfy/file?filename=${encodeURIComponent(media.filename)}` +
    `&subfolder=${encodeURIComponent(media.subfolder || '')}` +
    `&type=${media.source}`
  const stamp = media.mtime ? `&_t=${Math.floor(media.mtime)}` : ''
  return width ? `${base}&width=${width}${stamp}` : `${base}${stamp}`
}

/** Подпись карточки: имя файла без расширения. */
export function mediaLabel(filename: string): string {
  return filename.replace(/\.[a-z0-9]+$/i, '')
}

export function mediaFromGallery(f: GalleryMediaLike, source: 'output' | 'input' = 'output'): BoardMediaRef {
  return {
    filename: f.filename,
    subfolder: f.subfolder ?? '',
    source,
    ...(typeof f.mtime === 'number' ? { mtime: Math.floor(f.mtime) } : {}),
  }
}

interface DragPayload {
  filename?: string
  subfolder?: string
}

/**
 * Что лежит в `dataTransfer` перетаскивания из галерей. Порядок попыток:
 * виде-MIME → picture-MIME → `text/plain` (видео-грид дублирует имя файла
 * туда, а браузер при переносе из Проводника кладёт путь).
 */
export function readDragMedia(e: DragEvent): BoardMediaRef | null {
  for (const mime of [H3_VIDEO_DND_MIME, PHOTO_DND_MIME]) {
    const raw = e.dataTransfer.getData(mime)
    if (!raw) continue
    try {
      const p = JSON.parse(raw) as DragPayload
      if (p?.filename) {
        return mediaFromGallery({ filename: p.filename, subfolder: p.subfolder ?? '' }, 'output')
      }
    } catch {
      /* не JSON — пробуем следующий MIME */
    }
  }
  return null
}

/** Файлы из Проводчика, которые доска умеет показывать. */
export function pickMediaFiles(files: File[]): File[] {
  return files.filter((f) => mediaKindOf(f.name) !== null)
}
