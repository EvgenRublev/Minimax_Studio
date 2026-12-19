'use client'

/**
 * VideoGalleryGrid — compact video gallery for the video generation tab.
 * Shows generated videos as a grid with thumbnails, click → VideoLightbox player.
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from 'react'
import { createPortal } from 'react-dom' // (правка 692) портал меню в body — поверх всех элементов UI
import { motion, AnimatePresence } from 'framer-motion'
import {
  DownloadIcon,
  VideoIcon,
  Trash2Icon,
  InfoIcon,
  RotateCcwIcon,
  SparklesIcon,
  Maximize2Icon,
  FilmIcon,
  Wand2Icon,
  Grid3x3Icon,
  Loader2Icon,
  MoreVerticalIcon,
  ScissorsIcon,
  ClapperboardIcon, // (правка 855) «В Монтаж»
  GaugeIcon,
  ZapIcon,
  WaypointsIcon,
  ScanFaceIcon,
  ArrowLeftRightIcon,
  XIcon,
  StarIcon,
  LayersIcon, // (правка 1239) «На Доску»
  ImageIcon, // (правка 1258) чипы «Видео / Картинки» и карточки-картинки
} from 'lucide-react'
import { cn } from '@/lib/utils'
// (правка 1197) каркас: пилюля-бейдж и единый цветовой код вкладок
import { Pill } from '@/components/h3/kit/view'
import { MODE_COLOR } from '@/lib/mode-colors'
import { MetaDialog } from './meta-dialog'
import { VideoTrimDialog } from './video-trim-dialog'
// (правка 729) Полноэкранное сравнение двух видео «до/после».
import { VideoCompareDialog } from './video-compare-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog'
import { VideoLightbox } from './video-lightbox'
import { RefPreviewThumb } from './ref-preview-thumb'
import { useGenDurations, formatDuration, formatSeconds } from '@/lib/gen-duration-store'
// (правка 1001, вынесено правкой 1266) правило «грид показывает выбранную
// папку и её подпапки» — общее для всех вкладок, включая грид картинок
import { filterBySelectedFolder } from '@/lib/gallery-folder-filter'
import { useGenQueue } from '@/lib/gen-queue-store'
import { restoreFromMeta } from '@/lib/restore-from-meta'
// (правка 1239) «На Доску» — общий с приёмом на самой доске экшен
import { addMediaToBoard } from '@/lib/board-send'
import { useUpscaleTarget } from '@/lib/upscale-target-store'
// (правка 1193) режимы размера превью — общий модуль с галереей картинок
import { type PreviewSize, previewColumnClass, readPreviewSize, savePreviewSize } from '@/lib/preview-size'
// (правка 1213) сам переключатель и «Обновить» — общий компонент с «Изображениями»
import { GalleryRefreshButton, PreviewSizeSegment } from './preview-size-segment'
import { useRefineTarget } from '@/lib/refine-target-store'
import { useTileUpscaleTarget } from '@/lib/tile-upscale-target-store'
import { useControlNetTarget } from '@/lib/controlnet-target-store' // (правка 497)
import { useFpsTarget } from '@/lib/fps-store'
import { useExtendTarget } from '@/lib/extend-target-store'
import { useMontageTarget } from '@/lib/montage-target-store' // (правка 855)
import { useFaceRefineTarget } from '@/lib/face-refine-target-store'
import { useTranslation } from 'react-i18next' // (правка 955)


/** Custom MIME для drag&drop видео из галереи в поле загрузки Upscale. */
/* (правка 1197) Цвет бейджа = цветовая кодировка вкладки из MODE_COLOR
   (правка 1069): раньше у двенадцати копий бейджа были свои оттенки, и
   «Face Refine»/«Montage» на карточке спорили с цветом той же вкладки в
   сайдбаре. Форма и типографика — общие (`.ui-pill`). DLSS 5, Edited и
   Draft — не вкладки, поэтому цвет у них назван явно. */
/* (правка 1297) экспорт: карточки галереи картинок рисуют те же метки
   источника, что видеогалерея (общая таблица). */
export const GALLERY_BADGES: Record<string, {
  label: string
  icon: ComponentType<{ className?: string }>
  color: string
  title: string
}> = {
  upscale: { label: 'Upscale', icon: Maximize2Icon, color: MODE_COLOR.upscale, title: "Результат апскейла (RTX Video SDK, вкладка «Upscale»)" },
  dlss5: { label: 'DLSS 5', icon: SparklesIcon, color: '#E879F9', title: "Результат апскейла (вкладка «Upscale»)" },
  refined: { label: 'Refined', icon: Wand2Icon, color: MODE_COLOR.refine, title: "Генеративный апскейл (вкладка «Refine», v2v)" },
  tileupscale: { label: 'Tile', icon: Grid3x3Icon, color: MODE_COLOR['tile-upscale'], title: "Tiled latent upscale (вкладка «Tile Upscale»)" },
  controlnet: { label: 'ControlNet', icon: WaypointsIcon, color: MODE_COLOR.controlnet, title: "Генерация по контрольному видео (вкладка «ControlNet»)" },
  fps: { label: 'FPS', icon: GaugeIcon, color: MODE_COLOR.fps, title: "Увеличение FPS (вкладка «FPS», вставка кадров)" },
  extended: { label: 'Extended', icon: FilmIcon, color: MODE_COLOR.extend, title: "Результат продления (вкладка «Продление»)" },
  facerefine: { label: 'Face Refine', icon: ScanFaceIcon, color: MODE_COLOR['face-refine'], title: "Перерисованные лица (вкладка «Face Refine»)" },
  montage: { label: 'Montage', icon: ClapperboardIcon, color: MODE_COLOR.montage, title: "Смонтировано на вкладке «Монтаж»" },
  edited: { label: 'Edited', icon: ScissorsIcon, color: 'var(--warning)', title: "Отредактировано (обрезка)" },
  draft: { label: 'Draft', icon: ZapIcon, color: 'var(--destructive)', title: "Драфт: один проход в черновом разрешении (апгрейд — вкладка «Refine»)" },
}
export const H3_VIDEO_DND_MIME = 'application/x-h3-video'

/** Thumbnail width for gallery cards (server-side sharp/ffmpeg resize). */
const THUMB_WIDTH = 600

export interface VideoGalleryFile {
  url: string
  filename: string
  subfolder: string
  size?: number
  mtime?: number
  /** Время генерации (секунды) из .meta.json sidecar — показывается на бейдже. */
  generationTime?: number | null
  /** (правка 313) 'draft' → красный бейдж «Draft» на превью. */
  pipeline?: 'draft' | 'full' | null
  /** (правка 793) «Избранное» — звёздочка на превью, флаг liked в .meta.json. */
  liked?: boolean
  /** (правка 1258) Тип карточки. Раньше галерея знала только видео; теперь в
   *  одной папке лежат и картинки режима «Изображения», и ролики. Поле coming
   *  from /api/comfy/files (`type`); для старых вызовов выводим по расширению. */
  kind?: 'video' | 'image'
  /** (правка 1258) Есть ли рядом сайдкар `.meta.json` — из него студия берёт
   *  параметры повтора. `false` → пункт «Повторить генерацию» не показываем
   *  (кнопка без метаданных глухая, тот же смысл, что у доски, правка 1256). */
  hasMeta?: boolean
}

/** (правка 1258) Картинка ли это. `kind` ставит хук списка, но грид используется
 *  и другими вызывающими кодами, поэтому запасной путь — расширение имени. */
