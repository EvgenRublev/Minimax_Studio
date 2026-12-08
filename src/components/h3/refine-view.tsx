'use client'

/**
 * RefineView — вкладка «Refine»: генеративный v2v-апскейл готового видео
 * (латентная схема Pass 2: VAEEncode исходника → LatentUpscaler3D →
 * короткий проход по сигма-лестнице вкладки «Генерация»).
 *
 * Сценарий: пользователь генерирует драфты в низком разрешении (дёшево),
 * удачный клип выбирает здесь — и получает ту же сцену в 720p/1080p:
 * исходник кодируется в латент H3 в СВОЁМ разрешении, латент
 * растягивается 3D-апскейлером до цели, и модель дорисовывает
 * детализацию за 3–5 шагов (как Pass 2 генерации, без guide-токенов —
 * потому в разы быстрее старой LMS-схемы).
 *
 * Layout как у вкладки «Генерация»:
 *  • слева — панель параметров: источник, цель, профиль прохода, кнопка
 *    запуска и карточка статуса; промпт видео из галереи подаётся из его
 *    метаданных автоматически и в UI не показывается. Для файлов с диска
 *    (метаданных нет) показывается блок ручного ввода промпта и
 *    картинок-референсов (правка 509);
 *  • справа — общая галерея: результат падает туда же. Источник задаётся
 *    drag&drop карточки/файла в поле «Источник» слева или кнопкой
 *    «В Refine» на карточках галереи.
 *
 * Сервер делает всё сам: /api/comfy/refine копирует output→input,
 * пробит исходник (ffprobe), собран workflow и отправлен в ComfyUI.
 * Прогресс — тем же прогресс-трекером (/api/comfy/progress), статус —
 * /api/comfy/status; отмена — /api/comfy/cancel.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { H3_VIDEO_DND_MIME } from './video-gallery-grid'
import {
  Wand2Icon,
  FileVideoIcon,
  UploadIcon,
  XIcon,
  WandSparklesIcon,
  Trash2Icon,
} from 'lucide-react'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
// (правка 1197) цветовой код вкладки на корне: от него зависят подсветки полей и пилюли
import { MODE_COLOR } from '@/lib/mode-colors'
import { colorVar } from '@/components/h3/kit/mode'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { VideoGalleryGrid, type VideoGalleryFile } from '@/components/h3/video-gallery-grid'
// (правка 1197) Каркас вкладок: общая шапка и сегментированные переключатели.
import { Segmented, ViewHeader } from '@/components/h3/kit/view'
import { PromptFixDialog } from '@/components/h3/prompt-editor-dialog' // (правка 691) «Исправить промпт» из поля
import { requestImprovePrompt } from '@/hooks/use-improve-prompt' // (правка 691) задание → чат ассистента
import { usePasteImageFiles } from '@/hooks/use-paste-image-files' // (правка 1006)
import { GenerationStatus } from '@/components/h3/generation-status'
// (правка 719) Превью рефов с полноэкранным просмотром — как на «Генерации».
import { RefPreviewThumb } from '@/components/h3/ref-preview-thumb'
// (правка 908) Общий кроп картинок-референсов (загрузка PNG + поля оригинала).
import { applyCropToRef, comfyInputUrl, cropOriginalSrc } from '@/lib/crop'
// (правка 1175) полоса «Ассеты (RefMod)» + снимок выбора в задачу очереди
import { RefModStrip } from '@/components/h3/refmod-strip'
import { normalizeMetaMods, refModsForSubmit, useRefModSelection } from '@/lib/refmod-selection-store'
import { SettingSlider } from '@/components/h3/setting-slider' // (правка 458)
// (правка 723) Пресет Pass 2 и показ фактической лестницы сигм: маленький модуль
// без импортов — шаблон воркфлоу (95 КБ) в клиентский бандл не тянем.
import {
  REFINE_CHUNKS_SIGMA,
  REFINE_PASS2_SIGMA,
  REFINE_PASS2_STEPS,
  refineSigmaLadder,
} from '@/lib/comfy/refine-sigmas'
import { useVideoGallery } from '@/components/h3/use-video-gallery'
import { useRefineTarget, type RefineSource } from '@/lib/refine-target-store'
// (правка 1164) Тиры 1440p/2160p и их границы по VRAM — общий справочник + замер памяти.
import { isTierAvailable, tierMinVramGb } from '@/lib/comfy/resolution-tiers'
import { useGpuVram } from '@/hooks/use-gpu-vram'
import { useMontageReturn } from '@/lib/montage-return-store' // (правка 857)
import {
  enqueueRefine,
  cancelActiveRefines,
  sweepOrphanRefineItems,
} from '@/lib/refine-queue'
import { useGenQueue, type QueueItem } from '@/lib/gen-queue-store'
import { useGenStore } from '@/lib/gen-store' // (правка 407) veda-настройки
import { uploadInputFile } from '@/lib/upload'
import { useTranslation } from 'react-i18next' // (правка 955)
import { useOutputFolderStore } from '@/lib/output-folder-store' // (правка 997)

type Phase = 'idle' | 'submitting' | 'queued' | 'running' | 'done' | 'error'

/** (правка 1058) Размеры тайлов Tessera — кратно 64 px: на полуразмерном
 *  референсе это ровно один DiT-патч, поэтому кропы референсов режутся
 *  точно (без latent-интерполяции и предупреждения «RESAMPLED»). */
const TILE_SIZES = [512, 576, 640, 704, 768, 832, 896, 960, 1024] as const

