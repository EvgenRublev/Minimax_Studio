'use client'

/**
 * (правка 1198) Карточка референса — ОДНА на все вкладки.
 *
 * До этого вид карточки был только в «Генерации» (функция renderRefCard внутри
 * компонента вкладки), а «Изображения» рисовали свою сетку: 4 мелких превью в
 * dashed-контейнере, где кнопки «кроп» и «удалить» появлялись только по
 * наведению, порядка не было вовсе, а промпт при удалении продолжал ссылаться
 * на несуществующий `<Picture 2>`. Теперь обе вкладки используют этот модуль,
 * и расходиться им нечем.
 *
 * Что даёт карточка:
 *   · стрелки «выше/ниже» — порядок списка = нумерация тегов `<Picture N>`;
 *   · превью через RefPreviewThumb — клик открывает просмотр во весь экран,
 *     для картинки там же кроп (общая логика src/lib/crop.ts);
 *   · чип «Картинка → <Picture 1>» — видно, каким тегом реф попадёт в промпт;
 *   · метка «кроп» и кнопка удаления.
 * Для видео-референсов дополнительно — «использовать звук» и «сжать (480p)»
 * (правка 493), для аудио — обрезка и громкость (правка 302); в «Изображениях»
 * таких рефов нет, поэтому блоки просто не рендерятся.
 */
import { motion } from 'framer-motion'
import { useTranslation } from 'react-i18next'
import { XIcon } from 'lucide-react'
import { AudioLinesIcon, FilmIcon, ImageIcon } from 'lucide-react'
import { RefPreviewThumb } from './ref-preview-thumb'
import { comfyInputUrl, cropOriginalSrc, isCropped, applyCropToRef, type CropRect } from '@/lib/crop'
import { cn } from '@/lib/utils'
import { refTag, type RefKind } from '@/lib/ref-tags'

export interface RefCardData {
  id: string
  kind: RefKind
  name: string
  /** файл в input/ ComfyUI (или staged-имя до переноса) */
  path: string
  /** живое blob-превью текущей сессии */
  previewUrl?: string
  /** кроп (доли 0..1) и оригинал до первого кропа */
  crop?: CropRect
  originalPath?: string
  /** аудио: обрезка и громкость */
  trimStart?: number
  trimEnd?: number | null
  audioVolume?: number
  /** видео: брать ли аудиодорожку и сжимать ли до 480p */
  includeAudio?: boolean
  compress?: boolean
}

const KIND_CHIP: Record<RefKind, { label: string; color: string; icon: typeof ImageIcon }> = {
  image: { label: 'Картинка', color: 'bg-kind-image/15 text-kind-image', icon: ImageIcon },
  video: { label: 'Видео', color: 'bg-kind-video/15 text-kind-video', icon: FilmIcon },
  audio: { label: 'Аудио', color: 'bg-kind-audio/15 text-kind-audio', icon: AudioLinesIcon },
}

