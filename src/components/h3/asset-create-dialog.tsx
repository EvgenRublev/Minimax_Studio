'use client'

/**
 * (правка 1175) Диалог создания ассета (RefMod).
 *
 * Ассет = один `.safetensors` в `models/refmods`, собранный из картинок и/или
 * видео одного и того же объекта съёмки: персонажа, локации или предмета.
 * Голос сюда не кладём сознательно: авторы пака прямо пишут, что клонирование
 * голоса RefMod не работает (работает только музыка/эмбиент), а в UI это было
 * бы обещанием, которое программа не выполняет.
 *
 * Режимы (термины взяты у самой ноды, чтобы UI не врал):
 *  • «Сжатый» (Compressed Reference) — латент усредняется в маленькую сетку и
 *    уточняется шагами оптимизации. Дёшево по токенам, держит идею/стиль/позу,
 *    лицо — приблизительно.
 *  • «Полный» (Full Reference) — в файл ложится настоящий VAE-энкод. Держит
 *    идентичность лица, но весит в разы больше токенов и байтов.
 *
 * (правка 1176) Размеры. Базовый `DialogContent` урезан до `sm:max-w-lg`
 * (512 px), и `max-w-3xl` его НЕ перебивает: на ≥640 px выигрывает вариантный
 * класс. Поэтому ширина задаётся явно, в двух вариантах, как в settings-dialog:
 * `w-[1040px] max-w-[96vw] sm:max-w-[1040px]`. Типографика поднята до 13-14 px:
 * на 10-11 px диалог читался плохо, а подсказки здесь не декоративные — в них
 * написано, чем режимы отличаются друг от друга.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { motion } from 'framer-motion'
import { FilmIcon, ImageIcon, UploadIcon, XIcon, SparklesIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import { assetKindLabel, useRefModLibrary, type AssetKind } from '@/lib/refmods-store'
// (правка 1180) Отдельное превью для галереи (с кропом) — в ассет НЕ входит.
import { AssetPreviewPicker, EMPTY_PREVIEW, type AssetPreviewValue } from './asset-preview-picker'
import { usePasteImageFiles } from '@/hooks/use-paste-image-files' // (правка 1175) вставка из буфера — как в Refine

const KINDS: AssetKind[] = ['person', 'location', 'object']

interface PendingFile {
  file: File
  url: string
  isVideo: boolean
}

export function AssetCreateDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const { t } = useTranslation()
  const nodesAvailable = useRefModLibrary((st) => st.nodesAvailable)
  const [files, setFiles] = useState<PendingFile[]>([])
  const [title, setTitle] = useState('')
  const [kind, setKind] = useState<AssetKind>('person')
  const [description, setDescription] = useState('')
  const [mode, setMode] = useState<'compressed' | 'full'>('compressed')
  const [advanced, setAdvanced] = useState(false)
  const [resolution, setResolution] = useState(1024)
  const [pool, setPool] = useState(16)
  const [steps, setSteps] = useState(300)
  const [latentFrames, setLatentFrames] = useState(16)
  // (правка 1176) Повтор ассета — свойство самого ассета (вход `copies_i`
  // загрузчика), живёт в его индексе: 1 обычно, 2-3 держать крепче.
  const [copies, setCopies] = useState(1)
  const [maxTokens, setMaxTokens] = useState(5120)
  // (правка 1175) «Слить ракурсы в один латент» — только для сжатого режима.
  const [merge, setMerge] = useState(false)
  // Картинки по отдельности (bundle v5) — как родные Ref2VA-картинки; стопкой —
  // короткий клип перед первым кадром, из-за чего ролик может начаться с неё.
  const [imageRefs, setImageRefs] = useState<'stack' | 'separate'>('separate')
  const [busy, setBusy] = useState(false)
  // (правка 1180) Отдельное превью карточки. Файл грузится в input/ сразу при
  // выборе (иначе кропил бы локальный blob, а оригинал для повторного кропа
  // потерялся бы), но в `files` он не появляется — значит в извлечение не попадёт.
  const [preview, setPreview] = useState<AssetPreviewValue>(EMPTY_PREVIEW)
  // (правка 1182) открыт ли редактор кропа превью (портал вне диалога) — см. guard'ы
  // на DialogContent ниже
  const [cropEditorOpen, setCropEditorOpen] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const [dragOver, setDragOver] = useState(false)

  // Закрытие окна не должно ронять state в мусор: при следующем открытии
  // исходники должны быть те же, что и до отмены (пользователь мог передумать).
  useEffect(() => {
    if (!open) return
    setBusy(false)
  }, [open])

  const addFiles = useCallback((list: FileList | File[]) => {
    const accepted: PendingFile[] = []
    for (const f of Array.from(list)) {
      const isVideo = /\.(mp4|mov|webm|mkv|avi|m4v)$/i.test(f.name)
      const isImage = /\.(png|jpe?g|webp|bmp|gif|tiff?)$/i.test(f.name)
      if (!isVideo && !isImage) continue
      if (f.size > 512 * 1024 * 1024) {
        toast.error(t('Файл {{p1}} больше 512 МБ'), { description: f.name })
        continue
      }
      accepted.push({ file: f, url: URL.createObjectURL(f), isVideo })
    }
    if (!accepted.length) {
      toast.error(t('Подходят только картинки и видео'))
      return
    }
    setFiles((prev) => {
      const next = [...prev]
      let img = next.filter((p) => !p.isVideo).length
      let vid = next.filter((p) => p.isVideo).length
      for (const a of accepted) {
        if (a.isVideo) {
          if (vid >= 8) continue
          vid += 1
        } else {
          if (img >= 16) continue
          img += 1
        }
        next.push(a)
      }
      return next
    })
    if (!title) {
      const first = accepted[0]?.file.name.replace(/\.[^.]+$/, '') || ''
      if (first) setTitle(first.replace(/[_-]+/g, ' ').slice(0, 60))
    }
  }, [t, title])

  usePasteImageFiles((pasted) => addFiles(pasted), open)

  const removeFile = (idx: number) => setFiles((prev) => {
    const gone = prev[idx]
    if (gone) { try { URL.revokeObjectURL(gone.url) } catch { /* ignore */ } }
    return prev.filter((_, i) => i !== idx)
  })

  const imageCount = files.filter((f) => !f.isVideo).length
  const videoCount = files.filter((f) => f.isVideo).length
  const canCreate = useMemo(
    () => title.trim().length > 0 && files.length > 0 && !busy && nodesAvailable,
    [title, files, busy, nodesAvailable],
  )

  const close = () => {
    onOpenChange(false)
  }

  const submit = async () => {
    if (!canCreate) return
    setBusy(true)
    const res = await useRefModLibrary.getState().createAsset(
      {
        title: title.trim(),
        kind,
        description: description.trim(),
        images: [],
        videos: [],
        mode,
        refResolution: resolution,
        pool,
        refineSteps: mode === 'compressed' ? steps : 0,
        latentFrames,
        copies,
        maxTokens,
        imageRefs,
        merge: mode === 'compressed' ? merge : false,
        // (правка 1180) превью — только для галереи, в извлечении его нет
        ...(preview.preview
          ? { preview: preview.preview, previewSource: preview.previewSource, previewCrop: preview.previewCrop }
          : {}),
      },
      files.map((f) => f.file),
    )
    setBusy(false)
    if (!res.ok) {
      toast.error(t('Ассет не создан'), { description: res.error })
      return
    }
    toast.success(t('Ассет создаётся'), {
      description: t('Работает только VAE, DiT не загружается — обычно секунды.'),
    })
    close()
  }

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v && !busy) close(); else if (v) onOpenChange(true) }}>
      <DialogContent
        className="w-[1040px] max-w-[96vw] sm:max-w-[1040px] max-h-[94vh] overflow-y-auto"
        // (правка 1182) Пока открыт редактор кропа превью — диалог НЕ закрываем.
        // Просмотрщик кропа — портал в document.body, то есть для Radix это
        // «щелчок снаружи»: без guard'а любой клик по рамке кропа закрывал бы
        // форму создания ассета вместе со всеми загруженными исходниками.
        onInteractOutside={(e) => { if (cropEditorOpen) e.preventDefault() }}
        onEscapeKeyDown={(e) => { if (cropEditorOpen) e.preventDefault() }}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <SparklesIcon className="h-5 w-5 text-amber-300" />
            {t('Новый ассет')}
          </DialogTitle>
        </DialogHeader>

        <div className="grid gap-5 md:grid-cols-[minmax(0,1fr)_360px]">
          {/* ── Исходники ── */}
          <div className="min-w-0 space-y-4">
            <div
              onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault()
                setDragOver(false)
                if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files)
              }}
              className={cn(
                'rounded-xl border border-dashed p-4 transition-colors',
                dragOver ? 'border-cyan-400/70 bg-cyan-500/10' : 'border-border bg-[var(--surface-2)]/50',
              )}
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-sm font-medium text-foreground">{t('Картинки и видео одного и того же')}</div>
                  <div className="mt-1 text-xs leading-snug text-muted-foreground/80">
                    {t('Несколько ракурсов, выражений или коротких клипов собираются в один ассет. Звук не используется: RefMod не клонирует голос.')}
                  </div>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-9 shrink-0 gap-2 text-sm"
                  onClick={() => inputRef.current?.click()}
                >
                  <UploadIcon className="h-4 w-4" />
                  {t('Выбрать файлы')}
                </Button>
              </div>

              <input
                ref={inputRef}
                type="file"
                multiple
                accept="image/*,video/*"
                className="hidden"
                onChange={(e) => {
                  if (e.target.files?.length) addFiles(e.target.files)
                  e.target.value = ''
                }}
              />

              {files.length > 0 && (
                <div className="mt-3 grid grid-cols-[repeat(auto-fill,minmax(104px,1fr))] gap-2">
                  {files.map((f, i) => (
                    <motion.div
                      key={`${f.file.name}-${i}`}
                      initial={{ opacity: 0, scale: 0.9 }}
                      animate={{ opacity: 1, scale: 1 }}
                      className="group relative aspect-square overflow-hidden rounded-lg border border-border bg-black/40"
                    >
                      {f.isVideo ? (
                        <video src={f.url} muted playsInline className="h-full w-full object-cover" />
                      ) : (
                        <img src={f.url} alt="" className="h-full w-full object-cover" />
                      )}
                      <span className="absolute bottom-1 left-1 flex items-center gap-1 rounded bg-black/60 px-1.5 py-0.5 text-[11px] text-white/80 backdrop-blur-sm">
                        {f.isVideo ? <FilmIcon className="h-3 w-3" /> : <ImageIcon className="h-3 w-3" />}
                        {Math.round(f.file.size / 1024)} {t('КБ')}
                      </span>
                      <button
                        type="button"
                        onClick={() => removeFile(i)}
                        className="absolute right-1 top-1 rounded bg-black/60 p-1.5 text-white/70 transition-opacity hover:text-red-300"
                        title={t('Убрать файл')}
                      >
                        <XIcon className="h-3.5 w-3.5" />
                      </button>
                    </motion.div>
                  ))}
                </div>
              )}

              <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground/70">
                <span>{t('Картинок')}: {imageCount}/16</span>
                <span>{t('Видео')}: {videoCount}/8</span>
                <span className="ml-auto">{t('Ctrl+V — вставить картинку из буфера')}</span>
              </div>
            </div>

            {/* ── Превью карточки (правка 1180) ──
                Отдельная картинка с кропом. Подпись внутри пикера прямо говорит,
                что в ассет она не входит, — иначе человек решит, что «превью =
                ещё один референс», и удивится, что в ролике её нет. */}
            <div>
              <div className="mb-2 text-[13px] font-semibold uppercase tracking-wider text-muted-foreground">
                {t('Превью в галерее')}
              </div>
              <AssetPreviewPicker value={preview} onChange={setPreview} onCropEditorChange={setCropEditorOpen} />
            </div>

            {!nodesAvailable && (
              <p className="rounded-lg border border-amber-500/25 bg-amber-500/5 p-3 text-sm leading-snug text-amber-200/90">
                {t('Ядро ComfyUI без нод RefMod — создать ассет нельзя. Обновите ядро ComfyUI в настройках программы.')}
              </p>
            )}

            {/* ── Тип ── */}
            <div>
              <div className="mb-2 text-[13px] font-semibold uppercase tracking-wider text-muted-foreground">
                {t('Тип ассета')}
              </div>
              <div className="flex gap-2">
                {KINDS.map((k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setKind(k)}
                    className={cn(
                      'flex-1 rounded-lg border px-2 py-2 text-sm transition-colors',
                      kind === k
                        ? 'border-cyan-400/60 bg-cyan-500/15 text-cyan-100'
                        : 'border-border bg-[var(--surface-2)]/60 text-muted-foreground hover:bg-[var(--surface-3)]/60',
                    )}
                  >
                    {assetKindLabel(k)}
                  </button>
                ))}
              </div>
            </div>

            {/* ── Название и описание ── */}
            <div className="grid gap-2.5">
              <Input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t('Название (например: «Наташа, анфас и в профиль»)')}
                className="h-10 text-sm"
                maxLength={80}
              />
              <textarea
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={t('Описание своими словами — попадёт внутрь файла и в подсказку промпта')}
                className="min-h-[84px] rounded-md border border-border bg-[var(--surface-1)] px-3 py-2.5 text-sm leading-snug text-foreground outline-none focus:ring-1 focus:ring-cyan-500/40"
                maxLength={500}
              />
            </div>
          </div>

          {/* ── Настройки извлечения ── */}
          <div className="min-w-0 space-y-4 rounded-xl border border-border bg-[var(--surface-1)]/60 p-4">
            <div>
              <div className="mb-2 text-[13px] font-semibold uppercase tracking-wider text-muted-foreground">
                {t('Как сохранять')}
              </div>
              <div className="flex flex-col gap-2">
                <button
                  type="button"
                  onClick={() => setMode('compressed')}
                  className={cn(
                    'rounded-lg border p-3 text-left transition-colors',
                    mode === 'compressed' ? 'border-cyan-400/60 bg-cyan-500/10' : 'border-border bg-[var(--surface-2)]/50 hover:bg-[var(--surface-3)]/50',
                  )}
                >
                  <div className="text-sm font-medium text-foreground">{t('Сжатым (дешёвый)')}</div>
                  <div className="mt-1 text-xs leading-snug text-muted-foreground/80">
                    {t('Латент усредняется в сетку и уточняется шагами. Держит идею, стиль, позу; лицо — приблизительно.')}
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => setMode('full')}
                  className={cn(
                    'rounded-lg border p-3 text-left transition-colors',
                    mode === 'full' ? 'border-cyan-400/60 bg-cyan-500/10' : 'border-border bg-[var(--surface-2)]/50 hover:bg-[var(--surface-3)]/50',
                  )}
                >
                  <div className="text-sm font-medium text-foreground">{t('Полным энкодом (точный)')}</div>
                  <div className="mt-1 text-xs leading-snug text-muted-foreground/80">
                    {t('В файл ложится настоящий VAE-энкод: держит лицо и материал, но стоит в разы больше токенов.')}
                  </div>
                </button>
              </div>
            </div>

            {/* (правка 1176) Повтор — здесь, а не в списке референсов: он
                относится к ассету и применяется при каждом подмешивании. */}
            <div>
              <div className="mb-2 text-[13px] font-semibold uppercase tracking-wider text-muted-foreground">
                {t('Повтор ассета')}
              </div>
              <div className="flex items-center gap-2">
                {[1, 2, 3].map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => setCopies(n)}
                    className={cn(
                      'h-9 flex-1 rounded-lg border text-sm tabular-nums transition-colors',
                      copies === n
                        ? 'border-cyan-400/60 bg-cyan-500/15 text-cyan-100'
                        : 'border-border bg-[var(--surface-2)]/60 text-muted-foreground hover:bg-[var(--surface-3)]/60',
                    )}
                  >
                    ×{n}
                  </button>
                ))}
              </div>
            </div>

            <button
              type="button"
              onClick={() => setAdvanced((v) => !v)}
              className="w-full rounded-md border border-border bg-[var(--surface-2)]/60 px-3 py-2 text-left text-sm text-muted-foreground hover:text-foreground"
            >
              {advanced ? '−' : '+'} {t('Тонкие настройки')}
            </button>

            {advanced && (
              <div className="space-y-4">
                <Slider
                  label={t('Короткая сторона, px')}
                  value={resolution}
                  min={256} max={2048} step={64}
                  onChange={setResolution}
                  hint={t('512 дешевле вдвое, 2048 — максимальная точность')}
                />
                {mode === 'compressed' && (
                  <>
                    <Slider
                      label={t('Сетка латента')}
                      value={pool}
                      min={4} max={64} step={2}
                      onChange={setPool}
                      hint={t('16×16 = 64 токена на кадр; 32+ — для лица')}
                    />
                    <Slider
                      label={t('Шаги уточнения')}
                      value={steps}
                      min={0} max={1000} step={50}
                      onChange={setSteps}
                      hint={t('0 — только усреднение; 300 — обычный баланс')}
                    />
                    <label className="flex items-start gap-2.5 rounded-lg border border-border bg-[var(--surface-2)]/50 p-3 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={merge}
                        onChange={(e) => setMerge(e.target.checked)}
                        className="mt-0.5 h-4 w-4 accent-cyan-400"
                      />
                      <span className="min-w-0">
                        <span className="block text-[13px] text-foreground">{t('Слить ракурсы в один латент')}</span>
                      </span>
                    </label>
                  </>
                )}
                <Slider
                  label={t('Кадров из видео')}
                  value={latentFrames}
                  min={5} max={64} step={1}
                  onChange={setLatentFrames}
                  hint={t('Потолок латент-кадров на видео-референс')}
                />
                <Slider
                  label={t('Потолок токенов ассета')}
                  value={maxTokens}
                  min={0} max={20000} step={512}
                  onChange={setMaxTokens}
                  hint={t('0 — без потолка; 5120 — обычный баланс скорости')}
                />
                <div>
                  <div className="mb-1.5 text-[13px] text-muted-foreground">{t('Как складывать картинки')}</div>
                  <div className="flex gap-2">
                    {([
                      ['separate', t('По отдельности')],
                      ['stack', t('Стопкой')],
                    ] as const).map(([v, label]) => (
                      <button
                        key={v}
                        type="button"
                        onClick={() => setImageRefs(v)}
                        className={cn(
                          'flex-1 rounded-lg border px-2 py-2 text-[13px] transition-colors',
                          imageRefs === v
                            ? 'border-cyan-400/60 bg-cyan-500/15 text-cyan-100'
                            : 'border-border bg-[var(--surface-2)]/60 text-muted-foreground hover:bg-[var(--surface-3)]/60',
                        )}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <div className="mt-1.5 text-xs leading-snug text-muted-foreground/70">
                    {t('По отдельности — как родные картинки Ref2VA; стопкой — один клип перед роликом.')}
                  </div>
                </div>
              </div>
            )}

            <div className="space-y-2.5 pt-1">
              <Button
                type="button"
                onClick={submit}
                disabled={!canCreate}
                className="h-11 w-full gap-2 bg-gradient-to-r from-amber-500 to-orange-500 text-base text-black hover:from-amber-400 hover:to-orange-400 disabled:opacity-40"
              >
                <SparklesIcon className="h-5 w-5" />
                {busy ? t('Создаётся…') : t('Создать ассет')}
              </Button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

/** Подписанный слайдер (в программе такие же, как в панели LoRA). */
function Slider({
  label, value, min, max, step, onChange, hint,
}: {
  label: string
  value: number
  min: number
  max: number
  step: number
  onChange: (v: number) => void
  hint?: string
}) {
  return (
    <div>
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[13px] text-muted-foreground">{label}</span>
        <span className="text-[13px] font-medium tabular-nums text-foreground">{value.toLocaleString('ru-RU')}</span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="mt-1.5 h-1.5 w-full accent-cyan-500"
      />
      {hint && <div className="mt-1 text-xs leading-snug text-muted-foreground/60">{hint}</div>}
    </div>
  )
}
