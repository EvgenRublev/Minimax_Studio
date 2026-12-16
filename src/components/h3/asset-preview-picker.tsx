'use client'

/**
 * (правка 1180) Превью ассета — отдельная картинка галереи, с кропом.
 *
 * Главное, ради чего этот компонент существует: превью НИ В ЧЁМ не участвует в
 * генерации. Его нет в `images` джоба извлечения (значит его нет внутри
 * `.safetensors`), его не видит загрузчик пака, оно не попадает в текстовую
 * подсказку промпта. Это подпись карточки, а не вход модели — и в UI это сказано
 * прямо, чтобы человек не ждал, что «картинка превью подтянется в ролик».
 *
 * Кроп не изобретается заново:
 *  • рамку рисует `RefViewerDialog` (правка 895) — тот же оверлей с 8 ручками и
 *    сеткой третей, что у картинок-референсов;
 *  • обрезанный PNG в ComfyUI `input/` грузит `applyRefCrop` (правка 908).
 * Поэтому семантика идентична референсам: оригинал до кропа помнится
 * (`previewSource`), и повторный кроп начинается с оригинала, а не с уже
 * обрезанного файла.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { CropIcon, ImagePlusIcon, ImageIcon, RotateCcwIcon, UploadIcon } from 'lucide-react'
import { toast } from '@/lib/toast'
import { RefViewerDialog, type RefViewerData } from './ref-viewer-dialog'
// (правка 1214) превью можно взять из галереи картинок, а не только с диска
import { PhotoGalleryPicker } from './photo-gallery-picker'
import { copyPhotoToInput } from '@/lib/photo-to-input'
import type { PhotoFile } from '@/lib/photo-store'
import { applyRefCrop, comfyInputUrl, FULL_CROP, type CropRect } from '@/lib/crop'
import { uploadInputFile } from '@/lib/upload'
import { cn } from '@/lib/utils'

export interface AssetPreviewValue {
  /** Файл в ComfyUI input/, который рисуем в карточке. '' = первая картинка ассета. */
  preview: string
  /** Оригинал ДО кропа ('' = кропа не было). */
  previewSource: string
  /** Рамка кропа (доли 0..1 от оригинала) или null. */
  previewCrop: CropRect | null
}

export const EMPTY_PREVIEW: AssetPreviewValue = { preview: '', previewSource: '', previewCrop: null }

