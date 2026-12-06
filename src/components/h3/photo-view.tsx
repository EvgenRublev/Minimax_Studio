'use client'

/**
 * (правка 1181) Вкладка «Изображения».
 *
 * Макет и набор настроек — КАК В «Генерации»: слева панель параметров
 * (режим → качество прохода → разрешение → референсы → ассеты → дополнительные
 * параметры → закреплённый снизу статус с кнопкой запуска), справа карточка
 * промпта и сетка результатов с живой карточкой превью. Никакого отдельного
 * «самопального» набора контролов — те же подписи, те же переключатели.
 *
 * Чем картинка отличается от видео технически: модель H3 не умеет один кадр
 * (латентная сетка `length ≡ 5 (mod 17)`), поэтому граф строится на короткий
 * клип — 22 кадра (правка 1186; раньше было 5, и первый кадр выходил
 * «недогретым»), а результатом становится PNG с ноды `SaveImage` — ПЕРВЫЙ кадр
 * клипа (правка 1186: последний на коротком клипе хуже) в `output/photos/`.
 *
 * Правка картинки — тоже родная Ref2VA-цепочка: PNG результата копируется в
 * `input/` (`/api/comfy/photo-to-ref`) и становится референсом `<Picture 1>`,
 * а панель предзаполняется промптом и ассетами из его сайдкара. Через
 * ключевые кадры (FLF) правка не работает: их модель держит намертво.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { motion } from 'framer-motion'
import {
  ChevronDownIcon,
  DicesIcon,
  DownloadIcon,
  ImageIcon,
  InfoIcon,
  PencilIcon,
  RotateCcwIcon,
  SparklesIcon,
  StarIcon,
  Trash2Icon,
  UploadIcon,
} from 'lucide-react' // (правка 1213) иконки масштаба превью и «Обновить» уехали в preview-size-segment
import { toast } from 'sonner'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { GenerationStatus } from './generation-status'
import { GalleryRefreshButton, PreviewSizeSegment } from './preview-size-segment' // (правка 1213)
import { LiveGenerationCard } from './video-gallery-grid'
import { RefModStrip } from './refmod-strip'
// (правка 1198) карточка референса и теги — общие, как у «Генерации»
import { RefCard } from './ref-card'
import { rewritePromptTags, tagsForRefs } from '@/lib/ref-tags'
import { usePasteImageFiles } from '@/hooks/use-paste-image-files'
import { normalizeMetaMods, useRefModSelection } from '@/lib/refmod-selection-store' // (правка 1181)
import { RefViewerDialog, type RefViewerData } from './ref-viewer-dialog'
import { MentionTextarea, type MentionItem } from './mention-textarea'
import { SettingSlider } from './setting-slider'
import { PromptClearButton, PromptEditButton, PromptEditorDialog, PromptFieldTools, PromptFixButton, PromptFixDialog } from './prompt-editor-dialog'
import { PromptQuality } from './prompt-quality'
import { VoiceInputButton } from './voice-input-button' // (правка 1181) диктовка в промпт — как у «Генерации»/ControlNet
import { AssistantPanel } from './assistant/assistant-panel' // (правка 1181) чат вкладки «Изображения»
import { requestImprovePrompt } from '@/hooks/use-improve-prompt' // (правка 1181) «Исправить промпт» → photo-чат
import { buildPresets, parseResolution, previewAspectFromResolution, resolveResolution } from './video-shared'
import { useModelOptions } from '@/hooks/use-model-options'
import { useVideoGen } from '@/hooks/use-video-gen'
import { PHOTO_MAX_REFS, usePhotoGallery, usePhotoStore, photoPath, type PhotoFile, type PhotoRef } from '@/lib/photo-store'
// (правка 1206) «Метаданные» и «Повторить» для картинки — тот же диалог и та же
// точка восстановления, что у видео: restoreFromMeta сам узнаёт photo-сайдкар
import { MetaDialog } from './meta-dialog'
import { restoreFromMeta } from '@/lib/restore-from-meta'
// (правка 1198) кроп референсов теперь делает общий <RefCard> → src/lib/crop
// здесь нужен только адрес превью из input/
import { comfyInputUrl } from '@/lib/crop'
import { uploadInputFile } from '@/lib/upload'
import { useGenStore } from '@/lib/gen-store'
import { useGalleryRefresh } from '@/lib/gallery-refresh-store'
import { usePromptHistory } from '@/lib/prompt-history-store'
import { FREE_MAX_MP_BASE, isTierAvailable, tierMinVramGb } from '@/lib/comfy/resolution-tiers'
import { MIN_FIRST_PASS_STEPS, PHOTO_FRAMES, FREE_WARN_MP } from '@/lib/comfy/minimax-h3-template' // (правка 1202) форма живой карточки уехала в previewAspectFromResolution
import { cn } from '@/lib/utils'
// (правка 1197) единый цветовой код вкладок + примитивы каркаса
import { MODE_COLOR } from '@/lib/mode-colors'
import { colorVar } from '@/components/h3/kit/mode'
import { Pill, ViewHeader } from '@/components/h3/kit/view'
import { aspectFromSize, distributeIntoColumnsStable, MASONRY_CAPTION_UNITS } from '@/lib/photo-masonry' // (правки 1192, 1220) порядок карточек по дате
// (правка 1193) режимы размера превью — те же три ступени и тот же ключ
// хранилища, что у видеогалереи (правка 981): переключатель один на все вкладки.
import { PREVIEW_MIN_WIDTH_PX, type PreviewSize, readPreviewSize, savePreviewSize } from '@/lib/preview-size'

const IMAGE_ACCEPT = 'image/png,image/jpeg,image/webp,image/bmp'

/** (правка 1198) перенос готовой картинки из этой же галереи в зону референсов. */
export const PHOTO_DND_MIME = 'application/x-h3-photo-ref'

/** PNG/JPEG результата — тот же вывод, что у ноды SaveImage. */
function outputUrl(f: PhotoFile, width?: number): string {
  const base = `/api/comfy/file?filename=${encodeURIComponent(f.filename)}&subfolder=${encodeURIComponent(f.subfolder)}&type=output&_t=${f.mtime}`
  return width ? `${base}&width=${width}` : base
}

function newRefId(): string {
  return `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`
}

/* ─── (правки 1189, 1192, 1193) Плитка картинок ───
 * Карточка повторяет ФОРМУ самой картинки: ширина колонки фиксирована, высота
 * берётся из пропорции файла (PNG/JPEG читаются в /api/comfy/files), поэтому
 * галерея не обрезает всё подряд в квадрат и не делает все карточки 16:9.
 * Колонки считает masonry-раскладка (правка 1192; с правки 1220 — её
 * устойчивый вариант `distributeIntoColumnsStable`) — сортировка по дате
 * читается строками слева направо. Число колонок зависит от режима превью
 * (правка 1193): те же три ступени, что у видеогалереи (правка 981). */
const PHOTO_COLUMN_MAX = 6

/**
 * (правка 1220) Ячейка раскладки: готовая картинка или живая карточка прогона.
 * Живая карточка стоит в списке как самая свежая — так она занимает ровно тот
 * слот, который достанется её PNG, когда прогон закончится.
 */
