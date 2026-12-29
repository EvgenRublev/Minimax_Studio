'use client'

/**
 * GenerateView — the main screen of MiniMax H3 Studio.
 *
 * Left panel: generation parameters (resolution, duration, references,
 * advanced two-pass settings) with the pinned generation status card.
 * Right panel: prompt card with the CTA button and the results gallery.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { motion } from 'framer-motion'
import {
  AudioLinesIcon,
  HistoryIcon,
  ImageIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  StarIcon,
  UploadIcon,
  XIcon,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { toast } from '@/lib/toast'
import { SettingSlider } from './setting-slider'
import { useVideoGen, computeOutputDimensions } from '@/hooks/use-video-gen'
// (правка 829) «Зациклено»: фактическое число кадров — та же формула, что у
// узла 46:19 и в метаданных (сетка 17n+5).
import { framesForDuration, flfNominalFromMegapixels, MIN_FIRST_PASS_STEPS, DEFAULT_FIRST_PASS_STEPS, FREE_WARN_MP, autoPass1Target, lowResCapMP } from '@/lib/comfy/minimax-h3-template' // (правка 1092: границы свободного разрешения)
import { REFINER_LORA_STRENGTH_DEFAULT } from '@/lib/comfy/refiner-lora' // (правка 1158)
// (правка 1274) пресеты-добавки к промпту: справочник + «не применять»
// (правка 1331/1332) грид мини-карточек с превью, сброс, редактор своих пресетов
import { PRESET_NONE, type PresetCategory } from '@/lib/comfy/prompt-presets'
import { PresetPicker, presetFieldFor } from './preset-picker'
import { PresetEditor, type PresetEditTarget } from './preset-editor'
import { useCustomPresets } from '@/lib/comfy/preset-custom-store'
import { customFragmentMap } from '@/lib/comfy/preset-custom'
import { overrideFragmentMap, usePresetOverrides } from '@/lib/comfy/preset-overrides'
// (правка 1164) Тиры 1440p/2160p, их границы по VRAM и базовый потолок
// «Свободного разрешения» — из общего справочника.
import { FREE_MAX_MP_BASE, isTierAvailable, tierMinVramGb } from '@/lib/comfy/resolution-tiers'

import { useModelOptions } from '@/hooks/use-model-options'
import { useGenProgress } from '@/lib/gen-progress-store'
import { cn } from '@/lib/utils'
// (правка 1197) единый цветовой код вкладок + примитивы каркаса
import { MODE_COLOR } from '@/lib/mode-colors'
import { colorVar } from '@/components/h3/kit/mode'
import { Pill, ResetPanelButton, ViewHeader } from '@/components/h3/kit/view'
import { useGenStore, type VideoFrameSlot, type VideoRefItem } from '@/lib/gen-store'
// (правка 1175) полоса «Ассеты (RefMod)» рядом с референсами
import { RefModStrip } from '@/components/h3/refmod-strip'
import {
  DurationSlider,
  SeedBlock,
  buildPresets,
  parseResolution,
  resolveResolution,
  uploadInputFile,
} from './video-shared'
import { MentionTextarea, type MentionItem } from './mention-textarea'
import { VoiceInputButton } from './voice-input-button'
import { PromptEditorDialog, PromptEditButton, PromptFixButton, PromptClearButton, PromptFixDialog, PromptFieldTools } from './prompt-editor-dialog'
import { requestImprovePrompt } from '@/hooks/use-improve-prompt' // (правка 691) «Исправить» прямо из поля
import { PromptQuality } from './prompt-quality'
import { EXAMPLES } from './learn/prompt-guide'
import { usePromptHistory } from '@/lib/prompt-history-store'
import { isStreamActive } from '@/lib/assistant-stream'
import { usePasteImageFiles } from '@/hooks/use-paste-image-files'
import { VideoGalleryGrid, H3_VIDEO_DND_MIME } from './video-gallery-grid'
// (правка 1329) правило «грид показывает выбранную папку и её подпапки» — тот же
// модуль, что у грида (правка 1266): счётчик чипа считается по тому же срезу.
import { filterBySelectedFolder } from '@/lib/gallery-folder-filter'
import { GenerationStatus } from './generation-status'
// (правка 719) Общий компонент превью с полноэкранным просмотром —
// используется на всех вкладках (Генерация/Продление/Refine/ControlNet/…).
import { RefPreviewThumb } from './ref-preview-thumb'
// (правка 1198) карточка референса — одна на все вкладки
import { RefCard } from './ref-card'
// (правка 908) Общий кроп референсов: загрузка обрезанного PNG + поля оригинала.
import { applyCropToRef, comfyInputUrl, cropOriginalSrc, isCropped, readImageDims } from '@/lib/crop'
import { useVideoGallery } from './use-video-gallery'
import { AssistantPanel } from './assistant/assistant-panel'
import { useTranslation } from 'react-i18next' // (правка 955) // (правка 442) ассистент — правая панель вкладки

/* ──────────────── Constants ──────────────── */

const FALLBACK_REF_LIMITS = { image: 9, video: 3, audio: 3, total: 15 }

/* (правка 449) Селектор «интент аудио» (Голос/Темп/Стиль) удалён: на workflow
   он не влиял вообще (все аудио вставали в одинаковые ref_audio_N) — был лишь
   подсказкой ассистенту и строкой в метаданных. */

/* Подписи сэмплеров для обоих проходов (порядок — как в VALID_KSAMPLERS) */
const SAMPLER_OPTIONS = [
  { value: 'euler', label: 'euler (по умолчанию, классика)' },
  { value: 'er_sde', label: 'er_sde (SDE)' },
  { value: 'dpmpp_2m', label: 'dpmpp_2m (мультистеп)' },
  { value: 'dpmpp_3m_sde', label: 'dpmpp_3m_sde (высокое качество)' },
  { value: 'heun', label: 'heun (2-й порядок)' },
  { value: 'lcm', label: 'lcm (мало шагов)' },
  { value: 'res_multistep', label: 'res_multistep (резидуальный)' },
]

/* Подписи планировщиков pass 1 (порядок — как в PASS1_SCHEDULERS) */
const SCHEDULER_OPTIONS = [
  { value: 'simple', label: 'simple (по умолчанию)' },
  { value: 'sgm_uniform', label: 'sgm_uniform' },
  { value: 'karras', label: 'karras' },
  { value: 'exponential', label: 'exponential' },
  { value: 'ddim_uniform', label: 'ddim_uniform' },
  { value: 'normal', label: 'normal' },
  { value: 'beta', label: 'beta' },
  { value: 'linear_quadratic', label: 'linear_quadratic' },
  { value: 'kl_optimal', label: 'kl_optimal' },
]

/* (правка 1198) KIND_META упразднён: подпись и цвет чипа референса живут в
   ref-card.tsx (общая карточка для «Генерации» и «Изображений»). */

function detectKind(name: string): VideoRefItem['kind'] | null {
  const ext = name.slice(name.lastIndexOf('.')).toLowerCase()
  if (['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tif', '.tiff'].includes(ext)) return 'image'
  if (['.avi', '.m4v', '.mkv', '.mov', '.mp4', '.webm'].includes(ext)) return 'video'
  if (['.aac', '.flac', '.m4a', '.mp3', '.ogg', '.wav'].includes(ext)) return 'audio'
  return null
}

