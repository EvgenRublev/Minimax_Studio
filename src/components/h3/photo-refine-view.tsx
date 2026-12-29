'use client'

/**
 * (правка 1278, 1281) «Изображения → Refine».
 *
 * Тракт — тот же, что у видео-Refine (refine-template.ts): картинка в студии и
 * есть один кадр 22-кадрового клипа (правка 1186), поэтому PNG размножается до
 * 22 кадров (`LoadImage` + `RepeatImageBatch`), проходит латентный апскейлер и
 * сигма-лестницу Pass 2, а на выход пишется PNG (`SaveImage`). Звука нет —
 * `MiniMaxH3AudioOrSilent` подставляет тишину нужной длины.
 *
 * (правка 1281) Панель настроек больше НЕ своя: источник, промпт, референсы,
 * ассеты, целевое разрешение, проход, «Влияние Refine», «Детализация» — всё
 * рисует общий `RefineSettings`, который использует и «Видео → Refine». Разница
 * только в том, чего у картинки нет: режим «Целый/Частями», тайлы Tessera,
 * обычный mp4-путь и опции звука (это children видеовкладки).
 *
 * (правка 1289) Галерея — ОДИНАКОВАЯ с «Генерацией картинок» до кнопок: клик по
 * карточке открывает просмотр с листанием (RefViewerDialog), на карточке те же
 * действия («Править», «Повторить», «В референсы „Генерации“» — общий хук
 * `usePhotoCardActions`), а во время прогона первой ячейкой вставляется живая
 * карточка предпросмотра. Раньше клик здесь «выбирал источник» (карточка
 * ощущалась чужой), действий не было, а живой карточки не видно: хост не
 * передавал `busy`. Источник назначается кнопкой-палочкой на карточке или
 * перетаскиванием в поле «Источник» — как в видео-Refine.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ImageIcon, Wand2Icon } from 'lucide-react'
import { toast } from '@/lib/toast'

import { RefineSettings } from './refine-settings'
import { PhotoAdvancedSettings } from './photo-advanced-settings'
import { DEFAULT_REFINE_PHOTO_QUALITY } from '@/lib/comfy/photo-quality'
import { RefPreviewThumb } from './ref-preview-thumb'
import { RefModStrip } from './refmod-strip'
import { normalizeMetaMods, refModsForSubmit, useRefModSelection } from '@/lib/refmod-selection-store'
import { GenerationStatus } from './generation-status'
import { ResetPanelButton, ViewHeader } from '@/components/h3/kit/view'
import { PromptFixDialog } from './prompt-editor-dialog'
import { requestImprovePrompt } from '@/hooks/use-improve-prompt'
import { usePasteImageFiles } from '@/hooks/use-paste-image-files'
import { colorVar } from '@/components/h3/kit/mode'
import { MODE_COLOR } from '@/lib/mode-colors'
import { uploadInputFile } from '@/lib/upload'
import { comfyInputUrl } from '@/lib/crop'
import { PhotoGallery, photoOutputUrl, type PhotoGalleryActions } from './photo-gallery'
import { RefViewerDialog, type RefViewerData } from './ref-viewer-dialog'
import { MetaDialog } from './meta-dialog'
import { restoreFromMeta } from '@/lib/restore-from-meta'
import { usePhotoCardActions } from './photo-card-actions'
import { addMediaToBoard } from '@/lib/board-send'
import {
  PHOTO_DND_MIME,
  photoPath,
  usePhotoGallery,
  usePhotoStore,
  type PhotoFile,
} from '@/lib/photo-store'
import { usePhotoRefine } from '@/lib/photo-refine-store'
import { useGalleryRefresh } from '@/lib/gallery-refresh-store'
import { filterBySelectedFolder } from '@/lib/gallery-folder-filter'
import { type PreviewSize, readPreviewSize, savePreviewSize } from '@/lib/preview-size'
import { useGpuVram, type GpuVramInfo } from '@/hooks/use-gpu-vram'
import { useOutputFolderStore } from '@/lib/output-folder-store'
import { useGenStore } from '@/lib/gen-store'
import { useGenQueue, type QueueItem } from '@/lib/gen-queue-store'
import { cancelActiveRefines, enqueueRefine, sweepOrphanRefineItems, PHOTO_REFINE_LABEL } from '@/lib/refine-queue'

const IMAGE_EXTS = '.png,.jpg,.jpeg,.webp,.bmp,.tif,.tiff'
type Phase = 'idle' | 'submitting' | 'queued' | 'running' | 'done' | 'error'
const isPhotoItem = (i: QueueItem) => i.type === 'refine' && i.label.startsWith(PHOTO_REFINE_LABEL)

export function PhotoRefineView() {
  const { t: tt } = useTranslation()

  const source = usePhotoRefine((s) => s.source)
  const setSource = usePhotoRefine((s) => s.setSource)
  const params = usePhotoRefine((s) => s.params)
  const patchParams = usePhotoRefine((s) => s.patchParams)
  const resetParams = usePhotoRefine((s) => s.resetParams)
  const prompt = usePhotoRefine((s) => s.prompt)
  const setPromptStore = usePhotoRefine((s) => s.setPrompt)
  const userRefs = usePhotoRefine((s) => s.userRefs)
  const addUserRefs = usePhotoRefine((s) => s.addUserRefs)
  const removeUserRef = usePhotoRefine((s) => s.removeUserRef)
  const patchUserRef = usePhotoRefine((s) => s.patchUserRef)
  const { target, steps, strength, detail, refDetail, targetMp } = params
  const handleResetPanel = () => {
    resetParams()
    // «Качество Refine» хранится в config.ini (его читает PhotoAdvancedSettings).
    void fetch('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ photo_refine_quality: DEFAULT_REFINE_PHOTO_QUALITY }),
    }).then((res) => {
      if (res.ok) window.dispatchEvent(new Event('h3:photo-quality-changed'))
    }).catch(() => {})
    toast.success(tt("Настройки сброшены к значениям по умолчанию"))
  }

  const gpu = useGpuVram() as GpuVramInfo | null
  const gpuGb = gpu?.gb ?? null
  const outputFolder = useOutputFolderStore((s) => s.folders.refine)
  const setOutputFolder = useOutputFolderStore((s) => s.setFolder)

  // ── промпт: поле открыто всегда, когда есть что править (как в видео-Refine) ──
  const [promptOpen, setPromptOpen] = useState(false)
  const [fixOpen, setFixOpen] = useState(false)

  // ── сайдкар исходника: промпт, картинки-референсы, ассеты ──
  const [metaLoading, setMetaLoading] = useState(false)
  const [metaPromptText, setMetaPromptText] = useState('')
  const [metaRefs, setMetaRefs] = useState<Array<{ path: string; role: string }> | null>(null)
  useEffect(() => {
    if (!source) {
      setMetaRefs(null)
      setMetaPromptText('')
      return
    }
    if (source.inputSource) {
      // файл с диска: метаданных нет — поле промпта сразу открыто
      setMetaRefs([])
      setMetaPromptText('')
      setPromptOpen(true)
      return
    }
    const sub = source.subfolder ?? ''
    const p = sub ? `${sub}/${source.filename}` : source.filename
    let cancelled = false
    setMetaLoading(true)
    fetch(`/api/comfy/meta?path=${encodeURIComponent(p)}`)
      .then(async (r) => (r.ok ? ((await r.json()) as {
        prompt?: string
        references?: Array<{ type?: string; path?: string; role?: string }>
        minimax_h3_references?: Array<{ type?: string; path?: string; role?: string }>
        applied_refmods?: Array<{ id?: unknown; strength?: unknown }>
      }) : null))
      .then((meta) => {
        if (cancelled) return
        // ассеты, реально державшие внешность оригинала, подставляются в Refine
        useRefModSelection.getState().applyInherited('refine', normalizeMetaMods(meta?.applied_refmods))
        setMetaPromptText(typeof meta?.prompt === 'string' ? meta.prompt.trim() : '')
        const list = Array.isArray(meta?.references) ? meta.references!
          : Array.isArray(meta?.minimax_h3_references) ? meta.minimax_h3_references!
          : []
        setMetaRefs(
          list
            .filter((r) => r?.type === 'image' && typeof r?.path === 'string' && r.path.length > 0)
            .map((r) => ({ path: r.path as string, role: typeof r.role === 'string' ? r.role : '' })),
        )
      })
      .catch(() => { if (!cancelled) setMetaRefs([]) })
      .finally(() => { if (!cancelled) setMetaLoading(false) })
    return () => { cancelled = true }
  }, [source])

  const metaRefCount = metaRefs?.length ?? 0

  // ── источник с диска (тот же путь, что у видео-Refine: /api/comfy/upload → input/) ──
  const [dragOver, setDragOver] = useState(false)
  const [uploadingSrc, setUploadingSrc] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const blobUrlRef = useRef<string | null>(null)
  const revokeSource = useCallback(() => {
    if (blobUrlRef.current) {
      try { URL.revokeObjectURL(blobUrlRef.current) } catch { /* уже отозван */ }
      blobUrlRef.current = null
    }
  }, [])
  const uploadLocalFile = useCallback(async (file: File) => {
    setUploadingSrc(true)
    try {
      const { path } = await uploadInputFile(file)
      revokeSource()
      const url = URL.createObjectURL(file)
      blobUrlRef.current = url
      setSource({ url, filename: file.name, subfolder: '', inputSource: path })
      toast.success(tt('Источник: {{p1}}', { p1: file.name }))
    } catch (e) {
      toast.error(e instanceof Error ? e.message : tt('Ошибка загрузки картинки'))
    } finally {
      setUploadingSrc(false)
    }
  }, [revokeSource, tt])

  // ── свои картинки-референсы (слоты после мета-рефов, максимум 8) ──
  const [refsDragOver, setRefsDragOver] = useState(false)
  const [uploadingRefs, setUploadingRefs] = useState(false)
  const refsInputRef = useRef<HTMLInputElement>(null)
  const addRefFiles = useCallback(async (files: File[]) => {
    const images = files.filter((f) => /^image\//.test(f.type) || /\.(png|jpe?g|webp|bmp|tiff?)$/i.test(f.name))
    if (!images.length) { toast.error(tt('Референсы — только картинки (png, jpg, webp)')); return }
    const room = 8 - metaRefCount - usePhotoRefine.getState().userRefs.length
    if (room <= 0) { toast.error(tt('Максимум 8 картинок-референсов')); return }
    if (images.length > room) toast.error(tt('Максимум 8 референсов — добавлено {{p1}}', { p1: room }))
    setUploadingRefs(true)
    try {
      for (const file of images.slice(0, room)) {
        try {
          const { path } = await uploadInputFile(file)
          addUserRefs([{
            id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            path,
            name: file.name,
            previewUrl: comfyInputUrl(path, 200),
          }])
        } catch (e) {
          toast.error(e instanceof Error ? e.message : tt('Ошибка загрузки референса'))
        }
      }
    } finally {
      setUploadingRefs(false)
    }
  }, [addUserRefs, metaRefCount, tt])
  usePasteImageFiles(addRefFiles, Boolean(source))

  // ── размеры источника (для предпросчёта «Свободного разрешения») ──
  const [srcDims, setSrcDims] = useState<{ w: number; h: number } | null>(null)
  useEffect(() => { setSrcDims(null) }, [source])

  // ── галерея картинок: тот же список, что в «Генерации» (правка 1279) ──
  const galleryPhotos = usePhotoGallery((s) => s.photos)
  const galleryLoaded = usePhotoGallery((s) => s.loaded)
  const loadingPhotos = usePhotoGallery((s) => s.loading)
  const loadPhotos = usePhotoGallery((s) => s.load)
  const removePhoto = usePhotoGallery((s) => s.remove)
  const togglePhotoLike = usePhotoGallery((s) => s.toggleLike)
  const galleryFolder = usePhotoStore((s) => s.outputFolder)
  const refreshVersion = useGalleryRefresh((s) => s.version)
  useEffect(() => {
    if (!galleryLoaded && !loadingPhotos) void loadPhotos()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => {
    void loadPhotos()
  }, [refreshVersion, loadPhotos])

  const [onlyLiked, setOnlyLiked] = useState(false)
  const likedCount = useMemo(() => galleryPhotos.reduce((n, f) => n + (f.liked ? 1 : 0), 0), [galleryPhotos])
  useEffect(() => {
    if (onlyLiked && likedCount === 0) setOnlyLiked(false)
  }, [onlyLiked, likedCount])
  const folderPhotos = useMemo(() => filterBySelectedFolder(galleryPhotos, galleryFolder), [galleryPhotos, galleryFolder])
  const visiblePhotos = useMemo(
    () => (onlyLiked ? folderPhotos.filter((f) => f.liked) : folderPhotos),
    [folderPhotos, onlyLiked],
  )
  const [previewSize, setPreviewSize] = useState<PreviewSize>('medium')
  useEffect(() => {
    setPreviewSize(readPreviewSize())
  }, [])
  const changePreviewSize = useCallback((size: PreviewSize) => {
    setPreviewSize(size)
    savePreviewSize(size)
  }, [])
  const [metaPhoto, setMetaPhoto] = useState<PhotoFile | null>(null)

  const pickPhoto = useCallback((f: PhotoFile) => {
    revokeSource()
    setSource({ filename: f.filename, subfolder: f.subfolder || '', url: photoOutputUrl(f) })
  }, [revokeSource, setSource])

  /* (правка 1289) «Править» и «Добавить референсом в „Генерацию“» — общие
   * действия карточки; delete — с тостом, как в «Генерации». */
  const { editPhoto } = usePhotoCardActions()
  const deletePhoto = useCallback(async (f: PhotoFile) => {
    try {
      await removePhoto(f)
      toast.success(tt('Удалено'))
    } catch (e) {
      toast.error(e instanceof Error ? e.message : tt('Не удалось удалить'))
    }
  }, [removePhoto, tt])

  const galleryActions = useMemo<PhotoGalleryActions>(() => ({
    onMeta: setMetaPhoto,
    onRepeat: (f) => void restoreFromMeta(photoPath(f)),
    onBoard: (f) => addMediaToBoard({ filename: f.filename, subfolder: f.subfolder || '', source: 'output', mtime: f.mtime }),
    onEdit: editPhoto,
    onAddRef: (f) => void editPhoto(f, true),
    onDelete: deletePhoto,
    onToggleLike: togglePhotoLike,
  }), [editPhoto, deletePhoto, togglePhotoLike])
  const galleryPick = useMemo(() => ({
    selectedKey: source ? `${source.subfolder}/${source.filename}` : null,
    onPick: pickPhoto,
  }), [source, pickPhoto])

  /* (правка 1289) Просмотр карточки — тот же RefViewerDialog, что в
   * «Генерации картинок»: клик по кадру открывает, ←/→ листают по видимому
   * списку. Поведение галерей двух подвкладок обязано совпадать. */
  const [viewer, setViewer] = useState<{ data: RefViewerData; photoIndex?: number } | null>(null)
  const photoViewerData = useCallback((f: PhotoFile): RefViewerData => ({
    kind: 'image',
    name: f.filename,
    path: f.filename,
    url: photoOutputUrl(f),
    downloadUrl: photoOutputUrl(f),
  }), [])
  const openPhoto = useCallback((i: number) => {
    const f = visiblePhotos[i]
    if (!f) return
    setViewer({ data: photoViewerData(f), photoIndex: i })
  }, [visiblePhotos, photoViewerData])
  const stepPhoto = useCallback((delta: number) => {
    setViewer((v) => {
      if (v?.photoIndex == null || visiblePhotos.length < 2) return v
      const n = visiblePhotos.length
      const i = (((v.photoIndex + delta) % n) + n) % n
      return { ...v, photoIndex: i, data: photoViewerData(visiblePhotos[i]) }
    })
  }, [visiblePhotos, photoViewerData])

  // ── очередь задач (общая с видео-Refine, метка «Refine фото:») ──
  const queueItems = useGenQueue((s) => s.items)
  const myItem = useMemo(
    () =>
      queueItems.find((i) => isPhotoItem(i) && i.status === 'running') ??
      queueItems.find((i) => isPhotoItem(i) && (i.status === 'submitting' || i.status === 'queued')),
    [queueItems],
  )
  const [lastDone, setLastDone] = useState<QueueItem | null>(null)
  const [lastError, setLastError] = useState<QueueItem | null>(null)
  useEffect(() => {
    for (const it of queueItems) {
      if (!isPhotoItem(it)) continue
      if (it.status === 'done' && it.completedAt && (!lastDone || it.completedAt > (lastDone.completedAt ?? 0))) setLastDone(it)
      if (it.status === 'error' && (!lastError || (it.completedAt ?? 0) > (lastError.completedAt ?? 0))) setLastError(it)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queueItems])
  useEffect(() => {
    sweepOrphanRefineItems()
  }, [])

  const busy = !!myItem
  const phase: Phase = myItem
    ? (myItem.status === 'submitting' ? 'submitting' : myItem.status === 'queued' ? 'queued' : 'running')
    : lastDone ? 'done' : lastError ? 'error' : 'idle'
  const percent = myItem ? Math.round((myItem.progressValue / Math.max(myItem.progressMax, 1)) * 100) : lastDone ? 100 : 0
  const error = lastError?.error ?? null
  const startedAt = myItem ? (myItem.startedAt ?? myItem.createdAt) : (lastDone?.startedAt ?? lastDone?.createdAt ?? null)

  const lastSubmitAtRef = useRef(0)
  const start = useCallback(() => {
    const src = usePhotoRefine.getState().source
    if (!src) {
      toast.error(tt('Сначала выберите картинку'))
      return
    }
    if (Date.now() - lastSubmitAtRef.current < 1000) return
    lastSubmitAtRef.current = Date.now()
    setLastDone(null)
    setLastError(null)

    const refModsSel = refModsForSubmit('refine')
    const video = useGenStore.getState().video
    enqueueRefine({
      mode: 'whole',
      photo: true,
      outputSubfolder: outputFolder,
      source: { filename: src.filename, subfolder: src.subfolder || '', ...(src.inputSource ? { inputSource: src.inputSource } : {}) },
      target: target === 'same' ? 'same' : target === 'free' ? 'free' : parseInt(target, 10),
      ...(target === 'free' ? { targetMp } : {}),
      steps: parseInt(steps, 10),
      sigmaStart: strength,
      refinerDetail: detail,
      seed: -1,
      prompt: prompt.trim(),
      chunkSeconds: 5, // только для общих авторазмеров геометрии
      latentUpscaler3D: video.latentUpscaler3D,
      latentUpscalerBackend: video.latentUpscalerBackend,
      latentUpscalerSharpness: video.latentUpscalerSharpness,
      refImageSize: refDetail,
      lowVramAttention: video.lowVramAttention,
      chunkFeedForward: video.chunkFeedForward,
      chunkFFChunks: video.chunkFFChunks,
      chunkFFThreshold: video.chunkFFThreshold,
      boundedAttentionMode: video.boundedAttention,
      h3Splitting: video.h3Splitting, // (правка 1313)
      lowVramHeadChunks: video.lowVramHeadChunks,
      boundedTokenChunk: video.boundedTokenChunk,
      ...(video.vedaAttention === true && {
        vedaAttention: true,
        vedaGeneratedSparsity: video.vedaGeneratedSparsity,
        vedaReferenceSparsity: video.vedaReferenceSparsity,
        vedaFullAttentionLayers: video.vedaFullAttentionLayers,
        vedaFullAttentionSteps: video.vedaFullAttentionSteps,
        vedaVerbose: video.vedaVerbose,
      }),
      ...(video.sparseAttention === true && {
        sparseAttention: true,
        sparseTau: video.sparseTau,
        sparseStartPercent: video.sparseStartPercent,
        sparseEndPercent: video.sparseEndPercent,
        sparseMinTokens: video.sparseMinTokens,
        sparseExtraTokens: video.sparseExtraTokens,
      }),
      // (правка 1281) свои референсы и ассеты едут так же, как в видео-Refine
      ...(userRefs.length > 0 && { refImages: userRefs.map((r) => r.path) }),
      ...(refModsSel ? { refMods: refModsSel } : {}),
      // (правка 1384) тот же флаг подсказки, что у видео-Refine/генерации:
      // без него refine-queue всегда слал true и выключенный тумблер не работал.
      ...(refModsSel ? { refModHint: useRefModSelection.getState().hint } : {}),
    })
    toast.info(tt('Refine поставлен в очередь: {{p1}}', { p1: src.filename }))
  }, [outputFolder, target, targetMp, steps, strength, detail, refDetail, prompt, userRefs, tt])

  const cancel = useCallback(async () => {
    await cancelActiveRefines('photo')
    toast.info(tt('Refine отменён'))
  }, [tt])

  return (
    <div className="flex h-full w-full min-w-0" style={colorVar(MODE_COLOR.refine)}>
      {/* ═══ Панель параметров — ОБЩАЯ с «Видео → Refine» (правка 1281) ═══ */}
      <aside className="w-[390px] shrink-0 my-3 ml-3 mr-2 rounded-xl border border-border bg-[var(--surface-1)] flex flex-col overflow-hidden">
        <ViewHeader
          compact
          mode="refine"
          icon={Wand2Icon}
          title="Refine"
          actions={<ResetPanelButton label={tt("Сбросить настройки панели")} onClick={handleResetPanel} />}
        />
        <div className="flex-1 overflow-y-auto px-8 py-5 ui-stack">
          <RefineSettings
            target={target}
            steps={steps}
            strength={strength}
            detail={detail}
            refDetail={refDetail}
            targetMp={targetMp}
            patchParams={patchParams}
            gpuGb={gpuGb}
            srcDims={srcDims}
            refs={<RefModStrip mode="refine" />}
            copy={{
              dropParseFail: tt('Не удалось прочитать перетащенную картинку'),
              needFile: tt('Нужна картинка'),
              refsDiskHint: tt('Картинки-якоря (персонаж, локация, стиль). Сама картинка-источник подаётся якорем последним слотом.'),
              refsMetaHint: tt('Картинки из сайдкара оригинала плюс сама картинка — они помогают сохранить персонажей, цвета и свет. Свои референсы добавляются после них.'),
              sameTargetHint: tt('Размер не меняется — картинка просто становится чётче и детальнее.'),
              noMetaAnchorHint: tt('Нет метаданных: якорем будет только сама картинка.'),
            }}
            busy={busy}
            source={source}
            setSource={(s) => { if (!s) revokeSource(); setSource(s) }}
            accept={IMAGE_EXTS}
            sourceIcon={<ImageIcon className="w-4 h-4 shrink-0" />}
            dndMime={PHOTO_DND_MIME}
            revokeSource={revokeSource}
            dragOver={dragOver}
            setDragOver={setDragOver}
            uploadingSrc={uploadingSrc}
            fileInputRef={fileInputRef}
            uploadLocalFile={(f) => void uploadLocalFile(f)}
            preview={
              source ? (
                <RefPreviewThumb
                  kind="image"
                  name={source.filename}
                  url={source.url}
                  className="w-20 h-12 rounded object-cover bg-black shrink-0"
                  title={tt('Открыть исходную картинку во весь экран')}
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={source.url}
                    alt={source.filename}
                    className="w-full h-full object-cover"
                    onLoad={(e) => {
                      const el = e.currentTarget
                      if (el.naturalWidth > 0 && el.naturalHeight > 0) setSrcDims({ w: el.naturalWidth, h: el.naturalHeight })
                    }}
                  />
                </RefPreviewThumb>
              ) : null
            }
            badges={
              source ? (
                <p className="text-[10px] text-muted-foreground/60 -mt-2">
                  {tt('Папка результата:')} {outputFolder || tt('общая')}
                </p>
              ) : null
            }
            prompt={prompt}
            setPrompt={(v) => {
              setPromptStore(v)
              usePhotoRefine.getState().setPromptTouched(v.trim() !== '')
            }}
            promptOpen={promptOpen}
            setPromptOpen={setPromptOpen}
            metaPromptText={metaPromptText}
            metaLoading={metaLoading}
            setFixOpen={setFixOpen}
            metaRefs={metaRefs}
            metaRefCount={metaRefCount}
            userRefs={userRefs}
            removeRef={removeUserRef}
            patchUserRef={patchUserRef}
            addRefFiles={(fs2) => void addRefFiles(fs2)}
            uploadingRefs={uploadingRefs}
            refsInputRef={refsInputRef}
            refsDragOver={refsDragOver}
            setRefsDragOver={setRefsDragOver}
          />
          <PhotoAdvancedSettings mode="refine" />
        </div>

        {/* Статус и запуск — тот же GenerationStatus, что в видео-Refine */}
        <div className="shrink-0 rounded-b-xl border-t border-border px-6 py-3 bg-[var(--surface-1)]/90 backdrop-blur-sm">
          <GenerationStatus
            isGenerating={busy}
            phase={phase}
            progressPercent={percent}
            statusMessage={null}
            error={error}
            onInterrupt={cancel}
            onGenerate={start}
            outputFolder={outputFolder}
            onOutputFolderChange={(f) => setOutputFolder('refine', f)}
            generateLabel={tt('Запустить Refine')}
            generateDisabled={!source}
            onReset={() => { setLastDone(null); setLastError(null) }}
            startedAt={startedAt}
            promptId={myItem?.promptId ?? null}
            stageKind="single"
          />
        </div>
      </aside>

      {/* ═══ Галерея картинок — тот же компонент, что в «Генерации» (правка 1279) ═══ */}
      <section className="flex min-w-0 flex-1 flex-col">
        <PhotoGallery
          photos={visiblePhotos}
          totalCount={folderPhotos.length}
          likedCount={likedCount}
          onlyLiked={onlyLiked}
          onToggleLiked={() => setOnlyLiked((v) => !v)}
          previewSize={previewSize}
          onPreviewSizeChange={changePreviewSize}
          onRefresh={() => void loadPhotos()}
          loading={loadingPhotos}
          /* (правка 1289) тот же просмотр по клику, что в «Генерации
             картинок»; живая карточка прогона — общая (правка 1296), хост её
             не гейтит */
          onOpen={openPhoto}
          /* источник — карточка в контуре; назначается палочкой на карточке */
          pick={galleryPick}
          actions={galleryActions}
          empty={
            <>
              <div>{tt('Картинок пока нет — сгенерируйте их на подвкладке «Генерация».')}</div>
              <div className="text-[12px] text-muted-foreground/70">{tt('Картинки из общей папки и папок проектов')}</div>
            </>
          }
        />
      </section>

      {/* (правка 1289) Просмотр картинки — тот же диалог, что в «Генерации»:
          ←/→ по видимому списку, «На Доску», «Скачать». */}
      <RefViewerDialog
        data={viewer?.data ?? null}
        onOpenChange={(v) => { if (!v) setViewer(null) }}
        nav={viewer && viewer.photoIndex != null
          ? {
              index: viewer.photoIndex,
              total: visiblePhotos.length,
              onPrev: () => stepPhoto(-1),
              onNext: () => stepPhoto(1),
            }
          : undefined}
        onSendToBoard={viewer && viewer.photoIndex != null
          ? () => {
              const f = visiblePhotos[viewer.photoIndex as number]
              if (f) addMediaToBoard({ filename: f.filename, subfolder: f.subfolder || '', source: 'output', mtime: f.mtime })
            }
          : undefined}
      />

      {/* (правка 1286) Монтируем только с выбранной картинкой: иначе на входе
          во вкладку диалог открывался с filePath='' и /api/comfy/meta отвечал
          400 «path is required» — карточка ошибки сразу при заходе в Refine. */}
      {metaPhoto && (
        <MetaDialog
          filePath={photoPath(metaPhoto)}
          filename={metaPhoto.filename}
          onClose={() => setMetaPhoto(null)}
        />
      )}

      {/* «Исправить промпт» — тот же диалог, что в видео-Refine: задание уходит
          в чат вкладки «Изображения», ответ вставляется обратно в поле. */}
      <PromptFixDialog
        open={fixOpen}
        onOpenChange={setFixOpen}
        hint={tt('Промпт и ваше задание уйдут в чат ассистента — ответ можно будет вставить обратно кнопкой «В промпт». Ctrl+Enter — отправить, Esc — отмена.')}
        onSubmit={(req) => requestImprovePrompt(prompt, { mode: 'photo', fixRequest: req })}
      />
    </div>
  )
}