type PhotoCell = { live: true } | { f: PhotoFile; i: number }

/** Узкий тип для ветки «готовая картинка» (живая карточка — вторая ветка). */
function isPhotoShotCell(c: PhotoCell): c is Extract<PhotoCell, { f: PhotoFile }> {
  return 'f' in c
}

/**
 * (правка 1193) Ширина серверной миниатюры по режиму превью: крупные карточки
 * (колонка от 450 px) на 480-пиксельной миниатюре мылились, мелкие на 600 —
 * лишняя работа sharp и кэш. Значения те же порядки, что у видеогалереи (600).
 */
const PHOTO_THUMB_WIDTH: Record<PreviewSize, number> = { large: 600, medium: 480, small: 320 }

export function PhotoView() {
  const { t: tt } = useTranslation()
  const [mounted, setMounted] = useState(false)
  useEffect(() => { setMounted(true) }, [])

  const prompt = usePhotoStore((s) => s.prompt)
  const mode = usePhotoStore((s) => s.mode)
  const resolution = usePhotoStore((s) => s.resolution)
  const freeResolution = usePhotoStore((s) => s.freeResolution)
  const finalResolution = usePhotoStore((s) => s.finalResolution)
  const firstSteps = usePhotoStore((s) => s.firstSteps)
  const sigmaVariant = usePhotoStore((s) => s.sigmaVariant)
  const lowResMP = usePhotoStore((s) => s.lowResMP)
  const refinerDetail = usePhotoStore((s) => s.refinerDetail)
  const seed = usePhotoStore((s) => s.seed)
  const refs = usePhotoStore((s) => s.refs)
  const store = usePhotoStore

  const photos = usePhotoGallery((s) => s.photos)
  const galleryLoaded = usePhotoGallery((s) => s.loaded)
  const loadingPhotos = usePhotoGallery((s) => s.loading)
  const loadPhotos = usePhotoGallery((s) => s.load)
  const removePhoto = usePhotoGallery((s) => s.remove)
  // (правка 1206) «Избранное» картинки — флаг liked в её сайдкаре, тот же
  // механизм, что в видеогалерее (правка 793)
  const togglePhotoLike = usePhotoGallery((s) => s.toggleLike)
  const refreshVersion = useGalleryRefresh((s) => s.version)

  const { options } = useModelOptions('minimax_h3_ref2va')
  const presets = useMemo(() => buildPresets(options, true), [options])

  const {
    phase, error, progressValue, progressMax, statusMessage, promptId,
    executingTitle, nodeStep, nodeTotal, nodeElapsedMs, generate, interrupt, reset,
  } = useVideoGen()

  const [uploading, setUploading] = useState(false)
  // что открыто в просмотрщике: теперь только картинка из галереи — референсы
  // смотрятся и кроятся внутри своей карточки (правка 1198).
  // photoIndex — позиция в галерее: по ней работают ←/→ и счётчик «3/12».
  const [viewer, setViewer] = useState<{ data: RefViewerData; photoIndex?: number } | null>(null)
  const [promptEditorOpen, setPromptEditorOpen] = useState(false)
  // (правка 1206) картинка из галереи: тот же диалог метаданных, но «Повторить»
  // и «В редактор» обязаны вернуться в свою вкладку, а не в «Генерацию»
  const [metaPhoto, setMetaPhoto] = useState<PhotoFile | null>(null)
  // (правка 1206) фильтр «только избранные» — как в видеогалерее (правка 793)
  const [onlyLiked, setOnlyLiked] = useState(false)
  // (правка 1181) «Исправить промпт» — задание уходит в photo-чат ассистента
  const [fixOpen, setFixOpen] = useState(false)
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!galleryLoaded) void loadPhotos()
  }, [galleryLoaded, loadPhotos])

  // Галерея картинок — своя: сигнал «появился новый файл» общий со всем
  // приложением (бамп useGalleryRefresh на завершении джоба).
  useEffect(() => {
    void loadPhotos()
  }, [refreshVersion, loadPhotos])

  // (правка 1198) подписи в @-меншах — как в «Генерации»: имя файла + чип в
  // цвете типа, а не «Картинка N» без цвета
  const mentions = useMemo<MentionItem[]>(
    () => refs.map((r, i) => ({
      id: r.id,
      label: r.name,
      trigger: `<Picture ${i + 1}>`,
      kind: 'image',
      color: 'bg-kind-image/15 text-kind-image',
      previewUrl: r.previewUrl || comfyInputUrl(r.path, 120),
    })),
    [refs],
  )

  const addFiles = useCallback(async (files: File[]) => {
    const images = files.filter((f) => /^image\//.test(f.type) || /\.(png|jpe?g|webp|bmp)$/i.test(f.name))
    if (!images.length) return
    setUploading(true)
    try {
      for (const file of images) {
        if (usePhotoStore.getState().refs.length >= 9) {
          toast.error(tt('Можно не больше 9 картинок-референсов'))
          break
        }
        const { path } = await uploadInputFile(file)
        usePhotoStore.getState().addRef({
          id: newRefId(),
          name: file.name,
          // originalPath/originalName появляются ТОЛЬКО после кропа: до него
          // isCropped() показал бы бейдж «кроп» на свежем референсе
          path,
        })
        // картинка есть — режим референсов имеет смысл всегда
        if (usePhotoStore.getState().mode !== 'ref') usePhotoStore.getState().setMode('ref')
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : tt('Не удалось загрузить картинку'))
    } finally {
      setUploading(false)
    }
  }, [tt])

  /* (правка 1198) Вставка картинки по Ctrl+V работает на всей вкладке — тот же
     хук, что у «Генерации» (правка 1006): слушает document paste в capture и не
     трогает редактируемые поля, поэтому вставка в чат ассистента не ломается. */
  usePasteImageFiles(useCallback((files: File[]) => void addFiles(files), [addFiles]))

  /** Удаление референса: его тег вырезается из промпта, остальные перенумеровываются.
      Единственный реф своего типа — теги сохраняем (следующий займёт тот же слот),
      как в «Генерации» (правка 256). */
  const removeRefSynced = useCallback((id: string) => {
    const st = usePhotoStore.getState()
    const removed = st.refs.find((r) => r.id === id)
    if (removed?.previewUrl?.startsWith('blob:')) {
      try { URL.revokeObjectURL(removed.previewUrl) } catch { /* уже мёртв */ }
    }
    const sameKindLeft = st.refs.length - 1 // все рефы «Изображений» — картинки
    if (removed && sameKindLeft === 0) {
      st.removeRef(id)
      return
    }
    const oldTags = tagsForRefs(st.refs.map((r) => ({ id: r.id, kind: 'image' as const })))
    const newTags = tagsForRefs(st.refs.filter((r) => r.id !== id).map((r) => ({ id: r.id, kind: 'image' as const })))
    const nextPrompt = rewritePromptTags(st.prompt, oldTags, newTags)
    st.removeRef(id)
    if (nextPrompt !== st.prompt) st.setPrompt(nextPrompt)
  }, [])

  /** Перестановка референсов: за новым порядком списка едут и теги <Picture N>. */
  const moveRefSynced = useCallback((from: number, to: number) => {
    const st = usePhotoStore.getState()
    const oldTags = tagsForRefs(st.refs.map((r) => ({ id: r.id, kind: 'image' as const })))
    st.moveRef(from, to)
    const nextTags = tagsForRefs(usePhotoStore.getState().refs.map((r) => ({ id: r.id, kind: 'image' as const })))
    const nextPrompt = rewritePromptTags(st.prompt, oldTags, nextTags)
    if (nextPrompt !== st.prompt) st.setPrompt(nextPrompt)
  }, [])
  /** (правка 1198) Картинка из галереи, перетащенная в зону референсов: тот
   * же перенос файла в input/, что у «Править», но промпт и ассеты НЕ трогаем —
   * жест означает «добавить референс», а не «продолжить эту картинку». */
  const addPhotoAsRef = useCallback(async (f: PhotoFile) => {
    try {
      const res = await fetch('/api/comfy/photo-to-ref', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: `${f.subfolder ? f.subfolder + '/' : ''}${f.filename}` }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data?.error || `Ошибка ${res.status}`)
      const name = String(data.name || '')
      if (!name) throw new Error(tt('Не удалось добавить картинку в референсы'))
      usePhotoStore.getState().addRef({ id: newRefId(), name, path: name })
      usePhotoStore.getState().setMode('ref')
      toast.success(tt('Картинка добавлена в референсы'))
    } catch (e) {
      toast.error(e instanceof Error ? e.message : tt('Не удалось взять картинку'))
    }
  }, [tt])
  /**
   * «Править» из сетки: PNG результата → input/ ComfyUI → обычный референс,
   * а промпт и ассеты берём из сайдкара картинки, чтобы правка продолжала
   * оригинал.
   */
  const editPhoto = useCallback(async (f: PhotoFile, toGenerate = false) => {
    try {
      const res = await fetch('/api/comfy/photo-to-ref', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: `${f.subfolder ? f.subfolder + '/' : ''}${f.filename}` }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data?.error || `Ошибка ${res.status}`)
      const name = String(data.name || '')
      if (!name) throw new Error(tt('Не удалось добавить картинку в референсы'))

      if (toGenerate) {
        // та же картинка — но референсом видео во вкладке «Генерация»
        useGenStore.getState().addVideoRefs([{
          id: newRefId(),
          kind: 'image',
          path: name,
          name,
          previewUrl: '',
          role: '',
          imageIntent: 'identity',
          includeAudio: false,
        }])
        toast.success(tt('Картинка добавлена в референсы «Генерации»'))
        window.dispatchEvent(new CustomEvent('h3:goto-generate'))
        return
      }

      const prev = usePhotoStore.getState().prompt
      if (prev.trim()) usePromptHistory.getState().add(prev)
      const metaPrompt = typeof data.meta?.prompt === 'string' ? data.meta.prompt : ''
      if (metaPrompt) usePhotoStore.getState().setPrompt(metaPrompt)
      usePhotoStore.getState().addRef({ id: newRefId(), name, path: name })
      usePhotoStore.getState().setMode('ref')
      // внешность оригинала часто держат ассеты RefMod — их берём вместе с промптом
      const mods = normalizeMetaMods(data.meta?.applied_refmods)
      if (mods.length) useRefModSelection.getState().applyInherited('photo', mods)
      toast.success(tt('Картинка взята в референсы'), {
        description: metaPrompt ? tt('Промпт подставлен из оригинала') : f.filename,
      })
    } catch (e) {
      toast.error(e instanceof Error ? e.message : tt('Не удалось взять картинку'))
    }
  }, [tt])

  const deletePhoto = useCallback(async (f: PhotoFile) => {
    try {
      await removePhoto(f)
      toast.success(tt('Удалено'))
    } catch (e) {
      toast.error(e instanceof Error ? e.message : tt('Не удалось удалить'))
    }
  }, [removePhoto, tt])

  // (правка 1206) «Только избранные»: счёт избранного и список, из которого
  // строятся колонки. Индекс карточки (= позиция в этом списке) задаёт листание
  // ←/→ в просмотрщике, поэтому viewer ходит по тому же списку, что и грид.
  const likedCount = useMemo(() => photos.reduce((n, f) => n + (f.liked ? 1 : 0), 0), [photos])
  useEffect(() => {
    // избранное кончилось (сняли последнюю звёздочку / удалили файл) — фильтр
    // гасим сами, иначе грид покажет пустоту, а фильтр не выключить
    if (onlyLiked && likedCount === 0) setOnlyLiked(false)
  }, [onlyLiked, likedCount])
  const visiblePhotos = useMemo(
    () => (onlyLiked ? photos.filter((f) => f.liked) : photos),
    [photos, onlyLiked],
  )

  /** Данные просмотрщика для картинки галереи: полноразмерный адрес + адрес для
   *  скачивания (правка 1181). */
  const photoViewerData = useCallback((f: PhotoFile): RefViewerData => ({
    kind: 'image',
    name: f.filename,
    path: f.filename,
    url: outputUrl(f),
    downloadUrl: outputUrl(f),
  }), [])

  const openPhoto = useCallback((i: number) => {
    const f = visiblePhotos[i]
    if (!f) return
    setViewer({ data: photoViewerData(f), photoIndex: i })
  }, [visiblePhotos, photoViewerData])

  /** ←/→ по галерее: цикл по обоим краям, как в видеолайтбоксе. */
  const stepPhoto = useCallback((delta: number) => {
    setViewer((v) => {
      if (v?.photoIndex == null || visiblePhotos.length < 2) return v
      const n = visiblePhotos.length
      const i = (((v.photoIndex + delta) % n) + n) % n
      return { ...v, photoIndex: i, data: photoViewerData(visiblePhotos[i]) }
    })
  }, [visiblePhotos, photoViewerData])

  const busy = ['submitting', 'queued', 'running'].includes(phase)
  const progressPercent = progressMax > 0 ? Math.round((progressValue / progressMax) * 100) : 0
  // (правка 1187) Здесь сидел `&& !busy`, из-за чего во время прогона кнопка
  // оставалась неактивной и очередь картинок была недоступна. В «Генерации»
  // (правка 553) canGenerate проверяет только промпт: пока идёт прогон,
  // GenerationStatus рисует кнопку «Добавить ещё в очередь», а шлюз очереди
  // (acquireComfyTurn) сам ждёт своего хода перед POST /generate.
  const canGenerate = prompt.trim().length > 0

  /* ─── (правки 1189, 1202) пропорция цели: живая карточка превью обязана быть
   * той же формы, что и будущий PNG (KJ отдаёт кадр канвы, т.е. той же
   * пропорции). Без снимка в очереди (previewAspect) карточка следит за
   * текущим выбором и перекашивается, когда соотношение сторон меняют уже
   * во время генерации. (правка 1220) снимок стоит ВЫШЕ раскладки: живая
   * карточка теперь участвует в ней как самая свежая карточка. Сами хуки
   * раскладки — ВЫШЕ раннего return гидратации: хуки после него =
   * «Rendered fewer hooks than expected» (React #310), вкладка падала. */
  const targetAspect = previewAspectFromResolution(resolution, freeResolution, finalResolution, presets)

  /* ─── (правка 1189) раскладка галереи картинок ───
   * Хуки обязаны стоять ДО раннего return гидратации: иначе «Rendered fewer
   * hooks than expected» (React #310) и вкладка «Изображения» падает. */
  const galleryRef = useRef<HTMLDivElement | null>(null)
  const [columnCount, setColumnCount] = useState(2)
  // (правка 1193) тот же переключатель размера превью, что у видеогалереи:
  // крупнее карточка — меньше колонок. Значение общее (один ключ localStorage),
  // поэтому выбранный в видео режим действует и здесь, и наоборот.
  const [previewSize, setPreviewSize] = useState<PreviewSize>('medium')
  useEffect(() => {
    setPreviewSize(readPreviewSize())
  }, [])
  const changePreviewSize = (size: PreviewSize) => {
    setPreviewSize(size)
    savePreviewSize(size)
  }
  useEffect(() => {
    const el = galleryRef.current
    if (!el) return
    const measure = () => {
      const n = Math.floor(el.clientWidth / PREVIEW_MIN_WIDTH_PX[previewSize])
      setColumnCount(Math.max(1, Math.min(PHOTO_COLUMN_MAX, Number.isFinite(n) && n > 0 ? n : 1)))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
    // сетка появляется/исчезает вместе с картинками и живой карточкой — иначе
    // ref.current в момент измерений равен null
  }, [photos.length, busy, previewSize])
  // (правки 1192, 1220) порядок обязано видеть глазом: карточки отсортированы по
  // дате (mtime убыв.), поэтому колонки считает distributeIntoColumnsStable —
  // «в самую короткую колонку», но расставляя карточки от старых к новым.
  // Живая карточка прогона — тоже участник раскладки (самая свежая ячейка), а
  // не карточка, вставленная поверх первой колонки: раньше она сдвигала вниз
  // всё, что уже стояло в колонке 0, и сама колонка становилась выше остальных.
  // Устойчивость раскладки важна и для готовых карточек: при вставке нового
  // файла в начало списка жадная раскладка «с нуля» переезжала всеми колонками,
  // и галерея каждый прогон выглядела перемешанной.
  const photoColumns = useMemo(() => {
    const cells: PhotoCell[] = [
      ...(busy ? [{ live: true } as const] : []),
      ...visiblePhotos.map((f, i) => ({ f, i }) as PhotoCell),
    ]
    return distributeIntoColumnsStable(
      cells,
      columnCount,
      (c) => ('live' in c
        // у живой карточки подписи нет, поэтому учитывается только форма кадра
        ? (targetAspect > 0 ? 1 / targetAspect : 9 / 16)
        : aspectFromSize(c.f.width, c.f.height) + MASONRY_CAPTION_UNITS),
    )
  }, [visiblePhotos, busy, columnCount, targetAspect])

  const submit = useCallback(async () => {
    const s = store.getState()
    if (!s.prompt.trim()) {
      toast.error(tt('Нужен промпт'))
      return
    }
    usePromptHistory.getState().add(s.prompt)
    try {
      await generate({
        modelType: 'minimax_h3_ref2va',
        // (правка 1181) ключевой переключатель режима
        photoMode: true,
        mode: s.mode,
        // (правка 1190) режима «один проход» в картинках больше нет: всегда
        // двухпроходная цепочка (черновик на малой канве → 3D-апскейл латента
        // → проход детализации).
        pipeline: 'full',
        firstSamplerSteps: s.firstSteps,
        firstSamplerTotalSteps: s.firstSteps,
        sigmaVariant: s.sigmaVariant,
        lowResMP: s.lowResMP,
        refinerDetail: s.refinerDetail,
        prompt: s.prompt,
        seed: s.seed,
        resolution: s.resolution,
        finalResolution: s.freeResolution ? (s.finalResolution || 0.7) : undefined,
        videoLength: PHOTO_FRAMES,
        references: s.mode === 'ref'
          ? s.refs.map((r) => ({ kind: 'image' as const, path: r.path }))
          : [],
        // (правка 1202) пропорция этой задачи — снимается здесь, в момент
        // клика, и уходит вместе с задачей в очередь. Живая карточка превью
        // держит именно её: смена соотношения сторон во время прогона не
        // должна перекашивать карточку.
        previewAspect: previewAspectFromResolution(s.resolution, s.freeResolution, s.finalResolution, presets),
        outputSubfolder: '',
      })
      // кадр уже лежит в output/photos/ — галерея подхватит по bump'у, но
      // свежий файл может быть младше HOT_SKIP: перезагрузимся ещё раз позже
      setTimeout(() => void usePhotoGallery.getState().load(), 5000)
    } catch {
      // ошибки показывает хук
    }
  }, [generate, presets, tt])

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault()
        if (canGenerate) void submit()
      }
    },
    [canGenerate, submit],
  )

  /* ─── hydration guard: persist-значения отличаются на первом рендере ─── */
  if (!mounted) {
    return (
      <div className="flex-1 flex min-h-0">
        <div className="w-[390px] shrink-0 border-r border-border flex flex-col bg-[var(--surface-1)]">
          <div className="flex-1 flex items-center justify-center p-4">
            <div className="text-xs text-muted-foreground">{tt('Загрузка…')}</div>
          </div>
        </div>
        <div className="flex-1 flex items-center justify-center">
          <div className="text-xs text-muted-foreground">…</div>
        </div>
      </div>
    )
  }

  const { quality: curQuality, aspect: curAspect } = parseResolution(resolution, presets)
  const qualities = Object.keys(presets)
  const aspects = Object.keys(presets[curQuality] || presets['720p'] || {})
  const gpuGb = (options?.gpu_vram_gb as number | null | undefined) ?? null
  const freeCapMp = Number(options?.free_resolution_max_mp) > 0
    ? Number(options?.free_resolution_max_mp)
    : FREE_MAX_MP_BASE
  // потолок канвы первого прохода — как в «Генерации»: черновик не должен быть
  // больше финальной канвы, но минимум 1 МП остаётся всегда.
  const presetDims = resolution.match(/(\d+)\s*x\s*(\d+)/i)
  const finalMP = freeResolution
    ? (finalResolution || 0.7)
    : presetDims
      ? (Number(presetDims[1]) * Number(presetDims[2])) / 1e6
      : 0.7
  const maxLowRes = Math.min(2, Math.max(finalMP, 1))
  // сводка по проходам — те же числа, что показывает «Генерация»
  const pass1Steps = Math.max(MIN_FIRST_PASS_STEPS, Math.round(firstSteps))
  const pass2Steps = sigmaVariant === '3step' ? 3 : sigmaVariant === '4step' ? 4
    : sigmaVariant === '5step' ? 5 : sigmaVariant === '6step' ? 6 : 7
  const pass2SigmaStart = sigmaVariant === '5step' ? 0.9231
    : sigmaVariant === '6step' ? 0.9412
    : sigmaVariant === '7step' ? 0.95
    : 0.9035

  return (
    <div className="flex-1 flex min-h-0" style={colorVar(MODE_COLOR.photo)}>
      {/* ══════════ LEFT: панель параметров ══════════ */}
      <div className="w-[390px] shrink-0 border-r border-border flex flex-col bg-[var(--surface-1)]">
        {/* (правка 1197) та же шапка и тот же стек групп, что в «Генерации»
            и «Refine»: вкладки должны отличать подписью и цветовым кодом,
            а не версткой. */}
        <ViewHeader
          compact
          mode="photo"
          icon={ImageIcon}
          title={tt('Параметры')}
          actions={<Pill>{'MiniMax H3'}</Pill>}
        />
        <div className="flex-1 overflow-y-auto p-4 ui-stack">
          {/* Режим: Текст / Референсы («Кадры» для картинок не делается —
              правка идёт референсом, а не ключевым кадром) */}
          <div className="space-y-1.5">
            <Label
              className="text-xs text-muted-foreground"
              title={mode === 't2v'
                ? tt('Картинка создаётся только по текстовому описанию.')
                : tt('Добавьте картинки — модель будет опираться на них как на образцы. «Править» готовую картинку — кнопка на её карточке.')}
            >
              {tt('Режим генерации')}
            </Label>
            <div className="grid grid-cols-2 gap-1.5">
              {([
                ['t2v', 'Текст', 'Только описание — без референсов'],
                ['ref', 'Референсы', 'Картинки как образцы; ими же правится готовая картинка'],
              ] as const).map(([m, label, hint]) => (
                <button
                  key={m}
                  type="button"
                  title={tt(hint)}
                  onClick={() => store.getState().setMode(m)}
                  className={cn(
                    'h-8 rounded-md border px-1 text-xs font-medium transition-all min-w-0 truncate text-center',
                    mode === m
                      ? 'bg-mode/15 border-mode/50 text-mode'
                      : 'bg-[var(--surface-2)] border-border text-muted-foreground hover:border-mode/30',
                  )}
                >
                  {tt(label)}
                </button>
              ))}
            </div>
          </div>

          {/* (правка 1190) Переключателя «Качество прохода» (Драфт/Полное) здесь
              больше нет: картинка всегда делается двумя проходами. */}


          {/* Разрешение: качество + соотношение (+ свободное разрешение) */}
          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1.5">
              <Label className="text-xs text-muted-foreground">{tt('Разрешение')}</Label>
              <Select
                value={curQuality}
                disabled={freeResolution}
                onValueChange={(q) => store.getState().setResolution(resolveResolution(q, curAspect, presets))}
              >
                <SelectTrigger className="w-full h-9 bg-[var(--surface-2)] border-border text-sm rounded-md disabled:cursor-not-allowed disabled:opacity-50">
                  <SelectValue placeholder={tt('Разрешение')} />
                </SelectTrigger>
                <SelectContent className="bg-[var(--surface-3)] border-border">
                  {qualities.map((q) => {
                    const need = tierMinVramGb(q)
                    const locked = need > 0 && !isTierAvailable(q, gpuGb)
                    return (
                      <SelectItem key={q} value={q}>
                        {locked ? tt('{{tier}} — нужно ≥{{gb}} ГБ VRAM', { tier: q, gb: need }) : q}
                      </SelectItem>
                    )
                  })}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs text-muted-foreground">{tt('Соотношение')}</Label>
              <Select
                value={curAspect}
                disabled={freeResolution}
                onValueChange={(a) => store.getState().setResolution(resolveResolution(curQuality, a, presets))}
              >
                <SelectTrigger className="w-full h-9 bg-[var(--surface-2)] border-border text-sm rounded-md disabled:cursor-not-allowed disabled:opacity-50">
                  <SelectValue placeholder={tt('Соотношение')} />
                </SelectTrigger>
                <SelectContent className="bg-[var(--surface-3)] border-border">
                  {aspects.map((a) => <SelectItem key={a} value={a}>{a}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          </div>

          <label className="flex items-center gap-2 text-[13px]">
            <input
              type="checkbox"
              className="h-4 w-4 accent-[var(--primary)]"
              checked={freeResolution}
              onChange={(e) => store.getState().setFreeResolution(e.target.checked)}
            />
            {tt('Свободное разрешение')}
            <span className="text-[11px] text-muted-foreground/70">≤ {freeCapMp} MP</span>
          </label>
          {freeResolution && (
            <SettingSlider
              label={tt('Мегапиксели')}
              value={finalResolution || 0.7}
              min={0.1}
              max={freeCapMp}
              step={0.05}
              onChange={(v) => store.getState().setFinalResolution(v)}
              formatValue={(v) => `${v.toFixed(2)} MP`}
            />
          )}

          {/* Детализация (refiner-LoRA) — второй проход есть всегда (правка 1190) */}
          <div className="space-y-1">
            <SettingSlider
              label={tt('Детализация')}
              labelTitle={tt('Сила refiner-LoRA Open-Regenerate 2K на втором проходе: выше — больше микродеталей, ниже — чище. 0% — выключено.')}
              value={Math.round(refinerDetail * 100)}
              min={0}
              max={200}
              step={5}
              onChange={(v) => store.getState().setRefinerDetail(v / 100)}
              formatValue={(v) => `${v}%`}
            />
          </div>


          {/* Референсы — (правка 1190) в режиме «Текст» секции нет целиком:
              картинки-референсы и правка ими живут только в режиме «Референсы». */}
          {mode === 'ref' && (
          /* (правка 1198) ровно тот же механизм, что в «Генерации · Референсы»:
             зона перетаскивания + карточки общего компонента <RefCard>. Раньше
             здесь была своя сетка 4-в-ряд с кнопками, которые появлялись только
             по наведению: порядок рефов поменять было нельзя, картинку из буфера
             вставить нельзя, а после удаления референса промпт продолжал ссылаться
             на <Picture 2>, которого уже нет. */
          <div className="space-y-2.5">
            <Label
              className="text-xs text-muted-foreground flex items-center justify-between gap-2"
              title={tt('Картинки, на которые опирается модель. Ими же правится уже готовая картинка — кнопка «Править» на её карточке. Чтобы привязать файл к описанию, введите @ в тексте — появится список.')}
            >
              <span>{tt('Референсы')}</span>
              <span className="flex shrink-0 items-center gap-2">
                <span className="text-[10px] font-normal">{refs.length}/{PHOTO_MAX_REFS} img</span>
                {refs.length > 0 && (
                  <button
                    type="button"
                    onClick={() => store.getState().clearRefs()}
                    className="text-[10px] text-muted-foreground hover:text-destructive transition-colors"
                  >
                    {tt('Очистить')}
                  </button>
                )}
              </span>
            </Label>

            <div
              onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault()
                setDragOver(false)
                // (правка 1198) карточка из этой же галереи → референсом, как
                // перетащенное видео работает на «Генерации»
                const raw = e.dataTransfer.getData(PHOTO_DND_MIME)
                if (raw) {
                  try {
                    const parsed = JSON.parse(raw) as { filename?: string; subfolder?: string }
                    const f = photos.find((x) => x.filename === parsed.filename && (x.subfolder || '') === (parsed.subfolder || ''))
                    if (f) void addPhotoAsRef(f)
                    else toast.error(tt('Картинка не найдена в галерее'))
                  } catch {
                    toast.error(tt('Не удалось прочитать перетащенную картинку'))
                  }
                  return
                }
                void addFiles(Array.from(e.dataTransfer.files))
              }}
              onClick={() => fileRef.current?.click()}
              className={cn(
                'border-2 border-dashed rounded-lg py-4 text-center cursor-pointer transition-all',
                dragOver ? 'border-mode bg-mode/10' : 'border-border hover:border-mode/50 hover:bg-[var(--surface-2)]',
              )}
            >
              <input
                ref={fileRef}
                type="file"
                accept={IMAGE_ACCEPT}
                multiple
                className="hidden"
                onChange={(e) => {
                  void addFiles(Array.from(e.target.files ?? []))
                  e.target.value = ''
                }}
              />
              {uploading ? (
                <p className="text-xs text-mode">{tt('Загрузка референсов…')}</p>
              ) : (
                <>
                  <UploadIcon className="w-5 h-5 text-muted-foreground mx-auto mb-1.5" />
                  <p className="text-xs text-muted-foreground">
                    {tt('Перетащите,')}{' '}<span className="text-mode underline">{tt('выберите')}</span>{' '}{tt('или вставьте по')}{' '}
                    <span className="font-mono text-mode">Ctrl+V</span>
                  </p>
                </>
              )}
            </div>

            {refs.length > 0 && (
              <div className="space-y-2">
                {refs.map((r, i) => (
                  <RefCard
                    key={r.id}
                    item={{ ...r, kind: 'image' }}
                    index={i}
                    total={refs.length}
                    typeNum={i + 1}
                    onMove={moveRefSynced}
                    onRemove={removeRefSynced}
                    onPatch={(id, patch) => store.getState().updateRef(id, patch as Partial<PhotoRef>)}
                  />
                ))}
              </div>
            )}
          </div>
          )}
          {/* Ассеты (RefMod) — те же карточки и ползунки силы, выбор отдельный.
              (правка 1190) только в режиме «Референсы»: в «Текст» ассеты не идут
              ни в граф, ни в контекст ассистента. */}
          {mode === 'ref' && <RefModStrip mode="photo" />}

          {/* Дополнительные параметры — как в «Генерации»: seed и проходы */}
          <div className="space-y-2">
            <button
              type="button"
              onClick={() => setShowAdvanced((v) => !v)}
              className="w-full flex items-center justify-between px-3 py-2 rounded-lg bg-[var(--surface-2)] border border-border hover:border-mode/30 transition-all text-left"
            >
              <span className="text-xs font-medium text-muted-foreground">{tt('Дополнительные параметры')}</span>
              <ChevronDownIcon className={cn('h-3.5 w-3.5 text-muted-foreground transition-transform', showAdvanced && 'rotate-180')} />
            </button>

            {showAdvanced && (
              <motion.div
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: 'auto' }}
                className="space-y-3 pl-1 overflow-hidden"
              >
                {/* Seed */}
                <div className="space-y-2">
                  <Label className="text-xs text-muted-foreground flex items-center justify-between">
                    <span>Seed</span>
                    <button
                      onClick={() => store.getState().setSeed(-1)}
                      className="p-1 rounded hover:bg-[var(--surface-3)] transition-colors"
                      title={tt('Случайный seed (-1)')}
                    >
                      <DicesIcon className="w-4 h-4 text-muted-foreground" />
                    </button>
                  </Label>
                  <Input
                    type="number"
                    value={seed}
                    onChange={(e) => {
                      const n = e.target.valueAsNumber
                      const MAX_SEED = 2 ** 31 - 1
                      if (!Number.isFinite(n)) { store.getState().setSeed(-1); return }
                      store.getState().setSeed(n < 0 ? -1 : Math.min(Math.trunc(n), MAX_SEED))
                    }}
                    className="h-9 bg-[var(--surface-2)] border-border text-sm font-mono"
                  />
                </div>

                <SettingSlider
                  label={tt('Шаги (pass 1)')}
                  labelTitle={tt('Сколько шагов делает черновой проход на уменьшенной канве. Стандарт — 6; 4 — быстрее, но возможны тряска/сетка.')}
                  value={Math.max(MIN_FIRST_PASS_STEPS, Math.min(30, pass1Steps))}
                  min={MIN_FIRST_PASS_STEPS}
                  max={30}
                  step={1}
                  onChange={(v) => store.getState().setFirstSteps(v)}
                />

                <SettingSlider
                  label={tt('Low-res разрешение (MP)')}
                      labelTitle={tt('Размер чернового прохода: чем меньше, тем быстрее. Картинка всё равно доводится до выбранного разрешения на втором проходе. Шаблон не опускает канву pass 1 ниже ½ MP и ниже 1/1.5 финальной (иначе 3D-апскейлер растягивает латент и по PNG идёт сетка латентных патчей) и не поднимает выше финального разрешения.')}
                      value={Math.min(lowResMP, maxLowRes)}
                      min={0.2}
                      max={maxLowRes}
                      step={0.05}
                      onChange={(v) => store.getState().setLowResMP(Math.min(maxLowRes, Math.round(v * 100) / 100))}
                      formatValue={(v) => `${v.toFixed(2)} MP`}
                    />
                    {finalMP > FREE_WARN_MP && (
                      <p className="text-[10px] leading-tight text-warning/90">
                        {tt('Цель выше {{mp}} MP: черновой проход поднимается до половины канвы — рендер дольше, но детали не растягиваются.', { mp: FREE_WARN_MP })}
                      </p>
                    )}
                    <div className="space-y-1.5">
                      <Label
                        className="text-xs text-muted-foreground"
                        title={tt('Сколько шагов делает финальный проход детализации. Больше — чётче картинка, но дольше.')}
                      >
                        {tt('Sigma-профиль (шаги)')}
                      </Label>
                      <Select value={sigmaVariant} onValueChange={(v) => store.getState().setSigmaVariant(v)}>
                        <SelectTrigger className="w-full h-9 bg-[var(--surface-2)] border-border text-sm rounded-md">
                          <SelectValue placeholder={tt('Выберите')} />
                        </SelectTrigger>
                        <SelectContent className="bg-[var(--surface-3)] border-border">
                          <SelectItem value="3step">{tt('3 шага (быстрее)')}</SelectItem>
                          <SelectItem value="4step">{tt('4 шага (баланс)')}</SelectItem>
                          <SelectItem value="5step">{tt('5 шагов (высокое)')}</SelectItem>
                          <SelectItem value="6step">{tt('6 шагов (оч. высокое)')}</SelectItem>
                          <SelectItem value="7step">{tt('7 шагов (макс.)')}</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <p className="text-[10px] text-muted-foreground/70 leading-snug">
                      {tt('Первый проход')}: σ 1.0 → 0 ({pass1Steps} {tt('шагов')}) · {tt('Второй проход')}: σ {pass2SigmaStart} → 0 ({pass2Steps} {' '}{tt('шага')})
                    </p>
              </motion.div>
            )}
          </div>
        </div>

        {/* Pinned bottom: статус и запуск — как в «Генерации» */}
        <div className="shrink-0 border-t border-border p-3 bg-[var(--surface-1)]/90 backdrop-blur-sm">
          <GenerationStatus
            isGenerating={busy}
            phase={phase}
            progressPercent={progressPercent}
            statusMessage={statusMessage}
            error={error}
            onInterrupt={interrupt}
            onReset={reset}
            onGenerate={() => void submit()}
            generateLabel={tt('Создать изображение')}
            generateDisabled={!canGenerate}
            generateTitle={canGenerate ? tt('Создать изображение (Ctrl+Enter)') : tt('Введите промпт')}
            promptId={promptId}
            executingTitle={executingTitle}
            nodeStep={nodeStep}
            nodeTotal={nodeTotal}
            nodeElapsedMs={nodeElapsedMs}
            stageKind="passes"
          />
        </div>
      </div>

      {/* ══════════ RIGHT: промпт и результаты ══════════ */}
      <div className="flex-1 flex flex-col min-w-0 bg-[var(--surface-1)]">
        <div className="p-5 pb-3 space-y-3 overflow-hidden flex flex-col shrink-0">
          <div className="space-y-2 flex flex-col">
            <div className="flex items-center justify-between shrink-0">
              <Label className="text-sm font-medium text-foreground flex items-center gap-2">
                <SparklesIcon className="w-4 h-4 text-mode" />
                {' '}{tt('Описание картинки')}
              </Label>
              <span className="text-[10px] text-muted-foreground/70 hidden sm:block">
                <kbd className="px-1.5 py-0.5 rounded border border-border bg-[var(--surface-2)] font-mono text-[10px]">Ctrl</kbd>
                {' + '}
                <kbd className="px-1.5 py-0.5 rounded border border-border bg-[var(--surface-2)] font-mono text-[10px]">Enter</kbd>
                {' '}{tt('— запустить')}
              </span>
            </div>
            <div className="relative">
              <MentionTextarea
                value={prompt}
                onChange={(v) => store.getState().setPrompt(v)}
                onKeyDown={handleKeyDown}
                mentions={mentions}
                placeholder={tt('Описание картинки…')}
                className="h-[180px] pr-12"
              />
              {/* Кнопки поля — той же колонкой, что в «Генерации» (правка 1181) */}
              <PromptFieldTools>
                <PromptEditButton onOpen={() => setPromptEditorOpen(true)} />
                <PromptClearButton disabled={!prompt.trim()} onClear={() => store.getState().setPrompt('')} />
                <PromptFixButton onFix={() => setFixOpen(true)} />
              </PromptFieldTools>
              {/* Диктовка в поле — как в «Генерации» (правка 1181) */}
              <VoiceInputButton
                hotkey
                onText={(t) => {
                  const cur = prompt
                  store.getState().setPrompt((cur ? cur.trimEnd() : '') ? `${cur.trimEnd()} ${t}` : t)
                }}
              />
              {/* (правка 1181) «Исправить промпт» из поля: задание + черновик
                  уходят в photo-чат ассистента, ответ вставляется кнопкой
                  «В промпт» в саму вкладку «Изображения». */}
              <PromptFixDialog
                open={fixOpen}
                onOpenChange={setFixOpen}
                hint={tt("Промпт и ваше задание уйдут в чат ассистента вкладки «Изображения» — ответ можно будет вставить обратно кнопкой «В промпт». Ctrl+Enter — отправить, Esc — отмена.")}
                onSubmit={(req) => requestImprovePrompt(prompt, { mode: 'photo', fixRequest: req })}
              />
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setPromptEditorOpen(true)}
                className="text-[11px] text-muted-foreground hover:text-foreground underline-offset-2 hover:underline"
              >
                {tt('Полный редактор')}
              </button>
              <PromptQuality prompt={prompt} refsCount={mode === 'ref' ? refs.length : 0} />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {freeResolution ? (
              <Badge className="text-[10px] bg-mode/15 text-mode border-mode/30 hover:bg-mode/15">
                {tt('Свободное ·')} {curAspect} · {(finalResolution || 0.7).toFixed(2)} MP
              </Badge>
            ) : (
              <Badge variant="secondary" className="text-[10px]">{resolution}</Badge>
            )}
            <Badge variant="secondary" className="text-[10px]">
              {'2-Pass'} · {`${firstSteps}+${pass2Steps}`} {tt('шагов')}
            </Badge>
            {mode === 'ref' && refs.length > 0 && (
              <Badge variant="secondary" className="text-[10px]">{tt('Референсы')}: {refs.length}</Badge>
            )}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-5 pb-5 min-h-0">
          <div className="flex items-center justify-between gap-2 py-2">
            <div className="text-xs text-muted-foreground">
              {tt('Картинки')}: {onlyLiked ? `${visiblePhotos.length}/${photos.length}` : photos.length}
              {loadingPhotos && <span className="ml-2 text-muted-foreground/60">…</span>}
            </div>
            <div className="flex items-center gap-2">
              {/* (правка 1206) фильтр «только избранные» — тот же чип, что у
                  видеогалереи (правка 793): счёт идёт по флагу liked в сайдкарах */}
              {likedCount > 0 && (
                <button
                  type="button"
                  onClick={() => setOnlyLiked((v) => !v)}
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
                  компоненты, что в видеогалерее (preview-size-segment.tsx):
                  раньше здесь был свой набор классов, и контроль в двух вкладках
                  выглядел по-разному. */}
              <PreviewSizeSegment value={previewSize} onChange={changePreviewSize} />
              <GalleryRefreshButton onClick={() => void loadPhotos()} />
            </div>
          </div>

          {visiblePhotos.length === 0 && !busy ? (
            <div className="flex h-64 flex-col items-center justify-center gap-2 text-center text-sm text-muted-foreground">
              <ImageIcon className="h-8 w-8 opacity-40" />
              <div>{tt('Здесь появятся сгенерированные картинки. Опишите сцену и нажмите «Создать изображение».')}</div>
              <div className="text-[12px] text-muted-foreground/70">output/photos</div>
            </div>
          ) : (
            <div
              ref={galleryRef}
              className="grid gap-3"
              style={{ gridTemplateColumns: `repeat(${columnCount}, minmax(0, 1fr))` }}
            >
              {/* (правка 1192) колонки считает masonry-раскладка, а не CSS
                  `columns`: мультиколонки заполняются сверху-вниз, из-за чего
                  карточки, отсортированные по дате генерации, визуально
                  «перемешивались». Здесь порядок сохраняется: свежие идут
                  строками слева направо, а баланс высоты даёт раскладка
                  «в самую короткую колонку». (правка 1220) раскладка ещё и
                  устойчива: новый файл не переставляет уже стоящие карточки. */}
              {photoColumns.map((column, ci) => (
                <div key={ci} className="flex min-w-0 flex-col gap-3">
                  {/* (правка 1220) живая карточка превью стоит в той колонке,
                      которую ей выбрала раскладка: она участвует в ней как
                      самая свежая ячейка, поэтому не сдвигает вниз чужие
                      карточки и не делает свою колонку выше остальных, как
                      это было, когда её вставляли поверх колонки 0 (1189) */}
                  {column.some((c) => 'live' in c) && (
                    <LiveGenerationCard aspectRatio={targetAspect} />
                  )}
                  {column.filter(isPhotoShotCell).map(({ f, i }) => (
                    <figure
                      key={`${f.subfolder}/${f.filename}`}
                      className="group relative overflow-hidden rounded-lg border border-border bg-black/40"
                      // (правка 1198) картинку можно утащить в зону референсов
                      draggable
                      onDragStart={(ev) => {
                        ev.dataTransfer.setData(PHOTO_DND_MIME, JSON.stringify({ filename: f.filename, subfolder: f.subfolder }))
                        ev.dataTransfer.effectAllowed = 'copy'
                      }}
                    >
                  <button
                    type="button"
                    className="block w-full"
                    title={tt('Открыть; листать стрелками ← и →')}
                    onClick={() => openPhoto(i)}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={outputUrl(f, PHOTO_THUMB_WIDTH[previewSize])}
                      alt={f.filename}
                      loading="lazy"
                      // (правка 1189) карточка — в настоящей пропорции картинки
                      // (размеры приходят из /api/comfy/files); aspectRatio
                      // резервирует место до загрузки, поэтому колонки не прыгают.
                      className="block w-full object-cover transition-transform group-hover:scale-[1.02]"
                      style={f.width && f.height ? { aspectRatio: `${f.width} / ${f.height}` } : undefined}
                    />
                  </button>
                  {f.generationTime != null && (
                    <span className="absolute right-1 top-1 rounded bg-black/70 px-1.5 py-0.5 text-[10px] text-mode">
                      {f.generationTime}{tt('с')}
                    </span>
                  )}
                  {/* (правка 1206) «Избранное» картинки — та же звёздочка и тот
                      же флаг liked в сайдкаре, что у видео (правка 793). */}
                  <button
                    type="button"
                    onClick={() => void togglePhotoLike(f)}
                    title={f.liked ? tt('Убрать из избранного') : tt('В избранное')}
                    aria-pressed={f.liked}
                    className="absolute left-1 top-1 rounded bg-black/60 p-1 text-muted-foreground backdrop-blur-sm transition-colors hover:text-warning"
                  >
                    <StarIcon className={cn('h-4 w-4', f.liked && 'fill-[var(--warning)] text-warning')} />
                  </button>
                  <figcaption className="flex items-center justify-between gap-1 px-2 py-1.5">
                    {/* (правка 1210) карточка картинки показывает порядковый номер,
                        как карточка видео (video-gallery-grid): имя файла в сетке
                        только мешало — оно всегда `Minimax_Studio_NNNNN.png`, а
                        различает прогоны именно счётчик. Номер считается от конца
                        списка к началу (свежая картинка — самый большой номер), по
                        тому же списку, что и грид, поэтому фильтр «Избранное» и
                        сортировка по дате не разъезжаются с нумерацией. Имя файла
                        осталось в подсказке и в кнопке «Скачать». */}
                    <span className="min-w-0 flex-1 font-mono text-[10px] text-muted-foreground" title={f.filename}>
                      {String(visiblePhotos.length - i).padStart(3, '0')}
                    </span>
                    <span className="flex shrink-0 items-center gap-1">
                      {/* (правка 1206) «Метаданные» и «Повторить» — те же пункты,
                          что в меню карточки видеогалереи: у картинки ровно тот
                          же сайдкар. */}
                      <button
                        type="button"
                        title={tt('Метаданные')}
                        onClick={() => setMetaPhoto(f)}
                        className="rounded p-1 text-muted-foreground hover:text-mode"
                      >
                        <InfoIcon className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        title={tt('Повторить генерацию')}
                        onClick={() => void restoreFromMeta(photoPath(f))}
                        className="rounded p-1 text-muted-foreground hover:text-mode"
                      >
                        <RotateCcwIcon className="h-3.5 w-3.5" />
                      </button>
                      {/* (правка 1181) «Скачать» — файла в галерее раньше нельзя
                          было получить вообще: оставался только экран просмотра. */}
                      <a
                        href={outputUrl(f)}
                        download={f.filename}
                        title={tt('Скачать')}
                        className="rounded p-1 text-muted-foreground hover:text-mode"
                      >
                        <DownloadIcon className="h-3.5 w-3.5" />
                      </a>
                      <button
                        type="button"
                        title={tt('Править эту картинку')}
                        onClick={() => void editPhoto(f)}
                        className="rounded p-1 text-muted-foreground hover:text-mode"
                      >
                        <PencilIcon className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        title={tt('Добавить референсом в «Генерацию»')}
                        onClick={() => void editPhoto(f, true)}
                        className="rounded p-1 text-muted-foreground hover:text-mode"
                      >
                        <SparklesIcon className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        title={tt('Удалить')}
                        onClick={() => void deletePhoto(f)}
                        className="rounded p-1 text-muted-foreground hover:text-destructive"
                      >
                        <Trash2Icon className="h-3.5 w-3.5" />
                      </button>
                    </span>
                  </figcaption>
                </figure>
                  ))}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Просмотр картинки из галереи. Референсы смотрятся и кроятся сами —
          через RefPreviewThumb внутри <RefCard> (правка 1198), как на всех
          остальных вкладках. */}
      <RefViewerDialog
        data={viewer?.data ?? null}
        onOpenChange={(v) => { if (!v) setViewer(null) }}
        // (правка 1181) листание галереи: ←/→ с клавы и кнопки по краям экрана
        nav={viewer && viewer.photoIndex != null
          ? {
              index: viewer.photoIndex,
              total: visiblePhotos.length,
              onPrev: () => stepPhoto(-1),
              onNext: () => stepPhoto(1),
            }
          : undefined}
      />

      {/* (правка 1206) «Метаданные» картинки — общий диалог с видеогалереей:
          сайдкар у неё тот же, а «Повторить» внутри него сам узнаёт photo-прогон
          и возвращает параметры во вкладку «Изображения». */}
      {metaPhoto && (
        <MetaDialog
          filePath={photoPath(metaPhoto)}
          filename={metaPhoto.filename}
          onClose={() => setMetaPhoto(null)}
        />
      )}

      <PromptEditorDialog
        open={promptEditorOpen}
        onOpenChange={setPromptEditorOpen}
        initialText={prompt}
        onSave={(text) => store.getState().setPrompt(text)}
        onSaveAndRun={(text) => {
          store.getState().setPrompt(text)
          setPromptEditorOpen(false)
          void submit()
        }}
        mentions={mentions}
        placeholder={tt('Описание картинки…')}
        // (правка 1181) «Улучшить промпт» в редакторе — в photo-чат ассистента
        improveOptions={{ mode: 'photo' }}
      />

      {/* (правка 1181) Ассистент — правая боковая панель, как на «Генерации» и
          «ControlNet»: чаты режима 'photo' (свои референсы, свои ассеты, свои
          кнопки вставки), режим жёстко привязан к вкладке. */}
      <AssistantPanel mode="photo" />
    </div>
  )
}