export function isImageGalleryFile(f: Pick<VideoGalleryFile, 'kind' | 'filename'>): boolean {
  if (f.kind) return f.kind === 'image'
  return /\.(png|jpe?g|webp|bmp)$/i.test(f.filename)
}

interface VideoGalleryGridProps {
  files: VideoGalleryFile[]
  loading?: boolean
  onRefresh?: () => void
  onDeleteFile?: (filename: string, subfolder: string) => void | Promise<void>
  emptyHint?: string
  /** (правка 793) Переключение «избранного» на карточке (без него звёздочка не показывается). */
  onToggleLike?: (file: VideoGalleryFile) => void | Promise<void>
  /** (правка 793) Чип «Только избранные» в тулбаре (фильтр живёт у родителя — он и режет files). */
  onlyLiked?: boolean
  onToggleOnlyLiked?: () => void
  /** Сколько избранных видео в текущем фильтре — для подписи чипа. */
  likedCount?: number
  /** (правка 1001) Показывать только видео из этой папки.
   *  '' = «Общая папка» — показывать все видео. */
  folder?: string
  /* ── (правка 1258) картинки рядом с видео ──
     Грид показывает и ролики, и PNG режима «Изображения»: в одной папке они
     лежат вместе. Чипы «Все / Видео / Картинки» рисуются только если родитель
     передаёт onKindFilterChange (вкладка «Галерея»); «Генерация» их не просит и
     остаётся видеосписком. Сами списки режет родитель — грид лишь рисует тип. */
  kindFilter?: 'all' | 'video' | 'image'
  onKindFilterChange?: (kind: 'all' | 'video' | 'image') => void
  videoCount?: number
  imageCount?: number
  /** (правка 1295) «subfolder/filename» карточки-источника текущей вкладки
   *  (Refine): обводится кольцом цвета режима — как источник в галерее
   *  Refine картинок (правка 1279). null/undefined — подсветки нет. */
  sourceKey?: string | null
}

/**
 * (правка 78) Пометки источников видео в галерее:
 * - «DLSS 5» — вывод neural-rendering моста (DLSS 5 Visual Enhancer):
 *   «<исходное>_DLSS5_<YYYYMMDD-HHMMSS-NNNNNN>.ext»
 *   (upscale/src/…/processor.py + core/naming.py, rename_mode=Auto);
 * - «Upscale» — вывод настоящего апскейла (RTX Video SDK, вкладка
 *   «Upscale»): «<исходное>_RTXVIDEO[_PREVIEW]_<stamp>-<uuid8>.ext»
 *   (upscale/src/upscale/video/processor.py:67-69).
 * Minimax-генерации так не называются — это надёжные маркеры.
 * (правка 233) «Extended» — вывод вкладки «Продление»:
 *   «Minimax_Studio_extclip_<i>_<stamp>.ext» (каждый клип) и
 *   «Minimax_Studio_combined*.mp4» (финальная склейка оригинала + клипы).
 * Маркеры уникальны и не пересекаются с обычными генерациями
 * (Minimax_Studio_<stamp>.mp4 — без подстроки extclip/combined).
 * (правка 312) «FPS» — вывод вкладки «FPS» (вставка кадров):
 *   «Minimax_Studio_fps_<stamp>.ext» (filename_prefix в fps-template.ts).
 */
export type VideoSourceBadge = 'dlss5' | 'upscale' | 'extended' | 'refined' | 'tileupscale' | 'fps' | 'edited' | 'controlnet' | 'facerefine' | 'montage' | 'draft'

export function videoSourceBadge(file: Pick<VideoGalleryFile, 'filename'>): VideoSourceBadge | null {
  // (правка 306) "Edited" — самый приоритетный: обрезанный файл всегда обрезанный,
  // независимо от того, что в base name (combined, fps, refine и т.д.)
  if (/_trim_\d/.test(file.filename)) return 'edited'
  if (/_DLSS5_\d{8}-\d{6}-\d{6}/.test(file.filename)) return 'dlss5'
  if (/_RTXVIDEO(?:_PREVIEW)?_\d{8}-\d{6}-[0-9a-f]{8}/.test(file.filename)) return 'upscale'
  if (/Minimax_Studio_extclip_\d+/i.test(file.filename) || /Minimax_Studio_combined/i.test(file.filename)) return 'extended'
  if (/Minimax_Studio_tileupscale/i.test(file.filename)) return 'tileupscale'
  // (правка 867) «Montage» — вывод вкладки «Монтаж»:
  // Minimax_Studio_montage_<i>.mp4 (src/app/api/montage/render/route.ts).
  if (/Minimax_Studio_montage_\d/i.test(file.filename)) return 'montage'
  // (правка 497) «ControlNet» — вывод вкладки «ControlNet» (Fun ControlNet).
  if (/Minimax_Studio_controlnet/i.test(file.filename)) return 'controlnet'
  // (правка 722) «Face Refine» — вывод вкладки «Face Refine».
  if (/Minimax_Studio_facerefine/i.test(file.filename)) return 'facerefine'
  if (/Minimax_Studio_refine/i.test(file.filename)) return 'refined'
  // (правка 312) «FPS» — вывод вкладки «FPS»: Minimax_Studio_fps_<stamp>.mp4.
  if (/Minimax_Studio_fps/i.test(file.filename)) return 'fps'
  return null
}

/**
 * (правка 722) ЕДИНЫЙ бейдж на карточку.
 *
 * Раньше бейдж «Draft» рисовался ОТДЕЛЬНО от бейджа источника, оба в одной
 * точке (top-left). Для обрезанного драфта (`X_trim_0-2.mp4`) сайдкар
 * наследует `pipeline: 'draft'` от исходника, поэтому на превью висели
 * ДВА бейджа: жёлтый «Edited» и красный «Draft» — второй перекрывал первый,
 * и пользователь видел «Draft» вместо «Edited».
 *
 * Теперь метка одна, с приоритетом источника: обрезка > DLSS > Upscale >
 * Extend > Tile > ControlNet > Refine > FPS > Draft. «Draft» показывается
 * ТОЛЬКО когда никакой другой источник не распознан (обычная генерация в
 * режиме «Драфт»). Тот же принцип, что у правки 508 для ControlNet.
 */
export function videoGalleryBadge(
  file: Pick<VideoGalleryFile, 'filename' | 'pipeline'>,
): VideoSourceBadge | null {
  const src = videoSourceBadge(file)
  if (src) return src
  if (file.pipeline === 'draft') return 'draft'
  return null
}

function thumbUrl(file: VideoGalleryFile): string {
  // The file URL from /api/comfy/files already carries `&_t=<mtime>` for
  // cache-busting — just add the thumbnail width.
  const sep = file.url.includes('?') ? '&' : '?'
  return `${file.url}${sep}width=${THUMB_WIDTH}`
}

/**
 * Poster URL — server-side extracted JPEG frame (ffmpeg, disk-cached).
 * Used as the <video poster> so the grid paints instantly without
 * downloading full videos.
 */
function posterUrl(file: VideoGalleryFile): string {
  return thumbUrl(file)
}

// (правка 989) Живая карточка генерации: появляется сразу после запуска,
// сначала со спиннером, затем показывает кадр preview и исчезает, когда
// готовый файл появляется в галерее.
// (правка 1181) Экспортируется: такая же карточка нужна сетке «Изображений».
/**
 * (правка 1189) `aspectRatio` — ширина/высота. В сетке картинок карточка обязана
 * быть той же формы, что будущий PNG: превью от KJ приходит с кадром канвы, т.е.
 * с той же пропорцией, поэтому квадрат или 16:9 её обрезал бы. Без значения —
 * прежнее поведение (16:9, как у видеогалереи).
 */
