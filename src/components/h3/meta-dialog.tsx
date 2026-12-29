'use client'

/**
 * MetaDialog — modal that displays WanGP generation metadata.
 * Renders the generation params in a human-readable layout: prompt block,
 * key parameters grid, references summary; everything else collapses
 * under "Ещё" as raw JSON.
 */
import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { motion } from 'framer-motion'
import { XIcon, InfoIcon, Loader2Icon, ImageIcon, FilmIcon, AudioLinesIcon, ArrowDownToLineIcon, RotateCcwIcon, LayersIcon, CopyIcon } from 'lucide-react'
import { toast } from '@/lib/toast'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useGenStore } from '@/lib/gen-store'
// (правка 1206) «В редактор» для картинки несёт промпт в стор «Изображений»
import { usePhotoStore } from '@/lib/photo-store'
import { useRefineTarget } from '@/lib/refine-target-store'
import { restoreFromMeta } from '@/lib/restore-from-meta'
// (правка 1239) «На Доску» из окна метаданных
import { addMediaToBoard } from '@/lib/board-send'
import { RefViewerDialog, RefViewerData } from './ref-viewer-dialog'
import { useTranslation } from 'react-i18next' // (правка 955)

interface MetaDialogProps {
  /** Relative path of the file (subfolder/filename). */
  filePath: string
  /** Display name (usually just the filename). */
  filename: string
  onClose: () => void
}

type MetaValue = string | number | boolean | null | undefined | Record<string, unknown> | unknown[]

const IMAGE_INTENT_LABELS: Record<string, string> = {
  identity: 'персонаж / объект',
  scene: 'сцена',
  style: 'стиль',
  composition: 'композиция',
}

const AUDIO_INTENT_LABELS: Record<string, string> = {
  voice: 'голос',
  drive: 'темп / ритм',
  style: 'стиль',
}

const DETAIL_LABELS: Record<string, string> = {
  match: 'Соответствовать выходу (match)',
  max: 'Максимальная детализация (max)',
}

function formatDuration(seconds: number): string {
  const m = Math.floor(seconds / 60)
  const s = Math.floor(seconds % 60)
  return `${m}:${String(s).padStart(2, '0')}`
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—'
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} ГБ`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} МБ`
  return `${(bytes / 1024).toFixed(0)} КБ`
}

function formatCreatedAt(raw: unknown): string | null {
  const n = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(n) || n <= 0) return null
  return new Date(n * 1000).toLocaleString('ru-RU')
}

function basename(p: unknown): string {
  return typeof p === 'string' ? p.split(/[\\/]/).pop() || p : '—'
}

interface RefEntry {
  type?: string
  path?: string
  /** New schema: imageIntent value or free-text role. */
  role?: string
  /** Old WanGP schema. */
  image_intent?: string
  audio_intent?: string
  include_audio?: boolean
}

function RefRow({ ref, index, onView }: { ref: RefEntry; index: number; onView?: (r: RefEntry) => void }) {
  const { t } = useTranslation() // (правка 955)

  const type = (ref.type || '').toLowerCase()
  const Icon = type === 'image' ? ImageIcon : type === 'video' ? FilmIcon : AudioLinesIcon
  // (правка 476) Картинки и видео открываются во вьювере по клику на строку
  const viewable = !!ref.path && (type === 'image' || type === 'video')
  // New schema keeps the intent in `role`; old WanGP used image_intent/audio_intent
  const intent =
    type === 'image'
      ? (IMAGE_INTENT_LABELS[ref.image_intent || ref.role || 'identity'] ?? ref.role) || '—'
      : type === 'audio'
        ? AUDIO_INTENT_LABELS[ref.audio_intent || 'voice']
        : ref.include_audio === false
          ? 'без звука'
          : 'со звуком'

  // Live thumbnail: server extracts a poster/frame for image/video
  // references straight from ComfyUI's input/ dir.
  const canThumb =
    !!ref.path && (type === 'image' || type === 'video')
  const thumbUrl =
    canThumb && ref.path
      ? `/api/comfy/file?filename=${encodeURIComponent(ref.path)}&subfolder=&type=input&width=96`
      : null
  const [thumbFailed, setThumbFailed] = useState(false)
  const showThumb = thumbUrl && !thumbFailed

  return (
    <div
      className={cn(
        'flex items-start gap-2 rounded-md bg-[var(--surface-2)] border border-border px-2 py-1.5',
        viewable && 'cursor-pointer hover:border-mode/40 transition-colors',
      )}
      onClick={viewable ? () => onView?.(ref) : undefined}
      title={viewable ? t("Открыть во вьювере") : undefined}
    >
      <span className="text-[10px] font-mono text-muted-foreground shrink-0 mt-0.5">#{index + 1}</span>
      {showThumb ? (
        /* eslint-disable-next-line @next/next/no-img-element */
        <img
          src={thumbUrl}
          alt=""
          loading="lazy"
          onError={() => setThumbFailed(true)}
          className={cn(
            'w-10 h-10 rounded-md object-cover border shrink-0',
            type === 'image' ? 'border-kind-image/30' : 'border-mode/30',
          )}
        />
      ) : (
        <Icon className={cn(
          'w-3.5 h-3.5 shrink-0 mt-0.5',
          type === 'image' ? 'text-kind-image' : type === 'video' ? 'text-kind-video' : 'text-kind-audio',
        )} />
      )}
      <div className="min-w-0 flex-1">
        <p className="text-xs text-foreground/90 truncate" title={basename(ref.path)}>{basename(ref.path)}</p>
        <p className="text-[10px] text-muted-foreground">
          {intent}
          {ref.role ? t("· роль: {{p1}}", { p1: ref.role }) : ''}
        </p>
      </div>
    </div>
  )
}