export function AssetPreviewPicker({
  value,
  onChange,
  /**
   * (правка 1182) Сообщает родителю-модалке, что открыт редактор кропа. Нужно
   * затем, чтобы Radix-диалог НЕ закрывался от кликов по этому редактору: он —
   * портал в document.body, то есть для Dialog'а «снаружи», и без guards below
   * любой клик по рамке кропа закрывал бы саму форму ассета со всеми полями.
   */
  onCropEditorChange,
}: {
  value: AssetPreviewValue
  onChange: (next: AssetPreviewValue) => void
  onCropEditorChange?: (open: boolean) => void
}) {
  const { t } = useTranslation()
  const [busy, setBusy] = useState(false)
  const [viewer, setViewer] = useState<RefViewerData | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    onCropEditorChange?.(!!viewer)
  }, [viewer, onCropEditorChange])

  // Что показываем и что кроим: кроим ВСЕГДА оригинал, иначе второй кроп резал
  // бы уже обрезанное (качество падает, рамка уезжает).
  const shown = value.preview || ''
  const base = value.previewSource || shown
  const src = base ? comfyInputUrl(base) : ''

  const pick = useCallback(async (file: File | undefined) => {
    if (!file) return
    if (!/\.(png|jpe?g|webp|bmp|gif|tiff?)$/i.test(file.name)) {
      toast.error(t('Для превью подходит только картинка'))
      return
    }
    setBusy(true)
    try {
      const { path } = await uploadInputFile(file)
      onChange({ preview: path, previewSource: path, previewCrop: null })
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t('Не удалось загрузить превью'))
    } finally {
      setBusy(false)
    }
  }, [onChange, t])

  // (правка 1214) та же возможность для картинки галереи: копия в input/ —
  // и она становится превью. Здесь выбор одиночный: панелей «несколько превью»
  // не бывает, поэтому после выбора панель закрываем.
  const [galleryOpen, setGalleryOpen] = useState(false)

  const pickFromGallery = useCallback(async (f: PhotoFile) => {
    setBusy(true)
    try {
      const path = await copyPhotoToInput(f)
      onChange({ preview: path, previewSource: path, previewCrop: null })
      setGalleryOpen(false)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t('Не удалось взять картинку из галереи'))
    } finally {
      setBusy(false)
    }
  }, [onChange, t])

  const startCrop = () => {
    if (!base) return
    setViewer({
      kind: 'image',
      name: base,
      path: base,
      originalSrc: src,
      crop: value.previewCrop ?? FULL_CROP,
    })
  }

  const onCrop = useCallback(async (rect: CropRect, blob: Blob) => {
    try {
      const patch = await applyRefCrop(
        {
          path: shown,
          originalPath: value.previewSource || shown,
          crop: value.previewCrop ?? undefined,
        },
        rect,
        blob,
      )
      onChange({
        preview: patch.path,
        previewSource: patch.originalPath || shown,
        previewCrop: patch.crop,
      })
      toast.success(t('Превью обрезано'))
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t('Не удалось обрезать превью'))
    }
  }, [onChange, shown, value.previewCrop, value.previewSource, t])

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-3">
        <div className="relative aspect-video w-32 shrink-0 overflow-hidden rounded-lg border border-border bg-black/40">
          {shown ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={comfyInputUrl(shown, 320)} alt="" className="h-full w-full object-cover" />
          ) : (
            <div className="flex h-full w-full flex-col items-center justify-center gap-1 text-muted-foreground/60">
              <ImageIcon className="h-5 w-5" />
              <span className="text-[11px]">{t('первая картинка')}</span>
            </div>
          )}
          {value.previewCrop && (
            <span className="absolute bottom-0.5 left-0.5 rounded bg-black/70 px-1 text-[10px] text-mode">
              {t('кроп')}
            </span>
          )}
        </div>

        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <p className="text-[13px] leading-snug text-muted-foreground">
            {t('Превью для галереи. В генерацию оно не попадает: ассет собирается только из картинок и видео выше.')}
          </p>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              disabled={busy}
              className={cn(
                'flex items-center gap-1.5 rounded-lg border border-border bg-[var(--surface-2)]/60 px-2.5 py-1.5 text-[13px] text-foreground transition-colors hover:bg-[var(--surface-3)]/60',
                busy && 'opacity-60',
              )}
            >
              <UploadIcon className="h-4 w-4" />
              {busy ? t('Загрузка…') : t('Выбрать картинку')}
            </button>
            {/* (правка 1214) картинку галереи программы можно взять и здесь */}
            <button
              type="button"
              onClick={() => setGalleryOpen((v) => !v)}
              disabled={busy}
              aria-pressed={galleryOpen}
              className={cn(
                'flex items-center gap-1.5 rounded-lg border border-border bg-[var(--surface-2)]/60 px-2.5 py-1.5 text-[13px] text-foreground transition-colors hover:bg-[var(--surface-3)]/60',
                busy && 'opacity-60',
              )}
            >
              <ImagePlusIcon className="h-4 w-4" />
              {t('Из галереи')}
            </button>
            <button
              type="button"
              onClick={startCrop}
              disabled={!base}
              title={base ? t('Обрезать превью') : t('Сначала выберите картинку')}
              className="flex items-center gap-1.5 rounded-lg border border-border bg-[var(--surface-2)]/60 px-2.5 py-1.5 text-[13px] text-foreground transition-colors hover:bg-[var(--surface-3)]/60 disabled:opacity-40"
            >
              <CropIcon className="h-4 w-4" />
              {t('Кроп')}
            </button>
            <button
              type="button"
              onClick={() => onChange(EMPTY_PREVIEW)}
              disabled={!shown}
              title={t('Вернуть первую картинку ассета')}
              className="flex items-center gap-1.5 rounded-lg border border-border bg-[var(--surface-2)]/60 px-2.5 py-1.5 text-[13px] text-muted-foreground transition-colors hover:text-foreground disabled:opacity-40"
            >
              <RotateCcwIcon className="h-4 w-4" />
              {t('Сбросить')}
            </button>
          </div>
        </div>
      </div>

      <input
        ref={fileRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/bmp,image/gif,image/tiff"
        className="hidden"
        onChange={(e) => {
          void pick(e.target.files?.[0])
          e.target.value = ''
        }}
      />

      {galleryOpen && (
        <PhotoGalleryPicker
          pickHint={t('Это только подпись карточки: картинка галереи не входит в состав ассета.')}
          onPick={(f) => void pickFromGallery(f)}
          onClose={() => setGalleryOpen(false)}
        />
      )}

      {/* Рамку кропа даёт общий просмотрщик: та же механика, что у рефов. */}
      <RefViewerDialog
        data={viewer}
        onOpenChange={(v) => { if (!v) setViewer(null) }}
        onCropChange={(rect, blob) => void onCrop(rect, blob)}
      />
    </div>
  )
}
