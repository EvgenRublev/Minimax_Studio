'use client'

/**
 * TileUpscaleView — вкладка «Tile Upscale»: tiled latent upscale готового видео
 * через MMH3UltimateUpscale (монолитная нода: temporal chunks → latent upscale →
 * spatial tiles → per-tile sampling → stitch).
 *
 * Layout как у Refine: слева — параметры + статус, справа — галерея.
 * Источник: drag&drop из галереи или файл с диска.
 *
 * (правка 319) Состояние джоба (promptId/phase/progress/error) и поллинг
 * /api/comfy/status вынесены в модульный tile-upscale-job-store — переживают
 * unmount вкладки и перезагрузку страницы. Обновление галереи — через
 * useGalleryRefresh.bump() из стора (staggered-reload встроен в useVideoGallery).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Grid3x3Icon,
  FileVideoIcon,
} from 'lucide-react'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
// (правка 1197) единый каркас вкладок: цветовой код + примитивы
import { MODE_COLOR } from '@/lib/mode-colors'
import { colorVar } from '@/components/h3/kit/mode'
import { ResetPanelButton, ViewHeader } from '@/components/h3/kit/view'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { SettingSlider } from '@/components/h3/setting-slider' // (правка 461)
import { VideoGalleryGrid, H3_VIDEO_DND_MIME } from '@/components/h3/video-gallery-grid'
import { GenerationStatus } from '@/components/h3/generation-status'
// (правка 719) Превью с полноэкранным просмотром — как на «Генерации».
import { RefPreviewThumb } from '@/components/h3/ref-preview-thumb'
import { useVideoGallery } from '@/components/h3/use-video-gallery'
import { useTileUpscaleTarget, type TileUpscaleSource } from '@/lib/tile-upscale-target-store'
import { useTileUpscaleJob } from '@/lib/tile-upscale-job-store'
import { useGenStore } from '@/lib/gen-store' // (правка 1089) bounded attention — общие настройки
import { uploadInputFile } from '@/lib/upload'
import { useTranslation } from 'react-i18next' // (правка 955)
import { useOutputFolderStore } from '@/lib/output-folder-store' // (правка 997)

export function TileUpscaleView() {
  const { t } = useTranslation() // (правка 955)
  const outputFolder = useOutputFolderStore((s) => s.folders['tile-upscale'] )
  const setOutputFolder = useOutputFolderStore((s) => s.setFolder)

  const storeTarget = useTileUpscaleTarget((s) => s.target)
  const clearStoreTarget = useTileUpscaleTarget((s) => s.clear)
  const source = useTileUpscaleTarget((s) => s.source)
  const setSource = useTileUpscaleTarget((s) => s.setSource)
  // (правка 587) Отзыв предыдущего blob:-URL при замене/удалении источника
  // (паттерн refine-view, правка 345) — URL.createObjectURL утекал.
  const prevSourceUrlRef = useRef<string | null>(null)
  const setSourceSafe = useCallback(
    (next: TileUpscaleSource | null) => {
      const prev = prevSourceUrlRef.current
      if (prev && prev.startsWith('blob:') && prev !== next?.url) {
        try { URL.revokeObjectURL(prev) } catch { /* уже отозван */ }
      }
      prevSourceUrlRef.current = next?.url ?? null
      setSource(next)
    },
    [setSource],
  )
  const sourceRef = useRef<TileUpscaleSource | null>(null)
  sourceRef.current = source

  const params = useTileUpscaleTarget((s) => s.params)
  const patchParams = useTileUpscaleTarget((s) => s.patchParams)
  const resetParams = useTileUpscaleTarget((s) => s.resetParams)

  const [prompt, setPrompt] = useState('')
  // (правка 270) «Дополнительные параметры» — свёрнуты по умолчанию.
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [uploadingSrc, setUploadingSrc] = useState(false)
  // (правка 1112) Зацикленный источник: тайловый апскейл цикл не поддерживает.
  // Читаем флаг `loop` из сайдкара оригинала (у файла с диска меты нет).
  const [srcLooped, setSrcLooped] = useState(false)
  useEffect(() => {
    let cancelled = false
    setSrcLooped(false)
    const s = source
    if (!s || s.inputSource || !s.filename) return
    const metaPath = s.subfolder ? `${s.subfolder}/${s.filename}` : s.filename
    fetch(`/api/comfy/meta?path=${encodeURIComponent(metaPath)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((m) => {
        if (!cancelled && m && (m as { loop?: unknown }).loop === true) setSrcLooped(true)
      })
      .catch(() => { /* нет сайдкара — считаем обычным видео */ })
    return () => { cancelled = true }
  }, [source])
  // (правка 319) Состояние джоба — из модульного стора (переживает unmount).
  const busy = useTileUpscaleJob((s) => s.busy)
  const phase = useTileUpscaleJob((s) => s.phase)
  const progress = useTileUpscaleJob((s) => s.progress)
  const error = useTileUpscaleJob((s) => s.error)
  const promptId = useTileUpscaleJob((s) => s.promptId)
  const startedAt = useTileUpscaleJob((s) => s.startedAt)
  const jobSubmit = useTileUpscaleJob((s) => s.submit)
  const jobCancel = useTileUpscaleJob((s) => s.cancel)
  const jobReset = useTileUpscaleJob((s) => s.reset)

  const gallery = useVideoGallery()

  // Цель из стора галереи
  useEffect(() => {
    if (!storeTarget) return
    const file = gallery.files.find(
      (f) => f.filename === storeTarget.filename && f.subfolder === storeTarget.subfolder,
    )
    if (file) {
      setSourceSafe(file as TileUpscaleSource)
      toast.success(t("Источник: {{p1}}", { p1: file.filename }))
    } else {
      setSourceSafe({
        url: `/api/comfy/file?filename=${encodeURIComponent(storeTarget.filename)}&subfolder=${encodeURIComponent(storeTarget.subfolder)}`,
        filename: storeTarget.filename,
        subfolder: storeTarget.subfolder,
      })
    }
    clearStoreTarget()
  }, [storeTarget, gallery.files, clearStoreTarget, setSourceSafe])

  useEffect(() => {
    setPrompt('')
  }, [source])

  // (правка 274) Клик-выбор файла: <input type='file'> + ref
  const fileInputRef = useRef<HTMLInputElement>(null)
  const VIDEO_EXTS = '.mp4,.m4v,.mov,.mkv,.avi,.webm,.m2ts,.mts,.mxf,.vob,.wmv,.flv,.mpg,.mpeg,.ogv'

  const uploadLocalFile = useCallback(async (file: File) => {
    setUploadingSrc(true)
    try {
      const { path } = await uploadInputFile(file)
      setSourceSafe({
        url: URL.createObjectURL(file),
        filename: file.name,
        subfolder: '',
        inputSource: path,
      })
      toast.success(t("Источник: {{p1}}", { p1: file.name }))
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("Ошибка загрузки видео"))
    } finally {
      setUploadingSrc(false)
    }
  }, [setSourceSafe])

  // (правка 319) Поллинг и staggered-reload галереи вынесены в
  // tile-upscale-job-store (модульный, переживает unmount); обновление
  // галереи — через useGalleryRefresh.bump() по завершении джоба.

  const start = useCallback(async () => {
    const src = sourceRef.current
    if (!src) {
      toast.error(t("Сначала выберите видео-источник"))
      return
    }
    if (uploadingSrc) {
      toast.error(t("Видео ещё загружается"))
      return
    }

    const body: Record<string, unknown> = {
      outputSubfolder: outputFolder,
      ...(src.inputSource
        ? { inputSource: src.inputSource }
        : { sourceFilename: src.filename, sourceSubfolder: src.subfolder ?? '' }),
      prompt: prompt.trim() || undefined,
      seed: -1,
      tileSize: params.tileSize,
      overlap: params.overlap,
      fade: params.fade,
      chunkFrames: params.chunkFrames,
      temporalOverlap: params.temporalOverlap,
      anchorStrength: params.anchorStrength,
      targetResolution: params.targetResolution,
      denoise: params.denoise,
      steps: params.steps,
      tiledDiffusion: params.tiledDiffusion,
      tiledDiffusionMethod: params.tiledDiffusionMethod,
      // (правка 1158) «Детализация» — сила refiner-LoRA Open-Regenerate 2K
      // именно в этом режиме (своё значение, не из gen-store).
      refinerDetail: params.detail,
      // (правка 1089) bounded attention — выбор из общих настроек («Оптимизация VRAM»)
      boundedAttentionMode: useGenStore.getState().video.boundedAttention,
      h3Splitting: useGenStore.getState().video.h3Splitting, // (правка 1313)
      // (правка 1095) token_chunk из общих настроек (0 = 4096)
      boundedTokenChunk: useGenStore.getState().video.boundedTokenChunk,
    }
    await jobSubmit(body)
  }, [prompt, uploadingSrc, params, jobSubmit])

  // (правка 319) Отмена/сброс — через стор (поллинг модульный).
  const cancel = useCallback(() => { void jobCancel() }, [jobCancel])
  const reset = useCallback(() => { jobReset() }, [jobReset])

  const srcThumb = (f: TileUpscaleSource) =>
    f.url.includes('?') ? `${f.url}&width=320` : `${f.url}?width=320`

  const dropHandler = (e: React.DragEvent) => {
    e.preventDefault()
    setDragOver(false)
    const raw = e.dataTransfer.getData(H3_VIDEO_DND_MIME)
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { filename?: string; subfolder?: string }
        setSourceSafe({
          url: `/api/comfy/file?filename=${encodeURIComponent(parsed.filename ?? '')}&subfolder=${encodeURIComponent(parsed.subfolder ?? '')}`,
          filename: parsed.filename ?? '',
          subfolder: parsed.subfolder ?? '',
        })
        toast.success(t("Источник: {{p1}}", { p1: parsed.filename }))
      } catch { toast.error(t("Не удалось прочитать перетащенное видео")) }
      return
    }
    const f = e.dataTransfer.files?.[0]
    if (f) void uploadLocalFile(f)
    else toast.error(t("Нужно видео"))
  }

  return (
    <div
      className="flex h-full w-full min-w-0"
      // (правка 1197) цветовой код вкладки на корне: от него зависят
      // подсветки полей, пилюли и активной секции внутри вкладки
      style={colorVar(MODE_COLOR['tile-upscale'])}
    >
      {/* ═══ Панель параметров ═══ */}
      <aside className="w-[390px] shrink-0 my-3 ml-3 mr-2 rounded-xl border border-border bg-[var(--surface-1)] flex flex-col overflow-hidden">
        <div className="flex-1 overflow-y-auto px-8 py-5 ui-stack">
        {/* (правка 1197) общая шапка вкладки: иконка в цветовом коде самой
            вкладки (MODE_COLOR), а не зашитный pink/violet; подсказка —
            в actions, группы параметров делит hairline контейнера .ui-stack. */}
        <ViewHeader
          compact
          mode="tile-upscale"
          icon={Grid3x3Icon}
          title={'Tile Upscale'}
          actions={
            <ResetPanelButton
              label={t("Сбросить настройки панели")}
              onClick={() => {
                resetParams()
                toast.success(t("Настройки сброшены к значениям по умолчанию"))
              }}
            />
          }
        />


          {/* Источник */}
          <div className="space-y-2">
            <Label className="text-xs text-muted-foreground font-medium">{t("Источник")}</Label>
            {source ? (
              <div
                onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
                onDragLeave={() => setDragOver(false)}
                onDrop={dropHandler}
                className={cn(
                  'flex items-center gap-3 rounded-lg border bg-[var(--surface-2)] p-2 transition-all',
                  dragOver ? 'border-mode ring-1 ring-mode/50' : 'border-border',
                )}
              >
                {/* (правка 460) Превью: src — САМО видео (source.url), а не
                    srcThumb(...): URL с &width=320 отдаёт JPEG-постер, и <video>
                    показывал чёрный квадрат. JPEG-постер уходит в poster=
                    (мгновенная отрисовка), первый кадр — через preload="metadata"
                    + muted (WebView2). У blob:-URL (файл с диска) постера нет.
                    (правка 719) Клик — просмотр во весь экран. */}
                <RefPreviewThumb
                  kind="video"
                  name={source.filename}
                  url={source.url}
                  className="w-20 h-12 rounded object-cover bg-black shrink-0"
                  title={t("Открыть исходное видео во весь экран")}
                >
                  <video
                    src={source.url}
                    poster={source.url.startsWith('blob:') ? undefined : srcThumb(source)}
                    preload="metadata"
                    muted
                    playsInline
                    className="w-full h-full object-cover"
                  />
                </RefPreviewThumb>
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-medium text-foreground truncate">{source.filename}</p>
                  {uploadingSrc && <p className="text-[10px] text-mode">{t("загрузка…")}</p>}
                </div>
                {!busy && (
                  <button onClick={() => setSourceSafe(null)}
                    className="text-[10px] text-muted-foreground hover:text-foreground shrink-0">
                    {t("убрать")}
                  </button>
                )}
              </div>
            ) : (
              <div
                onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
                onDragLeave={() => setDragOver(false)}
                onDrop={dropHandler}
                // (правка 274) Клик по полю — выбор файла с диска
                onClick={() => fileInputRef.current?.click()}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInputRef.current?.click() } }}
                className={cn(
                  'flex items-center gap-2 rounded-lg border border-dashed p-3 text-xs text-muted-foreground transition-all cursor-pointer',
                  dragOver ? 'border-mode bg-mode/10' : 'border-border hover:border-mode/40 hover:bg-[var(--surface-2)]',
                )}
              >
                <FileVideoIcon className="w-4 h-4 shrink-0" />
                <span>{t("Кликните для выбора, перетащите карточку из галереи или файл с диска")}</span>
              </div>
            )}
            {/* (правка 1112) Предупреждение: цикл в тайловом апскейле не работает. */}
            {srcLooped && (
              <p className="text-[11px] leading-snug text-warning">
                {t("Источник зациклен: в тайловом апскейле цикл не поддерживается — стык «конец → начало» может нарушиться. Для зацикленных видео используйте Refine «Целым».")}
              </p>
            )}
            {/* (правка 274) Скрытый input — клик-выбор видео с диска */}
            <input
              ref={fileInputRef}
              type="file"
              accept={VIDEO_EXTS}
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0]
                if (f) void uploadLocalFile(f)
                e.target.value = ''
              }}
            />
          </div>

          {/* (правка 270) Основные параметры: разрешение + шаги в одну
              строку, денойз ниже. Остальные (тайлы/overlap/temporal) —
              в «Дополнительные параметры» (паттерн из generate-view).
              (правка 462) Сырые <select> заменены на общий Select из
              @/components/ui/select (эталон вкладки «Генерация»). */}
          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">{t("Разрешение")}</Label>
              <Select
                value={String(params.targetResolution)}
                onValueChange={(v) => patchParams({ targetResolution: parseInt(v, 10) })}
                disabled={busy}
              >
                <SelectTrigger className="w-full h-9 bg-[var(--surface-2)] border-border text-sm rounded-md">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className="bg-[var(--surface-3)] border-border">
                  {[720, 1080, 1440, 2160].map((n) => <SelectItem key={n} value={String(n)}>{n}p</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">{t("Шаги")}</Label>
              <Select
                value={String(params.steps)}
                onValueChange={(v) => patchParams({ steps: parseInt(v, 10) })}
                disabled={busy}
              >
                <SelectTrigger className="w-full h-9 bg-[var(--surface-2)] border-border text-sm rounded-md">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className="bg-[var(--surface-3)] border-border">
                  {[2, 3, 4, 5, 6, 8].map((n) => <SelectItem key={n} value={String(n)}>{n}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          </div>

          <SettingSlider
            label={t("Денойз")}
            labelTitle="Насколько сильно модель перерисовывает картинку при апскейле. Меньше — результат ближе к исходнику, больше — больше новых деталей."
            value={params.denoise}
            min={0.05}
            max={1}
            step={0.05}
            onChange={(v) => patchParams({ denoise: v })}
            formatValue={(v) => v.toFixed(2)}
            disabled={busy}
          />

          {/* (правка 1158) Детализация — сила refiner-LoRA Open-Regenerate 2K,
              тот же ползунок, что в Refine и в Pass 2, но значение своё.
              Держим в основных параметрах (не в «Дополнительных»): это рычаг
              качества, а не тонкая настройка тайлов. */}
          <SettingSlider
            label={t("Детализация")}
            labelTitle={t(
              "Сила refiner-LoRA Open-Regenerate 2K при тайловом апскейле: выше — больше микродетализации и резкости, ниже — мягче и ближе к исходнику. По умолчанию 50%: на полной силе лора перешарпивает кожу и ткани. 0% — лора не подключается вовсе и не тратит VRAM. Работает вместе с «Денойз»: без денойза новых деталей не появляется, поэтому при 0.05–0.1 держите 30–70%. Значение отдельное — ползунки в Refine и Pass 2 не меняются.",
            )}
            value={Math.round(params.detail * 100)}
            min={0}
            max={200}
            step={5}
            onChange={(v) => patchParams({ detail: v / 100 })}
            formatValue={() => `${Math.round(params.detail * 100)}%`}
            disabled={busy}
          />

          {/* (правка 270) Дополнительные параметры — тайлы, перекрытия, temporal. */}
          <div className="space-y-2">
            <button
              type="button"
              onClick={() => setShowAdvanced(!showAdvanced)}
              className="w-full flex items-center justify-between px-3 py-2 rounded-lg bg-[var(--surface-2)] border border-border hover:border-mode/30 transition-all text-left"
            >
              <span className="text-xs font-medium text-muted-foreground">{t("Дополнительные параметры")}</span>
              <span className={cn('text-[10px] text-muted-foreground transition-transform', showAdvanced && 'rotate-180')}>▼</span>
            </button>

            {showAdvanced && (
              <div className="space-y-3 pl-1">
                {/* (правка 1272) Tiled Diffusion: per-step смешивание тайлов.
                    Режим отдельный: при ВКЛ пространственный сплит из графа
                    убирается (так требует пак), «Фейд» и «Перекрытие» в этом
                    режиме не участвуют — геометрию задаёт сам патч модели. */}
                <div className="space-y-1">
                  <Label
                    className="text-xs text-muted-foreground"
                    title={t("На каждом шаге кадр нарезается на тайлы, все тайлы считаются по одним шагам и одному шуму, а их предсказания смешиваются в общий буфер — стыки тайлов перестают мерцать. Режим экспериментальный: работает медленнее (тайлы считаются по очереди), память не экономит и не совмещается с картами контроля и масками.")}
                  >
                    {t("Tiled Diffusion (швы без мерцания)")}
                  </Label>
                  <Select
                    value={params.tiledDiffusion ? 'on' : 'off'}
                    onValueChange={(v) => patchParams({ tiledDiffusion: v === 'on' })}
                    disabled={busy}
                  >
                    <SelectTrigger className="w-full h-9 bg-[var(--surface-2)] border-border text-sm rounded-md">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="bg-[var(--surface-3)] border-border">
                      <SelectItem value="off">{t("Выкл (обычный режим)")}</SelectItem>
                      <SelectItem value="on">{t("Вкл (экспериментально, медленнее)")}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                {/* Тайл: размер задаёт пользователь, количество — авто */}
                <div className="grid grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <Label
                      className="text-xs text-muted-foreground"
                      title={t("Размер кусочков, на которые делится кадр при обработке. Сколько их понадобится — посчитается автоматически.")}
                    >
                      {t("Тайл (px)")}
                    </Label>
                    <Select
                      value={String(params.tileSize)}
                      onValueChange={(v) => patchParams({ tileSize: parseInt(v, 10) })}
                      disabled={busy}
                    >
                      <SelectTrigger className="w-full h-9 bg-[var(--surface-2)] border-border text-sm rounded-md">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent className="bg-[var(--surface-3)] border-border">
                        {[512, 640, 768, 896, 1024].map((n) => <SelectItem key={n} value={String(n)}>{n}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                {/* Overlap + Fade */}
                <div className="grid grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <Label className="text-xs text-muted-foreground">{t("Перекрытие (px)")}</Label>
                    <Select
                      value={String(params.overlap)}
                      onValueChange={(v) => patchParams({ overlap: parseInt(v, 10) })}
                      disabled={busy}
                    >
                      <SelectTrigger className="w-full h-9 bg-[var(--surface-2)] border-border text-sm rounded-md">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent className="bg-[var(--surface-3)] border-border">
                        {[64, 96, 128, 192, 256].map((n) => <SelectItem key={n} value={String(n)}>{n}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs text-muted-foreground">{t("Фейд (px)")}</Label>
                    <Select
                      value={String(params.fade)}
                      onValueChange={(v) => patchParams({ fade: parseInt(v, 10) })}
                      disabled={busy}
                    >
                      <SelectTrigger className="w-full h-9 bg-[var(--surface-2)] border-border text-sm rounded-md">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent className="bg-[var(--surface-3)] border-border">
                        {[32, 48, 64, 96, 128].map((n) => <SelectItem key={n} value={String(n)}>{n}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                {/* Temporal */}
                <div className="grid grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <Label className="text-xs text-muted-foreground">{t("Кусок (кадры)")}</Label>
                    <Select
                      value={String(params.chunkFrames)}
                      onValueChange={(v) => patchParams({ chunkFrames: parseInt(v, 10) })}
                      disabled={busy}
                    >
                      <SelectTrigger className="w-full h-9 bg-[var(--surface-2)] border-border text-sm rounded-md">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent className="bg-[var(--surface-3)] border-border">
                        {[102, 136, 170, 204, 272].map((n) => <SelectItem key={n} value={String(n)}>{n} (~{Math.round(n/24*10)/10}{t("с)")}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs text-muted-foreground">{t("Overlap (кадры)")}</Label>
                    <Select
                      value={String(params.temporalOverlap)}
                      onValueChange={(v) => patchParams({ temporalOverlap: parseInt(v, 10) })}
                      disabled={busy}
                    >
                      <SelectTrigger className="w-full h-9 bg-[var(--surface-2)] border-border text-sm rounded-md">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent className="bg-[var(--surface-3)] border-border">
                        {[17, 34, 51, 68].map((n) => <SelectItem key={n} value={String(n)}>{n}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              </div>
            )}
          </div>

        </div>

        {/* Статус */}
        {/* (правка 475) панель статуса/превью — surface-1, в цвет панели настроек */}
        <div className="shrink-0 rounded-b-xl border-t border-border px-6 py-3 bg-[var(--surface-1)]/90 backdrop-blur-sm">
          <GenerationStatus
            isGenerating={busy}
            phase={phase}
            progressPercent={progress}
            statusMessage={null}
            error={error}
            onInterrupt={cancel}
            onGenerate={start}
            outputFolder={outputFolder}
            onOutputFolderChange={(f) => setOutputFolder('tile-upscale', f)}
            generateLabel={t("Запустить Tile Upscale")}
            generateDisabled={!source}
            onReset={reset}
            startedAt={startedAt}
            promptId={promptId}
            // (правка 478) свой вид стадии — метка «Tile Upscale», а не «Refine»
            stageKind="tile"
          />
        </div>
      </aside>

      {/* ═══ Галерея ═══ */}
      <section className="flex-1 min-w-0 flex flex-col overflow-hidden">
        <div className="flex-1 min-h-0 overflow-y-auto px-3 pb-3">
          <VideoGalleryGrid
            folder={outputFolder}
            files={gallery.files}
            loading={gallery.loading}
            onRefresh={() => void gallery.load()}
            onDeleteFile={gallery.deleteFile}
            onToggleLike={gallery.toggleLike}
            emptyHint="Результаты Tile Upscale появятся здесь"
          />
        </div>
      </section>
    </div>
  )
}