export function RefCard({
  item,
  mode,
  index,
  total,
  /** номер референса внутри его типа: Picture/Video/Audio считаются отдельно */
  typeNum,
  onMove,
  onRemove,
  onPatch,
  className,
}: {
  item: RefCardData
  mode: 'generate' | 'photo'
  index: number
  total: number
  typeNum: number
  onMove: (from: number, to: number) => void
  onRemove: (id: string) => void
  /** частичное обновление рефа (кроп, обрезка аудио, громкость, опции видео) */
  onPatch: (id: string, patch: Partial<RefCardData>) => void
  className?: string
}) {
  const { t: tt } = useTranslation()
  const chip = KIND_CHIP[item.kind]
  const Icon = chip.icon

  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      className={cn('rounded-lg border border-border bg-[var(--surface-2)] p-2.5 space-y-2', className)}
    >
      <div className="flex items-start gap-2.5">
        {/* Порядок = нумерация тегов: без стрелок человек не может поменять,
            какой реф станет <Picture 1>, а какой <Picture 2> */}
        <div className="flex flex-col gap-0.5 shrink-0">
          <button
            type="button"
            onClick={() => onMove(index, index - 1)}
            disabled={index === 0}
            className="w-5 h-5 rounded flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-[var(--surface-3)] disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
            title={tt('Выше')}
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none"><path d="M2 6L5 3L8 6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </button>
          <button
            type="button"
            onClick={() => onMove(index, index + 1)}
            disabled={index === total - 1}
            className="w-5 h-5 rounded flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-[var(--surface-3)] disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
            title={tt('Ниже')}
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none"><path d="M2 4L5 7L8 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </button>
        </div>

        <RefPreviewThumb
          kind={item.kind}
          name={item.name}
          path={item.path}
          url={item.previewUrl || undefined}
          className="w-14 h-14 rounded-md overflow-hidden bg-black/40 border border-border shrink-0 flex items-center justify-center hover:border-mode/60 transition-colors disabled:cursor-not-allowed"
          title={item.kind === 'audio' ? tt('Открыть плеер / обрезку') : tt('Открыть референс')}
          trimStart={item.trimStart}
          trimEnd={item.trimEnd}
          audioVolume={item.audioVolume}
          onTrimChange={(start, end) => onPatch(item.id, { trimStart: start, trimEnd: end })}
          onVolumeChange={(v) => onPatch(item.id, { audioVolume: v })}
          crop={item.kind === 'image' ? item.crop : undefined}
          originalSrc={item.kind === 'image' ? cropOriginalSrc(item) : undefined}
          onCrop={
            item.kind === 'image'
              ? (rect, blob) => applyCropToRef(item, rect, blob, (patch) => onPatch(item.id, patch), mode)
              : undefined
          }
        >
          {item.kind === 'image' && item.path && (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={comfyInputUrl(item.path, 200)} alt={item.name} className="w-full h-full object-cover" />
          )}
          {item.kind === 'video' && item.path && (
            <video
              src={`/api/comfy/file?filename=${encodeURIComponent(item.path)}&type=input`}
              muted
              playsInline
              className="w-full h-full object-cover"
              preload="metadata"
            />
          )}
          {item.kind === 'audio' && <Icon className="w-5 h-5 text-success" />}
          {!item.path && <Icon className={cn('w-5 h-5', item.kind === 'audio' ? 'text-success' : 'text-muted-foreground')} />}
        </RefPreviewThumb>

        <div className="flex-1 min-w-0 space-y-1">
          <div className="flex items-center gap-1.5">
            <span className="text-[10px] font-mono text-muted-foreground">#{index + 1}</span>
            <span className={cn('text-[10px] px-1.5 py-0.5 rounded font-medium', chip.color)}>
              {tt(chip.label)} → {refTag(item.kind, typeNum)}
            </span>
          </div>
          <p className="text-xs text-foreground/80 truncate" title={item.name}>
            {item.name}
            {item.kind === 'image' && isCropped(item) && (
              <span className="ml-1 text-[9px] text-mode/80" title={tt('Изображение обрезано — оригинал сохранён в ComfyUI input/')}>
                {tt('кроп')}
              </span>
            )}
          </p>
        </div>

        <button
          type="button"
          onClick={() => onRemove(item.id)}
          className="p-1 rounded hover:bg-destructive/20 text-muted-foreground hover:text-destructive transition-colors shrink-0"
          title={tt('Удалить референс')}
        >
          <XIcon className="w-3.5 h-3.5" />
        </button>
      </div>

      {item.kind === 'video' && (
        <div className="flex items-center gap-3 flex-wrap">
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer">
            <input
              type="checkbox"
              checked={item.includeAudio}
              onChange={(e) => onPatch(item.id, { includeAudio: e.target.checked })}
              className="accent-[var(--primary)]"
            />
            {' '}{tt('использовать звук видео')}
          </label>
          <label
            className="flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer"
            title={tt('Перед генерацией видео ресайзится до 480p с сохранением пропорций — меньше токенов и VRAM, для референса движения/сцены этого достаточно')}
          >
            <input
              type="checkbox"
              checked={item.compress === true}
              onChange={(e) => onPatch(item.id, { compress: e.target.checked })}
              className="accent-[var(--primary)]"
            />
            {' '}{tt('сжать видео (480p)')}
          </label>
        </div>
      )}
    </motion.div>
  )
}