function newId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`
}

/* (правка 146) Аудио-референсы в режимах «Текст»/«Кадры»: у ноды
 * MiniMaxH3ImageToVideo аудио-входов нет — аудио подаётся через
 * MiniMaxH3AddGuide на сервере, в UI это просто зона загрузки аудио. */
function AudioRefsBlock({
  onPick,
  dragOver,
  setDragOver,
  onDropFiles,
  uploading,
  counts,
  hint,
}: {
  onPick: () => void
  dragOver: boolean
  setDragOver: (v: boolean) => void
  onDropFiles: (files: File[]) => void
  uploading: boolean
  counts: string
  hint: string
}) {
  const { t: tt } = useTranslation() // (правка 955)

  return (
    <div
      onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault()
        setDragOver(false)
        onDropFiles(Array.from(e.dataTransfer.files))
      }}
      onClick={onPick}
      title={hint}
      className={cn(
        'border-2 border-dashed rounded-lg py-3 text-center cursor-pointer transition-all',
        dragOver ? 'border-mode bg-mode/10' : 'border-border hover:border-mode/50 hover:bg-[var(--surface-2)]',
      )}
    >
      {uploading ? (
        <p className="text-xs text-mode">{tt("Загрузка аудио…")}</p>
      ) : (
        <>
          <AudioLinesIcon className="w-4 h-4 text-muted-foreground mx-auto mb-1" />
          <p className="text-xs text-muted-foreground">
            {tt("Аудио-референсы")}{' '} <span className="text-[10px] text-muted-foreground/60">({counts})</span>
          </p>
        </>
      )}
    </div>
  )
}

/* (правка 1198) Теги референсов переехали в src/lib/ref-tags.ts: их обязана
 * уметь переписывать и вкладка «Изображения», а приватная копия в этой вкладке
 * делала невозможным общее поведение. */
import { rewritePromptTags, tagsForRefs } from '@/lib/ref-tags'
import { beginReferenceUpload, beginSourceUpload, discardSourceUpload } from '@/lib/assistant-ref-uploads'

/** (правка 1408) Авто-значение Low-res показываем с точностью поля ввода;
 *  округляем вверх, чтобы не уйти ниже безопасного floor'а шаблона. */
function autoLowResValue(mp: number): number {
  return Math.ceil(mp * 100 - 1e-9) / 100
}

/* ──────────────── Component ──────────────── */

export function GenerateView() {
  const { t: tt } = useTranslation() // (правка 955)

  const { phase, error, progressValue, progressMax, statusMessage, promptId, executingTitle, nodeStep, nodeTotal, nodeElapsedMs, generate, interrupt, reset } = useVideoGen()
  const videoStartedAt = useGenProgress((s) => s.video.startedAt)

  const video = useGenStore((s) => s.video)
  const setResolution = useGenStore((s) => s.setVideoResolution)
  const addRefs = useGenStore((s) => s.addVideoRefs)
  const updateRef = useGenStore((s) => s.updateVideoRef)
  const removeRef = useGenStore((s) => s.removeVideoRef)
  const moveRef = useGenStore((s) => s.moveVideoRef)
  const patchVideo = useGenStore((s) => s.patchVideo)
  const resetVideoPanelSettings = useGenStore((s) => s.resetVideoPanelSettings)
  const setPrompt = useGenStore((s) => s.setVideoPrompt)
  // (правка 146) слоты первого/последнего кадра (режим «Кадры»)
  const setVideoStartFrame = useGenStore((s) => s.setVideoStartFrame)
  const setVideoEndFrame = useGenStore((s) => s.setVideoEndFrame)

  const isGenerating = phase === 'submitting' || phase === 'queued' || phase === 'running'

  /* ──────────── Models & options ──────────── */

  const { options } = useModelOptions(video.modelType || null)

  /* ──────────── Derived params ──────────── */

  const fps = (options?.fps as number) || 24
  // Honest model bounds: the backend silently clamps anything below
  // frames_minimum back up — that's how a "2 s" request produced a 5 s clip.
  // (правка 131) фолбэк 124 → 42: минимум теперь ~2 с (42 кадра при 24 fps).
  // (правка 138) фолбэк 42 → 60: минимум 2.5 с (60 кадров), 1.75 с убрано.
  // (правка 912) фолбэк 60 → 24: минимум 1 с (24 кадра при 24 fps).
  const framesMin = (options?.frames_minimum as number) || 24
  // (правка 59) max повышен до 30 с (719 кадров) — модель по факту генерит и длинные ролики
  const framesMax = (options?.frames_maximum as number) || 719
  const framesStep = (options?.frames_steps as number) || 17

  const refLimits = (options?.omni_reference_limits as typeof FALLBACK_REF_LIMITS | null) ?? FALLBACK_REF_LIMITS

  const presets = useMemo(() => buildPresets(options, true), [options])
  // (правка 1408) Фактический финальный MP текущего выбора — по нему
  // считается и авто-Low-res, и потолок ползунка (как в шаблоне H3).
  const pass1Target = useMemo(
    () => autoPass1Target(video.resolution, video.finalResolution),
    [video.resolution, video.finalResolution],
  )

  const refCounts = useMemo(() => {
    const counts = { image: 0, video: 0, audio: 0 }
    for (const r of video.refs) counts[r.kind]++
    return counts
  }, [video.refs])

  /* (правка 829) «Зациклено»: длина цикла в кадрах/секундах.
     Запрос идёт на 17k+5 кадров (столько же, сколько в обычном режиме),
     но в mp4 попадает ровно один цикл — 17k кадров (длина запроса − 5):
     последние 5 кадров H3 — это хвостовой латент, он нужен только модели,
     чтобы довести движение до конца цикла, и в цикле дублирует начало. */
  const loopInfo = useMemo(() => {
    // (правка 912) минимум 1 с: 24 кадра при 24 fps (сетка 17n+5 поднимет до 39)
    const durationSec = Math.max(1, (video.videoLength ?? framesMin) / fps)
    const snapped = framesForDuration(durationSec, fps)
    const frames = Math.max(17, snapped - 5)
    return {
      snapped,
      frames,
      seconds: frames / fps,
      // (правка 829) pad_clips=1 добавляет 17 кадров контекста сверху цикла:
      // за обученным диапазоном H3 (~362 кадра) качество не гарантировано.
      overTrained: frames + 17 * (video.loopPadClips ?? 1) > 362,
    }
  }, [video.videoLength, video.loopPadClips, fps, framesMin])

  // (правка 1007) «Зациклено» требует минимум 8 шагов на первом проходе,
  // иначе модель не успевает свести концы. Ставим автоматически при включении
  // и при переключении Драфт/Полное, но не снижаем уже выставленные 8+.
  const LOOP_MIN_FIRST_STEPS = 8
  useEffect(() => {
    if (video.loop !== true || video.mode === 'extend') return
    if (video.pipeline === 'draft') {
      if ((video.draftSteps ?? 0) < LOOP_MIN_FIRST_STEPS) {
        patchVideo({ draftSteps: LOOP_MIN_FIRST_STEPS })
      }
    } else if ((video.firstSamplerSteps ?? 0) < LOOP_MIN_FIRST_STEPS) {
      patchVideo({ firstSamplerSteps: LOOP_MIN_FIRST_STEPS })
    }
  }, [video.loop, video.mode, video.pipeline, video.draftSteps, video.firstSamplerSteps, patchVideo])

  /* ──────────── Reference uploads ──────────── */

  const [uploadingRefs, setUploadingRefs] = useState(false)
  const refsInputRef = useRef<HTMLInputElement>(null)
  const [refsDragOver, setRefsDragOver] = useState(false)
  // (правка 146) режимы «Кадры»/«Текст»: скрытые инпуты для кадров и аудио
  const frameInputRef = useRef<HTMLInputElement>(null)
  const audioOnlyInputRef = useRef<HTMLInputElement>(null)
  const [showAdvanced, setShowAdvanced] = useState(false)
  // (правка 1274) «Пресеты» — свой свёрнутый список ВЫШЕ «Дополнительных
  // параметров»; по умолчанию свёрнут и ничего не выбрано.
  const [showPresets, setShowPresets] = useState(false)
  // (правки 1332/1338) редактор пресетов: категория + цель правки из контекстного
  // меню (null = создание нового; custom/builtin = правка существующего)
  const [presetEditor, setPresetEditor] = useState<{ cat: PresetCategory; edit: PresetEditTarget | null } | null>(null)
  const [showPass1, setShowPass1] = useState(false)
  const [showPass2, setShowPass2] = useState(false)

  /** Свободное разрешение: отключаем пресеты качества и задаём MP напрямую. */
  const toggleFreeResolution = () => {
    const next = !video.freeResolution
    if (next) {
      if (!(video.finalResolution > 0)) {
        // Инициализируем MP из текущего пресета, чтобы ползунок был осмысленным.
        const m = video.resolution.match(/(\d+)\s*x\s*(\d+)/i)
        const mp = m
          ? Math.round((parseInt(m[1], 10) * parseInt(m[2], 10) / 1e6) * 100) / 100
          : 0.7
        patchVideo({ freeResolution: true, finalResolution: mp, lowResMPManual: false })
      } else {
        patchVideo({ freeResolution: true, lowResMPManual: false })
      }
      return
    }
    // Выключаем свободное разрешение → сбрасываем finalResolution в 0
    // (0 = «брать из пресета качества»), иначе оставшийся MP перебивает пресет.
    patchVideo({ freeResolution: false, finalResolution: 0, lowResMPManual: false })
  }
  // (правка 719) Просмотр рефов переехал в общий компонент RefPreviewThumb
  // (у каждого превью свой просмотрщик), поэтому общего состояния
  // viewingRef/viewingRefId здесь больше не нужно.
  // Persisted stores (history) may differ on first client render vs SSR —
  // mount-gate their DOM to avoid hydration mismatch (React #418).
  const [mounted, setMounted] = useState(false)
  useEffect(() => setMounted(true), [])
  // (правка 1408) Авто-Low-res: при выборе разрешения и при загрузке, пока
  // пользователь не менял ползунок вручную. Ручной выбор переживает смену
  // прочих настроек и перезапуск; смена разрешения снова включает авто.
  useEffect(() => {
    if (!mounted || video.lowResMPManual === true) return
    const auto = Math.min(lowResCapMP(pass1Target.finalMP), autoLowResValue(pass1Target.lowResMP))
    if (Math.abs(video.lowResMP - auto) > 0.0001) {
      patchVideo({ lowResMP: auto })
    }
  }, [mounted, pass1Target.finalMP, pass1Target.lowResMP, video.lowResMP, video.lowResMPManual, patchVideo])

  const addReferenceFiles = useCallback(
    async (files: File[]) => {
      if (!files.length) return
      // (правка 146) В режимах «Текст»/«Кадры» картинки и видео-рефы не
      // поддерживаются нодой — сюда они могут попасть только вставкой/дропом
      // мимо специализированных полей; честно отклоняем.
      const mode = useGenStore.getState().video.mode
      if (mode !== 'ref') {
        const nonAudio = files.find((f) => detectKind(f.name) !== 'audio')
        if (nonAudio) {
          toast.error(mode === 't2v' ? tt("В режиме «Текст» картинки и видео не используются") : tt("В режиме «Кадры» картинки задаются полями «Первый/Последний кадр»"))
        }
        files = files.filter((f) => detectKind(f.name) === 'audio')
        if (!files.length) return
      }
      // Считаем лимиты от АКТУАЛЬНОГО состояния стора: refCounts из рендер-
      // замыкания устаревает при перекрывающихся вызовах (paste + выбор файлов
      // одновременно) — оба проходили проверку и пускали сверх лимита.
      const current = useGenStore.getState().video.refs
      const liveCounts: Record<string, number> = { image: 0, video: 0, audio: 0 }
      for (const r of current) liveCounts[r.kind] = (liveCounts[r.kind] ?? 0) + 1
      let img = liveCounts.image
      let vid = liveCounts.video
      let aud = liveCounts.audio
      const accepted: File[] = []
      for (const file of files) {
        const kind = detectKind(file.name)
        if (!kind) {
          toast.error(tt("Неподдерживаемый файл: {{p1}}", { p1: file.name }))
          continue
        }
        if (kind === 'image' && ++img > refLimits.image) { toast.error(tt("Максимум {{p1}} картинок-референсов", { p1: refLimits.image })); img--; continue }
        if (kind === 'video' && ++vid > refLimits.video) { toast.error(tt("Максимум {{p1}} видео-референсов", { p1: refLimits.video })); vid--; continue }
        if (kind === 'audio' && ++aud > refLimits.audio) { toast.error(tt("Максимум {{p1}} аудио-референсов", { p1: refLimits.audio })); aud--; continue }
        if (current.length + accepted.length >= refLimits.total) { toast.error(tt("Максимум {{p1}} референсов всего", { p1: refLimits.total })); break }
        accepted.push(file)
      }
      if (!accepted.length) return

      setUploadingRefs(true)
      const finishUpload = beginReferenceUpload('generate')
      const items: VideoRefItem[] = []
      let anyStaged = false
      const loadItem = async (file: File) => {
        try {
          const { path, staged, hasAudio, compressed } = await uploadInputFile(file)
          if (staged) anyStaged = true
          // (правка 1337) Потолок старых ядер — 10 МиБ: картинка ужата
          // автоматически, говорим об этом честно.
          if (compressed) toast.info(tt("Картинка сжата автоматически, чтобы влезть в лимит загрузки"))
          const kind = detectKind(file.name)!
          // (правка 783) Видео без аудиодорожки: галочка «использовать звук»
          // по умолчанию вела к LoadAudio без потока — задача падала уже в
          // очереди ComfyUI. Сервер определяет наличие звука при загрузке;
          // если звука нет — сразу снимаем галочку и говорим почему.
          const noAudio = kind === 'video' && hasAudio === false
          if (noAudio) {
            toast.info(tt("В видео «{{p1}}» нет аудиодорожки", { p1: file.name }), {
              description: tt("Галочка «использовать звук» снята автоматически."),
            })
          }
          items.push({
            id: newId(),
            kind,
            path,
            name: file.name,
            previewUrl: URL.createObjectURL(file),
            role: '',
            imageIntent: 'identity',
            includeAudio: !noAudio,
            compress: false, // (правка 493)
          })
        } catch (err) {
          toast.error(err instanceof Error ? err.message : String(err))
        }
      }
      let loaded = false
      try {
        for (const file of accepted) await loadItem(file)
        if (items.length) {
          // За время загрузки другая вставка могла занять оставшиеся места.
          const nowRefs = useGenStore.getState().video.refs
          const remaining = { ...refLimits }
          for (const r of nowRefs) remaining[r.kind]--
          remaining.total -= nowRefs.length
          const kept = items.filter(item => {
            if (remaining.total <= 0 || remaining[item.kind] <= 0) {
              if (item.previewUrl) URL.revokeObjectURL(item.previewUrl)
              return false
            }
            remaining.total--
            remaining[item.kind]--
            return true
          })
          if (kept.length < items.length) toast.error(tt('Для части файлов не осталось свободных мест в референсах'))
          if (kept.length) addRefs(kept)
          loaded = kept.length === files.length
        }
        if (anyStaged) {
          toast.info(tt("ComfyUI недоступен — референсы сохранены локально"), {
            description: tt("Они будут автоматически отправлены в ComfyUI при генерации."),
          })
        }
        return loaded
      } finally {
        finishUpload(loaded)
        setUploadingRefs(false)
      }
    },
    [addRefs, refLimits],
  )

  /** (правка 974) Видео, перетащенное из «Галереи», становится обычным
   *  видео-референсом: забираем файл через /api/comfy/file и отдаём в тот же
   *  addReferenceFiles (лимиты/загрузка/превью — как у файла с диска). */
  const addGalleryVideoRef = useCallback(
    async (filename: string, subfolder: string) => {
      if (!filename) {
        toast.error(tt("Не удалось прочитать перетащенное видео"))
        return
      }
      const finishImport = beginReferenceUpload('generate')
      let loaded = false
      try {
        const q = new URLSearchParams({ filename })
        if (subfolder) q.set('subfolder', subfolder)
        const res = await fetch(`/api/comfy/file?${q.toString()}`)
        if (!res.ok) throw new Error(`file → ${res.status}`)
        const blob = await res.blob()
        const file = new File([blob], filename, { type: blob.type || 'video/mp4' })
        loaded = await addReferenceFiles([file]) === true
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      } finally {
        finishImport(loaded)
      }
    },
    [addReferenceFiles],
  )

  /* (правка 146) Загрузка кадра в слот режима «Кадры»: тот же uploadInputFile,
   * что и у референсов (включая staged-фолбэк при лежачем ComfyUI).
   * (правка 152) Получаем размеры изображения для aspect ratio. */
  const addFrameFile = useCallback(async (file: File, slot: 'start' | 'end') => {
    if (detectKind(file.name) !== 'image') {
      toast.error(tt("Первый/последний кадр — только картинка"))
      return
    }
    setUploadingRefs(true)
    const upload = beginSourceUpload(slot)
    let loaded = false
    try {
      const { path, staged } = await uploadInputFile(file)
      if (!upload.current()) return
      // (правка 152) Получаем размеры изображения (для aspect ratio в режиме flf)
      const previewUrl = URL.createObjectURL(file)
      const dims = await new Promise<{ w: number; h: number } | null>((resolve) => {
        const img = new Image()
        img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight })
        img.onerror = () => resolve(null)
        img.src = previewUrl
      })
      if (!upload.current()) {
        URL.revokeObjectURL(previewUrl)
        return
      }
      const item = {
        path,
        name: file.name,
        previewUrl,
        width: dims?.w,
        height: dims?.h,
      }
      if (slot === 'start') setVideoStartFrame(item)
      else setVideoEndFrame(item)
      loaded = true
      if (staged) {
        toast.info(tt("ComfyUI недоступен — кадр сохранён локально"), {
          description: tt("Он будет автоматически отправлен в ComfyUI при генерации."),
        })
      }
    } catch (err) {
      if (upload.current()) toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      if (upload.current()) setUploadingRefs(false)
      upload.finish(loaded)
    }
  }, [setVideoStartFrame, setVideoEndFrame])

  /* (правка 146) Аудио-референсы в режимах «Текст»/«Кадры» — фильтрованный
   * проход через общий загрузчик референсов. */
  const addAudioOnlyFiles = useCallback((files: File[]) => {
    const audio = files.filter((f) => detectKind(f.name) === 'audio')
    const rejected = files.length - audio.length
    if (rejected > 0) toast.error(tt("Только аудио — {{p1}} файл(ов) отклонено", { p1: rejected }))
    if (audio.length) void addReferenceFiles(audio)
  }, [addReferenceFiles])



  /* ──────────── Ctrl+V → референс, где угодно на вкладке (правка 125) ────────────
   * (правка 123) вешала onPaste на корень вкладки, но `paste` браузер шлёт
   * ТОЛЬКО фокусированному элементу (событие пузырится вверх): если фокус
   * на body или на кнопке — до корневого onPaste оно не доходило, и вставка
   * «работала» только после клика по панели референсов (там клик фокусирует
   * скрытый file input внутри дерева).
   *
   * Теперь слушаем глобально, пока вкладка смонтирована (на других вкладках
   * компонент размонтирован, так что в чат ассистента это не лезет):
   *  1) `paste` на document (capture) — ловим вставку при любом фокусе внутри
   *     документа (body, промпт, инпуты, диалоги-порталы);
   *  2) `keydown` Ctrl/Cmd+V на window (capture) — фолбэк через
   *     navigator.clipboard.read() на случай, когда браузер не диспатчит
   *     paste-событие (фокус на кнопке и т.п.).
   * Текст из буфера НЕ трогаем — перехватываем только если там картинка.
   * Дедупликация: обе ветки могут сработать на один и тот же Ctrl+V,
   * поэтому фиксируем метку времени и вторая ветка отбрасывает повтор.
   */
  // (правка 1009) Ctrl+V в режиме «Кадры»: первая картинка — в первый кадр,
  // если он уже занят — во второй; две картинки заполняют оба слота.
  const addPastedFrames = useCallback(async (files: File[]) => {
    const images = files.slice(0, 2)
    for (const file of images) {
      const cur = useGenStore.getState().video
      const target: 'start' | 'end' =
        !cur.startFrame ? 'start' : !cur.endFrame ? 'end' : 'start'
      await addFrameFile(file, target)
    }
  }, [addFrameFile])

  const handlePasteImages = useCallback((files: File[]) => {
    if (useGenStore.getState().video.mode === 'flf') {
      void addPastedFrames(files)
      return
    }
    void addReferenceFiles(files)
  }, [addPastedFrames, addReferenceFiles])

  // (правка 1006) Ctrl+V → реф-картинки/кадры на всей вкладке.
  usePasteImageFiles(handlePasteImages)


  /* ──────────── Prompt mentions (from refs) ──────────── */

  const mentions: MentionItem[] = useMemo(() => {
    // Нумерация триггеров идёт ОТДЕЛЬНО по каждому типу референса
    // (Picture N / Video N / Audio N), а не общим счётчиком по списку.
    const counters: Record<'image' | 'video' | 'audio', number> = { image: 0, video: 0, audio: 0 }
    return video.refs.map((ref) => {
      const tag = ref.kind === 'image' ? 'Picture' : ref.kind === 'video' ? 'Video' : 'Audio'
      counters[ref.kind] += 1
      return {
        id: ref.id,
        label: ref.name,
        trigger: `<${tag} ${counters[ref.kind]}>`,
        kind: ref.kind,
        color:
          ref.kind === 'image'
            ? 'bg-kind-image/15 text-kind-image'
            : ref.kind === 'video'
              ? 'bg-kind-video/15 text-kind-video'
              : 'bg-kind-audio/15 text-kind-audio',
        // Live blob preview while in-session; server URL after a reload
        previewUrl:
          ref.previewUrl ||
          (ref.path
            ? `/api/comfy/file?filename=${encodeURIComponent(ref.path)}&type=input`
            : undefined),
      }
    })
  }, [video.refs])

  const [promptEditorOpen, setPromptEditorOpen] = useState(false)

  // (правка 691) «Исправить промпт» прямо из поля: диалог «что изменить»
  // + задание уходят в generate-чат ассистента (requestImprovePrompt).
  const [fixOpen, setFixOpen] = useState(false)

  /* ──────────── Prompt history & examples ──────────── */

  const [historyOpen, setHistoryOpen] = useState(false)
  const [examplesOpen, setExamplesOpen] = useState(false)
  const historyBtnRef = useRef<HTMLButtonElement>(null)
  const examplesBtnRef = useRef<HTMLButtonElement>(null)
  const historyEntries = usePromptHistory((s) => s.entries)
  const toggleHistoryFavorite = usePromptHistory((s) => s.toggleFavorite)
  const removeHistoryEntry = usePromptHistory((s) => s.remove)
  const clearHistory = usePromptHistory((s) => s.clear)

  /** Position a portal dropdown under its anchor button (clamped to viewport). */
  const dropdownPos = (anchor: HTMLElement): React.CSSProperties => {
    const r = anchor.getBoundingClientRect()
    const width = 340
    const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8))
    const top = Math.min(r.bottom + 6, window.innerHeight - 80)
    return { top, left, width }
  }

  const applyExample = useCallback(
    (text: string) => {
      const old = video.prompt
      setPrompt(text)
      setExamplesOpen(false)
      if (old.trim()) {
        toast.success(tt("Пример вставлен (прежний промпт заменён)"), {
          action: { label: tt("Отменить"), onClick: () => setPrompt(old) },
        })
      }
    },
    [video.prompt, setPrompt],
  )

  /* ──────────── Gallery ──────────── */

  const { files: galleryFiles, loading: galleryLoading, load: loadGallery, deleteFile, toggleLike } = useVideoGallery({ phase })

  /* (правка 91) Активная папка проекта: галерея вкладки фильтруется по ней,
   * новые видео складываются в неё. '' = общая папка.
   * (правка 495) Вложенные папки: фильтр включает содержимое подпапок
   * (префиксное совпадение путей 'a/b'). */
  const outputFolder = video.outputFolder || ''

  /* (правка 1329) Чип «Только избранные» на видеовкладке — тот же, что у
   * вкладки «Изображения» (правка 1206) и полной галереи (правка 793): грид
   * рисует чип, когда родитель передаёт onToggleOnlyLiked, а список режет и
   * считает родитель (грид по liked сам не фильтрует). */
  const [onlyLiked, setOnlyLiked] = useState(false)
  // Срез счётчика = ровно то, что показывает грид: выбранная папка + подпапки.
  const folderScopedFiles = useMemo(
    () => filterBySelectedFolder(galleryFiles, outputFolder),
    [galleryFiles, outputFolder],
  )
  const likedCount = useMemo(
    () => folderScopedFiles.reduce((n, f) => n + (f.liked ? 1 : 0), 0),
    [folderScopedFiles],
  )
  const visibleFiles = useMemo(
    () => (onlyLiked ? folderScopedFiles.filter((f) => f.liked) : folderScopedFiles),
    [folderScopedFiles, onlyLiked],
  )
  // (образец правки 793) Избранное в текущей папке кончилось (сняли последнюю
  // звёздочку / удалили файл) — фильтр гасим сами, иначе грид покажет пустоту
  // без тулбара и выключить фильтр будет нельзя.
  useEffect(() => {
    if (onlyLiked && likedCount === 0) setOnlyLiked(false)
  }, [onlyLiked, likedCount])
  // Стабильная ссылка на переключатель — memo(VideoGalleryGrid) не перерисовывать.
  const toggleOnlyLiked = useCallback(() => setOnlyLiked((v) => !v), [])

  /* ──────────── Generation ──────────── */

  const canGenerate = Boolean(video.prompt.trim())

  /** Ассистент грузится или отвечает — генерация заблокирована (vram-arbiter). */
  const [assistantBusy, setAssistantBusy] = useState(false)

  // (правка 110) Fallback против застарелой блокировки: если серверный
  // streaming-счётчик утечёт (зависший drain-насос), кнопка висела бы
  // заблокированной ВЕЧНО. Увидев busy >60 с при отсутствии активного
  // стрима В ЭТОЙ ВКЛАДКЕ, принудительно снимаем замок на сервере
  // (свежий замок — стрим реально идёт — сервер не тронет).
  const firstBusyAtRef = useRef<number | null>(null)
  const lockReleasedRef = useRef(false)

  // Лёгкий poll статуса LLM — только если ассистент использовался в этой
  // сессии (иначе запросы не нужны: LLM никогда не запускался).
  useEffect(() => {
    if (sessionStorage.getItem('assistantUsed') !== '1') return
    let stopped = false
    const tick = async () => {
      try {
        const r = await fetch('/api/llm/status', { signal: AbortSignal.timeout(4000) })
        const s = (await r.json()) as { assistantBusy?: boolean }
        if (stopped) return
        const busy = s.assistantBusy === true
        // (правка 110) после принудительного снятия — локально не блокируем;
        // реальный gate — всё равно 409 от runGeneration, так что ранний
        // «разблок» безопасен. НО: стрим активен В ЭТОЙ ВКЛАДКЕ — блокируем
        // (override не в силе), чтобы не пускать генерацию посреди ответа.
        // (правка 161) Если стрим НЕ активен — busy-лок застарел
        // (drain-насос не завершён). Генерация не мешает LLM, реальный
        // gate — 409 от runGeneration. Снимаем блокировку сразу.
        // Стрим активен → блокируем (не пускать генерацию посреди ответа).
        const override = !isStreamActive()
        setAssistantBusy(busy && !override)
        if (busy) {
          if (firstBusyAtRef.current === null) firstBusyAtRef.current = Date.now()
          const stuckMs = Date.now() - firstBusyAtRef.current
          if (!lockReleasedRef.current && stuckMs > 60_000 && !isStreamActive()) {
            // (правка 692) Два pass: сначала non-force (уважает minAge),
            // если не помогло — force (безусловный сброс).
            void fetch('/api/llm/release', { method: 'POST' }).catch(() => {})
            // Через 2 с — принудительный сброс, если первый не сработал.
            setTimeout(() => {
              if (!isStreamActive()) {
                void fetch('/api/llm/release?force=1', { method: 'POST' }).catch(() => {})
              }
            }, 2000)
            lockReleasedRef.current = true
            firstBusyAtRef.current = null
            setAssistantBusy(false)
            toast.warning(tt("Ассистент"), { description: tt("Блокировка снята принудительно (засела после ответа). Кнопка «Сгенерировать» снова доступна.") })
          }
        } else {
          firstBusyAtRef.current = null
          // (правка 110) сервер подтвердил здоровье — снимаем локальный
          // override, чтобы следующая утечка снова была лечима fallback'ом
          lockReleasedRef.current = false
        }
      } catch {
        /* backend not up */
      }
    }
    void tick()
    const id = setInterval(tick, 5000)
    return () => {
      stopped = true
      clearInterval(id)
    }
  }, [])

  const canGenerateNow = canGenerate && !assistantBusy

  // (правка 729) Guard от случайного дабл-клика — троттл по времени, как в
  // refine-view (правка 333). In-flight флаг здесь врал: generate() ждёт ход
  // в общем FIFO (acquireComfyTurn) и не возвращается, пока предыдущая
  // задача не завершится. Флаг всё это время оставался true, следующий клик
  // молча игнорировался — в очередь вставало максимум ДВЕ задачи (одна идёт,
  // одна ждёт), хотя кнопка «Ещё в очередь» была активна.
  const lastSubmitAtRef = useRef(0)

  const handleGenerate = useCallback(async () => {
    // Единый guard для всех путей запуска (кнопка, Ctrl+Enter, диалог
    // «сохранить и запустить»): ассистент занят — vram-arbiter вернёт 409
    if (assistantBusy) {
      toast.error(tt("Ассистент отвечает — дождитесь ответа или прервите его"))
      return
    }
    // Read the store AT CALL TIME — the fullscreen editor's "save & run"
    // (and history/example inserts) may have updated the prompt a moment ago.
    const v = useGenStore.getState().video
    if (!v.prompt.trim()) {
      toast.error(tt("Введите описание видео"))
      return
    }
    // (правка 146) Режим «Кадры»: первый кадр обязателен
    if (v.mode === 'flf' && !v.startFrame) {
      toast.error(tt("В режиме «Кадры» нужен первый кадр"))
      return
    }
    let prompt = v.prompt.trim()
    // (правка 150) Чистим промпт от тегов, которые не поддерживаются режимом.
    // В t2v/flf ноды MiniMaxH3ReferenceToVideo нет — метки <Picture N>/<Video N>
    // не резолвятся и попадают в tokenize как текст (мусор для модели).
    // <Audio N> оставляем: в этих режимах аудио подаётся через MiniMaxH3AddGuide
    // и тег <Audio N> в prompt — корректная ссылка на аудио-референс.
    // <Subject N> — только FORMAT B (режим 'ref'), в t2v/flf чистим всегда.
    const mode = v.mode
    const removedTags: string[] = []
    if (mode !== 'ref') {
      // Убираем <Picture N> и <Video N> (включая закрывающие </Picture N>)
      const picRe = /<\/?(?:Picture|Video)\s*\d+\s*>/g
      const picMatches = prompt.match(picRe)
      if (picMatches) {
        for (const m of picMatches) {
          const norm = m.replace(/^<\//, '<')
          if (!removedTags.includes(norm)) removedTags.push(norm)
        }
        prompt = prompt.replace(picRe, '')
      }
      // Убираем <Subject N> (только FORMAT B / режим 'ref')
      const subjRe = /<\/Subject\s*\d+\s*>|<Subject\s*\d+\s*>/g
      const subjMatches = prompt.match(subjRe)
      if (subjMatches) {
        for (const m of subjMatches) {
          const norm = m.replace(/^<\//, '<')
          if (!removedTags.includes(norm)) removedTags.push(norm)
        }
        prompt = prompt.replace(subjRe, '')
      }
      // Убираем двойные пробелы после удаления
      prompt = prompt.replace(/\s{2,}/g, ' ').trim()
    }
    if (removedTags.length) {
      toast.warning(tt("Режим генерации"), {
        description: tt("Метки {{p1}} убраны из промпта (не поддерживаются в режиме «{{p2}}»).", { p1: removedTags.join(', '), p2: mode === 't2v' ? 'Текст' : 'Кадры' }),
      })
    }
    if (!prompt) {
      toast.error(tt("Промпт пуст после очистки тегов"))
      return
    }

    // (правка 256) Валидация тегов референсов ДО отправки: каждый
    // <Picture N>/<Video N>/<Audio N> должен иметь соответствующий реф
    // (номер = позиция среди рефов того же типа). Раньше «висящий» тег
    // доходил до ComfyUI и генерация падала с невнятной ошибкой без причины.
    {
      const refsForMode = v.refs.filter((r) => mode === 'ref' || r.kind === 'audio')
      const counts: Record<string, number> = { Picture: 0, Video: 0, Audio: 0 }
      for (const r of refsForMode) {
        if (r.kind === 'image') counts.Picture++
        else if (r.kind === 'video') counts.Video++
        else if (r.kind === 'audio') counts.Audio++
      }
      const dangling = new Set<string>()
      const tagRe = /<(Picture|Video|Audio)\s+(\d+)\s*>/g
      let tm: RegExpExecArray | null
      while ((tm = tagRe.exec(prompt)) !== null) {
        const kind = tm[1]
        const n = parseInt(tm[2], 10)
        if (n < 1 || n > counts[kind]) dangling.add(tm[0])
      }
      if (dangling.size) {
        toast.error(tt("Промпт ссылается на несуществующие референсы"), {
          description: tt("Тег{{p1}} {{p2}} — под этим номером нет файла. Добавьте референс или удалите тег из промпта.", { p1: dangling.size > 1 ? 'и' : '', p2: [...dangling].join(', ') }),
          duration: 8000,
        })
        return
      }
    }

    // (правка 729) Троттл вместо in-flight флага: гасим только быстрый
    // повторный клик. Запись в историю промптов — ПОСЛЕ guard'а, иначе
    // дабл-клик клал в историю два одинаковых энтрика.
    if (Date.now() - lastSubmitAtRef.current < 1000) return
    lastSubmitAtRef.current = Date.now()
    usePromptHistory.getState().add(prompt)
    // (правка 696) Зафиксировать stageKind на момент старта: во время
    // генерации переключение «Драфт/Полное» не меняет шаблон подписи.
    // extend всегда 'clips2' (generate-view передаёт pipeline='full' для extend),
    // иначе 'passes' (draft → 1 проход, full → 2 прохода — оба 'passes').
    useGenProgress.getState().setVideoFrozenStageKind(
      v.mode === 'extend' ? 'clips2' : 'passes',
    )
    try {
      await generate({
      modelType: v.modelType,
      mode: v.mode,
      pipeline: v.mode === 'extend' ? 'full' : v.pipeline,
      prompt,
      seed: v.seed,
      resolution: v.resolution,
      videoLength: v.videoLength,
      // (правка 146) «Кадры»: файлы кадров отдельно от референсов;
      // «Текст»/«Кадры»: из референсов уходят только аудио (картинки/видео
      // в этих режимах нода не принимает).
      firstFrame: v.mode === 'flf' ? v.startFrame?.path : undefined,
      lastFrame: v.mode === 'flf' ? v.endFrame?.path : undefined,
      // (правка 152) Размеры первого кадра — для aspect ratio в режиме flf
      firstFrameWidth: v.mode === 'flf' ? v.startFrame?.width : undefined,
      firstFrameHeight: v.mode === 'flf' ? v.startFrame?.height : undefined,
      // ref: аудио-гайд + сохранение оригинальной дорожки (галочка в UI).
      audioGuide: v.mode === 'ref' && v.audioGuide === true,
      references: v.refs
        .filter((r) => v.mode === 'ref' || r.kind === 'audio')
        .map((r) => ({
        kind: r.kind,
        path: r.path,
        role: r.role || undefined,
        imageIntent: r.imageIntent,
        includeAudio: r.includeAudio,
        compress: r.compress, // (правка 493)
        // (правка 302) обрезка аудио-рефа (виртуальная, нода AudioTrim)
        trimStart: r.trimStart,
        trimEnd: r.trimEnd,
        // (правка 694) громкость аудио-рефа (виртуальная, нода AudioGain)
        audioVolume: r.audioVolume,
      })),
      finalResolution: v.finalResolution || undefined,
      lowResMP: v.lowResMP ?? 0.2,
      firstSamplerSteps: v.firstSamplerSteps ?? 6,
      // Всего шагов расписания pass 1. По умолчанию = точке сплита («6 из 6»).
      firstSamplerTotalSteps: v.firstSamplerTotalSteps ?? v.firstSamplerSteps ?? 6,
      draftSteps: v.mode === 'extend' ? undefined : (v.draftSteps != null ? Math.max(MIN_FIRST_PASS_STEPS, v.draftSteps) : 6),
      sigmaVariant: v.sigmaVariant || '3step',
      pass2Sampler: v.pass2Sampler || 'euler',
      // (правка 1409) Ползунок «Детализация» обязан попасть в снимок запроса:
      // без этого поля сервер всегда получал 0 и LoRA не включалась в Pass 2.
      refinerDetail: v.refinerDetail ?? REFINER_LORA_STRENGTH_DEFAULT,
      pass1Sampler: v.pass1Sampler || 'euler',
      pass1Scheduler: v.pass1Scheduler || 'simple',
      // (правка 96, 1162) Встроенных лор нет; LoRA — только Настройки → LoRAs
      referenceDetail: v.referenceDetail || 'match', // (правка 58)
      // (правка 1274) пресеты-добавки: уходят id из справочника; сервер доклеит
      // фрагменты сам, минуя ассистента. Ничего не выбрано — поля в теле нет
      // вовсе (прежнее поведение байт-в-байт). В extend пресеты не шлются:
      // промпты клипов задаются отдельно.
      ...((v.mode !== 'extend' && [v.presetStyle, v.presetGrade, v.presetFilm, v.presetCamera, v.presetMotion].some((x) => x && x !== PRESET_NONE))
        ? {
            promptPresets: {
              style: v.presetStyle,
              grade: v.presetGrade,
              film: v.presetFilm,
              camera: v.presetCamera,
              motion: v.presetMotion,
            },
            // (правка 1332) свои пресеты: id хранятся в localStorage вкладки,
            // фрагменты едут рядом — серверного справочника о них не знает
            promptPresetsCustom: customFragmentMap(useCustomPresets.getState().items, {
              style: v.presetStyle,
              grade: v.presetGrade,
              film: v.presetFilm,
              camera: v.presetCamera,
              motion: v.presetMotion,
            }),
            // (правка 1338) правки встроенных пресетов: id → правленый фрагмент
            // (override-стор); сервер ставит их выше своего каталога
            promptPresetsOverrides: overrideFragmentMap(usePresetOverrides.getState().byId, {
              style: v.presetStyle,
              grade: v.presetGrade,
              film: v.presetFilm,
              camera: v.presetCamera,
              motion: v.presetMotion,
            }),
          }
        : {}),
      sparseAttention: v.sparseAttention, // (правка 168)
      sparseTau: v.sparseTau, // (правка 466)
      sparseStartPercent: v.sparseStartPercent, // (правка 466)
      sparseEndPercent: v.sparseEndPercent, // (правка 466)
      sparseMinTokens: v.sparseMinTokens, // (правка 466)
      sparseExtraTokens: v.sparseExtraTokens, // (правка 466)
      vedaAttention: v.vedaAttention, // (правка 301)
      vedaGeneratedSparsity: v.vedaGeneratedSparsity, // (правка 402)
      vedaReferenceSparsity: v.vedaReferenceSparsity, // (правка 402)
      vedaFullAttentionLayers: v.vedaFullAttentionLayers, // (правка 402)
      vedaFullAttentionSteps: v.vedaFullAttentionSteps, // (правка 402)
      vedaVerbose: v.vedaVerbose, // (правка 402)
      lowVramAttention: v.lowVramAttention,
      chunkFeedForward: v.chunkFeedForward,
      chunkFFChunks: v.chunkFFChunks,
      chunkFFThreshold: v.chunkFFThreshold,
      boundedAttention: v.boundedAttention, // (правка 1089)
      lowVramHeadChunks: v.lowVramHeadChunks, // (правка 1131) 0 = авто по VRAM
      boundedTokenChunk: v.boundedTokenChunk,
      autoContextWindows: v.autoContextWindows === true, // (правка 1438)
      // (правка 829) «Зациклено»: не в продлении — там шаблон собирает клипы.
      loop: v.mode !== 'extend' && v.loop === true,
      loopPadClips: v.loopPadClips,
      loopViews: v.loopViews,
      latentUpscaler3D: v.latentUpscaler3D, // (правка 806)
      // (правка 1262) бэкенд апскейлера и резкость берутся из настроек — здесь
      // только чтение, переключателя во вкладке нет
      latentUpscalerBackend: v.latentUpscalerBackend,
      latentUpscalerSharpness: v.latentUpscalerSharpness,
      outputSubfolder: v.outputFolder || '', // (правка 91) папка проекта
      })
    } catch {
      // (правка 729) Ошибки generate() уже показаны тостом внутри хука —
      // здесь только не даём промису уйти в unhandled rejection.
    }
  }, [generate, assistantBusy])

  useEffect(() => {
    if (error) toast.error(error)
  }, [error])

  const progressPercent = progressMax > 0 ? Math.round((progressValue / progressMax) * 100) : 0

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && canGenerateNow) {
        e.preventDefault()
        void handleGenerate()
      }
    },
    [handleGenerate, canGenerateNow],
  )

  /* ──────────── Ref list edits that keep prompt tags in sync ──────────── */

  /** Удаление референса: его тег вырезается из промпта, остальные перенумеровываются.
   *  (правка 256) ИСКЛЮЧЕНИЕ: если удаляется ЕДИНСТВЕННЫЙ реф своего типа
   *  (типичный сценарий «заменю видео на другое»), теги в промпте СОХРАНЯЕМ —
   *  следующий добавленный реф того же типа займёт тот же слот <Video 1>.
   *  Раньше теги вырезались сразу, и после добавления нового видео промпт
   *  оставался без тегов (жалоба с YouTube). */
  const removeRefSynced = useCallback(
    (id: string) => {
      const v = useGenStore.getState().video
      const removed = v.refs.find((r) => r.id === id)
      // (правка 587) Освобождаем blob-URL удалённого референса (утечка:
      // revoke не вызывался, как в refine-view — правка 345).
      if (removed?.previewUrl?.startsWith('blob:')) {
        try { URL.revokeObjectURL(removed.previewUrl) } catch { /* уже мёртв */ }
      }
      const sameKindLeft = removed
        ? v.refs.filter((r) => r.kind === removed.kind && r.id !== id).length
        : 0
      if (removed && sameKindLeft === 0) {
        removeRef(id)
        return
      }
      const oldTags = tagsForRefs(v.refs)
      const newTags = tagsForRefs(v.refs.filter((r) => r.id !== id))
      const nextPrompt = rewritePromptTags(v.prompt, oldTags, newTags)
      removeRef(id)
      if (nextPrompt !== v.prompt) setPrompt(nextPrompt)
    },
    [removeRef, setPrompt],
  )

  /** Перемещение референса: теги <Video N> следуют за новым порядком списка. */
  const moveRefSynced = useCallback(
    (from: number, to: number) => {
      const v = useGenStore.getState().video
      const oldTags = tagsForRefs(v.refs)
      moveRef(from, to)
      const nextTags = tagsForRefs(useGenStore.getState().video.refs)
      const nextPrompt = rewritePromptTags(v.prompt, oldTags, nextTags)
      if (nextPrompt !== v.prompt) setPrompt(nextPrompt)
    },
    [moveRef, setPrompt],
  )

  /* ──────────── Ref card ──────────── */

  // (правка 1198) карточка вынесена в <RefCard> — ту же разметку и те же
  // действия (порядок, просмотр/кроп, удаление с перенумерацией тегов)
  // теперь рисует и вкладка «Изображения».
  const renderRefCard = (ref: VideoRefItem, index: number) => {
    const total = video.refs.length
    // Номер референса в рамках его типа (Picture N / Video N / Audio N)
    const typeNum = video.refs.slice(0, index + 1).filter((r) => r.kind === ref.kind).length
    return (
      <RefCard
        key={ref.id}
        mode="generate"
        item={ref}
        index={index}
        total={total}
        typeNum={typeNum}
        onMove={moveRefSynced}
        onRemove={removeRefSynced}
        onPatch={(id, patch) => updateRef(id, patch as Partial<VideoRefItem>)}
      />
    )
  }

  /* ──────────── Render ──────────── */

  // SSR/hydration guard: persisted store values (video.resolution, prompt, refs)
  // differ between server render and first client render. Render a neutral
  // skeleton until mounted to avoid React hydration error #418.
  if (!mounted) {
    return (
      <div className="flex-1 flex min-h-0">
        {/* (правка 472) панель — surface-1, как у Refine/Tile/FPS (единый вид) */}
        <div className="w-[390px] shrink-0 my-3 ml-3 mr-2 rounded-xl border border-border flex flex-col bg-[var(--surface-1)] overflow-hidden">
          <div className="flex-1 flex items-center justify-center p-4">
            <div className="text-xs text-muted-foreground">{tt("Загрузка…")}</div>
          </div>
        </div>
        <div className="flex-1 flex items-center justify-center">
          <div className="text-xs text-muted-foreground">…</div>
        </div>
      </div>
    )
  }

  const badges = (
    <>
      {video.freeResolution ? (
        <Badge className="text-[10px] bg-mode/15 text-mode border-mode/30 hover:bg-mode/15">
          {(() => {
            const bAspect = parseResolution(video.resolution, presets).aspect
            const bMP = video.finalResolution > 0 ? video.finalResolution : 0.7
            // (правки 121, 124) точные размеры: gen кратная 32 + финальный кроп
            const bDims = computeOutputDimensions(bAspect, bMP)
            return <>{tt("Свободное ·")}{' '} {bAspect} · {bMP.toFixed(2)} MP ({bDims.w}×{bDims.h})</>
          })()}
        </Badge>
      ) : (
        <Badge variant="secondary" className="text-[10px]">{video.resolution}</Badge>
      )}
      {/* (правка 829) «Зациклено»: в файле ровно один цикл — на 5 кадров
          меньше запроса, поэтому бейдж показывает фактическую длительность
          ролика, а не длину запроса (она видна под галочкой). */}
      <Badge variant="secondary" className="text-[10px]">
        {Math.round((video.loop === true && video.mode !== 'extend'
          ? loopInfo.seconds
          : video.videoLength / fps))} {' '}{tt("с ·")}{' '} {fps} fps
      </Badge>
      {video.loop === true && video.mode !== 'extend' && (
        <Badge className="text-[10px] bg-loop/15 text-loop border-loop/30 hover:bg-loop/15">
          {tt("Зациклено")}
        </Badge>
      )}
      {/* (правка 742) Количество проходов зависит от пайплайна: драфт —
          ОДИН проход (шаблон не добавляет узлы Pass 2), полное — два.
          Раньше бейдж был статичным «2-Pass» и в драфте врал. */}
      <Badge
        className={cn(
          'text-[10px]',
          video.pipeline === 'draft'
            ? 'bg-success/15 text-success border-success/30 hover:bg-success/15'
            : 'bg-warning/15 text-warning border-warning/30 hover:bg-warning/15',
        )}
      >
        {video.pipeline === 'draft' ? '1-Pass' : '2-Pass'} · {video.finalResolution || 'auto'} MP
      </Badge>
      {video.refs.length > 0 && (
        <Badge variant="secondary" className="text-[10px]">{video.refs.length} {' '}{tt("референс(ов)")}</Badge>
      )}
    </>
  )

  return (
    <div
      className="flex-1 flex min-h-0"
      // (правка 125) Ctrl+V → референс обрабатывается глобальными слушателями
      // paste/keydown (useEffect выше) — срабатывает при ЛЮБОМ фокусе вкладки,
      // а не только при фокусе внутри дерева; onPaste на корне удалён.
      // (правка 1197) на корне ставится цветовой код вкладки: классы `*-mode`
      // внутри берут именно его, поэтому подсветка полей, переключателей и
      // чипов совпадает с меткой вкладки в сайдбаре и не зависит от того,
      // зашитый ли это cyan или акцент темы.
      style={colorVar(MODE_COLOR.generate)}
    >
      {/* LEFT: Settings panel (правка 472: surface-1, как у Refine/Tile/FPS) */}
      {/* (правка 1407) Предупреждение «Цель выше 2 MP…» убрано из UI:
          шаблон сам поднимает черновой проход и при необходимости включает
          bounded attention. */}
      <div className="w-[390px] shrink-0 my-3 ml-3 mr-2 rounded-xl border border-border flex flex-col bg-[var(--surface-1)] overflow-hidden">
        {/* (правка 1197) шапка — общий примитив; группы параметров разделены
            hairline (`.ui-stack`) вместо рамки вокруг каждой и вместо
            отдельного Separator. */}
        <ViewHeader
          compact
          mode="generate"
          icon={SparklesIcon}
          title={tt("Параметры")}
          actions={
            <>
              <Pill>{'MiniMax H3'}</Pill>
              <ResetPanelButton
                label={tt("Сбросить настройки панели")}
                onClick={() => {
                  resetVideoPanelSettings()
                  toast.success(tt("Настройки сброшены к значениям по умолчанию"))
                }}
              />
            </>
          }
        />
        <div className="flex-1 overflow-y-auto px-8 py-5 ui-stack">
          {/* (правка 146) Режим генерации: текст / кадры / референсы */}
          <div className="space-y-1.5">
            <Label
              className="text-xs text-muted-foreground"
              title={
                video.mode === 't2v'
                  ? tt("Видео создаётся только по текстовому описанию. Аудио ниже можно добавить для голоса персонажей.")
                  : video.mode === 'flf'
                    ? tt("Загрузите первый кадр (и при желании последний) — видео плавно построится между ними, а описание задаёт, что происходит по пути.")
                    : tt("Добавьте картинки, видео или аудио — модель будет опираться на них как на образцы.")
              }
            >
              {tt("Режим генерации")}
            </Label>
            <div className="grid grid-cols-3 gap-1.5">
              {([
                ['t2v', 'Текст', 'Только описание — без картинок и референсов'],
                ['flf', 'Кадры', 'Первый (и опц. последний) кадр → видео'],
                ['ref', 'Референсы', 'Картинки/видео/аудио как референсы'],
              ] as const).map(([m, label, hint]) => (
                <button
                  key={m}
                  type="button"
                  title={tt(hint)}
                  onClick={() => patchVideo({ mode: m })}
                  className={cn(
                    'h-8 rounded-md px-1 text-xs font-medium transition-colors min-w-0 truncate text-center',
                    video.mode === m
                      ? 'bg-mode/15 text-foreground'
                      : 'bg-[var(--surface-2)] text-muted-foreground hover:bg-[var(--surface-3)] hover:text-foreground',
                  )}
                >
                  {tt(label)}
                </button>
              ))}
            </div>
          </div>

          {/* Пайплайн: драфт (один проход) / полное (два прохода) */}
          <div className="space-y-1.5">
            <Label
              className="text-xs text-muted-foreground"
              title={
                video.pipeline === 'draft'
                  ? tt("Один быстрый проход — черновое качество, зато недолго. Довести до полного качества можно позже во вкладке Refine.")
                  : tt("Сначала быстрый черновик в малом разрешении, затем доработка до чёткого результата. Дольше, но качественнее.")
              }
            >
              {tt("Качество прохода")}
            </Label>
            <div className="grid grid-cols-2 gap-1.5">
              {([
                ['draft', 'Драфт', 'Один быстрый проход — черновое качество; довести можно вкладкой Refine'],
                ['full', 'Полное', 'Два прохода: быстрый черновик, затем детализация до полного качества'],
              ] as const).map(([pl, label, hint]) => (
                <button
                  key={pl}
                  type="button"
                  title={tt(hint)}
                  onClick={() => patchVideo({ pipeline: pl })}
                  disabled={video.mode === 'extend'}
                  className={cn(
                    'h-8 rounded-md border text-xs font-medium transition-all',
                    // (правка 1197) подсветка выбранного варианта — код вкладки,
                    // как у остальных переключателей, а не отдельный зелёный
                    video.pipeline === pl
                      ? 'bg-mode/15 border-mode/50 text-mode'
                      : 'bg-[var(--surface-2)] border-border text-muted-foreground hover:border-mode/30',
                    video.mode === 'extend' && 'opacity-50 cursor-not-allowed',
                  )}
                >
                  {tt(label)}
                </button>
              ))}
            </div>
          </div>


          {/* Resolution: quality + aspect ratio (+ free-resolution mode) */}
          {(() => {
            const { quality: curQuality, aspect: curAspect } = parseResolution(video.resolution, presets)
            const qualities = Object.keys(presets)
            const aspects = Object.keys(presets[curQuality] || presets[qualities[0] || '720p'] || {})
            const freeOn = !!video.freeResolution
            const freeMP = video.finalResolution > 0
              ? video.finalResolution
              : 0.7
            // (правки 121, 124) Реальное разрешение по MP + соотношению — тот же
            // алгоритм, что и на бэкенде (генерация кратная 32 → точный кроп)
            // (правка 887) В «Кадрах» пропорция для свободного MP берётся из
            // первого кадра (как и пресетный путь), а не из селектора соотношения.
            const flfFrame = video.mode === 'flf' && video.startFrame?.width && video.startFrame?.height
              ? { w: video.startFrame.width, h: video.startFrame.height }
              : null
            const freeDimsFor = (mp: number) => flfFrame
              ? flfNominalFromMegapixels(flfFrame.w, flfFrame.h, mp)
              : computeOutputDimensions(curAspect, mp)
            const freeDims = freeDimsFor(freeMP)
            // (правка 1164) Тиры 1440p/2160p и потолок «Свободного разрешения»
            // считаются по объёму VRAM, который сообщает сервер (тот же
            // справочник resolution-tiers.ts). Пока options не пришли — ничего
            // не мешаем: список базовый, потолок прежний.
            const gpuGb = (options?.gpu_vram_gb as number | null | undefined) ?? null
            const freeCapMp = Number(options?.free_resolution_max_mp) > 0
              ? Number(options?.free_resolution_max_mp)
              : FREE_MAX_MP_BASE
            return (
              <div className="space-y-2.5">
                <div className="grid grid-cols-2 gap-2">
                  <div className="space-y-1.5">
                    <Label className="text-xs text-muted-foreground">{tt("Разрешение")}</Label>
                    <Select
                      value={curQuality}
                      disabled={freeOn}
                      onValueChange={(q) => {
                        const { aspect } = parseResolution(video.resolution, presets)
                        setResolution(resolveResolution(q, aspect, presets))
                        patchVideo({ lowResMPManual: false })
                      }}
                    >
                      <SelectTrigger className="w-full h-8 bg-[var(--surface-2)] border-transparent text-[13px] rounded-lg disabled:cursor-not-allowed disabled:opacity-50">
                        <SelectValue placeholder={tt("Разрешение")} />
                      </SelectTrigger>
                      <SelectContent className="bg-[var(--surface-3)] border-border">
                        {/* (правка 1164) Тиры 1440p/2160p помечаются, а не
                            прячутся: на слабой карте прогон почти наверняка
                            уйдёт в shared memory, но решение остаётся за
                            пользователем — например, когда он знает, что
                            клип короткий. */}
                        {qualities.map((q) => {
                          const need = tierMinVramGb(q)
                          const locked = need > 0 && !isTierAvailable(q, gpuGb)
                          return (
                            <SelectItem key={q} value={q}>
                              {locked
                                ? tt("{{tier}} — нужно ≥{{gb}} ГБ VRAM", { tier: q, gb: need })
                                : q}
                            </SelectItem>
                          )
                        })}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label className="text-xs text-muted-foreground">{tt("Соотношение")}</Label>
                    {/* (правка 152) В режиме «Кадры» соотношение берётся из первого кадра — селектор заблокирован */}
                    <Select
                      value={curAspect}
                      disabled={video.mode === 'flf'}
                      onValueChange={(a) => {
                        const { quality } = parseResolution(video.resolution, presets)
                        setResolution(resolveResolution(quality, a, presets))
                        patchVideo({ lowResMPManual: false })
                      }}
                    >
                      <SelectTrigger className="w-full h-8 bg-[var(--surface-2)] border-transparent text-[13px] rounded-lg disabled:cursor-not-allowed disabled:opacity-50">
                        <SelectValue placeholder={video.mode === 'flf' ? tt("Из кадра") : tt("Соотношение")} />
                      </SelectTrigger>
                      {video.mode !== 'flf' && (
                        <SelectContent className="bg-[var(--surface-3)] border-border">
                          {aspects.map((a) => (
                            <SelectItem key={a} value={a}>{a}</SelectItem>
                          ))}
                        </SelectContent>
                      )}
                    </Select>
                  </div>
                </div>

                {/* Free-resolution toggle (правка 158) — (правка 887) доступна и в
                    режиме «Кадры»: MP задаёт общий размер, пропорция остаётся
                    точной из первого кадра (flfNominalFromMegapixels). */}
                <button
                  type="button"
                  onClick={toggleFreeResolution}
                  aria-pressed={freeOn}
                  className={cn(
                    'w-full flex items-center gap-2 px-3 py-2 rounded-lg text-xs font-medium transition-colors',
                    freeOn
                      ? 'bg-mode/15 text-foreground'
                      : 'bg-[var(--surface-2)] text-muted-foreground hover:bg-[var(--surface-3)] hover:text-foreground',
                  )}
                >
                  <SlidersHorizontalIcon className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{tt("Свободное разрешение")}</span>
                  {freeOn && (
                    <span className="ml-auto text-[10px] font-mono tabular-nums text-mode/90">
                      {freeMP.toFixed(2)} MP ({freeDims.w}×{freeDims.h})
                    </span>
                  )}
                </button>

                {/* Free-resolution MP slider */}
                {freeOn && (
                  <motion.div
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: 'auto' }}
                    className="overflow-hidden"
                  >
                    <div className="space-y-1 px-1">
                      <SettingSlider
                        label={tt("Разрешение (MP)")}
                        labelTitle={tt("Точный размер видео в мегапикселях. Рядом показано итоговое разрешение в пикселях; в поле справа можно ввести вручную до {{mp}} MP.", { mp: freeCapMp })}
                        value={freeMP}
                        onChange={(v) => patchVideo({
                          finalResolution: Math.min(freeCapMp, Math.max(0.2, Math.round(v * 100) / 100)),
                          lowResMPManual: false,
                        })}
                        min={0.2}
                        max={freeCapMp}
                        step={0.05}
                        formatValue={(v) => {
                          // (правки 121, 124, 887) итог: gen кратная 32 + точный кроп;
                          // в «Кадрах» — точная пропорция первого кадра
                          const d = freeDimsFor(v)
                          return `${v.toFixed(2)} MP (${d.w}×${d.h})`
                        }}
                        inputMin={0.2}
                        inputMax={freeCapMp}
                        inputHint={`0.2–${freeCapMp} MP. Выше ${FREE_WARN_MP} MP — заметно больше VRAM и времени рендера`}
                      />
                    </div>
                  </motion.div>
                )}
              </div>
            )
          })()}

          <DurationSlider
            min={framesMin}
            max={framesMax}
            step={framesStep}
            fps={fps}
            hint={tt("ползунок — до 29 с; больше — введите число в поле вручную")}
          />

          {/* (правки 1153, 1158, 1160) Детализация — сила refiner-LoRA
              Open-Regenerate 2K на Pass 2. (правка 1160) Ползунок вынесен из
              «Дополнительных параметров» в основные — сразу под «Длительность»:
              это рычаг качества, а не тонкая настройка. Активен только в
              двухпроходном режиме; значение своё, отдельно от Refine и Tile
              Upscale. */}
          {(() => {
            const isDraftPass = video.pipeline === 'draft' && video.mode !== 'extend'
            return (
              <div className={cn('space-y-1', isDraftPass && 'opacity-60')}>
                <SettingSlider
                  label={tt("Детализация")}
                  labelTitle={tt(
                    "Сила refiner-LoRA Open-Regenerate 2K на втором проходе: выше — больше микродетализации и резкости, ниже — мягче. По умолчанию 0%: лора не подключается вовсе и не тратит VRAM, включите ползунок, если нужна микродетализация. Pass 1 не затрагивает; в однопроходном режиме недоступна.",
                  )}
                  value={Math.round((video.refinerDetail ?? REFINER_LORA_STRENGTH_DEFAULT) * 100)}
                  min={0}
                  max={200}
                  step={5}
                  disabled={isDraftPass}
                  onChange={(v) => patchVideo({ refinerDetail: v / 100 })}
                  formatValue={() => `${Math.round((video.refinerDetail ?? REFINER_LORA_STRENGTH_DEFAULT) * 100)}%`}
                />
                {isDraftPass && (
                  <p className="text-[10px] text-muted-foreground">
                    {tt("Доступно только в двухпроходном режиме")}
                  </p>
                )}
              </div>
            )
          })()}


          {/* Reference manager — содержимое зависит от режима (правка 146) */}
          {video.mode === 'flf' ? (
            /* ── Режим «Кадры»: первый/последний кадр + аудио-референсы ── */
            <div className="space-y-2.5">
              <Label className="text-xs text-muted-foreground flex items-center justify-between">
                <span>{tt("Кадры и аудио")}</span>
                <span className="text-[10px] font-normal">
                  {refCounts.audio}/{refLimits.audio} aud
                </span>
              </Label>

              <div className="grid grid-cols-2 gap-2">
                {(['start', 'end'] as const).map((slotKey) => {
                  const slot = slotKey === 'start' ? video.startFrame : video.endFrame
                  const isStart = slotKey === 'start'
                  return (
                    <div
                      key={slotKey}
                      onDragOver={(e) => { e.preventDefault(); setRefsDragOver(true) }}
                      onDragLeave={() => setRefsDragOver(false)}
                      onDrop={(e) => {
                        e.preventDefault()
                        setRefsDragOver(false)
                        const f = Array.from(e.dataTransfer.files).find((x) => detectKind(x.name) === 'image')
                        if (f) void addFrameFile(f, isStart ? 'start' : 'end')
                        else toast.error(tt("Нужна картинка"))
                      }}
                      // (правка 887) занятый слот клик не открывает файловый диалог:
                      // замена — через «убрать» + выбор заново. Плюс клик по фону
                      // закрытого просмотрщика всплывает сюда же из портала.
                      onClick={() => { if (!slot) frameInputRef.current?.click() }}
                      data-frame-slot={slotKey}
                      className={cn(
                        'border-2 border-dashed rounded-lg py-3 text-center cursor-pointer transition-all',
                        refsDragOver ? 'border-mode bg-mode/10' : 'border-border hover:border-mode/50 hover:bg-[var(--surface-2)]',
                        isStart ? 'flf-slot-start' : 'flf-slot-end',
                      )}
                    >
                      {slot ? (
                        <div className="px-2">
                          {/* (правка 273) previewUrl пустой после перезапуска (localStorage
                              не хранит blob:) — фолбэк на серверный файл по path.
                              (правка 719) Клик по кадру — полноэкранный просмотр
                              (общий компонент, как у рефов).
                              (правка 908) Кадры тоже кроятся: кроп первого/последнего
                              кадра задаёт и пропорции ролика, поэтому после кропа
                              пересчитываем width/height слота (правка 152). */}
                          <RefPreviewThumb
                            kind="image"
                            name={slot.name}
                            path={slot.path ?? ''}
                            url={slot.previewUrl || undefined}
                            className="w-full block"
                            title={tt("Открыть кадр во весь экран")}
                            stopPropagation
                            crop={slot.crop}
                            originalSrc={cropOriginalSrc(slot)}
                            onCrop={async (rect, blob) => {
                              const dims = readImageDims(blob)
                              await applyCropToRef(slot, rect, blob, async (patch) => {
                                const size = await dims
                                const current = useGenStore.getState().video
                                if ((isStart ? current.startFrame : current.endFrame)?.path !== slot.path) return
                                const next: VideoFrameSlot = {
                                  ...slot,
                                  ...patch,
                                  ...(size ? { width: size.w, height: size.h } : {}),
                                }
                                if (isStart) setVideoStartFrame(next)
                                else setVideoEndFrame(next)
                              }, 'generate')
                            }}
                          >
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img
                              src={slot.previewUrl || comfyInputUrl(slot.path)}
                              alt={slot.name}
                              className="w-full h-16 object-cover rounded-md cursor-zoom-in"
                            />
                          </RefPreviewThumb>
                          <p className="text-[10px] text-muted-foreground truncate mt-1">
                            {slot.name}
                            {/* (правка 908) подпись: кадр уже обрезан */}
                            {isCropped(slot) && (
                              <span className="ml-1 text-[9px] text-mode/80" title={tt("Кадр обрезан — оригинал сохранён в ComfyUI input/")}>{tt("кроп")}</span>
                            )}
                          </p>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              discardSourceUpload(isStart ? 'start' : 'end')
                              setUploadingRefs(false)
                              if (isStart) setVideoStartFrame(null)
                              else setVideoEndFrame(null)
                            }}
                            className="text-[10px] text-destructive hover:text-destructive mt-0.5"
                          >
                            {tt("убрать")}
                          </button>
                        </div>
                      ) : (
                        <>
                          <ImageIcon className="w-4 h-4 text-muted-foreground mx-auto mb-1" />
                          <p className="text-xs text-muted-foreground font-medium">{isStart ? tt("Первый кадр") : tt("Последний кадр")}</p>
                          <p className="text-[10px] text-muted-foreground/60">{isStart ? tt("обязательный") : tt("необязательный")}</p>
                        </>
                      )}
                    </div>
                  )
                })}
              </div>

              <AudioRefsBlock
                onPick={() => audioOnlyInputRef.current?.click()}
                dragOver={refsDragOver}
                setDragOver={setRefsDragOver}
                onDropFiles={(files) => void addAudioOnlyFiles(files)}
                uploading={uploadingRefs}
                counts={`${refCounts.audio}/${refLimits.audio} aud`}
                hint={tt("аудио для голоса/озвучки (WAV, MP3…)")}
              />
              <input
                ref={frameInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/bmp,image/tiff"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0]
                  if (f) {
                    // Оба слота пользуются один input: стартовый, если пуст или последний занят.
                    // (правка 347) Читаем стор в момент вызова (getState), а не
                    // рендер-замыкание `video` — onChange мог отработать после
                    // patchVideo, но до ре-рендера, и кадр улетал не в тот слот.
                    const vs = useGenStore.getState().video
                    const target = !vs.startFrame || (vs.startFrame && vs.endFrame) ? 'start' : 'end'
                    void addFrameFile(f, target)
                  }
                  e.target.value = ''
                }}
              />
              <input
                ref={audioOnlyInputRef}
                type="file"
                multiple
                accept="audio/wav,audio/mpeg,audio/ogg,audio/flac,audio/aac,audio/mp4,audio/x-m4a"
                className="hidden"
                onChange={(e) => {
                  void addAudioOnlyFiles(Array.from(e.target.files ?? []))
                  e.target.value = ''
                }}
              />

              {video.refs.some((r) => r.kind === 'audio') && (
                <div className="space-y-2">
                  {video.refs.map((ref, i) => ref.kind === 'audio' ? renderRefCard(ref, i) : null)}
                </div>
              )}
            </div>
          ) : video.mode === 't2v' ? (
            /* ── Режим «Текст»: только аудио-референсы ── */
            <div className="space-y-2.5">
              <AudioRefsBlock
                onPick={() => audioOnlyInputRef.current?.click()}
                dragOver={refsDragOver}
                setDragOver={setRefsDragOver}
                onDropFiles={(files) => void addAudioOnlyFiles(files)}
                uploading={uploadingRefs}
                counts={`${refCounts.audio}/${refLimits.audio} aud`}
                hint={tt("аудио для голоса/озвучки — картинки/видео в этом режиме не используются")}
              />
              <input
                ref={audioOnlyInputRef}
                type="file"
                multiple
                accept="audio/wav,audio/mpeg,audio/ogg,audio/flac,audio/aac,audio/mp4,audio/x-m4a"
                className="hidden"
                onChange={(e) => {
                  void addAudioOnlyFiles(Array.from(e.target.files ?? []))
                  e.target.value = ''
                }}
              />
              {video.refs.some((r) => r.kind === 'audio') && (
                <div className="space-y-2">
                  {video.refs.map((ref, i) => ref.kind === 'audio' ? renderRefCard(ref, i) : null)}
                </div>
              )}
            </div>
          ) : (
            /* ── Режим «Референсы»: как раньше ── */
            <div className="space-y-2.5">
              <Label
                className="text-xs text-muted-foreground flex items-center justify-between"
                title={tt("Чтобы привязать файл к описанию, введите @ в тексте — появится список. Реплики героев оборачивайте в <d>…</d>.")}
              >
                <span>{tt("Референсы")}</span>
                <span className="text-[10px] font-normal">
                  {refCounts.image}/{refLimits.image} img · {refCounts.video}/{refLimits.video} vid ·{' '}
                  {refCounts.audio}/{refLimits.audio} aud
                </span>
              </Label>

              <div
                onDragOver={(e) => { e.preventDefault(); setRefsDragOver(true) }}
                onDragLeave={() => setRefsDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault()
                  setRefsDragOver(false)
                  // (правка 974) Карточка из галереи — в видео-референсы.
                  const raw = e.dataTransfer.getData(H3_VIDEO_DND_MIME)
                  if (raw) {
                    try {
                      const parsed = JSON.parse(raw) as { filename?: string; subfolder?: string }
                      void addGalleryVideoRef(parsed.filename ?? '', parsed.subfolder ?? '')
                    } catch {
                      toast.error(tt("Не удалось прочитать перетащенное видео"))
                    }
                    return
                  }
                  void addReferenceFiles(Array.from(e.dataTransfer.files))
                }}
                onClick={() => refsInputRef.current?.click()}
                className={cn(
                  'border-2 border-dashed rounded-lg py-4 text-center cursor-pointer transition-all',
                  refsDragOver ? 'border-mode bg-mode/10' : 'border-border hover:border-mode/50 hover:bg-[var(--surface-2)]',
                )}
              >
                <input
                  ref={refsInputRef}
                  type="file"
                  multiple
                  accept="image/png,image/jpeg,image/webp,image/bmp,image/tiff,video/mp4,video/webm,video/quicktime,video/x-matroska,video/x-msvideo,video/x-m4v,audio/wav,audio/mpeg,audio/ogg,audio/flac,audio/aac,audio/mp4,audio/x-m4a"
                  className="hidden"
                  onChange={(e) => {
                    void addReferenceFiles(Array.from(e.target.files ?? []))
                    e.target.value = ''
                  }}
                />
                {uploadingRefs ? (
                  <p className="text-xs text-mode">{tt("Загрузка референсов…")}</p>
                ) : (
                  <>
                    <UploadIcon className="w-5 h-5 text-muted-foreground mx-auto mb-1.5" />
                    <p className="text-xs text-muted-foreground">
                      {tt("Перетащите,")}{' '} <span className="text-mode underline">{tt("выберите")}</span> {' '}{tt("или вставьте по")}{' '}
                      <span className="font-mono text-mode">Ctrl+V</span>
                    </p>
                  </>
                )}
              </div>

              {video.refs.length > 0 && (
                <div className="space-y-2">
                  {video.refs.map(renderRefCard)}
                </div>
              )}

              {/* (правка 1175) Ассеты (RefMod) — рядом с обычными референсами:
                  тот же смысл (удержать персонажа/локацию/предмет), но дешёвое
                  по токенам и живёт между запусками. В «Продлении» не показан:
                  у Extender своей референс-тракт. */}
              {video.mode !== 'extend' && <RefModStrip mode="generate" />}

              {/* ref + аудио: Audio Guide ведёт генерацию, а в готовый ролик
                  сервер подставляет оригинальную дорожку. Опция — только когда
                  есть аудио-реф; в t2v/flf аудио-гайд уже штатный. */}
              {refCounts.audio > 0 && (
                <label className="flex items-start gap-2 rounded-lg border border-success/25 bg-success/5 p-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={video.audioGuide === true}
                    onChange={(e) => patchVideo({ audioGuide: e.target.checked })}
                    className="mt-0.5 accent-[var(--success)]"
                  />
                  <span className="min-w-0">
                    <span className="block text-xs font-medium text-foreground">
                      {tt("Сохранить оригинальный звук и вести по нему")}
                    </span>
                    <span className="block text-[10px] text-muted-foreground/70 leading-snug mt-0.5">
                      {tt("Аудио-рефы станут Audio Guide; в итоговое видео подставится оригинальная дорожка первого аудио-рефа, обрезанная по длине ролика.")}
                    </span>
                  </span>
                </label>
              )}
            </div>
          )}


          {/* (правка 1274) Пресеты-добавки к промпту: стиль, цвет, плёнка,
              ракурс, движение камеры. Стоят ВЫШЕ «Дополнительных параметров».
              Во всех списках по умолчанию «Не применять» — в промпт не уходит
              ничего; выбранный фрагмент доклеивается к промпту на сервере
              напрямую, без ассистента (в поле ввода, истории и метаданных его
              нет — выбор живёт в настройках вкладки). В «Продлении» пресеты не
              участвуют: там промпты у каждого клипа свои. */}
          <div className="space-y-2">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setShowPresets(!showPresets)}
                className="flex-1 flex items-center justify-between px-3 py-2 rounded-lg bg-[var(--surface-2)] border border-border hover:border-mode/30 transition-all text-left"
              >
                <span className="text-xs font-medium text-muted-foreground">
                  {tt("Пресеты")}
                  {(() => {
                    const n = [video.presetStyle, video.presetGrade, video.presetFilm, video.presetCamera, video.presetMotion]
                      .filter((v) => v && v !== PRESET_NONE).length
                    return n > 0 ? ` · ${tt('выбрано')}: ${n}` : ''
                  })()}
                </span>
                <span className={cn('text-[10px] text-muted-foreground transition-transform', showPresets && 'rotate-180')}>▼</span>
              </button>
              {/* (правка 1331) Сброс всего выбора пресетов — одной кнопкой. */}
              {[video.presetStyle, video.presetGrade, video.presetFilm, video.presetCamera, video.presetMotion].some((v) => v && v !== PRESET_NONE) && (
                <button
                  type="button"
                  title={tt('Сбросить все пресеты')}
                  onClick={() => patchVideo({ presetMotion: PRESET_NONE, presetCamera: PRESET_NONE, presetStyle: PRESET_NONE, presetGrade: PRESET_NONE, presetFilm: PRESET_NONE })}
                  className="px-2.5 py-2 rounded-lg border border-border bg-[var(--surface-2)] text-[10px] text-muted-foreground transition-all hover:border-mode/30"
                >
                  {tt('Сбросить')}
                </button>
              )}
            </div>

            {showPresets && (
              <motion.div
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: 'auto' }}
                className="space-y-3 pl-1 overflow-hidden"
              >
                {/* (правка 1331) Мини-карточки с превью вместо выпадающих списков. */}
                <PresetPicker
                  categories={[
                    { cat: 'motion' as PresetCategory, label: tt('Движение камеры'), title: tt('Как движется камера: наезд, облёт, трекинг, ручная дрожь. Формулировки — по официальному словарю H3 (тип + амплитуда + скорость).') },
                    { cat: 'camera' as PresetCategory, label: tt('Ракурс и композиция'), title: tt('Крупность, точка съёмки, объектив — как кадрирован кадр.') },
                    { cat: 'style' as PresetCategory, label: tt('Стиль'), title: tt('Манера рисунка: кино, аниме, Arcane, акварель, лепка и другие. Добавляется в промпт как есть, без ассистента.') },
                    { cat: 'grade' as PresetCategory, label: tt('Колор-грейд'), title: tt('Цветокоррекция готового видео: тил-энд-оранж, ч/б, неон, винил и другие.') },
                    { cat: 'film' as PresetCategory, label: tt('Плёнка и оптика'), title: tt('Эмуляция плёнки и оптики: Portra, CineStill, Super-8, анаморф. Хорошо сочетается с любым грейдом.') },
                  ]}
                  selection={{ motion: video.presetMotion, camera: video.presetCamera, style: video.presetStyle, grade: video.presetGrade, film: video.presetFilm }}
                  onPick={(cat, id) => patchVideo({ [presetFieldFor(cat)]: id } as Partial<typeof video>)}
                  onAddCustom={(cat) => setPresetEditor({ cat, edit: null })}
                  onEdit={(cat, target) => setPresetEditor({ cat, edit: target })}
                />
                <p className="text-[10px] text-muted-foreground/70 leading-snug">
                  {tt('Выбранные фразы добавляются в конец промпта только при генерации — поле ввода и история остаются чистыми.')}
                </p>
                {/* (правка 1332) Редактор своих пресетов; после сохранения — сразу выбрать. */}
                <PresetEditor
                  open={presetEditor !== null}
                  category={presetEditor?.cat ?? undefined}
                  edit={presetEditor?.edit ?? null}
                  onClose={() => setPresetEditor(null)}
                  onSaved={(cat, id) => patchVideo({ [presetFieldFor(cat)]: id } as Partial<typeof video>)}
                />
              </motion.div>
            )}
          </div>

          {/* Collapsible: Additional parameters */}
          <div className="space-y-2">
            <button
              type="button"
              onClick={() => setShowAdvanced(!showAdvanced)}
              className="w-full flex items-center justify-between px-3 py-2 rounded-lg bg-[var(--surface-2)] border border-border hover:border-mode/30 transition-all text-left"
            >
              <span className="text-xs font-medium text-muted-foreground">{tt("Дополнительные параметры")}</span>
              <span className={cn('text-[10px] text-muted-foreground transition-transform', showAdvanced && 'rotate-180')}>▼</span>
            </button>

            {showAdvanced && (
              <motion.div
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: 'auto' }}
                className="space-y-3 pl-1 overflow-hidden"
              >
                {/* (правка 829) «Зациклено»: бесшовный цикл — конец переходит в начало.
                    Круговой латент-паддинг: сэмплер видит латент с обёрнутыми клипами
                    по краям (стык денойзится как обычная граница клипов), декод отдаёт
                    ровно один цикл. В продлении недоступно — там своя схема стыковки. */}
                {(() => {
                  const loopDisabled = video.mode === 'extend'
                  const loopOn = video.loop === true && !loopDisabled
                  return (
                    <div className="space-y-1.5">
                      <label
                        className={cn(
                          'flex items-start gap-2 rounded-lg p-2.5 transition-colors',
                          loopDisabled
                            ? 'bg-[var(--surface-2)] opacity-50 cursor-not-allowed'
                            : loopOn
                              ? 'bg-mode/10 cursor-pointer'
                              : 'bg-[var(--surface-2)] hover:bg-[var(--surface-3)] cursor-pointer',
                        )}
                        title={loopDisabled
                          ? tt("Зацикливание недоступно в режиме продления: там видео собирается из клипов, и стык задаётся исходником.")
                          : tt("Сэмплер получает латент с обёрнутыми клипами по краям, поэтому конец плавно переходит в начало. Ролик можно ставить на повтор без шва в картинке и звуке.")}
                      >
                        <input
                          type="checkbox"
                          checked={loopOn}
                          disabled={loopDisabled}
                          onChange={(e) => {
                            const on = e.target.checked
                            // (правка 1007) при включении сразу поднимаем первый проход
                            // до 8 шагов; выше уже выставленное значение не трогаем.
                            patchVideo(on
                              ? {
                                loop: true,
                                ...(video.pipeline === 'draft'
                                  ? { draftSteps: Math.max(8, video.draftSteps ?? 0) }
                                  : { firstSamplerSteps: Math.max(8, video.firstSamplerSteps ?? 0) }),
                              }
                              : { loop: false })
                          }}
                          className="mt-0.5 accent-[var(--feature-loop)]"
                        />
                        <span className="min-w-0 flex-1 space-y-1">
                          <span className="flex items-center justify-between gap-1.5">
                            <span className="flex items-center gap-1.5">
                              <span className={cn('text-xs font-medium', loopOn ? 'text-loop' : 'text-foreground/80')}>
                                {tt("Зациклено")}
                              </span>
                              <span className="text-[10px] text-muted-foreground/70">
                                {tt("бесшовный повтор")}
                              </span>
                            </span>
                            {loopOn && (
                              <span className="text-[10px] font-mono text-loop/80">
                                {loopInfo.frames} {' '}{tt("кадр ·")}{' '} {Math.round(loopInfo.seconds)} {' '}{tt("с")}
                              </span>
                            )}
                          </span>
                          {loopOn && (
                            <span className="block text-[10px] leading-relaxed text-muted-foreground/80">
                              {tt("Описывайте состояние, а не события: статичная камера, одно циклическое движение, без «потом» и накопительных эффектов. Референс-картинка помогает; first/last-frame якоря — мешают.")}
                            </span>
                          )}
                        </span>
                      </label>
                      {/* (правка 1008) Настройки лупа: 2 вида — чистый звук,
                         1 вид + rotate — ровнее движение в точке стыка. */}
                      {loopOn && (
                        <div className="space-y-1 px-1">
                          <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
                            <span className="shrink-0">{tt("Видов:")}</span>
                            <button
                              type="button"
                              onClick={() => patchVideo({ loopViews: 2 })}
                              className={cn(
                                'rounded-md border px-1.5 py-0.5 transition-colors',
                                video.loopViews !== 1
                                  ? 'border-mode/50 bg-mode/10 text-mode'
                                  : 'border-border text-muted-foreground hover:border-mode/30',
                              )}
                              title={tt("Второй вид со сдвигом на полцикла убирает «кашу» в звуке на стыке, но занимает примерно вдвое больше времени.")}
                            >
                              2 · {tt("звук")}
                            </button>
                            <button
                              type="button"
                              onClick={() => patchVideo({ loopViews: 1 })}
                              className={cn(
                                'rounded-md border px-1.5 py-0.5 transition-colors',
                                video.loopViews === 1
                                  ? 'border-mode/50 bg-mode/10 text-mode'
                                  : 'border-border text-muted-foreground hover:border-mode/30',
                              )}
                              title={tt("Один вид быстрее; сдвиг точки склейки включён автоматически.")}
                            >
                              1 · {tt("движение")}
                            </button>
                          </div>
                          <p className="text-[10px] leading-relaxed text-muted-foreground/70">
                            {video.loopViews === 1
                              ? tt("1 вид: точка склейки сдвигается на каждом шаге автоматически. Если звук на стыке «кашей» — верните 2 вида.")
                              : tt("2 вида: чище звук на стыке. Если дёргается картинка — попробуйте 1 вид со сдвигом склейки.")}
                          </p>
                        </div>
                      )}
                      {loopOn && loopInfo.overTrained && (
                        <p className="text-[10px] leading-relaxed text-warning/90 px-1">
                          {tt("С обёрнутым контекстом длина превышает обученный диапазон H3 (~362 кадра) — стык может выйти заметным.")}
                        </p>
                      )}
                    </div>
                  )
                })()}

                {/* Root: Seed */}
                <SeedBlock />

                {/* Драфт-пайплайн: настройки единственного прохода; Pass 2 нет */}
                {(() => {
                  const isDraft = video.pipeline === 'draft' && video.mode !== 'extend'
                  // (правка 802) Сплита сигм больше нет: шаги pass 1 — это и есть
                  // длина расписания, поэтому сводка простая.
                  const pass1Split = Math.max(1, Math.round(video.firstSamplerSteps ?? 6))
                  const pass2Steps =
                    (video.sigmaVariant || '3step') === '3step'
                      ? 3
                      : (video.sigmaVariant || '3step') === '4step'
                        ? 4
                        : (video.sigmaVariant || '3step') === '5step'
                          ? 5
                          : (video.sigmaVariant || '3step') === '6step'
                            ? 6
                            : 7
                  const pass2SigmaStart =
                    video.sigmaVariant === '5step'
                      ? 0.9231
                      : video.sigmaVariant === '6step'
                        ? 0.9412
                        : video.sigmaVariant === '7step'
                          ? 0.95
                          : 0.9035
                  return (
                    <>
                      {/* (правка 277) «Рефы: режим размера» вынесен в ОСНОВНЫЕ настройки
                          (был в доп.). (правка 281) Режимы с референсами-картинками:
                          ref (рефы), extend (продление), flf (кадры — первый/последний).
                          Только t2v (текст) без рефов — Match/Max неактуален. */}
                      {video.mode !== 't2v' && (
                        <div className="space-y-1">
                          <Label
                            className="text-xs text-muted-foreground"
                            title={tt("Как обрабатывать загруженные картинки. Match — быстрее; Max — точнее сохраняет детали референсов, но медленнее.")}
                          >
                            {tt("Рефы: режим размера")}
                          </Label>
                          <div className="grid grid-cols-2 gap-1.5">
                            <button
                              type="button"
                              onClick={() => patchVideo({ referenceDetail: 'match' })}
                              className={cn(
                                'px-2 py-1.5 rounded-md border text-xs transition-colors',
                                (video.referenceDetail || 'match') === 'match'
                                  ? 'border-mode/40 text-mode bg-mode/10'
                                  : 'border-border text-muted-foreground hover:text-foreground',
                              )}
                            >
                              {tt("Match (быстро)")}
                            </button>
                            <button
                              type="button"
                              onClick={() => patchVideo({ referenceDetail: 'max' })}
                              className={cn(
                                'px-2 py-1.5 rounded-md border text-xs transition-colors',
                                video.referenceDetail === 'max'
                                  ? 'border-mode/40 text-mode bg-mode/10'
                                  : 'border-border text-muted-foreground hover:text-foreground',
                              )}
                            >
                              {tt("Max (качество)")}
                            </button>
                          </div>
                        </div>
                      )}

                      {/* Collapsible: Pass 1 (в драфте — единственный проход) */}
                      <div className="space-y-1.5">
                        <button
                          type="button"
                          onClick={() => setShowPass1(!showPass1)}
                          className="w-full flex items-center justify-between px-3 py-1.5 rounded-md bg-[var(--surface-3)] border border-border/60 hover:border-mode/30 transition-all text-left"
                        >
                          <span className="text-xs font-medium text-muted-foreground">
                            {isDraft ? tt("Драфт — единственный проход") : 'Pass 1 — Low-res'}
                          </span>
                          <span className={cn('text-[10px] text-muted-foreground transition-transform', showPass1 && 'rotate-180')}>▼</span>
                        </button>

                        {showPass1 && (
                          <motion.div
                            initial={{ opacity: 0, height: 0 }}
                            animate={{ opacity: 1, height: 'auto' }}
                            className="space-y-3 pl-1 overflow-hidden"
                          >
                            {/* Разрешение канвы Pass 1 — только 'full': в драфте
                                разрешение берётся из ОСНОВНЫХ настроек сверху */}
                            {!isDraft && (
                            <div className="space-y-1">
                              {(() => {
                                // (правка 1408) Потолок тот же, что у clampLowResMP:
                                // растёт вместе с floor'ом на 1440p/2160p.
                                const maxLowRes = lowResCapMP(pass1Target.finalMP)
                                return (
                                  <SettingSlider
                                    label={tt("Low-res разрешение (MP)")}
                                    labelTitle={tt("Размер чернового прохода: чем меньше, тем быстрее. При выборе разрешения значение автоматически ставится на безопасный минимум (не ниже ½ MP и 1/2,25 площади финального кадра). Его можно уменьшить или увеличить вручную — при следующей смене разрешения значение снова выставится автоматически.")}
                                    value={typeof video.lowResMP === 'number' ? Math.min(video.lowResMP, maxLowRes) : 0.2}
                                    onChange={(v) => {
                                      const clamped = Math.min(maxLowRes, Math.round(v * 100) / 100)
                                      patchVideo({ lowResMP: clamped, lowResMPManual: true })
                                    }}
                                    min={0.2}
                                    max={maxLowRes}
                                    step={0.05}
                                    inputMin={0.1}
                                    inputMax={maxLowRes}
                                    inputHint={`0.1–${maxLowRes.toFixed(2)} MP — размер чернового прохода (при пресетах — только скорость)`}
                                  />
                                )
                              })()}
                            </div>
                            )}

                            {/* (правка 802) Шаги Pass 1 — один слайдер: сплита
                                сигм больше нет, это ровно число шагов pass 1.
                                (правки 890, 892) стандарт — 6, вручную можно от 4:
                                4 быстрее, но на части сюжетов тряска/сетка. */}
                            <div className="space-y-1">
                              <SettingSlider
                                label={isDraft ? tt("Шаги драфта") : tt("Шаги (pass 1)")}
                                labelTitle={
                                  isDraft
                                    ? 'Сколько шагов делает модель, рисуя видео. Стандарт — 6: надёжно сходится; 4 — быстрее, но на части сюжетов появляется тряска или сетка. Ниже 4 смысла нет.'
                                    : 'Сколько шагов делает черновой проход (low-res). Стандарт — 6; 4 — быстрее, но возможен тряска/сетка на переднем плане. Ниже 4 смысла нет.'
                                }
                                value={isDraft ? Math.max(MIN_FIRST_PASS_STEPS, video.draftSteps ?? DEFAULT_FIRST_PASS_STEPS) : Math.max(MIN_FIRST_PASS_STEPS, video.firstSamplerSteps ?? DEFAULT_FIRST_PASS_STEPS)}
                                onChange={(v) =>
                                  patchVideo(
                                    isDraft
                                      ? { draftSteps: Math.max(MIN_FIRST_PASS_STEPS, Math.round(v)) }
                                      : { firstSamplerSteps: Math.max(MIN_FIRST_PASS_STEPS, Math.round(v)) },
                                  )
                                }
                                min={MIN_FIRST_PASS_STEPS}
                                max={isDraft ? 16 : 30}
                                step={1}
                                inputMin={MIN_FIRST_PASS_STEPS}
                                inputMax={isDraft ? 30 : 128}
                                inputHint={
                                  isDraft
                                    ? `${MIN_FIRST_PASS_STEPS}–30 шагов единственного прохода (стандарт — ${DEFAULT_FIRST_PASS_STEPS})`
                                    : `${MIN_FIRST_PASS_STEPS}–128 шагов pass 1. Выше 30 — заметно дольше генерация`
                                }
                              />
                              {/* Живая сводка: pass 1 рисует весь график, pass 2
                                  детализирует после апскейла своим sigma-профилем. */}
                              {!isDraft && (
                                <p className="text-[10px] text-muted-foreground/70 leading-snug">
                                  Pass 1: σ 1.0 → 0 ({pass1Split} {' '}{tt("шагов) · Pass 2: σ")}{' '} {pass2SigmaStart} → 0 ({pass2Steps} {' '}{tt("шага)")}
                                </p>
                              )}
                            </div>

                      <div className="space-y-1">
                        <Label
                          className="text-xs text-muted-foreground"
                          title={tt("Способ, которым модель рисует кадры. Влияет на детализацию и стабильность; если не уверены — оставьте euler.")}
                        >
                          {tt("Сэмплер")}
                        </Label>
                        <Select
                          value={video.pass1Sampler || 'euler'}
                          onValueChange={(v) => patchVideo({ pass1Sampler: v })}
                        >
                          <SelectTrigger className="w-full h-9 bg-[var(--surface-2)] border-border text-sm rounded-md">
                            <SelectValue placeholder={tt("Выберите")} />
                          </SelectTrigger>
                          <SelectContent className="bg-[var(--surface-3)] border-border">
                            {SAMPLER_OPTIONS.map((o) => (
                              <SelectItem key={o.value} value={o.value}>
                                {tt(o.label)}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>

                      <div className="space-y-1">
                        <Label
                          className="text-xs text-muted-foreground"
                          title={tt("Как модель распределяет работу между шагами. Обычно лучше оставить simple.")}
                        >
                          {tt("Планировщик")}
                        </Label>
                        <Select
                          value={video.pass1Scheduler || 'simple'}
                          onValueChange={(v) => patchVideo({ pass1Scheduler: v })}
                        >
                          <SelectTrigger className="w-full h-9 bg-[var(--surface-2)] border-border text-sm rounded-md">
                            <SelectValue placeholder={tt("Выберите")} />
                          </SelectTrigger>
                          <SelectContent className="bg-[var(--surface-3)] border-border">
                            {SCHEDULER_OPTIONS.map((o) => (
                              <SelectItem key={o.value} value={o.value}>
                                {tt(o.label)}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    </motion.div>
                  )}
                </div>

                {/* Collapsible: Pass 2 — только пайплайн 'full' */}
                {!isDraft && (
                <div className="space-y-1.5">
                  <button
                    type="button"
                    onClick={() => setShowPass2(!showPass2)}
                    className="w-full flex items-center justify-between px-3 py-1.5 rounded-md bg-[var(--surface-3)] border border-border/60 hover:border-mode/30 transition-all text-left"
                  >
                    <span className="text-xs font-medium text-muted-foreground">Pass 2 — High-res</span>
                    <span className={cn('text-[10px] text-muted-foreground transition-transform', showPass2 && 'rotate-180')}>▼</span>
                  </button>

                  {showPass2 && (
                    <motion.div
                      initial={{ opacity: 0, height: 0 }}
                      animate={{ opacity: 1, height: 'auto' }}
                      className="space-y-3 pl-1 overflow-hidden"
                    >
                      <div className="space-y-1">
                        <Label
                          className="text-xs text-muted-foreground"
                          title={tt("Сколько шагов делает финальный проход детализации. Больше — чётче картинка, но дольше.")}
                        >
                          {tt("Sigma-профиль (шаги)")}
                        </Label>
                        <Select
                          value={video.sigmaVariant || '3step'}
                          onValueChange={(v) => patchVideo({ sigmaVariant: v })}
                        >
                          <SelectTrigger className="w-full h-9 bg-[var(--surface-2)] border-border text-sm rounded-md">
                            <SelectValue placeholder={tt("Выберите")} />
                          </SelectTrigger>
                          <SelectContent className="bg-[var(--surface-3)] border-border">
                            <SelectItem value="3step">{tt("3 шага (быстрее)")}</SelectItem>
                            <SelectItem value="4step">{tt("4 шага (баланс)")}</SelectItem>
                            <SelectItem value="5step">{tt("5 шагов (высокое)")}</SelectItem>
                            <SelectItem value="6step">{tt("6 шагов (оч. высокое)")}</SelectItem>
                            <SelectItem value="7step">{tt("7 шагов (макс.)")}</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>

                      <div className="space-y-1">
                        <Label
                          className="text-xs text-muted-foreground"
                          title={tt("Способ, которым модель рисует кадры. Влияет на детализацию и стабильность; если не уверены — оставьте euler.")}
                        >
                          {tt("Сэмплер")}
                        </Label>
                        <Select
                          value={video.pass2Sampler || 'euler'}
                          onValueChange={(v) => patchVideo({ pass2Sampler: v })}
                        >
                          <SelectTrigger className="w-full h-9 bg-[var(--surface-2)] border-border text-sm rounded-md">
                            <SelectValue placeholder={tt("Выберите")} />
                          </SelectTrigger>
                          <SelectContent className="bg-[var(--surface-3)] border-border">
                            {SAMPLER_OPTIONS.map((o) => (
                              <SelectItem key={o.value} value={o.value}>
                                {tt(o.label)}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>

                    </motion.div>
                  )}
                </div>
                )}

              {/* (правки 1153, 1158) Детализация — сила refiner-LoRA
                  Open-Regenerate 2K. Ползунок в основных параметрах (не в
                  «Дополнительных»): это рычаг качества. Активен только в
                  двухпроходном режиме: в однопроходном Pass 2 нет. Значение
                  хранится отдельно от Refine и Tile Upscale. */}
              {/* (правка 1160) Ползунок перенесён в основные параметры — сразу под
                  «Длительность» (см. выше). Здесь оставлено только закрытие
                  блока «Дополнительные параметры». */}
              </>

                  )
                })()}
              </motion.div>
            )}
          </div>
        </div>

        {/* Pinned bottom: generation status */}
        {/* (правка 475) панель статуса/превью — surface-1, в цвет панели настроек */}
        <div className="shrink-0 rounded-b-xl border-t border-border px-6 py-3 bg-[var(--surface-1)]/90 backdrop-blur-sm">
          <GenerationStatus
            isGenerating={isGenerating}
            phase={phase}
            progressPercent={progressPercent}
            statusMessage={statusMessage}
            error={error}
            onInterrupt={interrupt}
            onReset={reset}
            onGenerate={() => void handleGenerate()}
            generateLabel={tt("Сгенерировать видео")}
            generateDisabled={!canGenerateNow}
            outputFolder={video.outputFolder || ''}
            onOutputFolderChange={(f) => patchVideo({ outputFolder: f })}
            generateTitle={
              assistantBusy
                ? tt("💬 Ассистент отвечает — дождитесь ответа или прервите его")
                : canGenerate
                  ? tt("Сгенерировать видео (Ctrl+Enter)")
                  : tt("Введите промпт")
            }
            startedAt={videoStartedAt}
            promptId={promptId}
            executingTitle={executingTitle}
            nodeStep={nodeStep}
            nodeTotal={nodeTotal}
            nodeElapsedMs={nodeElapsedMs}
            passFullRes={video.mode === 'flf'}
          />
        </div>
      </div>

      {/* RIGHT: prompt + results */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Prompt card — takes all available space, results grid stays at bottom */}
        <div className="px-5 pt-3 pb-3 space-y-3 overflow-hidden flex flex-col shrink-0">
          <div className="space-y-2 flex flex-col">
            <div className="relative">
              <MentionTextarea
                value={video.prompt}
                onChange={setPrompt}
                onKeyDown={handleKeyDown}
                placeholder="A girl with <Picture 1> walks through the market from <Video 1> and says: <d>Almost there.</d> …"
                mentions={mentions}
                className="h-[220px] pr-14"
              />
              {/* (правка 717) Кнопки поля — вертикальная колонка с ровными
                  интервалами (PromptFieldTools). Раньше каждая позиционировалась
                  сама (right-2 / right-10 / right-[4.25rem]) и налезала на
                  соседей. */}
              <PromptFieldTools>
                <PromptEditButton onOpen={() => setPromptEditorOpen(true)} />
                {/* (правка 691) «Очистить» + «Исправить» — над микрофоном (PromptFixButton/PromptClearButton). */}
                <PromptClearButton
                  disabled={!video.prompt.trim()}
                  onClear={() => setPrompt('')}
                />
                <PromptFixButton onFix={() => setFixOpen(true)} />
              </PromptFieldTools>
              {/* (правка 74) Голосовой ввод: круглый микрофон внутри поля промпта */}
              {/* (правка 118) hotkey: R/К — диктовка в поле промпта */}
              <VoiceInputButton
                hotkey
                onText={(t) => {
                  const cur = video.prompt
                  setPrompt((cur ? cur.trimEnd() : '') ? `${cur.trimEnd()} ${t}` : t)
                }}
              />
              <PromptEditorDialog
                open={promptEditorOpen}
                onOpenChange={setPromptEditorOpen}
                initialText={video.prompt}
                onSave={setPrompt}
                onSaveAndRun={() => {
                  void handleGenerate()
                }}
                placeholder="A girl with <Picture 1> walks through the market from <Video 1> and says: <d>Almost there.</d> …"
                mentions={mentions}
              />
              {/* (правка 691) Диалог «Исправить промпт» из поля: задание +
                  текущий черновик уходят в generate-чат ассистента. */}
              <PromptFixDialog
                open={fixOpen}
                onOpenChange={setFixOpen}
                hint={tt("Промпт и ваше задание уйдут в чат ассистента вкладки «Генерация» — ответ можно будет вставить обратно кнопкой «В промпт». Ctrl+Enter — отправить, Esc — отмена.")}
                onSubmit={(req) => requestImprovePrompt(video.prompt, { mode: 'generate', fixRequest: req })}
              />
            </div>
            <div className="winter-greeting" aria-hidden="true"><span>{tt('С Новым Годом!')}</span></div>
            {/* Live prompt quality hints (non-blocking) */}
            <PromptQuality prompt={video.prompt} refsCount={video.refs.length} />

            {/* Prompt tools: history & ready-made examples.
                Dropdowns render in a portal (document.body) — inside the
                panel they would fall behind the video gallery stacking
                contexts. */}
            <div className="hidden items-center gap-1.5">
              <button
                ref={historyBtnRef}
                type="button"
                onClick={() => {
                  setHistoryOpen((o) => !o)
                  setExamplesOpen(false)
                }}
                className={cn(
                  'inline-flex items-center gap-1 px-2 py-1 rounded-md text-[10px] border transition-colors',
                  historyOpen
                    ? 'border-mode/40 text-mode bg-mode/10'
                    : 'border-border text-muted-foreground hover:text-foreground',
                )}
              >
                <HistoryIcon className="w-3 h-3" />
                {' '}{tt("История")}{' '}
                {mounted && historyEntries.length > 0 && (
                  <span className="ml-0.5 px-1 rounded-full bg-[var(--surface-3)] text-[10px] text-muted-foreground">
                    {historyEntries.length}
                  </span>
                )}
              </button>
              <button
                ref={examplesBtnRef}
                type="button"
                onClick={() => {
                  setExamplesOpen((o) => !o)
                  setHistoryOpen(false)
                }}
                className={cn(
                  'inline-flex items-center gap-1 px-2 py-1 rounded-md text-[10px] border transition-colors',
                  examplesOpen
                    ? 'border-mode/40 text-mode bg-mode/10'
                    : 'border-border text-muted-foreground hover:text-foreground',
                )}
              >
                <SparklesIcon className="w-3 h-3" />
                {' '}{tt("Примеры")}
              </button>
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">{badges}</div>
            </div>

            {(historyOpen || examplesOpen) && (
              <div
                className="fixed inset-0 z-[95]"
                onClick={() => {
                  setHistoryOpen(false)
                  setExamplesOpen(false)
                }}
              />
            )}
            {historyOpen &&
              historyBtnRef.current &&
              createPortal(
                <div
                  className="fixed z-[100] w-[340px] max-h-80 overflow-y-auto rounded-lg border border-border bg-[var(--surface-3)] shadow-2xl shadow-black/60"
                  style={dropdownPos(historyBtnRef.current)}
                >
                  <div className="flex items-center justify-between px-2.5 py-1.5 border-b border-border sticky top-0 bg-[var(--surface-3)]">
                    <span className="text-[10px] font-semibold text-foreground">{tt("История промптов")}</span>
                    {historyEntries.length > 0 && (
                      <button
                        type="button"
                        onClick={clearHistory}
                        className="text-[10px] text-muted-foreground hover:text-destructive"
                      >
                        {tt("очистить всё")}
                      </button>
                    )}
                  </div>
                  {historyEntries.length === 0 && (
                    <p className="px-2.5 py-3 text-xs text-muted-foreground">
                      {tt("Пока пусто — запущенные промпты сохраняются здесь автоматически.")}
                    </p>
                  )}
                  {historyEntries.map((e) => (
                    <div
                      key={e.id}
                      className="group flex items-start gap-2 px-2.5 py-1.5 hover:bg-white/5 cursor-pointer"
                      onClick={() => {
                        setPrompt(e.text)
                        setHistoryOpen(false)
                        toast.success(tt("Промпт вставлен из истории"))
                      }}
                    >
                      <button
                        type="button"
                        onClick={(ev) => {
                          ev.stopPropagation()
                          toggleHistoryFavorite(e.id)
                        }}
                        title={e.favorite ? tt("Убрать из избранного") : tt("В избранное")}
                        className={cn(
                          'shrink-0 mt-0.5 w-4 h-4 flex items-center justify-center transition-colors',
                          e.favorite ? 'text-warning' : 'text-muted-foreground/40 hover:text-warning',
                        )}
                      >
                        <StarIcon className="w-3 h-3" fill={e.favorite ? 'currentColor' : 'none'} />
                      </button>
                      <p className="flex-1 min-w-0 text-xs text-foreground/90 leading-snug line-clamp-2 break-words">
                        {tt(e.text)}
                      </p>
                      <button
                        type="button"
                        onClick={(ev) => {
                          ev.stopPropagation()
                          removeHistoryEntry(e.id)
                        }}
                        className="shrink-0 mt-0.5 w-4 h-4 flex items-center justify-center text-muted-foreground/40 hover:text-destructive opacity-0 group-hover:opacity-100 transition-opacity"
                        title={tt("Удалить из истории")}
                      >
                        <XIcon className="w-3 h-3" />
                      </button>
                    </div>
                  ))}
                </div>,
                document.body
              )}
            {examplesOpen &&
              examplesBtnRef.current &&
              createPortal(
                <div
                  className="fixed z-[100] w-[340px] max-h-80 overflow-y-auto rounded-lg border border-border bg-[var(--surface-3)] shadow-2xl shadow-black/60"
                  style={dropdownPos(examplesBtnRef.current)}
                >
                  <div className="px-2.5 py-1.5 border-b border-border sticky top-0 bg-[var(--surface-3)]">
                    <span className="text-[10px] font-semibold text-foreground">{tt("Готовые примеры")}</span>
                  </div>
                  {EXAMPLES.map((ex) => (
                    <div
                      key={tt(ex.title)}
                      className="px-2.5 py-1.5 hover:bg-white/5 cursor-pointer"
                      onClick={() => applyExample(ex.text)}
                    >
                      <p className="text-xs font-medium text-foreground">{tt(ex.title)}</p>
                      <p className="text-[10px] text-muted-foreground/80 line-clamp-2 leading-snug break-words">
                        {tt(ex.text)}
                      </p>
                    </div>
                  ))}
                  <p className="px-2.5 py-2 text-[10px] text-muted-foreground/60 border-t border-border">
                    {tt("Заменяет текущий промпт (с возможностью отменить). Промпты — на английском: модель понимает его лучше всего.")}
                  </p>
                </div>,
                document.body
              )}
          </div>
        </div>

        {/* Results (правка 1418: без pt — верхний отступ у закреплённой панели галереи) */}
        <div className="flex-1 overflow-y-auto px-5 pb-5 min-h-0 bg-[var(--background)]">
          <VideoGalleryGrid
            folder={outputFolder}
            files={visibleFiles}
            loading={galleryLoading}
            onRefresh={loadGallery}
            onDeleteFile={deleteFile}
            onToggleLike={toggleLike}
            onlyLiked={onlyLiked}
            onToggleOnlyLiked={toggleOnlyLiked}
            likedCount={likedCount}
            emptyHint={
              outputFolder
                ? tt("В папке «{{p1}}» пока нет видео. Новые генерации лягут в неё.", { p1: outputFolder })
                : tt("Здесь появятся сгенерированные видео. Опишите сцену, добавьте референс-изображение и нажмите «Сгенерировать видео».")
            }
          />
        </div>
      </div>

      {/* (правка 442) Ассистент — правая боковая панель (чаты режима
          «Генерация»; resize за левую границу, сворачивается в рейл) */}
      <AssistantPanel mode="generate" />

      {/* (правка 719) Просмотр рефов теперь у каждого превью (общий
          компонент RefPreviewThumb) — отдельного диалога на вкладке больше
          нет. Раньше он висел «в конце» и открывался только картинкам-рефам;
          видео-рефы и кадры flf были без просмотра. */}
    </div>
  )
}