function ParamCell({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-0.5">
      <p className="text-[10px] font-medium text-muted-foreground">{label}</p>
      <div className="text-sm text-foreground/90 break-words">{children}</div>
    </div>
  )
}

export function MetaDialog({ filePath, filename, onClose }: MetaDialogProps) {
  const { t } = useTranslation() // (правка 955)

  const [data, setData] = useState<Record<string, MetaValue> | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  // (правка 476) открытый во вьювере референс (картинка/видео)
  const [viewingRef, setViewingRef] = useState<RefViewerData | null>(null)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)

    fetch(`/api/comfy/meta?path=${encodeURIComponent(filePath)}`)
      .then((res) => {
        if (!res.ok) {
          const ct = res.headers.get('content-type') || ''
          if (ct.includes('json')) return res.json().then((d) => { throw new Error(d.error || `HTTP ${res.status}`) })
          throw new Error(`HTTP ${res.status}`)
        }
        return res.json()
      })
      .then((json) => {
        if (!cancelled) setData(json)
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => { cancelled = true }
  }, [filePath])

  // Esc закрывает диалог (как и в VideoLightbox); когда открыт вьювер рефа — его закроет сам Dialog
  useEffect(() => {
    const h = (e: KeyboardEvent) => { if (e.key === 'Escape' && !viewingRef) onClose() }
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  }, [onClose, viewingRef])

  // The sidecar is a FLAT object written by use-video-gen
  // ({ created_at, generation_time, job_id, prompt, seed, ... }).
  // Very old files may nest params under `params` — fall back to that.
  const params = ((data?.params && typeof data.params === 'object' && !Array.isArray(data.params))
    ? data.params
    : data) as Record<string, unknown> | null

  const prompt = typeof params?.prompt === 'string' ? params.prompt : null
  // (правка 147) Режим генерации (правка 146): ref | t2v | flf.
  // Показываем явно в сетке и убираем из «Ещё», чтобы не затерялся в JSON.
  const MODE_LABELS: Record<string, string> = {
    t2v: 'Текст в видео',
    flf: 'Первый/последний кадр',
    ref: 'Референсы',
    extend: 'Продление видео', // (правка 161)
    refine: 'Рефайн видео', // (правка 264)
    controlnet: 'ControlNet (движение)',
    upscale: 'Апскейл / DLSS',
    facerefine: 'Face Refine (лица)',
    tileupscale: 'Тайловый апскейл',
    fps: 'FPS (интерполяция)',
  }
  const generationMode = typeof params?.generation_mode === 'string'
    ? params.generation_mode.trim().toLowerCase()
    : ''
  // (правка 1206) Прогон вкладки «Изображения»: тот же тракт и тот же сайдкар,
  // но результат — один PNG. Диалог обязан сказать это в строке «Режим» и не
  // врать про длительность/кадры.
  const isPhoto = params?.photo === true || params?.photo === 'true'
  const isAudioRefine = params?.refine_mode === 'audio'
  const baseModeLabel = isAudioRefine
    ? `Refine · ${params.audio_mode === 'voice-over' ? t('Новая озвучка') : t('Улучшить звук')}`
    : MODE_LABELS[generationMode] ?? (generationMode ? generationMode : null)
  const modeLabel = isPhoto && baseModeLabel
    ? `${t("Изображение")} · ${baseModeLabel}`
    : isPhoto ? t("Изображение") : baseModeLabel
  // (правка 147) FL2VA: первый/последний кадр — отдельные файлы в input/.
  const firstFrame = typeof params?.first_frame === 'string' && params.first_frame ? params.first_frame : null
  const lastFrame = typeof params?.last_frame === 'string' && params.last_frame ? params.last_frame : null
  // References: current schema `references`, legacy WanGP `minimax_h3_references`
  // (правка 470) flf-меты пишут первый кадр и в references (якорь для
  // рефайна) — в диалоге он уже показан блоком «Первый кадр», не дублируем.
  const references = (
    Array.isArray(params?.references)
      ? (params.references as RefEntry[])
      : Array.isArray(params?.minimax_h3_references)
        ? (params.minimax_h3_references as RefEntry[])
        : []
  ).filter((r) => r?.path !== firstFrame && r?.path !== lastFrame)
  // (правка 1206) Ассеты (RefMod), реально подмешанные в прогон. Пишут их теперь
  // все писатели меты (генерация, картинки, рефайн), старые сайдкары Refine
  // уже содержали это поле.
  const appliedMods: Array<{ id: string; strength: number; copies?: number }> = (
    Array.isArray(params?.applied_refmods) ? (params.applied_refmods as unknown[]) : []
  )
    .filter((m): m is Record<string, unknown> => !!m && typeof m === 'object')
    .map((m) => ({
      id: String(m.id ?? '').trim(),
      strength: Number.isFinite(Number(m.strength)) ? Number(m.strength) : 1,
      ...(Number.isFinite(Number(m.copies)) && Number(m.copies) > 1 ? { copies: Number(m.copies) } : {}),
    }))
    .filter((m) => m.id)
  const videoLength = typeof params?.video_length === 'number' ? params.video_length : null
  // (правка 1110) Основная модель и LoRA: показываем и структуру `loras`
  // (сила + триггер), и старую строку `lora` у прежних сайдкаров.
  const diffusionModel = typeof params?.diffusion_model === 'string' && params.diffusion_model
    ? params.diffusion_model
    : typeof params?.diffusionModel === 'string' && params.diffusionModel
      ? params.diffusionModel
      : null
  const loraList: Array<{ name: string; strength: number | null; trigger: string }> = (() => {
    // (правка 1170) Лору, которая в старых версиях шла встроенной, в метаданных
    // не показываем: сейчас её нет, и строка о ней в карточке только путает.
    const isBuiltinLora = (name: string) => /turbo/i.test(name)
    const raw = params?.loras
    if (Array.isArray(raw)) {
      return raw
        .map((x) => (x && typeof x === 'object' ? (x as Record<string, unknown>) : null))
        .filter((x): x is Record<string, unknown> => !!x && typeof x.name === 'string')
        .map((x) => ({
          name: String(x.name),
          strength: typeof x.strength === 'number' && Number.isFinite(x.strength) ? x.strength : null,
          trigger: typeof x.trigger === 'string' ? x.trigger : '',
        }))
        .filter((x) => !isBuiltinLora(x.name))
    }
    const legacy = typeof params?.lora === 'string' ? params.lora : ''
    return legacy
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .filter((name) => !isBuiltinLora(name))
      .map((name) => ({ name, strength: null, trigger: '' }))
  })()
  // fps не выдумываем: если его нет в метаданных — не считаем длительность
  // из числа кадров по дефолтным 24 (получалось неверное значение).
  const fps = typeof params?.fps === 'number' && params.fps > 0 ? params.fps : null
  const durationSeconds =
    typeof params?.duration_seconds === 'number' ? params.duration_seconds : null
  // Steps: two-pass workflow stores pass1_steps/pass2_steps; legacy stores num_inference_steps
  const pass1 = typeof params?.pass1_steps === 'number' ? params.pass1_steps : null
  const pass2 = typeof params?.pass2_steps === 'number' ? params.pass2_steps : null
  // (правка 440) Pass 2 реально идёт НЕ всегда: pipeline 'draft' — один
  // проход (шаги = draft_steps), extend с extend_two_pass=false —
  // однопроходный (правка 247). Сайдкар пишет pass1_steps/pass2_steps
  // безусловно — без этой проверки диалог показывал «4 + 3» и сэмплер
  // pass 2 даже там, где второго прохода не было.
  const isDraft = params?.pipeline === 'draft'
  const extendSinglePass = generationMode === 'extend' && params?.extend_two_pass === false
  const pass2Ran = pass2 != null && !isDraft && !extendSinglePass
  const draftSteps = typeof params?.draft_steps === 'number' ? params.draft_steps : null
  const stepsLabel = isDraft
    ? String(draftSteps ?? pass1 ?? '—')
    : pass1 != null || pass2 != null
      ? pass2Ran ? `${pass1 ?? '—'} + ${pass2 ?? '—'}` : `${pass1 ?? '—'}`
      : params?.num_inference_steps != null
        ? String(params.num_inference_steps)
        : // Однопроходные режимы (face-refine, тайловый апскейл) пишут шаги
          // полем steps — старые сайдкары до появления pass1_steps.
          params?.steps != null && typeof params.steps === 'number'
            ? String(params.steps)
            : null

  // "Ещё": everything except the fields already rendered above
  const restJson = (() => {
    if (!data) return null
    const shallow = { ...data }
    delete shallow.params
    const p = params && params !== data ? { ...params } : null
    if (p) {
      delete p.prompt
      delete p.model_type
      delete p.seed
      delete p.resolution
      delete p.video_length
      delete p.num_inference_steps
      delete p.pass1_steps
      delete p.pass2_steps
      delete p.steps // показан строкой «Шаги» (fallback однопроходных режимов)
      delete p.guidance_scale
      delete p.activated_loras
      delete p.loras_multipliers
      delete p.lora
      // (правка 1110) показаны блоком «Модель и LoRA»
      delete p.loras
      delete p.customLoras
      delete p.diffusion_model
      delete p.diffusionModel
      delete p.references
      delete p.minimax_h3_references
      // (правка 1206) показаны блоком «Ассеты» и строкой «Режим» — в «Ещё» они
      // только дублировались бы
      delete p.applied_refmods
      delete p.applied_refmods_tokens
      delete p.refmods_skipped
      delete p.photo
      delete p.minimax_h3_reference_detail
      delete p.minimax_h3_text_encoder
      delete p.pass2_sampler // (правка 69) — показан явно выше
      delete p.pass1_sampler // (правка 70)
      delete p.pass1_scheduler // (правка 70)
      delete p.generation_mode // (правка 147) — показан явно выше
      delete p.first_frame // (правка 147) — показан явно выше
      delete p.last_frame // (правка 147) — показан явно выше
      // (правка 94) Поля сайдкара апскейла — показаны отдельным блоком ниже
      delete p.tool
      delete p.duration_seconds
      delete p.fps
      // (правка 829) «Зациклено» — показано ячейкой «Цикл» выше
      delete p.loop
      delete p.loop_frames
      delete p.loop_pad_clips
      delete p.loop_views
      delete p.file_size
      delete p.source_file
      delete p.upscale_feature
      delete p.upscale_options
      // (правка 1170) ключи встроенной лоры из старых сайдкаров — не показываем:
      // сейчас такой лоры в студии нет, и мёртвая строка в JSON только путает.
      for (const k of Object.keys(p)) if (/turbo/i.test(k)) delete p[k]
    }
    const merged = p ? { ...shallow, ...p } : shallow
    return Object.keys(merged).length > 0 ? JSON.stringify(merged, null, 2) : null
  })()

  /* (правка 94) Сайдкар апскейла (DLSS / RTX Video): без промпта, но с
   * информацией о файле — показываем отдельным блоком вместо пустоты. */
  const isUpscaleMeta = typeof params?.tool === 'string'

  /* Порталим в body (как VideoLightbox): внутри грида предки с transform/
     filter (framer-анимации) ломают position:fixed и обрезают модалку. */
  const content = (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className="modal-backdrop fixed inset-0 z-[9999] flex items-center justify-center bg-black/70 backdrop-blur-sm p-4"
      onClick={onClose}
    >
      <motion.div
        initial={{ scale: 0.95, opacity: 0 }}
        animate={{ scale: 1, opacity: 1 }}
        exit={{ scale: 0.95, opacity: 0 }}
        className="w-full max-w-lg max-h-[80vh] rounded-xl border border-border bg-[var(--surface-3)] shadow-2xl overflow-hidden flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-border shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <InfoIcon className="w-4 h-4 text-mode shrink-0" />
            <h3 className="text-sm font-medium truncate">{filename}</h3>
          </div>
          <Button variant="ghost" size="sm" onClick={onClose} className="h-7 w-7 p-0">
            <XIcon className="w-4 h-4" />
          </Button>
        </div>

        {/* Body */}
        {/* (правка 564) select-text: значения метаданных можно выделять и копировать. */}
        <div className="select-text flex-1 overflow-y-auto p-4 space-y-4">
          {loading && (
            <div className="flex items-center justify-center py-8">
              <Loader2Icon className="w-5 h-5 animate-spin text-muted-foreground" />
              <span className="ml-2 text-sm text-muted-foreground">{t("Загрузка метаданных…")}</span>
            </div>
          )}

          {error && (
            <div className="text-center py-6">
              <p className="text-sm text-warning">{error}</p>
              <p className="text-xs text-muted-foreground mt-1">{t("Файл метаданных не найден или недоступен")}</p>
            </div>
          )}

          {data && !loading && (
            <>
              {/* Job id line */}
              {typeof data.job_id === 'string' && (
                <p className="text-[10px] text-muted-foreground font-mono">job {data.job_id}</p>
              )}

              {/* (правка 94) Инфо о файле апскейла (DLSS 5 / RTX Video) */}
              {isUpscaleMeta && (
                <div className="space-y-1">
                  <p className="text-[10px] font-medium text-muted-foreground">
                    {t("Результат апскейла")}
                  </p>
                  <div className="grid grid-cols-2 gap-2 rounded-md border border-border bg-[var(--surface-2)] p-3">
                    <ParamCell label={t("Инструмент")}>
                      <span className="text-sm">{String(params?.tool)}</span>
                    </ParamCell>
                    <ParamCell label={t("Разрешение")}>
                      {typeof params?.resolution === 'string' ? params.resolution : '—'}
                    </ParamCell>
                    <ParamCell label={t("Длительность")}>
                      {typeof params?.duration_seconds === 'number'
                        ? t("{{p1}} ({{p2}} с)", { p1: formatDuration(params.duration_seconds), p2: params.duration_seconds.toFixed(1) })
                        : '—'}
                    </ParamCell>
                    <ParamCell label="FPS">
                      {typeof params?.fps === 'number' ? `${params.fps}` : '—'}
                    </ParamCell>
                    <ParamCell label={t("Размер файла")}>
                      {typeof params?.file_size === 'number' ? formatSize(params.file_size) : '—'}
                    </ParamCell>
                    <ParamCell label={t("Создано")}>
                      {formatCreatedAt(params?.created_at) ?? '—'}
                    </ParamCell>
                    {typeof params?.source_file === 'string' && params.source_file && (
                      <div className="col-span-2">
                        <ParamCell label={t("Исходник")}>
                          <span className="font-mono text-xs break-all">{params.source_file}</span>
                        </ParamCell>
                      </div>
                    )}
                    {typeof params?.upscale_feature === 'string' && (
                      <div className="col-span-2">
                        <ParamCell label={t("Настройка DLSS")}>
                          <span className="font-mono text-xs">{String(params.upscale_feature)}</span>
                        </ParamCell>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Prompt */}
              {prompt && (
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-[10px] font-medium text-muted-foreground">{t("Промпт")}</p>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          if (isAudioRefine) {
                            const refine = useRefineTarget.getState()
                            refine.patchAudio({ prompt })
                            refine.setPanel('audio')
                            window.dispatchEvent(new CustomEvent('h3:goto-refine'))
                            toast.success(t('Промпт загружен в редактор'))
                            onClose()
                            return
                          }
                          // Quick: prompt + seed only
                          // (правка 1206) у картинки свой стор и своя вкладка:
                          // «В редактор» обязан нести промпт в «Изображения»,
                          // а не в форму «Генерации».
                          if (isPhoto) {
                            const photo = usePhotoStore.getState()
                            photo.setPrompt(prompt)
                            if (typeof params?.seed === 'number' && params.seed >= 0) {
                              photo.setSeed(params.seed)
                            }
                            window.dispatchEvent(new CustomEvent('h3:goto-photo'))
                            toast.success(t("Промпт загружен в редактор"), {
                              description: t("Только промпт и seed. Для полного восстановления используйте «Повторить»."),
                            })
                            onClose()
                            return
                          }
                          const store = useGenStore.getState()
                          store.setVideoPrompt(prompt)
                          if (typeof params?.seed === 'number' && params.seed >= 0) {
                            store.setVideoSeed(params.seed)
                          }
                          window.dispatchEvent(new CustomEvent('h3:goto-generate'))
                          toast.success(t("Промпт загружен в редактор"), {
                            description: t("Только промпт и seed. Для полного восстановления используйте «Повторить»."),
                          })
                          onClose()
                        }}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[10px] border border-mode/30 bg-mode/10 text-mode hover:bg-mode/20 transition-colors"
                        title={isAudioRefine ? t('Перенести промпт в Refine звука') : t("Загрузить промпт и seed в форму генерации")}
                      >
                        <ArrowDownToLineIcon className="w-3 h-3" />
                        {' '}{t("В редактор")}
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          const ok = await restoreFromMeta(filePath)
                          if (ok) onClose()
                        }}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[10px] border border-success/30 bg-success/10 text-success hover:bg-success/20 transition-colors"
                        title={isAudioRefine ? t('Восстановить исходное видео и настройки звука') : t("Восстановить ВСЕ параметры генерации (промпт, seed, референсы, сэмплеры, разрешение…)")}
                      >
                        <RotateCcwIcon className="w-3 h-3" />
                        {' '}{t("Повторить")}
                      </button>
                      {/* (правка 1239) «На Доску» — окно метаданных открывается и
                          из видеогалерей, и из «Изображений»; файл всегда в output/ */}
                      <button
                        type="button"
                        onClick={() => {
                          const idx = filePath.lastIndexOf('/')
                          const subfolder = idx >= 0 ? filePath.slice(0, idx) : ''
                          addMediaToBoard({ filename, subfolder, source: 'output' })
                        }}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[10px] border border-success/30 bg-success/10 text-success hover:bg-success/20 transition-colors"
                        title={t("Положить карточку этой работы на «Доску»")}
                      >
                        <LayersIcon className="w-3 h-3" />
                        {' '}{t("На Доску")}
                      </button>
                      {/* (правка 1436) Маленькая кнопка рядом с промптом — скопировать
                          его целиком, не открывая редактор и не меняя форму. */}
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            await navigator.clipboard.writeText(prompt)
                            toast.success(t("Промпт скопирован в буфер обмена"))
                          } catch {
                            toast.error(t("Не удалось скопировать"))
                          }
                        }}
                        className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-border bg-[var(--surface-2)] text-muted-foreground hover:border-mode/40 hover:text-foreground transition-colors"
                        title={t("Скопировать промпт")}
                        aria-label={t("Скопировать промпт")}
                      >
                        <CopyIcon className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                  <div className="rounded-md bg-[var(--surface-2)] border border-border p-2.5 text-xs text-foreground/90 whitespace-pre-wrap break-words max-h-48 overflow-y-auto leading-relaxed">
                    {prompt}
                  </div>
                </div>
              )}

              {/* (правка 1110) Модель и LoRA — во всех режимах генерации. */}
              {(diffusionModel || loraList.length > 0) && (
                <div className="space-y-1">
                  <p className="text-[10px] font-medium text-muted-foreground">
                    {t("Модель и LoRA")}
                  </p>
                  <div className="rounded-md border border-border bg-[var(--surface-2)] p-2.5 space-y-1.5">
                    {diffusionModel && (
                      <div className="flex items-baseline gap-2">
                        <span className="w-12 shrink-0 text-[10px] text-muted-foreground">{t("Модель")}</span>
                        <span className="font-mono text-[11px] break-all" title={diffusionModel}>
                          {basename(diffusionModel)}
                        </span>
                      </div>
                    )}
                    <div className="flex items-start gap-2">
                      <span className="w-12 shrink-0 text-[10px] text-muted-foreground">LoRA</span>
                      <div className="min-w-0 flex-1 space-y-0.5">
                        {loraList.length === 0 ? (
                          <span className="text-[11px] text-muted-foreground/70">{t("не применялись")}</span>
                        ) : (
                          loraList.map((l) => (
                            <div key={l.name} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                              <span className="font-mono text-[11px] break-all">{basename(l.name)}</span>
                              {l.strength != null && (
                                <span className="shrink-0 rounded bg-mode/10 px-1 font-mono text-[10px] text-mode">
                                  ×{l.strength.toFixed(2)}
                                </span>
                              )}
                              {l.trigger && (
                                <span className="text-[10px] italic text-muted-foreground/80 break-words">
                                  «{l.trigger}»
                                </span>
                              )}
                            </div>
                          ))
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* Key parameters grid */}
              <div className="grid grid-cols-2 gap-x-4 gap-y-3">
                {/* (правка 147) Режим генерации — первое в сетке, чтобы сразу
                    было видно, какой путь модели был задействован. */}
                {modeLabel && (
                  <ParamCell label={t("Режим")}>
                    <span className="text-sm text-mode">{modeLabel}</span>
                  </ParamCell>
                )}
                <ParamCell label="Seed">
                  <span className="font-mono">{typeof params?.seed === 'number' ? params.seed : '—'}</span>
                </ParamCell>
                <ParamCell label={t("Разрешение")}>{params?.resolution != null ? String(params.resolution) : '—'}</ParamCell>
                {/* (правка 1206) У картинки «длительность» — технический кадр
                    клипа (22 кадра, из которых берут один), показывать её как у
                    видео значит соврать в метаданных. Формат — одной подписью,
                    без «(22 кадр.)»: это внутренняя деталь цепочки. */}
                {isPhoto ? (
                  <ParamCell label={t("Формат")}>{t("Изображение")}</ParamCell>
                ) : (
                  <ParamCell label={t("Длительность")}>
                    {durationSeconds != null
                      ? `${durationSeconds.toFixed(1)} c${videoLength != null ? ` · ${videoLength} кадр.` : ''}`
                      : videoLength != null && fps != null
                        ? t("{{p1}} c · {{p2}} кадр.", { p1: (videoLength / fps).toFixed(1), p2: videoLength })
                        : '—'}
                  </ParamCell>
                )}
                <ParamCell label={pass2Ran ? t("Шаги (pass1 + pass2)") : t("Шаги")}>
                  {stepsLabel ?? '—'}
                </ParamCell>
                {/* (правка 829) «Зациклено»: в mp4 ровно один цикл (pad —
                    клипов контекста с каждой стороны, views — видов сэмплинга). */}
                {params?.loop === true && (
                  <ParamCell label={t("Цикл")}>
                    <span className="text-loop">
                      {t("бесшовный · pad")}{' '} {typeof params.loop_pad_clips === 'number' ? params.loop_pad_clips : 1}
                      {typeof params.loop_views === 'number' ? ` · views ${params.loop_views}` : ''}
                    </span>
                  </ParamCell>
                )}
                {/* (правка 69, 440) Сэмплер pass 2 — только если pass 2 был */}
                {params?.pass2_sampler != null && pass2Ran && (
                  <ParamCell label={t("Сэмплер (pass 2)")}>
                    <span className="font-mono">{String(params.pass2_sampler)}</span>
                  </ParamCell>
                )}
                {/* (правка 70) Pass 1: сэмплер, планировщик */}
                {params?.pass1_sampler != null && (
                  <ParamCell label={t("Сэмплер (pass 1)")}>
                    <span className="font-mono">{String(params.pass1_sampler)}</span>
                  </ParamCell>
                )}
                {params?.pass1_scheduler != null && (
                  <ParamCell label={t("Планировщик (pass 1)")}>
                    <span className="font-mono">{String(params.pass1_scheduler)}</span>
                  </ParamCell>
                )}
                {params?.guidance_scale != null && (
                  <ParamCell label="Guidance">{String(params.guidance_scale)}</ParamCell>
                )}
                <ParamCell label={t("Дата")}>
                  {formatCreatedAt(data.created_at) ?? '—'}
                </ParamCell>
                <ParamCell label={t("Время генерации")}>
                  {typeof data.generation_time === 'number' && data.generation_time > 0
                    ? formatDuration(data.generation_time)
                    : '—'}
                </ParamCell>
              </div>

              {/* (правка 147) FL2VA: первый/последний кадр — показываем рядом
                  с референсами (это то, что реально шло в генерацию). */}
              {(firstFrame || lastFrame) && (
                <div className="space-y-1.5">
                  <p className="text-[10px] font-medium text-muted-foreground">{t("Кадры (fl2va)")}</p>
                  {firstFrame && (
                    <div className="flex items-center gap-2 rounded-md bg-[var(--surface-2)] border border-border px-2 py-1.5">
                      <ImageIcon className="w-3.5 h-3.5 text-kind-image shrink-0" />
                      <span className="text-xs text-foreground/90 truncate flex-1" title={firstFrame}>{t("Первый кадр:")}{' '} {basename(firstFrame)}</span>
                    </div>
                  )}
                  {lastFrame && (
                    <div className="flex items-center gap-2 rounded-md bg-[var(--surface-2)] border border-border px-2 py-1.5">
                      <ImageIcon className="w-3.5 h-3.5 text-kind-image shrink-0" />
                      <span className="text-xs text-foreground/90 truncate flex-1" title={lastFrame}>{t("Последний кадр:")}{' '} {basename(lastFrame)}</span>
                    </div>
                  )}
                </div>
              )}

              {/* References */}
              {references.length > 0 && (
                <div className="space-y-1.5">
                  <p className="text-[10px] font-medium text-muted-foreground">
                    {t("Референсы (")}{references.length})
                  </p>
                  {references.map((r, i) => (
                    <RefRow
                      key={i}
                      ref={r}
                      index={i}
                      onView={(entry) =>
                        setViewingRef({
                          kind: (entry.type || '').toLowerCase() === 'video' ? 'video' : 'image',
                          name: basename(entry.path || ''),
                          path: entry.path || '',
                        })
                      }
                    />
                  ))}
                  {params?.minimax_h3_reference_detail != null && (
                    <p className="text-[10px] text-muted-foreground">
                      {t("Детализация:")}{' '}
                      {DETAIL_LABELS[String(params.minimax_h3_reference_detail)] ??
                        String(params.minimax_h3_reference_detail)}
                    </p>
                  )}
                </div>
              )}

              {/* (правка 1206) Ассеты: их не видно среди референсов (они не
                  файлы-картинки, а веса), а внешность оригинала часто держат
                  именно они — без этой строки метаданные не объясняли бы,
                  почему ролик/картинка похожи на персонажа. */}
              {(appliedMods.length > 0 || params?.refmods_skipped === true) && (
                <div className="space-y-1.5">
                  <p className="text-[10px] font-medium text-muted-foreground">
                    {t("Ассеты (")}{appliedMods.length})
                  </p>
                  <div className="space-y-1">
                    {appliedMods.map((m, i) => (
                      <div
                        key={`${m.id}-${i}`}
                        className="flex items-center gap-2 rounded-md border border-border bg-[var(--surface-2)] px-2 py-1.5"
                        title={m.id}
                      >
                        <span className="min-w-0 flex-1 truncate text-xs text-foreground/90">{m.id}</span>
                        <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                          {Math.round(m.strength * 100)}%
                          {m.copies ? ` ×${m.copies}` : ''}
                        </span>
                      </div>
                    ))}
                  </div>
                  {typeof params?.applied_refmods_tokens === 'number' && params.applied_refmods_tokens > 0 && (
                    <p className="text-[10px] text-muted-foreground">
                      {t("Токенов от ассетов:")} {params.applied_refmods_tokens.toLocaleString('ru-RU')}
                    </p>
                  )}
                  {params?.refmods_skipped === true && (
                    <p className="text-[10px] text-warning">
                      {t("Ассеты были выбраны, но в граф не легли: ядро ComfyUI без пака RefMod (откатное 0.33).")}
                    </p>
                  )}
                </div>
              )}

              {/* Everything else */}
              {restJson && (
                <details className="text-xs">
                  <summary className="cursor-pointer text-muted-foreground hover:text-foreground select-none">
                    {t("Ещё (остальные поля)")}
                  </summary>
                  <pre className="mt-1.5 p-2 rounded bg-[var(--surface-2)] border border-border overflow-auto max-h-48">
                    {restJson}
                  </pre>
                </details>
              )}
            </>
          )}
        </div>
      </motion.div>
      {/* (правка 476) вьювер прикреплённых референсов (порталится в body поверх этого диалога) */}
      <RefViewerDialog data={viewingRef} onOpenChange={(v) => { if (!v) setViewingRef(null) }} />
    </motion.div>
  )

  return createPortal(content, document.body)
}