export function LiveGenerationCard({ aspectRatio }: { aspectRatio?: number } = {}) {
  const { t: tt } = useTranslation() // (правка 955)

  // (правка 996) Берём активную задачу из ОБЩЕЙ очереди, а не из видео-стора:
  // Refine/Tile/FPS/Face/Upscale пишут прогресс в свои job-сторы, поэтому
  // карточка раньше появлялась только на «Генерации».
  const items = useGenQueue((s) => s.items)
  const current =
    items.find((i) => i.status === 'running') ??
    items.find((i) => i.status === 'submitting') ??
    items.find((i) => i.status === 'queued')
  const active = !!current
  const promptId = current?.promptId ?? null
  const [preview, setPreview] = useState<{ url: string; mime: string; step: number; total: number } | null>(null)

  useEffect(() => {
    setPreview(null)
    if (!active || !promptId) return
    let cancelled = false
    const poll = async () => {
      try {
        const res = await fetch(`/api/comfy/preview?prompt_id=${encodeURIComponent(promptId)}&_t=${Date.now()}`)
        if (!res.ok) return
        const data = await res.json() as {
          preview?: { image?: string; mime?: string; step?: number; total?: number }
        }
        const img = data.preview?.image
        if (!cancelled && img) {
          setPreview({
            url: img,
            mime: typeof data.preview?.mime === 'string' ? data.preview.mime : 'image/webp',
            step: typeof data.preview?.step === 'number' ? data.preview.step : 0,
            total: typeof data.preview?.total === 'number' ? data.preview.total : 0,
          })
        }
      } catch { /* preview ещё не готов */ }
    }
    void poll()
    const timer = setInterval(() => void poll(), 1200)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [active, promptId])

  if (!current) return null
  const pct = current.progressMax > 0 ? Math.min(100, Math.round((current.progressValue / current.progressMax) * 100)) : 0
  const isVideo = preview?.mime.startsWith('video/')
  // (правка 1202) Форма карточки — из самой задачи: `previewAspect` пишется в
  // очередь вместе с ней, в момент нажатия «Генерировать», поэтому карточка
  // держит пропорцию СВОЕГО прогона, а не текущий выбор в панели параметров.
  // Иначе смена соотношения сторон посреди генерации перекашивала карточку
  // «Изображений». Вызов без пропорции (видеогалерея) — прежнее поведение, 16:9.
  const shownAspect = aspectRatio === undefined ? undefined : (current.previewAspect ?? aspectRatio)

  return (
    <motion.div
      layout
      initial={{ opacity: 0, scale: 0.96 }}
      animate={{ opacity: 1, scale: 1 }}
      className="group relative aspect-video overflow-hidden rounded-lg border border-mode/40 bg-[var(--surface-2)]"
      // (правка 1189) в сетке картинок карточка превью обязана быть той же
      // формы, что будущий PNG: inline-пропорция перекрывает класс aspect-video.
      // (правка 1202) пропорция берётся из задачи, а не из панели параметров.
      style={
        shownAspect && Number.isFinite(shownAspect) && shownAspect > 0
          ? { aspectRatio: shownAspect }
          : undefined
      }
    >
      {preview ? (
        <RefPreviewThumb
          kind={isVideo ? 'video' : 'image'}
          name="Превью генерации"
          url={preview.url}
          videoIcon={false}
          className="absolute inset-0 block h-full w-full"
          title={tt("Открыть превью генерации в плеере")}
        >
          {isVideo ? (
            <video src={preview.url} autoPlay loop muted playsInline className="h-full w-full object-cover" />
          ) : (
            <img src={preview.url} alt={tt("Превью генерации")} className="h-full w-full object-cover" draggable={false} />
          )}
        </RefPreviewThumb>
      ) : (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-[var(--surface-2)]">
          <Loader2Icon className="h-7 w-7 animate-spin text-mode" />
          <span className="text-[11px] text-muted-foreground">
            {current.status === 'submitting' ? tt("Отправка…") : current.status === 'queued' ? tt("В очереди") : tt("Генерация…")}
          </span>
        </div>
      )}

      <div className="pointer-events-none absolute left-1.5 top-1.5 inline-flex items-center gap-1 rounded-md border border-mode/40 bg-black/60 px-1.5 py-0.5 text-[10px] font-semibold text-mode backdrop-blur-sm">
        <Loader2Icon className="h-2.5 w-2.5 animate-spin" />
        {' '}{tt("Генерация")}
      </div>

      <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-between gap-1 p-1.5">
        <span className="text-[10px] font-mono text-white/70">
          {preview && preview.total > 0 ? tt("шаг {{p1}}/{{p2}}", { p1: preview.step, p2: preview.total }) : '…'}
        </span>
        <span className="text-[10px] font-mono tabular-nums text-mode/80">{pct}%</span>
      </div>
      {preview && <div className="absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-black/60 to-transparent pointer-events-none" />}
    </motion.div>
  )
}

export const VideoGalleryGrid = memo(function VideoGalleryGrid({
  files,
  loading = false,
  onRefresh,
  onDeleteFile,
  emptyHint = 'Пока нет видео',
  onToggleLike,
  onlyLiked = false,
  onToggleOnlyLiked,
  likedCount,
  folder,
  // (правка 1258) чипы типа + счётчики (их даёт только вкладка «Галерея»)
  kindFilter = 'all',
  onKindFilterChange,
  videoCount,
  imageCount,
  // (правка 1295) карточка-источник Refine — кольцо цвета режима
  sourceKey = null,
}: VideoGalleryGridProps) {
  const { t: tt } = useTranslation() // (правка 955)
  const generationActive = useGenQueue((s) =>
    s.items.some((i) => i.status === 'submitting' || i.status === 'queued' || i.status === 'running'),
  )

  // (правка 981) Три размера превью — общая настройка для всех вкладок.
  // Минимум 270px: в карточку гарантированно влезают номер, длительность и
  // бейджи; меньше делать нельзя, иначе текст на превью не читается.
  // (правка 1193) числа, классы и ключ хранилища переехали в
  // src/lib/preview-size.ts — теперь тот же переключатель и у галереи картинок.
  const [previewSize, setPreviewSize] = useState<PreviewSize>('medium')
  useEffect(() => {
    setPreviewSize(readPreviewSize())
  }, [])
  const changePreviewSize = (size: PreviewSize) => {
    setPreviewSize(size)
    savePreviewSize(size)
  }
  const gridCols = previewColumnClass(previewSize)

  // (правка 1001) Фильтр по выбранной папке — одинаковый на всех вкладках:
  // «Общая папка» показывает ВСЕ видео (включая папки), конкретная папка —
  // только её и её подпапки. (правка 1266) правило вынесено в общий модуль:
  // тот же закон должен действовать и в гриде картинок «Изображений».
  const shownFiles = useMemo(() => filterBySelectedFolder(files, folder), [files, folder])

  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null)
  const [metaIndex, setMetaIndex] = useState<number | null>(null)
  /** Удаление, ожидающее подтверждения (диалог «Удалить видео?»).
   *  (правка 1258) `image` — картинка это или ролик: заголовок диалога разный. */
  const [pendingDelete, setPendingDelete] = useState<{ filename: string; subfolder: string; image?: boolean } | null>(null)
  // (правка 272) Индекс карточки, у которой открыто меню действий (MoreVertical)
  const [actionsOpenIndex, setActionsOpenIndex] = useState<number | null>(null)
  // (правка 305) Мини-видеоредактор: файл для обрезки
  const [trimFile, setTrimFile] = useState<VideoGalleryFile | null>(null)
  const [trimOpen, setTrimOpen] = useState(false)
  // (правка 729) Сравнение двух видео: ключи выбранных карточек (Ctrl+клик)
  // и пара файлов, открытая в полноэкранном диалоге.
  const [selectedKeys, setSelectedKeys] = useState<string[]>([])
  const [compare, setCompare] = useState<{ a: VideoGalleryFile; b: VideoGalleryFile } | null>(null)

  /** Ctrl+клик (⌘ на Mac): выбрать/снять. Больше двух не держим — третий
   *  вытесняет самый первый (FIFO), чтобы не блокировать выбор на полпути. */
  const toggleSelect = useCallback((file: VideoGalleryFile) => {
    const key = `${file.subfolder}/${file.filename}`
    setSelectedKeys((prev) => {
      if (prev.includes(key)) return prev.filter((k) => k !== key)
      if (prev.length >= 2) return [prev[1], key]
      return [...prev, key]
    })
  }, [])

  /** Выбранные файлы могли исчезнуть (удаление/обновление списка) — чистим. */
  useEffect(() => {
    setSelectedKeys((prev) => {
      const next = prev.filter((k) => shownFiles.some((f) => `${f.subfolder}/${f.filename}` === k))
      return next.length === prev.length ? prev : next
    })
  }, [shownFiles])

  const openCompare = useCallback(() => {
    if (selectedKeys.length !== 2) return
    const a = shownFiles.find((f) => `${f.subfolder}/${f.filename}` === selectedKeys[0])
    const b = shownFiles.find((f) => `${f.subfolder}/${f.filename}` === selectedKeys[1])
    if (!a || !b) return
    setCompare({ a, b })
  }, [selectedKeys, shownFiles])

  /* (правка 730) Esc — снять выделение, Enter (при двух выбранных) — сравнение.
     Пока открыт какой-нибудь диалог, клавиши не трогаем: ими управляет диалог. */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (compare || pendingDelete || trimOpen) return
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
  }, [compare, pendingDelete, trimOpen, selectedKeys, openCompare])
  // (правка 272) Клик вне меню → закрыть (глобальный listener на document)
  useEffect(() => {
    if (actionsOpenIndex === null) return
    const onDocClick = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null
      if (t && (t.closest('[data-video-actions-menu]'))) return
      setActionsOpenIndex(null)
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [actionsOpenIndex])
  const videoRefs = useRef<(HTMLVideoElement | null)[]>([])
  // (правка 692) Ref к кнопке «⋮» каждой карточки — для позиционирования portaled-меню.
  const actionBtnRefs = useRef<(HTMLButtonElement | null)[]>([])
  // (правка 353) При смене списка обрезаем/сбрасываем ref-массив: stale-
  // элементы удалённых карточек продолжали жить в videoRefs и на hover
  // по старому индексу мог проигрываться чужой <video>.
  useEffect(() => {
    videoRefs.current.length = shownFiles.length
  }, [shownFiles])
  const durations = useGenDurations((s) => s.entries)

  // Build a filename → entry map. Entries without a filename (very old
  // sessions) are NOT matched — an index-based guess ("N-th newest entry ↔
  // N-th newest file") happily showed another video's generation time.
  const durationMap = useMemo(() => {
    const byName = new Map<string, (typeof durations)[0]>()
    const sorted = [...durations].sort((a, b) => b.ts - a.ts)
    for (const entry of sorted) {
      if (entry.filename) {
        byName.set(entry.filename, entry)
      }
    }
    return byName
  }, [durations])

  /* ── «Отправить на апскейл»: кладём цель в store и переключаем вкладку.
   *    UpscaleView заберёт её и импортирует видео через сервер
   *    (/api/upscale/import) — браузер в цикле не участвует. ── */
  const sendToUpscale = useCallback((file: VideoGalleryFile) => {
    useUpscaleTarget.getState().setTarget({ filename: file.filename, subfolder: file.subfolder })
    window.dispatchEvent(new CustomEvent('h3:goto-upscale'))
  }, [])

  /* ── «В Refine»: генеративный v2v-апскейл — тот же паттерн. ── */
  const sendToRefine = useCallback((file: VideoGalleryFile) => {
    useRefineTarget.getState().setTarget({ filename: file.filename, subfolder: file.subfolder })
    window.dispatchEvent(new CustomEvent('h3:goto-refine'))
  }, [])

  /* ── «Tile Upscale»: tiled latent upscale — кладём цель в store + переключаем вкладку. ── */
  const sendToTileUpscale = useCallback((file: VideoGalleryFile) => {
    useTileUpscaleTarget.getState().setTarget({ filename: file.filename, subfolder: file.subfolder })
    window.dispatchEvent(new CustomEvent('h3:goto-tile-upscale'))
  }, [])

  /* ── «Face Refine»: перерисовка мелких лиц — кладём цель в store + переключаем вкладку. ── */
  const sendToFaceRefine = useCallback((file: VideoGalleryFile) => {
    useFaceRefineTarget.getState().setTarget({ filename: file.filename, subfolder: file.subfolder })
    window.dispatchEvent(new CustomEvent('h3:goto-face-refine'))
  }, [])

  /* ── (правка 497) «ControlNet»: видео как контрольный ролик (движение) — тот же паттерн. ── */
  const sendToControlNet = useCallback((file: VideoGalleryFile) => {
    useControlNetTarget.getState().setTarget({ filename: file.filename, subfolder: file.subfolder })
    window.dispatchEvent(new CustomEvent('h3:goto-controlnet'))
  }, [])

  /* ── «FPS»: frame interpolation (RIFE/FILM VFI) — кладём цель в store + переключаем вкладку. ── */
  const sendToFps = useCallback((file: VideoGalleryFile) => {
    useFpsTarget.getState().setTarget({ filename: file.filename, subfolder: file.subfolder })
    window.dispatchEvent(new CustomEvent('h3:goto-fps'))
  }, [])

  /* ── (правка 369) «Продлить»: источник для вкладки «Продление» — тот же паттерн. ── */
  const sendToExtend = useCallback((file: VideoGalleryFile) => {
    useExtendTarget.getState().setTarget({ filename: file.filename, subfolder: file.subfolder })
    window.dispatchEvent(new CustomEvent('h3:goto-extend'))
  }, [])

  /* ── (правка 855) «В Монтаж»: добавить видео следующим клипом на таймлайн. ── */
  const sendToMontage = useCallback((file: VideoGalleryFile) => {
    useMontageTarget.getState().setTarget({ filename: file.filename, subfolder: file.subfolder })
    window.dispatchEvent(new CustomEvent('h3:goto-montage'))
  }, [])

  /* ── Delete handler (оптимистичное обновление в useVideoGallery) ── */
  const handleDelete = useCallback(
    async (filename: string, subfolder: string) => {
      if (!onDeleteFile) return
      await onDeleteFile(filename, subfolder)
    },
    [onDeleteFile],
  )

  /** Подтвердить отложенное удаление (кнопка «Удалить» или Enter). */
  const confirmPendingDelete = useCallback(async () => {
    if (!pendingDelete) return
    const { filename, subfolder } = pendingDelete
    setPendingDelete(null)
    await handleDelete(filename, subfolder)
  }, [pendingDelete, handleDelete])

  /* ── Empty state ── */
  if (!loading && shownFiles.length === 0 && !generationActive) {
    return (
      <div className="flex flex-col items-center justify-center h-full text-center py-12">
        <VideoIcon className="w-10 h-10 text-muted-foreground/30 mb-3" />
        <p className="text-sm text-muted-foreground">{tt(emptyHint)}</p>
      </div>
    )
  }

  /* ── Loading skeletons ── */
  if (loading) {
    return (
      <div className={cn('grid gap-3 pt-4', gridCols)}>
        {Array.from({ length: 8 }).map((_, i) => (
          <div
            key={i}
            className="aspect-video rounded-lg bg-[var(--surface-2)] animate-pulse"
          />
        ))}
      </div>
    )
  }

  return (
    <>
      {/* Toolbar — закреплена сверху при прокрутке сетки.
          (правка 1418) Верхний отступ — внутри самой панели, а не у
          прокручиваемого контейнера: sticky top-0 учитывает padding
          контейнера и оставлял над панелью щель с превью. */}
      <div className="sticky top-0 z-20 flex items-center justify-between gap-2 mb-3 bg-[var(--background)] pt-4 pb-2">
        <div className="flex items-center gap-2 min-w-0">
          <Badge variant="secondary" className="text-xs shrink-0">
            {shownFiles.length} {' '}
            {(kindFilter === 'image'
              ? tt("картинок")
              : kindFilter === 'video'
                ? tt("видео")
                : tt("работ"))}
          </Badge>
          {/* (правка 1258) Тип показываемого: в одной папке лежат и ролики, и
              PNG режима «Изображения». Чипы есть только там, где родитель их
              обслуживает (вкладка «Галерея»). */}
          {onKindFilterChange && (
            <div className="flex items-center gap-1 shrink-0">
              {([
                ['all', tt("Все"), (videoCount ?? 0) + (imageCount ?? 0)],
                ['video', tt("Видео"), videoCount ?? 0],
                ['image', tt("Картинки"), imageCount ?? 0],
              ] as const).map(([kind, label, n]) => (
                <button
                  key={kind}
                  type="button"
                  onClick={() => onKindFilterChange(kind)}
                  className={cn(
                    'h-7 px-2.5 rounded-[var(--r-ctl)] text-xs border transition-colors inline-flex items-center gap-1.5',
                    kindFilter === kind
                      ? 'bg-[color-mix(in_srgb,var(--color-mode)_15%,transparent)] text-mode border-[color-mix(in_srgb,var(--color-mode)_45%,transparent)] font-semibold'
                      : 'text-muted-foreground border-transparent hover:bg-[var(--surface-3)]',
                  )}
                  title={kind === 'image'
                    ? tt("Только картинки режима «Изображения»")
                    : kind === 'video'
                      ? tt("Только ролики")
                      : tt("Показывать и видео, и картинки")}
                >
                  {kind === 'video' && <FilmIcon className="w-3.5 h-3.5" />}
                  {kind === 'image' && <ImageIcon className="w-3.5 h-3.5" />}
                  {label}
                  <span className="text-[10px] text-muted-foreground/70">{n}</span>
                </button>
              ))}
            </div>
          )}
          {/* (правка 729) Подсказка о сравнении: Ctrl+клик по двум карточкам */}
          {selectedKeys.length === 0 ? (
            <span className="hidden sm:inline text-[10px] text-muted-foreground/70 truncate">
              {tt("Ctrl+клик по двум видео — сравнить")}
            </span>
          ) : (
            <span className="text-[10px] text-muted-foreground truncate">
              {selectedKeys.length === 1
                ? tt("Выбрано 1 из 2 — выберите ещё одно")
                : tt("Можно сравнить")}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {/* (правка 729) Кнопка «Сравнить» появляется, когда выбраны ровно два видео */}
          {selectedKeys.length === 2 && (
            <Button
              size="sm"
              onClick={openCompare}
              className="h-7 gap-1.5 px-2.5 text-xs font-semibold shadow-none"
              title={tt("Открыть сравнение до/после (Enter)")}
            >
              <ArrowLeftRightIcon className="w-3.5 h-3.5" />
              {' '}{tt("Сравнить")}
            </Button>
          )}
          {selectedKeys.length > 0 && (
            <button
              onClick={() => setSelectedKeys([])}
              className="p-1.5 rounded-[var(--r-ctl)] hover:bg-[var(--surface-3)] text-muted-foreground transition-colors"
              title={tt("Сбросить выбор (Esc)")}
            >
              <XIcon className="w-3.5 h-3.5" />
            </button>
          )}
          {/* (правка 793) Фильтр «Только избранные» — включает себя только
              когда родственный view передаёт onToggleOnlyLiked (галерея). */}
          {onToggleOnlyLiked && (
            <button
              onClick={onToggleOnlyLiked}
              className={cn(
                'h-7 gap-1.5 px-2.5 rounded-[var(--r-ctl)] text-xs border transition-colors inline-flex items-center',
                onlyLiked
                  ? 'bg-[color-mix(in_srgb,var(--warning)_15%,transparent)] text-[var(--warning)] border-[color-mix(in_srgb,var(--warning)_45%,transparent)] font-semibold'
                  : 'text-muted-foreground border-transparent hover:bg-[var(--surface-3)]',
              )}
              title={tt("Показывать только видео, отмеченные звёздочкой")}
            >
              <StarIcon className={cn('w-3.5 h-3.5', onlyLiked && 'fill-[var(--warning)] text-[var(--warning)]')} />
              {' '}{tt("Только избранные")}{typeof likedCount === 'number' ? ` (${likedCount})` : ''}
            </button>
          )}
          {/* (правки 981, 1197, 1213) Размер превью и «Обновить» — общие
              компоненты с галереей «Изображения» (preview-size-segment.tsx):
              активная ступень берёт акцент темы через `.ui-icon-seg`. */}
          <PreviewSizeSegment value={previewSize} onChange={changePreviewSize} />
          {onRefresh && <GalleryRefreshButton onClick={() => onRefresh()} />}
        </div>
      </div>

      {/* Grid */}
      <div className={cn('grid gap-3', gridCols)}>
        <LiveGenerationCard />
        <AnimatePresence mode="popLayout">
          {shownFiles.map((file, index) => (
            <motion.div
              key={`${file.subfolder}/${file.filename}`}
              initial={{ opacity: 0, scale: 0.9 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.9 }}
              className={cn(
                'group relative aspect-video overflow-hidden rounded-xl border border-border bg-[var(--surface-2)] cursor-pointer transition-shadow',
                // (правка 729) Подсветка выбранных для сравнения.
                // (правка 1197) без цветного свечения: `shadow-[0_0_14px_…]`
                // на тёмном фоне читался как неон, а цвет кольца теперь из темы.
                selectedKeys.includes(`${file.subfolder}/${file.filename}`) &&
                  'ring-2 ring-[var(--ring)] border-[var(--ring)]',
                // (правка 1295) карточка-источник текущей вкладки (Refine) —
                // кольцо цвета режима, тот же приём, что у источника в Refine
                // картинок (правка 1279).
                !!sourceKey && `${file.subfolder}/${file.filename}` === sourceKey &&
                  'ring-2 ring-mode/75',
              )}
              onClick={(e) => {
                // (правка 729) Ctrl/⌘+клик — выбор для сравнения, обычный клик — лайтбокс.
                // (правка 1258) Сравнение — видеошный инструмент (два плеера
                // рядом), поэтому у картинки Ctrl+клик открывает просмотр.
                if ((e.ctrlKey || e.metaKey) && !isImageGalleryFile(file)) {
                  e.preventDefault()
                  toggleSelect(file)
                  return
                }
                setLightboxIndex(index)
              }}
              // (правка 388) draggable потерялся при рефакторинге меню (272/379):
              // без атрибута браузер вообще не стартует HTML5-DnD, и ломался
              // drag&drop карточек ВО ВСЕ цели (Upscale/Refine/FPS/Tile/Продление/
              // папки галереи). Обработчик ниже лишь заполняет dataTransfer.
              draggable
              onDragStartCapture={(e) => {
                // Drag&drop в поле загрузки Upscale: отдаём имя файла из
                // общей папки output (а не локальный File) — upscale-view
                // импортирует его на сервере (/api/upscale/import).
                // (правка 93) 'copyMove': цель в галерее папок объявляет
                // dropEffect 'move' — при effectAllowed 'copy' браузер
                // считает их несовместимыми и событие drop НЕ наступает.
                e.dataTransfer.setData(
                  H3_VIDEO_DND_MIME,
                  JSON.stringify({ filename: file.filename, subfolder: file.subfolder }),
                )
                e.dataTransfer.setData('text/plain', file.filename)
                e.dataTransfer.effectAllowed = 'copyMove'
              }}
              onPointerEnter={() => { videoRefs.current[index]?.play().catch(() => {}) }}
              onPointerLeave={() => { const v = videoRefs.current[index]; if (v) { v.pause(); v.currentTime = 0; } }}
            >
              {/* Video thumbnail — poster JPEG (server-cached) + lazy video.
                  preload="none" keeps the grid light: full video streams
                  only on hover (pointer events below) or in the lightbox.
                  (правка 1258) У картинки свой путь: PNG показывается напрямую
                  (он и есть кадр), постер ffmpeg не нужен, и «проигрывание»
                  на ховере отсутствует. */}
              {isImageGalleryFile(file) ? (
                <img
                  /* (правка 1258) превью картинки отдаёт сервер той же
                      миниатюрой (sharp + дисковый кэш), что и постеры видео:
                      гонять в сетку полномерный PNG нельзя — пачка картинок
                      2K съела бы трафик и память. */
                  src={`${file.url}${file.url.includes('?') ? '&' : '?'}width=${THUMB_WIDTH}`}
                  alt={file.filename}
                  loading="lazy"
                  draggable={false}
                  /* (правка 1258) object-contain, а не cover: сетка держит ряд
                     16:9, но обрезать портретную картинку «до головы» хуже, чем
                     поля по краям — здесь кадр виден целиком. */
                  className="w-full h-full object-contain pointer-events-none rounded-xl"
                />
              ) : (
              <video
                ref={(el) => { videoRefs.current[index] = el }}
                src={file.url}
                poster={posterUrl(file)}
                muted
                loop
                preload="none"
                playsInline
                className="w-full h-full object-cover pointer-events-none rounded-xl"
                onLoadedMetadata={(e) => { e.currentTarget.currentTime = 0; }}
              />
              )}

              {/* (правка 729) Метка выбранного для сравнения: A — «до», B — «после».
                  Порядок выбора задаёт сторону (первый = A), поэтому метка
                  подписана буквой, а не просто галочкой. */}
              {selectedKeys.includes(`${file.subfolder}/${file.filename}`) && (() => {
                const selIndex = selectedKeys.indexOf(`${file.subfolder}/${file.filename}`)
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

              {/* (правка 272) Одна кнопка в правом верхнем углу → меню действий.
                  Hover-оверлей больше не перекрывает всё превью: превью видно
                  полностью, а действия открываются по клику на «⋮».
                  (правка 379) Открытое меню НЕ гасим вместе с hover-обёрткой:
                  раньше уход курсора с карточки делал opacity-0 и самому меню. */}
              <div
                data-video-actions-menu
                className={`absolute top-1.5 right-1.5 flex items-center gap-1 transition-opacity z-10 ${
                  actionsOpenIndex === index || file.liked
                    ? 'opacity-100'
                    : 'opacity-0 group-hover:opacity-100'
                }`}
              >
                {/* (правка 793) Звёздочка «избранное» — рядом с кнопкой «⋮».
                    Отмеченное видео показывает её постоянно (обёртка выше
                    снята с hover), неотмеченное — только на ховере. */}
                {onToggleLike && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      void onToggleLike(file)
                    }}
                    className="p-1.5 rounded-lg bg-black/60 backdrop-blur-sm hover:bg-black/80 text-white/70 hover:text-warning transition-colors"
                    title={file.liked ? tt("Убрать из избранного") : tt("В избранное")}
                  >
                    <StarIcon className={cn('w-4 h-4', file.liked ? 'fill-[var(--warning)] text-warning' : '')} />
                  </button>
                )}
                <button
                  ref={(el) => { if (el) actionBtnRefs.current[index] = el }}
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    setActionsOpenIndex((prev) => (prev === index ? null : index))
                  }}
                  className="p-1.5 rounded-lg bg-black/60 backdrop-blur-sm hover:bg-black/80 text-white transition-colors"
                  title={tt("Действия")}
                >
                  <MoreVerticalIcon className="w-4 h-4" />
                </button>
                {(actionsOpenIndex === index && actionBtnRefs.current[index]) && (() => {
                  /* (правка 692, доп. правка 700) Меню действий через createPortal в
                     document.body. Portal + fixed + z-[300] — поверх UI по z-индексу.

                     (правка 700) РЕАЛЬНАЯ причина перекрытия: position:fixed-потомок
                     ОБРЕЗАЕТСЯ stacking-context предка — а AnimatePresence mode="popLayout"
                     ставит transform на обёртку грида (создаёт stacking context). Поэтому
                     левая панель (сосед по DOM) рисовалась ПОВЕРХ меню при любом z-index.
                     Решение независимо от z: открываем меню НАЛЕВО (якорь — правый край
                     кнопки). Кнопка «⋮» сидит в правом верхнем углу карточки, так что
                     меню целиком остаётся в правой зоне галереи и физически НЕ МОЖЕТ
                     залезть под левую панель при любом размере окна. top/left клампим
                     к вьюпорту, чтобы не вылезло за нижний/левый край. */
                  const _btn = actionBtnRefs.current[index]!
                  const _rect = _btn.getBoundingClientRect()
                  const _gap = 4
                  const _spaceBelow = window.innerHeight - _rect.bottom - _gap * 2
                  const _spaceAbove = _rect.top - _gap * 2
                  const _openUp = _spaceBelow < 220 && _spaceAbove > _spaceBelow
                  return createPortal(
                  <div
                    data-video-actions-menu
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
                    {/* (правка 371 сделала меню сеткой 5×2 из иконок — на практике
                       оно схлопывалось в крошечный штраф (abspos shrink-to-fit
                       зажимался шириной обёртки кнопки «⋮», колонки
                       minmax(0,1fr) схлопываются в ноль) и значки не читались.
                       (правка 380) ОТКАТ к версии с надписями: вертикальный
                       список «иконка + подпись», явная ширина w-56 — не зависит
                       от контекста позиционирования. Тултипы не нужны: подпись
                       видна всегда.
                       (правка 717) Комментарий стоял ГОЛЫМ блок-комментарием —
                       в JSX это не комментарий, а текст: он печатался в меню
                       поверх пунктов. В JSX комментарий оборачивается в
                       фигурные скобки. */}
                    <a
                      href={file.url}
                      download={file.filename}
                      onClick={(e) => { e.stopPropagation(); setActionsOpenIndex(null) }}
                      title={tt("Скачать")}
                      className="flex items-center gap-2.5 px-2.5 py-1.5 rounded-md text-xs text-foreground hover:bg-[var(--surface-3)] transition-colors"
                    >
                      <DownloadIcon className="w-4 h-4 shrink-0 text-muted-foreground" />
                      {' '}{tt("Скачать")}
                    </a>
                    <button
                      onClick={() => { setMetaIndex(index); setActionsOpenIndex(null) }}
                      title={tt("Метаданные")}
                      className="flex items-center gap-2.5 px-2.5 py-1.5 rounded-md text-xs text-foreground hover:bg-[var(--surface-3)] transition-colors text-left"
                    >
                      <InfoIcon className="w-4 h-4 shrink-0 text-muted-foreground" />
                      {' '}{tt("Метаданные")}
                    </button>
                    {/* (правка 1239) «На Доску» — карточка доски ссылается на этот
                        же файл; перейти к ней можно кнопкой «Показать» в тосте */}
                    <button
                      onClick={() => {
                        addMediaToBoard({ filename: file.filename, subfolder: file.subfolder || '', source: 'output', mtime: file.mtime })
                        setActionsOpenIndex(null)
                      }}
                      title={tt("Отправить на Доску — карточка ляжет в центр вида")}
                      className="flex items-center gap-2.5 px-2.5 py-1.5 rounded-md text-xs text-foreground hover:bg-[var(--surface-3)] transition-colors text-left"
                    >
                      <LayersIcon className="w-4 h-4 shrink-0" style={{ color: MODE_COLOR.board }} />
                      {' '}{tt("На Доску")}
                    </button>
                    {/* (правка 1258) «Повторить генерацию» требует сайдкар
                        .meta.json: у файлов без метаданных (загруженные извне
                        картинки и ролики, экспорт монтажки) кнопка глухая —
                        скрыли её здесь так же, как на Доске (правка 1256). */}
                    {file.hasMeta !== false && (<>
                    <button
                      onClick={() => {
                        void restoreFromMeta(`${file.subfolder}/${file.filename}`)
                        setActionsOpenIndex(null)
                      }}
                      title={tt("Повторить генерацию")}
                      className="flex items-center gap-2.5 px-2.5 py-1.5 rounded-md text-xs text-foreground hover:bg-[var(--surface-3)] transition-colors text-left"
                    >
                      <RotateCcwIcon className="w-4 h-4 shrink-0 text-mode" />
                      {' '}{tt("Повторить генерацию")}
                    </button>
                    </>)}
                    {/* (правка 1258) Действия, которые имеют смысл только у
                        роликов (апскейл/рефайн/тайл/лица/ControlNet/FPS/
                        продление/монтаж/обрезка), у картинок скрыты: у PNG нет
                        ни таймлайна, ни видеотракта. */}
                    {!isImageGalleryFile(file) && (<>
                    <button
                      onClick={() => {
                        sendToUpscale(file)
                        setActionsOpenIndex(null)
                      }}
                      title={tt("Отправить на апскейл (DLSS 5)")}
                      className="flex items-center gap-2.5 px-2.5 py-1.5 rounded-md text-xs text-foreground hover:bg-[var(--surface-3)] transition-colors text-left"
                    >
                      <SparklesIcon className="w-4 h-4 shrink-0 text-mode" />
                      {' '}{tt("Апскейл (DLSS 5)")}
                    </button>
                    <button
                      onClick={() => {
                        sendToRefine(file)
                        setActionsOpenIndex(null)
                      }}
                      title={tt("В Refine (v2v-апскейл)")}
                      className="flex items-center gap-2.5 px-2.5 py-1.5 rounded-md text-xs text-foreground hover:bg-[var(--surface-3)] transition-colors text-left"
                    >
                      <Wand2Icon className="w-4 h-4 shrink-0 text-success" />
                      {' '}{tt("Рефайн (v2v)")}
                    </button>
                    <button
                      onClick={() => {
                        sendToTileUpscale(file)
                        setActionsOpenIndex(null)
                      }}
                      title={tt("В Tile Upscale")}
                      className="flex items-center gap-2.5 px-2.5 py-1.5 rounded-md text-xs text-foreground hover:bg-[var(--surface-3)] transition-colors text-left"
                    >
                      <Grid3x3Icon className="w-4 h-4 shrink-0" style={{ color: MODE_COLOR['tile-upscale'] }} />
                      Tile Upscale
                    </button>
                    <button
                      onClick={() => {
                        sendToFaceRefine(file)
                        setActionsOpenIndex(null)
                      }}
                      title={tt("Перерисовать лица (вкладка «Face Refine»)")}
                      className="flex items-center gap-2.5 px-2.5 py-1.5 rounded-md text-xs text-foreground hover:bg-[var(--surface-3)] transition-colors text-left"
                    >
                      <ScanFaceIcon className="w-4 h-4 shrink-0" style={{ color: MODE_COLOR['face-refine'] }} />
                      Face Refine
                    </button>
                    <button
                      onClick={() => {
                        sendToControlNet(file)
                        setActionsOpenIndex(null)
                      }}
                      title={tt("Использовать как контрольное видео (вкладка «ControlNet»)")}
                      className="flex items-center gap-2.5 px-2.5 py-1.5 rounded-md text-xs text-foreground hover:bg-[var(--surface-3)] transition-colors text-left"
                    >
                      <WaypointsIcon className="w-4 h-4 shrink-0 text-warning" />
                      {' '}{tt("ControlNet (движение)")}
                    </button>
                    <button
                      onClick={() => {
                        sendToFps(file)
                        setActionsOpenIndex(null)
                      }}
                      title={tt("Увеличить FPS")}
                      className="flex items-center gap-2.5 px-2.5 py-1.5 rounded-md text-xs text-foreground hover:bg-[var(--surface-3)] transition-colors text-left"
                    >
                      <GaugeIcon className="w-4 h-4 shrink-0 text-mode" />
                      {' '}{tt("Увеличить FPS")}
                    </button>
                    <button
                      onClick={() => {
                        sendToExtend(file)
                        setActionsOpenIndex(null)
                      }}
                      title={tt("Продлить")}
                      className="flex items-center gap-2.5 px-2.5 py-1.5 rounded-md text-xs text-foreground hover:bg-[var(--surface-3)] transition-colors text-left"
                    >
                      <FilmIcon className="w-4 h-4 shrink-0 text-mode" />
                      {' '}{tt("Продлить")}
                    </button>
                    {/* (правка 855) «В Монтаж»: открыть монтаж и добавить следующим клипом */}
                    <button
                      onClick={() => {
                        sendToMontage(file)
                        setActionsOpenIndex(null)
                      }}
                      title={tt("В Монтаж")}
                      className="flex items-center gap-2.5 px-2.5 py-1.5 rounded-md text-xs text-foreground hover:bg-[var(--surface-3)] transition-colors text-left"
                    >
                      <ClapperboardIcon className="w-4 h-4 shrink-0" style={{ color: MODE_COLOR.montage }} />
                      {' '}{tt("В Монтаж")}
                    </button>
                    <button
                      onClick={() => {
                        setTrimFile(file)
                        setTrimOpen(true)
                        setActionsOpenIndex(null)
                      }}
                      title={tt("Обрезать")}
                      className="flex items-center gap-2.5 px-2.5 py-1.5 rounded-md text-xs text-foreground hover:bg-[var(--surface-3)] transition-colors text-left"
                    >
                      <ScissorsIcon className="w-4 h-4 shrink-0 text-warning" />
                      {' '}{tt("Обрезать")}
                    </button>
                    </>)}
                    {onDeleteFile && (
                      <button
                        onClick={() => {
                          setPendingDelete({ filename: file.filename, subfolder: file.subfolder, image: isImageGalleryFile(file) })
                          setActionsOpenIndex(null)
                        }}
                        title={tt("Удалить")}
                        className="flex items-center gap-2.5 px-2.5 py-1.5 rounded-md text-xs text-destructive hover:bg-destructive/10 transition-colors text-left"
                      >
                        <Trash2Icon className="w-4 h-4 shrink-0" />
                        {' '}{tt("Удалить")}
                      </button>
                    )}
                  </div>, document.body)
                  })()}
              </div>

              {/* (правки 78, 233) Пометка источника — результат DLSS 5 / апскейла
                  / продления. Всегда видна, не только при наведении.
                  (правка 722) Метка ОДНА: videoGalleryBadge отдаёт источник
                  с приоритетом, «Draft» — только если другого источника нет. */}
              {/* (правки 78, 233, 722, 508, 1197) Пометка источника: апскейл, продление,
                  монтаж, обрезка. Всегда видна, не только при наведении; одна на карточку
                  (videoGalleryBadge отдаёт приоритет), «Draft» — если источника нет. */}
              {(() => {
                const badge = videoGalleryBadge(file)
                const meta = badge ? GALLERY_BADGES[badge] : undefined
                if (!meta) return null
                const twoPass = badge === 'controlnet' && file.pipeline === 'full'
                return (
                  <Pill
                    color={meta.color}
                    icon={meta.icon}
                    className="absolute top-1.5 left-1.5 ui-pill--on-media"
                    title={twoPass
                      ? tt("Генерация по контрольному видео, два прохода (вкладка «ControlNet»)")
                      : tt(meta.title)}
                    onClick={(e) => e.stopPropagation()}
                  >
                    {twoPass ? 'ControlNet x2' : meta.label}
                  </Pill>
                )
              })()}

              {/* Filename + duration badge.
                  (правка 522) Убран градиент-затемнение снизу — пользователь
                  просил убрать во всех режимах. Текст остаётся на тонком
                  полупрозрачном фоне без градиента. */}
              <div className="absolute bottom-0 left-0 right-0 rounded-b-lg p-1.5">
                <div className="flex items-center justify-between gap-1">
                  <p className="text-[10px] text-white/70 truncate font-mono">
                    {String(shownFiles.length - index).padStart(3, '0')}
                  </p>
                  {(() => {
                    // Время генерации: приоритет — значение из метаданных
                    // (.meta.json → generation_time, то же, что в диалоге
                    // метаданных); фолбэк — клиентская оценка useGenDurations.
                    const metaSec = typeof file.generationTime === 'number' && file.generationTime > 0
                      ? file.generationTime
                      : null
                    const storeEntry = durationMap.get(file.filename)
                    const label = metaSec != null
                      ? formatSeconds(metaSec)
                      : storeEntry
                        ? formatDuration(storeEntry.durationMs)
                        : null
                    if (!label) return null
                    return (
                      <span
                        className="text-[10px] text-mode/80 font-medium shrink-0 rounded-md bg-black/55 px-1.5 py-0.5 backdrop-blur-sm"
                        title={tt("Время генерации (из метаданных)")}
                      >
                        {label}
                      </span>
                    )
                  })()}
                </div>
              </div>
            </motion.div>
          ))}
        </AnimatePresence>
      </div>

      {/* Lightbox: onDelete вызывает удаление напрямую — у лайтбокса есть
          собственное inline-подтверждение, второй диалог здесь не нужен
          (раньше было двойное подтверждение). */}
      {lightboxIndex !== null && (
        <VideoLightbox
          files={shownFiles.map((f) => ({
            url: f.url,
            filename: f.filename,
            subfolder: f.subfolder,
            // (правка 1258) тип нужен плееру: картинка рисуется <img> без
            // плеерных контролов, ролик — как раньше.
            kind: isImageGalleryFile(f) ? ('image' as const) : ('video' as const),
          }))}
          initialIndex={lightboxIndex}
          onClose={() => setLightboxIndex(null)}
          onDelete={onDeleteFile ? (filename, subfolder) => handleDelete(filename, subfolder) : undefined}
          // (правка 1239) «На Доску» прямо из полноэкранного просмотра
          onSendToBoard={(f) => addMediaToBoard({
            filename: f.filename,
            subfolder: f.subfolder || '',
            source: 'output',
            mtime: shownFiles.find((x) => x.filename === f.filename && (x.subfolder || '') === (f.subfolder || ''))?.mtime,
          })}
        />
      )}

      {/* Metadata dialog */}
      {metaIndex !== null && shownFiles[metaIndex] && (
        <MetaDialog
          filePath={`${shownFiles[metaIndex].subfolder}/${shownFiles[metaIndex].filename}`}
          filename={shownFiles[metaIndex].filename}
          onClose={() => setMetaIndex(null)}
        />
      )}

      {/* (правка 305) Мини-видеоредактор — обрезка видео */}
      <VideoTrimDialog
        file={trimFile}
        open={trimOpen}
        onOpenChange={(v) => { setTrimOpen(v); if (!v) setTrimFile(null) }}
        onDone={() => onRefresh?.()}
      />

      {/* (правка 729) Полноэкранное сравнение двух выбранных видео */}
      {compare && (
        <VideoCompareDialog
          a={compare.a}
          b={compare.b}
          onClose={() => setCompare(null)}
        />
      )}

      {/* Delete confirmation — Enter confirms, Esc cancels */}
      <Dialog open={!!pendingDelete} onOpenChange={(v) => !v && setPendingDelete(null)}>
        <DialogContent
          className="max-w-sm"
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              void confirmPendingDelete()
            }
          }}
        >
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Trash2Icon className="w-4 h-4 text-destructive" />
              {' '}{pendingDelete?.image ? tt("Удалить картинку?") : tt("Удалить видео?")}
            </DialogTitle>
            <DialogDescription>
              {tt("Файл «")}{pendingDelete?.filename}{tt("» и его метаданные будут удалены безвозвратно. Это действие нельзя отменить.")}
            </DialogDescription>
          </DialogHeader>
          <div className="flex justify-end gap-2 mt-1">
            <Button variant="outline" size="sm" onClick={() => setPendingDelete(null)}>
              {tt("Отмена")}
            </Button>
            <Button
              variant="destructive"
              size="sm"
              autoFocus
              onClick={() => void confirmPendingDelete()}
            >
              <Trash2Icon className="w-3.5 h-3.5" />
              {' '}{tt("Удалить")}
            </Button>
          </div>
          <p className="text-[10px] text-muted-foreground/50 text-right -mt-1">
            {tt("Enter — удалить · Esc — отмена")}
          </p>
        </DialogContent>
      </Dialog>
    </>
  )
})