export function RefineView() {
  const { t } = useTranslation() // (правка 955)
  const outputFolder = useOutputFolderStore((s) => s.folders.refine )
  const setOutputFolder = useOutputFolderStore((s) => s.setFolder)

  // ── Источник: из стора (кнопка «В Refine» в галерее) или клик в ленте ──
  const storeTarget = useRefineTarget((s) => s.target)
  const clearStoreTarget = useRefineTarget((s) => s.clear)
  // Источник и параметры — в сторе: вкладка размонтируется при переключении
  // (key={activeTab}), локальный useState терялся — кнопка запуска после
  // возврата на вкладку была недоступна, источник приходилось кидать заново.
  const source = useRefineTarget((s) => s.source)
  const setSource = useRefineTarget((s) => s.setSource)

  // (правка 857) источник пришёл из монтажки («В Refine» с клипа) — после
  // готовности результат вернётся и заменит этот клип на таймлайне
  const pendingMontage = useMontageReturn((s) => s.pending)
  const backToMontage =
    !!source &&
    !source.inputSource &&
    Object.values(pendingMontage).some(
      (p) => p.filename === source.filename && (p.subfolder || '') === (source.subfolder || ''),
    )
  const sourceRef = useRef<RefineSource | null>(null)
  sourceRef.current = source

  // (правка 345) blob-URL источника с диска живёт в persist-сторе —
  // отзываем его при замене/удалении источника, иначе утечка на каждый файл.
  const revokeSourceUrl = useCallback((s: RefineSource | null) => {
    if (s?.url?.startsWith('blob:')) {
      try { URL.revokeObjectURL(s.url) } catch { /* уже отозван */ }
    }
  }, [])

  const params = useRefineTarget((s) => s.params)
  const patchParams = useRefineTarget((s) => s.patchParams)
  // (правка 1058) Ручки тайлового режима — отдельный объект в сторе.
  const patchTesseraParams = useRefineTarget((s) => s.patchTesseraParams)
  const resetTesseraParams = useRefineTarget((s) => s.resetTesseraParams)
  const { target, steps, strength, mode, chunkSec, tessera, tesseraParams, refDetail, targetMp, detail } = params // (правка 1153) detail — refiner-LoRA
  // (правка 1164) Цели 1440p/2160p помечаются по объёму VRAM: ниже порога
  // прогон почти наверняка уходит в shared memory. Не прячем — пользователь
  // может ждать (окна «Частями» режут пик) или у него короткий клип.
  const gpu = useGpuVram()
  const gpuGb = gpu?.gb ?? null
  // (правка 1058) «Параметры тайлов» свёрнуты: дефолты = рецепт 1057.
  const [showTesseraAdvanced, setShowTesseraAdvanced] = useState(false)

  // (правка 509) Промпт — в сторе (переживает переключение вкладок);
  // вводится вручную для источников с диска (у них нет .meta.json).
  const prompt = useRefineTarget((s) => s.prompt)
  const setPrompt = useRefineTarget((s) => s.setPrompt)
  // (правка 691) Диалог «Исправить промпт» из поля — задание уходит в
  // generate-чат (у refine-режима своего чата нет, правка 559).
  const [fixOpen, setFixOpen] = useState(false)
  // (правка 509) Пользовательские референсы для источника с диска.
  const userRefs = useRefineTarget((s) => s.userRefs)
  // (правка 908) Обновление полей референса после кропа.
  const patchUserRef = useRefineTarget((s) => s.patchUserRef)
  const [uploadingRefs, setUploadingRefs] = useState(false)
  const refsInputRef = useRef<HTMLInputElement>(null)
  const [refsDragOver, setRefsDragOver] = useState(false)
  // (правка 494) Размеры источника (для предпросчёта пикселей MP-слайдера
  // «Свободное разрешение») — снимаются с превью-видео.
  const [srcDims, setSrcDims] = useState<{ w: number; h: number } | null>(null)

  // (правка 275) Референсы из .meta.json выбранного источника (галерея):
  // какие картинки реально подадутся в conditioning рефайна. У источника с
  // диска (inputSource) сайдкара нет — блок показывает состояние «нет меты».
  type MetaRef = { path: string; role: string }
  const [metaRefs, setMetaRefs] = useState<MetaRef[] | null>(null)
  const [metaLoading, setMetaLoading] = useState(false)
  // (правка 1169) Промпт из сайдкара исходника — показываем его в свёрнутом
  // виде и даём открыть/отредактировать: пустое поле = «как в метаданных».
  const [metaPromptText, setMetaPromptText] = useState('')
  const [promptOpen, setPromptOpen] = useState(false)
  // (правка 1169) Сколько слотов <Picture 1..k> занято рефами из метаданных —
  // свои референсы нумеруются после них и вместе с ними упираются в 8.
  const metaRefCount = source && !source.inputSource ? (metaRefs?.length ?? 0) : 0
  // (правка 377) Наличие латента у источника: true → lossless-путь
  // (refine стартует с первозданного латента, без h264+VAE-потерь).
  const [latentOk, setLatentOk] = useState(false)
  // (правка 829) Источник зациклен (флаг loop в его сайдкаре): рефайн
  // автоматически идёт циклической цепочкой — показываем это бейджем.
  const [srcLoop, setSrcLoop] = useState(false)
  useEffect(() => {
    setMetaRefs(null)
    setLatentOk(false)
    setSrcLoop(false)
    setMetaPromptText('')
    setPromptOpen(false)
    if (!source || source.inputSource || !source.filename) {
      // (правка 1178) Источника нет или это файл с диска (сайдкара нет) —
      // наследные ассеты снимаем, чтобы они не висели в следующей пробе.
      useRefModSelection.getState().applyInherited('refine', [])
      return
    }
    const sub = source.subfolder ?? ''
    const p = sub ? `${sub}/${source.filename}` : source.filename
    let cancelled = false
    setMetaLoading(true)
    fetch(`/api/comfy/meta?path=${encodeURIComponent(p)}`)
      .then(async (r) => {
        if (!r.ok) return null // 404 — нет сайдкара: тихо, без тостов
        return (await r.json()) as {
          prompt?: string // (правка 1169) что пойдёт в рефайн из метаданных
          references?: Array<{ type?: string; path?: string; role?: string }>
          minimax_h3_references?: Array<{ type?: string; path?: string; role?: string }>
          /** (правка 1178) ассеты (RefMod), реально подмешанные при генерации */
          applied_refmods?: Array<{ id?: unknown; strength?: unknown }>
          generation_mode?: string
          first_frame?: string | null
          latent_available?: boolean // (правка 377)
          loop?: boolean // (правка 829)
        }
      })
      .then((meta) => {
        if (cancelled) return
        setLatentOk(meta?.latent_available === true)
        setSrcLoop(meta?.loop === true)
        // (правка 1178) Ассеты, которые реально держали внешность оригинала,
        // подставляются в Refine так же, как промпт и картинки-референсы
        // берутся с оригинала. Это обычный выбор: строки видны в полосе, силу
        // можно покрутить, лишнее — убрать. Подставленные строки помечены в
        // сторе, поэтому смена источника снимает именно их, а не всё подряд.
        useRefModSelection.getState().applyInherited('refine', normalizeMetaMods(meta?.applied_refmods))
        // (правка 1169) Промпт оригинала — для предпросмотра и правки.
        setMetaPromptText(typeof meta?.prompt === 'string' ? meta!.prompt!.trim() : '')
        const list = Array.isArray(meta?.references) ? meta!.references!
          : Array.isArray(meta?.minimax_h3_references) ? meta!.minimax_h3_references!
          : []
        const imgRefs = list
          .filter((r) => r?.type === 'image' && typeof r?.path === 'string' && r.path.length > 0)
          .map((r) => ({ path: r.path as string, role: typeof r.role === 'string' ? r.role : '' }))
        // (правка 452) Режим «Кадры»: кадры не пишутся в references, поэтому
        // рефайн flf-видео шёл без якорей внешности. Первый кадр исходника
        // добавляем как реф (в refine-промптах тегов <Picture N> из flf не
        // было — сдвига нумерации для пользователя не происходит).
        const firstFrame =
          meta?.generation_mode === 'flf' && typeof meta.first_frame === 'string' && meta.first_frame
            ? meta.first_frame
            : null
        if (firstFrame && !imgRefs.some((r) => r.path === firstFrame)) {
          imgRefs.unshift({ path: firstFrame, role: 'первый кадр оригинала' })
        }
        // Порядок = порядок слотов <Picture 1..k> (см. правку 315 в refine-template.ts)
        setMetaRefs(imgRefs)
      })
      .catch(() => { if (!cancelled) setMetaRefs([]) })
      .finally(() => { if (!cancelled) setMetaLoading(false) })
    return () => { cancelled = true }
  }, [source])

  // (правка 265) Drag&drop: подсветка зоны источника
  const [dragOver, setDragOver] = useState(false)
  // (правка 265, фикс) Загрузка файла с диска в ComfyUI input/
  const [uploadingSrc, setUploadingSrc] = useState(false)
  // (правка 274) Клик-выбор файла: <input type='file'> + ref
  const fileInputRef = useRef<HTMLInputElement>(null)
  const VIDEO_EXTS = '.mp4,.m4v,.mov,.mkv,.avi,.webm,.m2ts,.mts,.mxf,.vob,.wmv,.flv,.mpg,.mpeg,.ogv'

  // (правка 265, фикс) Файл с диска → /api/comfy/upload (→ input/),
  // серверный refine использует его как inputSource (копия из output не нужна).
  const uploadLocalFile = useCallback(async (file: File) => {
    setUploadingSrc(true)
    try {
      const { path } = await uploadInputFile(file)
      revokeSourceUrl(sourceRef.current) // (правка 345)
      setSource({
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
  }, [revokeSourceUrl])

  // (правка 509) Картинки-референсы для источника с диска — паттерн вкладки
  // ControlNet: upload в ComfyUI input/, превью через /api/comfy/file.
  // Максимум 8: первый кадр исходника займёт девятый слот (refine-template).
  // (правка 1169) Свои референсы теперь можно добавлять и к видео из галереи:
  // они идут ПОСЛЕ рефов из метаданных (теги <Picture 1..k> не сдвигаются).
  const addRefFiles = useCallback(async (files: File[]) => {
    const images = files.filter((f) => /^image\//.test(f.type) || /\.(png|jpe?g|webp|bmp|tiff?)$/i.test(f.name))
    if (!images.length) { toast.error(t("Референсы — только картинки (png, jpg, webp)")); return }
    const room = 8 - metaRefCount - useRefineTarget.getState().userRefs.length
    if (room <= 0) { toast.error(t("Максимум 8 картинок-референсов")); return }
    if (images.length > room) toast.error(t("Максимум 8 референсов — добавлено {{p1}}", { p1: room }))
    setUploadingRefs(true)
    try {
      for (const file of images.slice(0, room)) {
        try {
          const { path } = await uploadInputFile(file)
          useRefineTarget.getState().addUserRefs([{
            id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            path,
            name: file.name,
            previewUrl: `/api/comfy/file?filename=${encodeURIComponent(path)}&type=input&width=200`,
          }])
        } catch (e) {
          toast.error(e instanceof Error ? e.message : t("Ошибка загрузки референса"))
        }
      }
    } finally {
      setUploadingRefs(false)
    }
  }, [metaRefCount])

  // (правка 1006) Ctrl+V на вкладке добавляет картинку в референсы.
  // (правка 1169) Работает и для галереи, и для файла с диска.
  usePasteImageFiles(addRefFiles, Boolean(source))

  const removeRef = useCallback((id: string) => {
    useRefineTarget.getState().removeUserRef(id)
  }, [])

  // ── Статус задачи из общей очереди (правка 261) ──
  const queueItems = useGenQueue((s) => s.items)
  // (правка 335) При нескольких активных refine-задачах карточка показывает
  // предпочтительно ИСПОЛНЯЮЩУЮСЯ (running), а не первую попавшуюся queued.
  const myItem: QueueItem | undefined =
    queueItems.find((i) => i.type === 'refine' && i.status === 'running') ??
    queueItems.find(
      (i) => i.type === 'refine' && (i.status === 'submitting' || i.status === 'queued'),
    )
  const [lastDone, setLastDone] = useState<QueueItem | null>(null)
  const [lastError, setLastError] = useState<QueueItem | null>(null)

  const phase: Phase = myItem
    ? (myItem.status === 'submitting' ? 'submitting' : myItem.status === 'queued' ? 'queued' : 'running')
    : lastDone
      ? 'done'
      : lastError
        ? 'error'
        : 'idle'
  const promptId = myItem?.promptId ?? null
  const percent = myItem ? Math.round((myItem.progressValue / Math.max(myItem.progressMax, 1)) * 100) : lastDone ? 100 : 0
  const error = lastError?.error ?? null
  // (правка 587) startedAt: фактическое время старта (при переходе в running),
  // а не время постановки в очередь — иначе при двух задачах подряд таймер
  // не сбрасывался и показывал суммарное время.
  const startedAt = myItem
    ? (myItem.startedAt ?? myItem.createdAt)
    : (lastDone?.startedAt ?? lastDone?.createdAt ?? null)

  // (правка 261) Чистка orphan-задач после перезагрузки страницы
  useEffect(() => {
    sweepOrphanRefineItems()
  }, [])

  // Следим за завершением/ошибкой refine-задач для отображения статуса
  useEffect(() => {
    for (const it of queueItems) {
      if (it.type !== 'refine') continue
      if (it.status === 'done' && it.completedAt && (!lastDone || it.completedAt > (lastDone.completedAt ?? 0))) {
        setLastDone(it)
      }
      if (it.status === 'error' && (!lastError || (it.completedAt ?? 0) > (lastError.completedAt ?? 0))) {
        setLastError(it)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queueItems])

  const gallery = useVideoGallery()

  // Цель из стора галереи («В Refine»)
  useEffect(() => {
    if (!storeTarget) return
    const file = gallery.files.find(
      (f) => f.filename === storeTarget.filename && f.subfolder === storeTarget.subfolder,
    )
    revokeSourceUrl(sourceRef.current) // (правка 345)
    if (file) {
      setSource(file)
      toast.success(t("Источник: {{p1}}", { p1: file.filename }))
    } else {
      // файл может быть ещё не в списке — берём как есть (url соберём сами)
      setSource({
        url: `/api/comfy/file?filename=${encodeURIComponent(storeTarget.filename)}&subfolder=${encodeURIComponent(storeTarget.subfolder)}`,
        filename: storeTarget.filename,
        subfolder: storeTarget.subfolder,
      })
    }
    clearStoreTarget()
  }, [storeTarget, gallery.files, clearStoreTarget, revokeSourceUrl])

  const busy = !!myItem

  // ── Промпт ──
  // Для видео из галереи промпт и референсы сервер берёт сам из .meta.json
  // сайдкара исходника: есть прикреплённые картинки — они подаются вместе
  // с ОРИГИНАЛЬНЫМ промптом (теги <Picture N> биндятся к картинкам, как в
  // генерации); нет — зачищенный промпт + первый кадр. Поле ввода видно
  // только у файлов с диска (inputSource): сайдкара у них нет.
  useEffect(() => {
    // новый источник — с чистого промпта, чтобы не протекал прошлый
    setPrompt('')
    setSrcDims(null) // (правка 494)
    // (правка 509) и с чистых пользовательских рефов — они привязаны к
    // конкретному исходнику
    useRefineTarget.getState().clearUserRefs()
  }, [source])

  // (правка 261) Опрос статуса/прогресса теперь ведёт раннер refine-queue.ts
  // через useGenQueue — локальный polling больше не нужен.

  // ── (правка 261) Запуск через общую очередь (refine-queue.ts) ──
  // (правка 333) Guard от случайного дабл-клика: enqueueRefine синхронен,
  // поэтому in-flight флаг бессмысленен — игнорируем повторный запуск в
  // течение 1 с после предыдущего. Намеренные повторные запуски не
  // блокируются.
  const lastSubmitAtRef = useRef(0)
  const start = useCallback(async () => {
    const src = sourceRef.current
    if (!src) {
      toast.error(t("Сначала выберите видео-источник"))
      return
    }
    // (правка 587) Дешёвые guard'ы — ДО троттла и очистки статуса: клик во
    // время загрузки источника раньше успевал потратить тротл-окно и стереть
    // карточку только что завершённого результата, ничего не сделав.
    if (uploadingSrc) {
      toast.error(t("Видео ещё загружается — дождитесь завершения"))
      return
    }
    if (Date.now() - lastSubmitAtRef.current < 1000) return // (правка 333)
    lastSubmitAtRef.current = Date.now()
    setLastDone(null)
    setLastError(null)

    // (правка 1175) Ассеты (RefMod) для снимка задачи: выбор живёт в общем
    // сторе, в deps этот хук не нужен — задача снапшотится целиком.
    const refModsSel = refModsForSubmit('refine')
    const task = {
      // (правка 1040) «Частями» — один непрерывный латентный проход с
      // официальными Context Windows ComfyUI. «Целиком» остаётся без окон.
      mode: 'whole' as const,
      windowed: mode === 'chunks',
      // (правка 1057) «по тайлам» — только поверх «Частями»
      ...(mode === 'chunks' && tessera ? { tessera: true, tesseraParams } : {}),
      outputSubfolder: outputFolder,
      source: { filename: src.filename, subfolder: src.subfolder ?? '' },
      ...(src.inputSource ? { inputSource: src.inputSource } : {}),
      target: target === 'same' ? 'same' as const : target === 'free' ? 'free' as const : parseInt(target, 10),
      ...(target === 'free' ? { targetMp } : {}), // (правка 494)
      steps: parseInt(steps, 10),
      sigmaStart: strength,
      refinerDetail: detail, // (правка 1153) сила refiner-LoRA (ползунок «Детализация»)
      seed: -1, // всегда случайный (правка: поле Seed убрано из UI)
      prompt: prompt.trim() ? prompt.trim() : '',
      // (правка 509) Референсы от пользователя (актуальны для источника
      // с диска; галерейный путь сервером игнорируется — там рефы из меты)
      ...(userRefs.length > 0 && { refImages: userRefs.map((r) => r.path) }),
      // (правка 1175) Ассеты (RefMod): полоса под референсами. Читаем стор в
      // момент снимка задачи — выбор не нужен в deps, снапшот и так заморожен.
      ...(refModsSel ? { refMods: refModsSel } : {}),
      // (правка 1176) общий флаг подсказки — снимается вместе с задачей
      ...(refModsSel ? { refModHint: useRefModSelection.getState().hint } : {}),
      chunkSeconds: parseInt(chunkSec, 10),
      // (правка 1057) 3D-апскейлер для пластинки тайлового тракта — общая настройка
      latentUpscaler3D: useGenStore.getState().video.latentUpscaler3D,
      // (правка 1262) бэкенд апскейлера и резкость — из настроек программы
      latentUpscalerBackend: useGenStore.getState().video.latentUpscalerBackend,
      latentUpscalerSharpness: useGenStore.getState().video.latentUpscalerSharpness,
      refImageSize: refDetail, // (правка 276)
      // (правка 968) оптимизации памяти — из общих настроек, как в Generate
      lowVramAttention: useGenStore.getState().video.lowVramAttention,
      chunkFeedForward: useGenStore.getState().video.chunkFeedForward,
      chunkFFChunks: useGenStore.getState().video.chunkFFChunks,
      chunkFFThreshold: useGenStore.getState().video.chunkFFThreshold,
      // (правка 1089) bounded attention — тот же выбор, что на «Генерации»
      boundedAttentionMode: useGenStore.getState().video.boundedAttention,
      // (правка 1095) head_chunks / token_chunk — общие для всех вкладок
      lowVramHeadChunks: useGenStore.getState().video.lowVramHeadChunks,
      boundedTokenChunk: useGenStore.getState().video.boundedTokenChunk,
      // (правка 407) Veda-настройки из общих настроек программы (gen-store)
      ...(useGenStore.getState().video.vedaAttention === true && {
        vedaAttention: true,
        vedaGeneratedSparsity: useGenStore.getState().video.vedaGeneratedSparsity,
        vedaReferenceSparsity: useGenStore.getState().video.vedaReferenceSparsity,
        vedaFullAttentionLayers: useGenStore.getState().video.vedaFullAttentionLayers,
        vedaFullAttentionSteps: useGenStore.getState().video.vedaFullAttentionSteps,
        vedaVerbose: useGenStore.getState().video.vedaVerbose,
      }),
      // (правка 466) Sol-Attn + настройки ноды из общих настроек программы
      ...(useGenStore.getState().video.sparseAttention === true && {
        sparseAttention: true,
        sparseTau: useGenStore.getState().video.sparseTau,
        sparseStartPercent: useGenStore.getState().video.sparseStartPercent,
        sparseEndPercent: useGenStore.getState().video.sparseEndPercent,
        sparseMinTokens: useGenStore.getState().video.sparseMinTokens,
        sparseExtraTokens: useGenStore.getState().video.sparseExtraTokens,
      }),
    }
    enqueueRefine(task)
    toast.info(t("Refine поставлен в очередь: {{p1}}", { p1: src.filename }))
  }, [mode, target, targetMp, steps, strength, detail, prompt, chunkSec, tessera, tesseraParams, uploadingSrc, refDetail, userRefs])

  const cancel = useCallback(async () => {
    await cancelActiveRefines()
    toast.info(t("Refine отменён"))
  }, [])

  const reset = useCallback(() => {
    setLastDone(null)
    setLastError(null)
  }, [])

  const srcThumb = (f: VideoGalleryFile) =>
    f.url.includes('?') ? `${f.url}&width=320` : `${f.url}?width=320`

  return (
    <div className="flex h-full w-full min-w-0" style={colorVar(MODE_COLOR.refine)}>
      {/* ═══ Панель параметров ═══ */}
      <aside className="w-[390px] shrink-0 border-r border-border bg-[var(--surface-1)] flex flex-col">
        {/* (правка 1197) Шапка вкладки — общий примитив: метка в цветовом коде
            режима (Refine — зелёный), заголовок, без градиентной плашки и без
            цветной тени. Группы параметров разделяет hairline (`.ui-stack`),
            а не рамка у каждой: колонка читается как один список настроек. */}
        <ViewHeader compact mode="refine" icon={Wand2Icon} title="Refine" />
        <div className="flex-1 overflow-y-auto p-4 ui-stack">
          {/* Источник */}
          <div className="space-y-2">
            {/* (правка 459) Лейблы/селекты панели приведены к эталону вкладки
                «Генерация»: Label text-xs text-muted-foreground font-medium,
                SelectTrigger h-9 bg-[var(--surface-2)] text-sm. */}
            <Label className="text-xs text-muted-foreground font-medium">{t("Источник")}</Label>
            {source ? (
              <div
                onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault()
                  setDragOver(false)
                  const raw = e.dataTransfer.getData(H3_VIDEO_DND_MIME)
                  if (raw) {
                    try {
                      const parsed = JSON.parse(raw) as { filename?: string; subfolder?: string }
                      revokeSourceUrl(sourceRef.current) // (правка 345)
                      setSource({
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
                }}
                className={cn(
                  'flex items-center gap-3 rounded-lg border bg-[var(--surface-2)] p-2 transition-all',
                  dragOver ? 'border-mode ring-1 ring-mode/50' : 'border-border',
                )}
              >
                {/* (правка 457) Превью: src — САМО видео (source.url), а не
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
                    onLoadedMetadata={(e) => {
                      const v = e.currentTarget
                      if (v.videoWidth > 0 && v.videoHeight > 0) {
                        setSrcDims({ w: v.videoWidth, h: v.videoHeight })
                      }
                    }}
                    className="w-full h-full object-cover"
                  />
                </RefPreviewThumb>
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-medium text-foreground truncate">
                    {source.filename}
                  </p>
                  {uploadingSrc && (
                    <p className="text-[10px] text-mode">{t("загрузка…")}</p>
                  )}
                </div>
                {!busy && (
                  <button
                    onClick={() => { revokeSourceUrl(sourceRef.current); setSource(null) }} // (правка 345)
                    className="text-[10px] text-muted-foreground hover:text-foreground shrink-0"
                  >
                    {t("убрать")}
                  </button>
                )}
              </div>
            ) : (
              <div
                onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault()
                  setDragOver(false)
                  const raw = e.dataTransfer.getData(H3_VIDEO_DND_MIME)
                  if (raw) {
                    try {
                      const parsed = JSON.parse(raw) as { filename?: string; subfolder?: string }
                      revokeSourceUrl(sourceRef.current) // (правка 345)
                      setSource({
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
                }}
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

          {/* (правка 368) Куда сохранится результат: сервер кладёт рефайн
              в папку оригинала (правка 366); файл с диска — общая папка. */}
          {source && (
            <p className="text-[10px] text-muted-foreground/60 -mt-2">
              {t("Папка результата:")}{' '} {source.inputSource ? t("общая") : t("{{p1}} (по оригиналу)", { p1: source.subfolder || 'общая' })}
            </p>
          )}

          {/* (правка 829) Источник — цикл: рефайн соберёт его заново по
              цикличной цепочке (Loop после сэмплера + Loop Decode), поэтому
              в mp4 снова попадёт ровно один цикл. */}
          {source && !source.inputSource && srcLoop && (
            <p
              className="text-[10px] -mt-1 flex items-center gap-1.5 text-mode/90"
              title={mode === 'whole'
                ? t("Исходник помечен как зацикленный: рефайн добавит 5 кадров хвоста, сэмплер получит обёрнутый контекст, а декод отдаст ровно один цикл — стык «конец → начало» сохранится.")
                : t("В режиме «Частями» цикл не поддерживается: окна режутся независимо, стык не собрать. Рефайн пойдёт обычным проходом.")}
            >
              <span className="inline-block h-1.5 w-1.5 rounded-full bg-loop" />
              {mode === 'whole'
                ? t("Зациклено ✓ — рефайн сохранит цикл")
                : t("Зациклено — в «Частями» цикл не сохраняется")}
            </p>
          )}

          {/* (правка 857) источник взят с таймлайна «Монтаж» — результат
              подменит тот клип (подрезки и настройки сохранятся) */}
          {backToMontage && (
            <p
              className="text-[10px] -mt-1 flex items-center gap-1.5"
              style={{ color: MODE_COLOR.montage }}
              title={t("Клип отправлен в Refine из монтажки: когда генерация закончится, вернись на вкладку «Монтаж» — чистовик заменит этот клип, его подрезка и настройки останутся на месте.")}
            >
              <span className="inline-block h-1.5 w-1.5 rounded-full bg-current" />
              {' '}{t("Клип из монтажки — результат вернётся и заменит его")}
            </p>
          )}

          {/* (правка 377) Бейдж «латент ✓»: источник несёт сохранённый
              AV-латент генерации → рефайн пойдёт по lossless-пути (без
              h264-декода и повторного VAEEncode) — в ОБОИХ режимах:
              «Целый» и «Частями» (правка 382: окна режутся токенами
              латента). Показываем только при наличии латента: его
              отсутствие — обычный mp4-путь (старые файлы, чужие видео).
              (правка 829) У зацикленных роликов латента нет — бейдж не
              показываем, чтобы не обещать lossless-путь. */}
          {source && !source.inputSource && latentOk && !srcLoop && (
            <p
              className="text-[10px] -mt-1 flex items-center gap-1.5 text-success/90"
              title={
                mode === 'whole'
                  ? t("Рефайн стартует с первозданного латента генерации — без потерь от h264 и повторного VAE-кодирования")
                  : t("Окна режима «Частями» режутся токенами прямо из латента генерации — без потерь на кодировании")
              }
            >
              <span className="inline-block h-1.5 w-1.5 rounded-full bg-success" />
              {' '}{t("Латент ✓ — рефайн без потерь")}
            </p>
          )}

          {/* (правка 509) Промпт. У файла с диска метаданных нет — поле ввода
              сразу видно. У видео из галереи промпт берётся из сайдкара, но
              (правка 1169) его можно открыть и отредактировать: пустое поле
              по-прежнему означает «как в метаданных». */}
          {source && (
            <div className={cn('space-y-2', source.inputSource && 'rounded-lg border border-mode/30 bg-mode/5 p-2.5')}>
              <Label
                className="text-xs text-muted-foreground font-medium"
                title={source.inputSource
                  ? t("У файла с диска нет сохранённых метаданных — опишите сцену сами и, при желании, добавьте картинки-якоря (персонаж, локация, стиль).")
                  : t("Промпт берётся из метаданных оригинала. Откройте поле, чтобы посмотреть и поправить его: теги <Picture N> продолжают указывать на те же картинки.")}
              >
                {source.inputSource ? t("Промпт и референсы") : t("Промпт для рефайна")}
              </Label>
              {!source.inputSource && !promptOpen && !prompt.trim() ? (
                <div className="rounded-lg border border-border bg-[var(--surface-2)] px-2.5 py-2 space-y-1.5">
                  <p
                    className="text-[10px] leading-snug text-muted-foreground whitespace-pre-wrap break-words line-clamp-3"
                    title={metaPromptText || undefined}
                  >
                    {metaLoading
                      ? t("Чтение метаданных…")
                      : metaPromptText || t("В метаданных промпта нет — пойдёт универсальный промпт детализации.")}
                  </p>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        if (!prompt.trim()) setPrompt(metaPromptText)
                        setPromptOpen(true)
                      }}
                      className="inline-flex items-center gap-1 rounded-md border border-mode/30 bg-mode/10 px-2 py-1 text-[10px] text-foreground hover:bg-mode/20 transition-colors"
                      title={t("Открыть промпт из метаданных в поле ввода и поправить его перед рефайном")}
                    >
                      <WandSparklesIcon className="w-3 h-3" />
                      {t("Редактировать промпт")}
                    </button>
                    <span className="text-[10px] text-muted-foreground/70">
                      {t("пусто — как в метаданных")}
                    </span>
                  </div>
                </div>
              ) : (
                <div className="relative">
                  <Textarea
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                    placeholder={source.inputSource
                      ? t("Опишите сцену: что происходит, персонажи, стиль, свет. Пусто — универсальный промпт детализации…")
                      : t("Пусто — промпт из метаданных оригинала. Можно поправить его перед рефайном; теги <Picture N> остаются валидными…")}
                    disabled={uploadingRefs}
                    className="min-h-[72px] resize-y bg-[var(--surface-2)] border-border text-xs pr-14"
                  />
                  {/* (правка 691) «Исправить промпт» + «Очистить» — правый верх
                      поля, те же кнопки что на вкладках «Генерация»/«ControlNet».
                      Refine — постобработка готового видео: задание уходит в
                      generate-чат (у refine своего чата нет, правка 559). */}
                  <button
                    type="button"
                    onClick={() => setFixOpen(true)}
                    title={t("Исправить промпт с ассистентом: напишите, что изменить — промпт и задание уйдут в чат")}
                    className="absolute top-2 right-9 p-1.5 rounded-md bg-[var(--surface-3)]/80 hover:bg-[var(--surface-4)] text-mode hover:text-foreground transition-colors border border-mode/30 z-10 backdrop-blur-sm"
                  >
                    <WandSparklesIcon className="w-3.5 h-3.5" />
                  </button>
                  {prompt.trim() && (
                    <button
                      type="button"
                      onClick={() => setPrompt('')}
                      title={t("Очистить поле промпта")}
                      className="absolute top-2 right-16 p-1.5 rounded-md bg-[var(--surface-3)]/80 hover:bg-destructive/15 text-muted-foreground hover:text-destructive transition-colors border border-border/50 z-10 backdrop-blur-sm"
                    >
                      <Trash2Icon className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              )}
              {!source.inputSource && (promptOpen || !!prompt.trim()) && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10px] text-muted-foreground/70">
                    {t("Пустое поле — промпт из метаданных оригинала.")}
                  </span>
                  <button
                    type="button"
                    onClick={() => { setPrompt(''); setPromptOpen(false) }}
                    className="text-[10px] text-muted-foreground hover:text-foreground transition-colors"
                    title={t("Свернуть поле и вернуться к промпту из метаданных")}
                  >
                    {t("Вернуть промпт из метаданных")}
                  </button>
                </div>
              )}
            </div>
          )}

          {/* (правка 275) Референсы, которые реально подадутся в рефайн:
              картинки из меты исходника (слоты <Picture 1..k>) + первый кадр
              последним. (правка 1169) Свои картинки можно добавлять и к видео
              из галереи — слоты продолжаются после мета-рефов. */}
          {source && (
            <div className="space-y-2">
              <Label
                className="text-xs text-muted-foreground font-medium"
                title={source.inputSource
                  ? t("Картинки-якоря (персонаж, локация, стиль). Первый кадр исходника подаётся отдельно последним слотом.")
                  : t("Картинки, сохранённые в видео при генерации, плюс его первый кадр — они помогают сохранить персонажей, цвета и свет. Свои референсы добавляются после них.")}
              >
                {source.inputSource ? t("Свои референсы") : t("Референсы")}
              </Label>
              {!source.inputSource && (
                metaLoading ? (
                  <p className="text-[10px] text-muted-foreground">{t("Чтение метаданных…")}</p>
                ) : metaRefs && metaRefs.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {metaRefs.map((r, i) => (
                      <div
                        key={`${r.path}-${i}`}
                        title={r.path}
                        className="relative w-14 rounded-md border border-mode/30 bg-[var(--surface-2)] overflow-hidden"
                      >
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src={`/api/comfy/file?filename=${encodeURIComponent(r.path)}&type=input&width=96`}
                          alt=""
                          loading="lazy"
                          className="w-14 h-14 object-cover"
                        />
                        <span className="absolute top-0.5 left-0.5 rounded bg-black/70 px-1 text-[10px] font-mono text-mode">
                          P{i + 1}
                        </span>
                        <p className="px-1 py-0.5 text-[10px] leading-tight text-muted-foreground truncate">
                          {r.role
                            ? ({ identity: 'персонаж', scene: 'сцена', style: 'стиль', composition: 'композиция' } as Record<string, string>)[r.role] ?? r.role
                            : r.path.split(/[\\/]/).pop()}
                        </p>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-[10px] text-muted-foreground">
                    {t("Нет метаданных: якорем будет только первый кадр.")}
                  </p>
                )
              )}
              <div
                onDragOver={(e) => { e.preventDefault(); setRefsDragOver(true) }}
                onDragLeave={() => setRefsDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault()
                  setRefsDragOver(false)
                  void addRefFiles(Array.from(e.dataTransfer.files))
                }}
                onClick={() => refsInputRef.current?.click()}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); refsInputRef.current?.click() } }}
                className={cn(
                  'rounded-lg border border-dashed p-2.5 text-[11px] text-muted-foreground text-center cursor-pointer transition-all',
                  refsDragOver ? 'border-mode bg-mode/10' : 'border-border hover:border-mode/40 hover:bg-[var(--surface-2)]',
                )}
              >
                <input
                  ref={refsInputRef}
                  type="file"
                  multiple
                  accept="image/png,image/jpeg,image/webp,image/bmp,image/tiff"
                  className="hidden"
                  onChange={(e) => {
                    void addRefFiles(Array.from(e.target.files ?? []))
                    e.target.value = ''
                  }}
                />
                {uploadingRefs ? (
                  <span className="text-mode">{t("Загрузка референсов…")}</span>
                ) : (
                  <span className="flex items-center justify-center gap-1.5">
                    <UploadIcon className="w-3.5 h-3.5" />
                    {' '}{t("Референсы (необязательно, до 8)")}
                  </span>
                )}
              </div>
              {userRefs.length > 0 && (
                <div className="grid grid-cols-4 gap-1.5">
                  {userRefs.map((r, i) => (
                    <div key={r.id} className="relative group rounded-md overflow-hidden border border-border bg-black/40 aspect-square">
                      {/* (правка 719) Клик по превью — просмотр во весь экран
                          (как на вкладке «Генерация»). */}
                      <RefPreviewThumb
                        kind="image"
                        name={r.name}
                        path={r.path}
                        url={r.previewUrl}
                        className="w-full h-full block"
                        title={t("Открыть референс во весь экран")}
                        // (правка 908) Кроп референса — как на «Генерации».
                        crop={r.crop}
                        originalSrc={cropOriginalSrc(r)}
                        onCrop={(rect, blob) =>
                          applyCropToRef(r, rect, blob, (p) =>
                            patchUserRef(r.id, { ...p, previewUrl: comfyInputUrl(p.path, 200) }),
                          )
                        }
                      >
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={r.previewUrl || comfyInputUrl(r.path, 200)} alt={r.name} className="w-full h-full object-cover" />
                      </RefPreviewThumb>
                      <span className="absolute left-0.5 bottom-0.5 text-[9px] font-mono px-1 rounded bg-black/70 text-mode pointer-events-none">
                        P{metaRefCount + i + 1}
                      </span>
                      <button
                        onClick={() => removeRef(r.id)}
                        className="absolute right-0.5 top-0.5 p-0.5 rounded bg-black/70 text-muted-foreground hover:text-destructive opacity-0 group-hover:opacity-100 transition-opacity"
                        title={t("Удалить ({{p1}})", { p1: r.name })}
                      >
                        <XIcon className="w-3 h-3" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* (правка 1175) Ассеты (RefMod): в Refine они держат внешность
              исходника сильнее, чем картинка-референс, и едут по той же
              родной ref-цепочке H3, что и мета-рефы из сайдкара. */}
          <div className="space-y-2">
            <RefModStrip mode="refine" />
          </div>

          {/* (правка 276) Режим размера референсов — как во вкладке
              «Генерация» (referenceDetail), дефолт Match (правка 1117). */}
          <div className="space-y-2">
            <Label
              className="text-xs text-muted-foreground font-medium"
              title={t("Как обрабатывать картинки-референсы. Match — быстрее; Max — точнее сохраняет детали, но медленнее.")}
            >
              {t("Рефы: режим размера")}
            </Label>
            <Segmented
              mode="refine"
              label={t("Рефы: режим размера")}
              value={refDetail}
              onChange={(m) => patchParams({ refDetail: m })}
              options={[
                /* (правка 465) Настройки НЕ блокируются во время генерации:
                   параметры снапшотятся в задачу при enqueue (refine-queue),
                   поэтому можно крутить настройки и ставить следующий вариант
                   в очередь, не дожидаясь конца текущего. */
                { value: 'match', label: t("Match (быстро)") },
                { value: 'max', label: t("Max (качество)") },
              ]}
            />
          </div>

          {/* Целевое разрешение */}
          <div className="space-y-2">
            <Label
              className="text-xs text-muted-foreground font-medium"
              title={
                target === 'same'
                  ? t("Размер не меняется — видео просто становится чётче и детальнее.")
                  : target === 'free'
                    ? t("Точный размер результата в мегапикселях (как во вкладке «Генерация»), пропорции исходника сохраняются. Максимум 8.3 Мп = 4K.")
                    : t("Короткая сторона результата — {{p1}}p, пропорции исходника сохраняются.", { p1: target })
              }
            >
              {t("Целевое разрешение")}
            </Label>
            <Select value={target} onValueChange={(v) => patchParams({ target: v as 'same' | '720' | '1080' | '1440' | '2160' | 'free' })}>
              <SelectTrigger className="w-full h-9 bg-[var(--surface-2)] border-border text-sm rounded-md">
                <SelectValue placeholder={t("Разрешение")} />
              </SelectTrigger>
              <SelectContent className="bg-[var(--surface-3)] border-border">
                {/* (правка 1164) 1440p и 2160p — те же короткие стороны, что у
                    новых тиров «Генерации» и целей тайлового апскейла. Сервер
                    и раньше пускал 144…2160, не хватало пунктов в списке. */}
                {([720, 1080, 1440, 2160] as const).map((p) => {
                  const need = tierMinVramGb(`${p}p`)
                  const locked = need > 0 && !isTierAvailable(`${p}p`, gpuGb)
                  return (
                    <SelectItem key={p} value={String(p)}>
                      {locked
                        ? t("{{p}}p — нужно ≥{{gb}} ГБ VRAM", { p, gb: need })
                        : `${p}p`}
                    </SelectItem>
                  )
                })}
                <SelectItem value="free">{t("Свободное (в Мп, до 4K)")}</SelectItem>
                <SelectItem value="same">{t("Как в исходнике (только детализация)")}</SelectItem>
              </SelectContent>
            </Select>
            {/* (правка 494) Свободное разрешение — MP-слайдер как во вкладке
                «Генерация», но до 4K (8.3 Мп). Конвертация Мп → короткая
                сторона — на сервере по реальным размерам источника (в
                lossless-ветке — по канве латента); здесь — приблизительный
                предпросчёт по размерам превью-видео. */}
            {target === 'free' && (
              <SettingSlider
                label={t("Разрешение (Мп)")}
                labelTitle="Точный размер результата в мегапикселях — пропорции исходника сохраняются. 8.3 Мп = 4K (например 3840×2160). Выше 2–3 Мп — заметно больше VRAM и времени."
                value={targetMp}
                onChange={(v) => patchParams({ targetMp: Math.round(v * 100) / 100 })}
                min={0.2}
                max={8.3}
                step={0.05}
                formatValue={(v) => {
                  if (!srcDims) return `${v.toFixed(2)} Мп`
                  const scale = Math.sqrt((Math.min(8.3, v) * 1e6) / (srcDims.w * srcDims.h))
                  const even = (n: number) => 2 * Math.round(n / 2)
                  return `${v.toFixed(2)} Мп (≈${even(srcDims.w * scale)}×${even(srcDims.h * scale)})`
                }}
                inputMin={0.2}
                inputMax={8.3}
                inputHint="0.2–8.3 Мп (8.3 = 4K). Выше 2–3 Мп — заметно больше VRAM и времени"
              />
            )}
          </div>

          {/* Режим: целиком / частями */}
          <div className="space-y-2">
            <Label className="text-xs text-muted-foreground font-medium">{t("Режим")}</Label>
            <Segmented
              /* (правка 1197) Переключатель режима — общий примитив: та же
                 высота, что у остальных контролов, подсветка активного
                 варианта цветовым кодом вкладки, а не «фирменной» бирюзой. */
              mode="refine"
              label={t("Режим")}
              value={mode}
              onChange={(m) => {
                if (mode === m) return
                // (правка 698, обновлено 1111 и 1205) При переключении режима
                // сила ставится под режим: «Целый» — пресет Pass 2 (σ 0.9035,
                // точная лестница второго прохода), «Частями» — σ 0.70. Раньше
                // для обоих режимов ставился один Pass 2, и окна при такой силе
                // заметно расходятся на стыках.
                patchParams({
                  mode: m,
                  strength: m === 'chunks' ? REFINE_CHUNKS_SIGMA : REFINE_PASS2_SIGMA,
                })
              }}
              options={[
                { value: 'whole', label: t("Целый"), title: t("Один джоб на всё видео") },
                { value: 'chunks', label: t("Частями"), title: t("Кусками с перекрытием + бесшовная склейка (для длинных видео)") },
              ]}
            />
            {mode === 'chunks' && (
              <div
                className="space-y-1.5 pt-1"
                title={t("Длинное видео обрабатывается кусками с перекрытием, затем куски незаметно склеиваются. Звук перегенерируется вместе с видео — галочка «Оставить оригинальный звук» ниже подставит дорожку исходника.")}
              >
                <Select value={chunkSec} onValueChange={(v) => patchParams({ chunkSec: v as '2' | '3' | '5' | '8' })}>
                  <SelectTrigger className="w-full h-9 bg-[var(--surface-2)] border-border text-sm rounded-md">
                    <SelectValue placeholder={t("Длина куска")} />
                  </SelectTrigger>
                  <SelectContent className="bg-[var(--surface-3)] border-border">
                    <SelectItem value="2">{t("~2 с (минимум VRAM)")}</SelectItem>
                    <SelectItem value="3">{t("~3 с (меньше VRAM)")}</SelectItem>
                    <SelectItem value="5">{t("~5 с (рекомендуется)")}</SelectItem>
                    <SelectItem value="8">{t("~8 с (быстрее в сумме)")}</SelectItem>
                  </SelectContent>
                </Select>
                {/* (правка 1057) «Частями по тайлам» (Tessera) — тракт под слабые ГПУ:
                    пространственные тайлы + временные чанки, стриминговые энкод/декод. */}
                <label
                  className="flex items-start gap-2 rounded-lg border border-border bg-[var(--surface-2)] p-2.5 transition-all cursor-pointer hover:border-mode/40"
                >
                  <input
                    type="checkbox"
                    checked={tessera}
                    onChange={(e) => patchParams({ tessera: e.target.checked })}
                    className="mt-0.5 accent-[var(--primary)]"
                  />
                  <span className="space-y-0.5">
                    <span className="block text-xs font-medium text-foreground">
                      {t("Режим по тайлам (для слабых ГПУ)")}
                    </span>
                    <span className="block text-[10px] text-muted-foreground leading-relaxed">
                      {t("Видео режется на пространственные тайлы и временные чанки; кодирование и декод идут стримингом, весь клип в память не загружается вообще. Медленнее обычного «Частями», но единственный вариант для 8 ГБ на длинных или больших роликах. Выбор длины части задаёт размер чанка (до 3 с — маленький).")}
                    </span>
                  </span>
                </label>
                {/* (правка 1058) Параметры тайлового режима (Tessera). Свёрнуты:
                    дефолты = рецепт 1057, ручки — для подбора стыков вручную.
                    Подписи-тултипы объясняют, что на что влияет. */}
                {tessera && (
                  <div className="space-y-2 pt-1">
                    <button
                      type="button"
                      onClick={() => setShowTesseraAdvanced((v) => !v)}
                      className="w-full flex items-center justify-between px-3 py-2 rounded-lg bg-[var(--surface-2)] border border-border hover:border-mode/40 transition-all text-left"
                    >
                      <span className="text-xs font-medium text-muted-foreground">{t("Параметры тайлов")}</span>
                      <span className={cn('text-[10px] text-muted-foreground transition-transform', showTesseraAdvanced && 'rotate-180')}>▼</span>
                    </button>

                    {showTesseraAdvanced && (
                      <div className="space-y-3 pl-1">
                        {/* Сетка: авто-кап или свой размер */}
                        <div className="space-y-1">
                          <Label
                            className="text-xs text-muted-foreground"
                            title={t("Размер окна тайла. Авто: кап 768 px — экономнее по VRAM, 1024 px — качественнее и крупнее тайлы (меньше стыков). Свой размер — кратно 64 px, чтобы кропы референсов резались точно (иначе в консоли «RESAMPLED»).")}
                          >
                            {t("Сетка тайлов")}
                          </Label>
                          <Select
                            value={tesseraParams.spatialTile}
                            onValueChange={(v) => patchTesseraParams({ spatialTile: v as 'low_vram' | 'high_vram' | 'custom' })}
                            disabled={busy}
                          >
                            <SelectTrigger className="w-full h-9 bg-[var(--surface-2)] border-border text-sm rounded-md">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent className="bg-[var(--surface-3)] border-border">
                              <SelectItem value="low_vram">{t("Авто · до 768 px (экономно)")}</SelectItem>
                              <SelectItem value="high_vram">{t("Авто · до 1024 px")}</SelectItem>
                              <SelectItem value="custom">{t("Свой размер")}</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>

                        {tesseraParams.spatialTile === 'custom' && (
                          <div className="grid grid-cols-2 gap-2">
                            <div className="space-y-1">
                              <Label className="text-xs text-muted-foreground">{t("Ширина тайла")}</Label>
                              <Select
                                value={String(tesseraParams.tileWidth)}
                                onValueChange={(v) => patchTesseraParams({ tileWidth: parseInt(v, 10) })}
                                disabled={busy}
                              >
                                <SelectTrigger className="w-full h-9 bg-[var(--surface-2)] border-border text-sm rounded-md">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent className="bg-[var(--surface-3)] border-border">
                                  {TILE_SIZES.map((n) => <SelectItem key={n} value={String(n)}>{`${n} px`}</SelectItem>)}
                                </SelectContent>
                              </Select>
                            </div>
                            <div className="space-y-1">
                              <Label className="text-xs text-muted-foreground">{t("Высота тайла")}</Label>
                              <Select
                                value={String(tesseraParams.tileHeight)}
                                onValueChange={(v) => patchTesseraParams({ tileHeight: parseInt(v, 10) })}
                                disabled={busy}
                              >
                                <SelectTrigger className="w-full h-9 bg-[var(--surface-2)] border-border text-sm rounded-md">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent className="bg-[var(--surface-3)] border-border">
                                  {TILE_SIZES.map((n) => <SelectItem key={n} value={String(n)}>{`${n} px`}</SelectItem>)}
                                </SelectContent>
                              </Select>
                            </div>
                          </div>
                        )}

                        {/* Контекст + шов: главная пара ручек стыка */}
                        <div className="grid grid-cols-2 gap-2">
                          <div className="space-y-1">
                            <Label
                              className="text-xs text-muted-foreground"
                              title={t("Сколько соседней картинки тайл видит за границей своей зоны (контекст для модели, в кадр он не идёт). Больше — согласованнее края на стыке; цена — только размер окна.")}
                            >
                              {t("Контекст (px)")}
                            </Label>
                            <Select
                              value={String(tesseraParams.contextBorder)}
                              onValueChange={(v) => patchTesseraParams({ contextBorder: parseInt(v, 10) })}
                              disabled={busy}
                            >
                              <SelectTrigger className="w-full h-9 bg-[var(--surface-2)] border-border text-sm rounded-md">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent className="bg-[var(--surface-3)] border-border">
                                {[32, 64, 96, 128, 160, 192, 256].map((n) => (
                                  <SelectItem key={n} value={String(n)}>{`${n} px`}</SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                          <div className="space-y-1">
                            <Label
                              className="text-xs text-muted-foreground"
                              title={t("Ширина полосы шва: её генерируют ОБА соседних тайла и смешивают. Главная ручка видимости стыка: 32 px — тонкая полоса (последний шаг веса 1/3 — читается линией), 96 px — плавно. Требует «контекста» минимум на 32 px больше шва.")}
                            >
                              {t("Шов (px)")}
                            </Label>
                            <Select
                              value={String(tesseraParams.seamOverlap)}
                              onValueChange={(v) => patchTesseraParams({ seamOverlap: parseInt(v, 10) })}
                              disabled={busy}
                            >
                              <SelectTrigger className="w-full h-9 bg-[var(--surface-2)] border-border text-sm rounded-md">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent className="bg-[var(--surface-3)] border-border">
                                {/* только помещающиеся варианты (шов ≤ контекст − 32);
                                    текущее значение показываем всегда */}
                                {Array.from(new Set([
                                  0,
                                  ...[32, 64, 96, 128].filter((n) => n <= Math.max(0, tesseraParams.contextBorder - 32)),
                                  tesseraParams.seamOverlap,
                                ].filter((n, i, a) => a.indexOf(n) === i))).sort((a, b) => a - b).map((n) => (
                                  <SelectItem key={n} value={String(n)}>{n === 0 ? t("нет (жёсткий стык)") : `${n} px`}</SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                        </div>
                        <p className="text-[10px] text-muted-foreground leading-relaxed">
                          {t("Шов не может быть шире контекста минус 32 px — иначе нода не вырастит полосу шва (в консоли «raise context_border»). Проверенная пара: контекст 128 + шов 96 при том же числе тайлов.")}
                        </p>

                        {/* Композит */}
                        <div className="space-y-1">
                          <Label
                            className="text-xs text-muted-foreground"
                            title={t("Как склеиваются тайлы. «В латенте» — один декод готового канваса (быстрее, меньше VRAM); «в пикселях» — каждый тайл декодируется отдельно и смешивается попиксельно (медленнее).")}
                          >
                            {t("Склейка тайлов")}
                          </Label>
                          <Select
                            value={tesseraParams.composite}
                            onValueChange={(v) => patchTesseraParams({ composite: v as 'latent' | 'pixel' })}
                            disabled={busy}
                          >
                            <SelectTrigger className="w-full h-9 bg-[var(--surface-2)] border-border text-sm rounded-md">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent className="bg-[var(--surface-3)] border-border">
                              <SelectItem value="latent">{t("В латенте — один декод (быстрее)")}</SelectItem>
                              <SelectItem value="pixel">{t("В пикселях — попиксельный кроссфейд")}</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>

                        {/* Временные чанки */}
                        <div className="grid grid-cols-2 gap-2">
                          <div className="space-y-1">
                            <Label
                              className="text-xs text-muted-foreground"
                              title={t("Длина временного окна. «Авто» берёт значение из «длины части» (2–3 с → 73 кадра, 5–8 с → 124). «Весь клип» — без чанков (максимум VRAM, стыков по времени нет).")}
                            >
                              {t("Окно по времени")}
                            </Label>
                            <Select
                              value={tesseraParams.temporalTile}
                              onValueChange={(v) => patchTesseraParams({ temporalTile: v as 'auto' | '73' | '124' | '192' | 'off' })}
                              disabled={busy}
                            >
                              <SelectTrigger className="w-full h-9 bg-[var(--surface-2)] border-border text-sm rounded-md">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent className="bg-[var(--surface-3)] border-border">
                                <SelectItem value="auto">{t("Авто (по длине части)")}</SelectItem>
                                <SelectItem value="73">{t("~3 с (73 кадра)")}</SelectItem>
                                <SelectItem value="124">{t("~5 с (124 кадра)")}</SelectItem>
                                <SelectItem value="192">{t("~8 с (192 кадра)")}</SelectItem>
                                <SelectItem value="off">{t("Весь клип одним окном")}</SelectItem>
                              </SelectContent>
                            </Select>
                          </div>
                          <div className="space-y-1">
                            <Label
                              className="text-xs text-muted-foreground"
                              title={t("Сколько кадров новый чанк наследует из уже готового результата. Больше — мягче переход между чанками, но чанков становится больше.")}
                            >
                              {t("Нахлёст чанков")}
                            </Label>
                            <Select
                              value={String(tesseraParams.temporalOverlap)}
                              onValueChange={(v) => patchTesseraParams({ temporalOverlap: parseInt(v, 10) })}
                              disabled={busy}
                            >
                              <SelectTrigger className="w-full h-9 bg-[var(--surface-2)] border-border text-sm rounded-md">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent className="bg-[var(--surface-3)] border-border">
                                {[0, 2, 4, 6, 8, 12, 16].map((n) => (
                                  <SelectItem key={n} value={String(n)}>{t("{{p1}} лат. кадров", { p1: n })}</SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                        </div>

                        {/* Референсы */}
                        <div className="space-y-1">
                          <Label
                            className="text-xs text-muted-foreground"
                            title={t("per_tile: каждый тайл получает свой кроп референса и свой Qwen-эмбеддинг (точнее по месту, но соседи сильнее расходятся на стыке). global: все тайлы видят кадр целиком — консистентнее по стыкам.")}
                          >
                            {t("Референсы в тайлах")}
                          </Label>
                          <Select
                            value={tesseraParams.videoRefCrop}
                            onValueChange={(v) => patchTesseraParams({ videoRefCrop: v as 'per_tile' | 'global' })}
                            disabled={busy}
                          >
                            <SelectTrigger className="w-full h-9 bg-[var(--surface-2)] border-border text-sm rounded-md">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent className="bg-[var(--surface-3)] border-border">
                              <SelectItem value="per_tile">{t("Свой кроп на каждый тайл")}</SelectItem>
                              <SelectItem value="global">{t("Кадр целиком на все тайлы")}</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>

                        {/* Гайд */}
                        <SettingSlider
                          label={t("Отпускание гайда")}
                          labelTitle={t("Насколько модель отпускает гайд (пластинку) в тонкой фазе: выше — свободнее текстура и резче, ниже — ближе к исходнику и стабильнее на стыках.")}
                          value={tesseraParams.guideRelease}
                          min={0}
                          max={1}
                          step={0.05}
                          onChange={(v) => patchTesseraParams({ guideRelease: v })}
                          formatValue={(v) => v.toFixed(2)}
                          disabled={busy}
                        />

                        <label className="flex items-start gap-2 rounded-lg border border-border bg-[var(--surface-2)] p-2 cursor-pointer hover:border-mode/40">
                          <input
                            type="checkbox"
                            checked={tesseraParams.motionAdapt}
                            onChange={(e) => patchTesseraParams({ motionAdapt: e.target.checked })}
                            className="mt-0.5 accent-[var(--primary)]"
                          />
                          <span className="space-y-0.5">
                            <span className="block text-xs font-medium text-foreground">{t("Гасить отпускание на движении")}</span>
                            <span className="block text-[10px] text-muted-foreground leading-relaxed">
                              {t("На быстром движении текстура «кипит» — отпускание гайда уменьшается автоматически. Спокойные планы не трогает.")}
                            </span>
                          </span>
                        </label>

                        <SettingSlider
                          label={t("Пропуск плоских тайлов")}
                          labelTitle={t("Плоские окна (небо, дым, стена) не сэмплировать — они остаются с пластинки. 0 = выкл; рецепт Tessera — 4.0. Сейчас по умолчанию выкл: мягкая пластинка иначе оставалась бы мылом.")}
                          value={tesseraParams.flatSkip}
                          min={0}
                          max={8}
                          step={0.5}
                          onChange={(v) => patchTesseraParams({ flatSkip: v })}
                          formatValue={(v) => (v === 0 ? t("выкл") : v.toFixed(1))}
                          disabled={busy}
                        />

                        <div className="flex items-center justify-between pt-1">
                          <button
                            type="button"
                            onClick={() => resetTesseraParams()}
                            disabled={busy}
                            className="text-[10px] text-muted-foreground hover:text-foreground transition-colors disabled:opacity-40"
                          >
                            {t("Сбросить к дефолтам")}
                          </button>
                          <span className="text-[10px] text-muted-foreground">
                            {t("Влияние Refine — главный рычаг: ниже 0.7 тайлы меньше расходятся")}
                          </span>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Профиль прохода (сигма-лестница Pass 2 генерации) */}
          <div className="space-y-2">
            <Label
              className="text-xs text-muted-foreground font-medium"
              title={
                steps === '2'
                  ? t("Лёгкая доработка: модель только слегка дорисовывает детали, почти не меняя картинку.")
                  : t("Сколько шагов делает проход улучшения. 3 — проверенный баланс скорости и чёткости; больше — детальнее, но медленнее.")
              }
            >
              {t("Проход (шаги)")}
            </Label>
            <Select value={steps} onValueChange={(v) => patchParams({ steps: v as '2' | '3' | '4' | '5' | '6' | '7' })}>
              <SelectTrigger className="w-full h-9 bg-[var(--surface-2)] border-border text-sm rounded-md">
                <SelectValue placeholder={t("Шаги")} />
              </SelectTrigger>
              <SelectContent className="bg-[var(--surface-3)] border-border">
                <SelectItem value="2">{t("2 шага")}</SelectItem>
                <SelectItem value="3">{t("3 шага — быстро (эталон генерации)")}</SelectItem>
                <SelectItem value="4">{t("4 шага — детальнее")}</SelectItem>
                <SelectItem value="5">{t("5 шагов")}</SelectItem>
                <SelectItem value="6">{t("6 шагов")}</SelectItem>
                <SelectItem value="7">{t("7 шагов — максимум (как в генерации)")}</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {/* Влияние Refine (σ_start сигма-лестницы)
              (правка 458) Сырой <input type="range"> заменён на общий
              SettingSlider (как во вкладке «Генерация»): значение и σ —
              в formatValue, пояснение — в labelTitle-тултипе.
              (правка 723) Под слайдером — фактическая лестница сигм и пресет
              «Pass 2»: 3 шага, старт σ 0.9035 — ровно второй проход
              двухпроходной генерации (ManualSigmas 0.9035, 0.6316, 0.3158, 0). */}
          <div className="space-y-1.5">
            <SettingSlider
              label={t("Влияние Refine")}
              labelTitle={
                strength >= 0.9
                  ? 'Модель смело дорисовывает детали — максимальный эффект.'
                  : strength >= 0.6
                    ? 'Изменения деликатнее, результат остаётся ближе к исходнику.'
                    : 'Совсем лёгкая доработка — почти без перерисовки, деталей может не прибавиться.'
              }
              value={Math.round(strength * 100)}
              min={30}
              max={95}
              step={5}
              onChange={(v) => patchParams({ strength: v / 100 })}
              formatValue={() => `${Math.round(strength * 100)}% · σ ${strength.toFixed(3)}`}
            />
            <div className="flex items-center gap-2">
              <span
                className="min-w-0 flex-1 truncate font-mono text-[10px] text-muted-foreground"
                title={t("Фактическая лестница сигм (старт → … → 0), которую получит сэмплер. Пресет Pass 2 повторяет сигмы второго прохода двухпроходной генерации.")}
              >
                σ{' '}
                {refineSigmaLadder(parseInt(steps, 10), strength)
                  .split(',')
                  .map((s) => s.trim())
                  .join(' → ')}
              </span>
              {/* (правка 1205) В «Частями» — свой пресет силы, σ 0.70: окна при
                  такой стартовой сигме заметно меньше расходятся на стыках.
                  «Pass 2» рядом остаётся: если человек хочет жёстче, он может
                  вернуться к эталонной лестнице одним кликом. */}
              {mode === 'chunks' && (
                <button
                  type="button"
                  onClick={() => patchParams({ strength: REFINE_CHUNKS_SIGMA })}
                  title={t("Как по умолчанию в «Частями»: старт σ {{p}} — окна меньше расходятся на стыках.", { p: REFINE_CHUNKS_SIGMA })}
                  className={
                    Math.abs(strength - REFINE_CHUNKS_SIGMA) < 1e-6
                      ? 'shrink-0 rounded-md border border-mode/50 bg-mode/10 px-1.5 py-0.5 font-mono text-[10px] text-mode'
                      : 'shrink-0 rounded-md border border-border px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground transition-colors hover:border-mode/40 hover:text-foreground'
                  }
                >
                  70%
                </button>
              )}
              <button
                type="button"
                onClick={() =>
                  patchParams({
                    steps: String(REFINE_PASS2_STEPS) as '2' | '3' | '4' | '5' | '6' | '7',
                    strength: REFINE_PASS2_SIGMA,
                  })
                }
                title={t("Как Pass 2 генерации: {{p1}} шага, старт σ {{p2}} — точное совпадение лестницы.", { p1: REFINE_PASS2_STEPS, p2: REFINE_PASS2_SIGMA })}
                className={
                  steps === String(REFINE_PASS2_STEPS) &&
                  Math.abs(strength - REFINE_PASS2_SIGMA) < 1e-6
                    ? 'shrink-0 rounded-md border border-mode/50 bg-mode/10 px-1.5 py-0.5 font-mono text-[10px] text-mode'
                    : 'shrink-0 rounded-md border border-border px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground transition-colors hover:border-mode/40 hover:text-foreground'
                }
              >
                Pass 2
              </button>
            </div>
          </div>

          {/* (правка 1153) Детализация — сила refiner-LoRA Open-Regenerate 2K.
              Работает в Refine целиком и «Частями» (в т.ч. по тайлам): на
              Pass 2 двухпроходной генерации — отдельный ползунок во вкладке
              «Генерация», а в других режимах LoRA не подключается вовсе. */}
          <div className="space-y-1.5">
            <SettingSlider
              label={t("Детализация")}
              labelTitle={t(
                "Сила refiner-LoRA Open-Regenerate 2K: выше — больше микродетализации и резкости, ниже — мягче. По умолчанию 0% — лора не подключается (правка 1170). Работает в Refine целиком и «Частями»; на обычную генерацию не влияет.",
              )}
              value={Math.round(detail * 100)}
              min={0}
              max={200}
              step={5}
              onChange={(v) => patchParams({ detail: v / 100 })}
              formatValue={() => `${Math.round(detail * 100)}%`}
            />
          </div>

        </div>

        {/* (правка 261) Pinned bottom: generation status — всегда виден, как в «Генерация» */}
        {/* (правка 475) панель статуса/превью — surface-1, в цвет панели настроек */}
        <div className="shrink-0 border-t border-border p-3 bg-[var(--surface-1)]/90 backdrop-blur-sm">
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
            generateLabel={t("Запустить Refine")}
            generateDisabled={!source}
            onReset={reset}
            startedAt={startedAt}
            promptId={promptId}
            stageKind={mode === 'chunks' ? 'chunks' : 'single'}
          />
        </div>
      </aside>

      {/* (правка 691) Диалог «Исправить промпт» из поля refine: задание +
          промпт уходят в generate-чат (у refine-режима своего чата нет). */}
      <PromptFixDialog
        open={fixOpen}
        onOpenChange={setFixOpen}
        hint={t("Промпт и ваше задание уйдут в чат ассистента — ответ можно будет вставить обратно кнопкой «В промпт». Ctrl+Enter — отправить, Esc — отмена.")}
        onSubmit={(req) => requestImprovePrompt(prompt, { mode: 'generate', fixRequest: req })}
      />

      {/* ═══ Правая часть: галерея (источник — drag&drop в поле «Источник») ═══ */}
      <section className="flex-1 min-w-0 flex flex-col overflow-hidden">
        {/* Общая галерея — результат появится здесь */}
        <div className="flex-1 min-h-0 overflow-y-auto p-3">
          <VideoGalleryGrid
            folder={outputFolder}
            files={gallery.files}
            loading={gallery.loading}
            onRefresh={() => void gallery.load()}
            onDeleteFile={gallery.deleteFile}
            onToggleLike={gallery.toggleLike}
            emptyHint="Результаты Refine появятся здесь"
          />
        </div>
      </section>
    </div>
  )
}
