'use client'

/**
 * (правка 1265) Общий хендлер «Ctrl+C — копия в буфер обмена» для просмотрщиков
 * картинки/видео (`video-lightbox.tsx` — плеер галереи, `ref-viewer-dialog.tsx`
 * — просмотрщик картинок из «Изображений» и референсов).
 *
 * Вынесено в один модуль специально: у обоих окон должны совпасть сочетание
 * клавиш, правила «не мешать текстовому копированию» и текст отклика. Такие
 * вещи разъезжаются незаметно: в одном окне клавиша работает, в другом — молча
 * нет. Сами предикаты — в `src/lib/copy-frame-keys.ts`, снимок и запись в буфер —
 * в `src/lib/save-video-frame.ts`.
 *
 * Модуль живёт в `src/components/h3`, а не в `src/lib`, и это не мелочь:
 * `src/lib` попадает в СЕРВЕРНЫЙ бандл Next, где react-i18next не отдаёт
 * `useTranslation` — каждый такой модуль давал HTTP 500 (правка 959), и за этим
 * следит `scripts/check-server-i18n.mjs`. Хуки с переводом — только в клиентской
 * папке, по образцу `use-video-gallery.ts`.
 */

import { useCallback, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from '@/lib/toast'
import { copyFrameToClipboard } from '@/lib/save-video-frame'

/**
 * Копирование кадра/картинки с замком от повторного нажатия (ref, а не state:
 * вторая Ctrl+C не должна плодить второй тост и вторую запись в буфер) и
 * тостом-откликом. Возвращает функцию, которой дают элемент под просмотром.
 */
export function useCopyFrame(): (el: HTMLVideoElement | HTMLImageElement | null) => Promise<void> {
  const { t } = useTranslation()
  const lockRef = useRef(false)

  return useCallback(async (el: HTMLVideoElement | HTMLImageElement | null) => {
    if (!el || lockRef.current) return
    lockRef.current = true
    try {
      const r = await copyFrameToClipboard(el)
      if (r.ok) {
        toast.success(t('Скопировано в буфер обмена: {{p1}}×{{p2}}', { p1: r.width, p2: r.height }))
        return
      }
      toast.error(copyErrorText(t, r.error))
    } finally {
      lockRef.current = false
    }
  }, [t])
}

/** Коды ошибки хелпера → человеческий текст (с подсказкой, что делать). */
function copyErrorText(t: (s: string) => string, code?: string): string {
  switch (code) {
    case 'media-not-ready':
      return t('Картинка или ролик ещё не загрузились')
    case 'tainted':
      return t('Кадр защищён политикой источника')
    case 'clipboard-unavailable':
      return t('Буфер обмена недоступен в этом браузере — сохраните стоп-кадр кнопкой')
    case 'clipboard-denied':
      return t('Браузер запретил запись в буфер обмена — сохраните стоп-кадр кнопкой')
    // (правка 1353) Системный мост отказал образ (main пишет код в консоль),
    // и буфер рендерера тоже отбил — говорим по-человечески.
    case 'write-failed':
    case 'empty-png':
      return t('Буфер обмена не принял картинку — попробуйте ещё раз')
    default:
      return t('Не удалось скопировать кадр')
  }
}
