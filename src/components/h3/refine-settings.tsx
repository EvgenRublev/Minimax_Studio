'use client'

/**
 * (правка 1281) Общая панель настроек Refine.
 *
 * Разметка вынесена из `refine-view.tsx` ДОСЛОВНО (те же группы, подписи,
 * тултипы, классы и порядок), чтобы «Изображения → Refine» рисовал ровно ту же
 * панель, что «Видео → Refine»: разные дизайны одного и того же режима — жалоба
 * юзера уже была на галерею картинок (правка 1279).
 *
 * Что остаётся во вкладке: источник, промпт, статус и запуск — они у видео и
 * картинки свои. Что общее: ассеты, режим размера рефов, целевое разрешение,
 * проход (шаги), «Влияние Refine» с лестницей сигм и пресетом Pass 2,
 * «Детализация» (refiner-LoRA).
 *
 * Видеоспецифичные группы (режим «Целый/Частями», длина куска, тайлы Tessera)
 * вкладка передаёт children-ом — они встают на то же место в списке, что и
 * раньше, а в картинке их просто нет.
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { Segmented } from '@/components/h3/kit/view'
import { WandSparklesIcon, Trash2Icon, FileVideoIcon, UploadIcon, XIcon } from 'lucide-react'
import { RefPreviewThumb } from '@/components/h3/ref-preview-thumb'
import { applyCropToRef, comfyInputUrl, cropOriginalSrc } from '@/lib/crop'
// (правка 1281) форма своих референсов общая: её даёт стор Refine, фото-вкладка
// держит такой же список
import type { RefineUserRef } from '@/lib/refine-target-store'
import { cn } from '@/lib/utils'
import { toast } from '@/lib/toast'
import { SettingSlider } from './setting-slider'
import {
  REFINE_CHUNKS_SIGMA,
  REFINE_PASS2_SIGMA,
  REFINE_PASS2_STEPS,
  refineSigmaLadder,
} from '@/lib/comfy/refine-sigmas'
import { isTierAvailable, tierMinVramGb } from '@/lib/comfy/resolution-tiers'

export interface RefineSettingsProps {
  target: 'same' | '720' | '1080' | '1440' | '2160' | 'free'
  steps: '2' | '3' | '4' | '5' | '6' | '7'
  /** σ_start лестницы Pass 2 («Влияние Refine»). */
  strength: number
  /** сила refiner-LoRA Open-Regenerate 2K («Детализация»), 0..2 */
  detail: number
  refDetail: 'match' | 'max'
  /** цель «Свободное разрешение» в Мп */
  targetMp: number
  patchParams: (p: Record<string, unknown>) => void
  /** замер VRAM для пометок «нужно ≥N ГБ» у тиров 1440p/2160p */
  gpuGb: number | null
  /** размеры источника — для предпросчёта «Свободного разрешения» в пиксели */
  srcDims: { w: number; h: number } | null
  /** режим видео-рефайна: у картинки его нет — тогда видеослотов не видно */
  mode?: 'whole' | 'chunks'
  /** полоса ассетов (RefModStrip mode="refine") */
  refs?: React.ReactNode
  // ── правка 1281: источник, промпт и референсы — тоже общие блоки ──
  busy: boolean
  source: {
    filename: string
    subfolder: string
    url: string
    /** путь в input/ для файла с диска (копия из output не нужна) */
    inputSource?: string
  } | null
  setSource: (s: RefineSettingsProps['source'] | null) => void
  /** расширения файла для клика-выбора на диске */
  accept: string
  /** иконка в пустой зоне источника (видео — плёнка, картинка — кадр) */
  sourceIcon?: React.ReactNode
  /** MIME карточки галереи: H3_VIDEO_DND_MIME или PHOTO_DND_MIME */
  dndMime: string
  /** превью источника (<video> для видео, <img> для картинки) */
  preview: React.ReactNode
  /** освободить blob:-URL предыдущего источника (файл с диска) */
  revokeSource: () => void
  dragOver: boolean
  setDragOver: (v: boolean) => void
  uploadingSrc: boolean
  fileInputRef: React.RefObject<HTMLInputElement | null>
  uploadLocalFile: (f: File) => void
  /** видеоспецифичные строки под источником (папка, цикл, монтажка, латент) */
  badges?: React.ReactNode
  audioPanel?: React.ReactNode
  prompt: string
  setPrompt: (v: string) => void
  promptOpen: boolean
  setPromptOpen: (v: boolean) => void
  metaPromptText: string
  metaLoading: boolean
  setFixOpen: (v: boolean) => void
  metaRefs: Array<{ path: string; role: string }> | null
  metaRefCount: number
  userRefs: RefineUserRef[]
  removeRef: (id: string) => void
  patchUserRef: (id: string, patch: Partial<Omit<RefineUserRef, 'id'>>) => void
  addRefFiles: (files: File[]) => void
  uploadingRefs: boolean
  refsInputRef: React.RefObject<HTMLInputElement | null>
  refsDragOver: boolean
  setRefsDragOver: (v: boolean) => void
  /** видеоспецифичные группы между разрешением и проходом */
  children?: React.ReactNode
  /**
   * Тексты, которые зависят от типа источника. По умолчанию — формулировки
   * видео-Refine; вкладка «Изображения» передаёт свои, иначе панель обещает
   * «видео» там, где картинка (правка 1281, перепроверка).
   */
  copy?: Partial<RefineCopy>
}

export interface RefineCopy {
  /** карточка галереи перетащена, но JSON не прочитался */
  dropParseFail: string
  /** в зону источника бросили не файл подходящего типа */
  needFile: string
  /** подсказка про референсы у файла с диска */
  refsDiskHint: string
  /** подсказка про референсы у работы из галереи */
  refsMetaHint: string
  /** тултип «Целевое разрешение» при «как в исходнике» */
  sameTargetHint: string
  /** подсказка в блоке референсов, когда сайдкара нет */
  noMetaAnchorHint: string
}

export function RefineSettings({
  target,
  steps,
  strength,
  detail,
  refDetail,
  targetMp,
  patchParams,
  gpuGb,
  srcDims,
  mode,
  refs,
  children,

  busy,
  source,
  setSource,
  accept,
  sourceIcon,
  dndMime,
  preview,
  revokeSource,
  dragOver,
  setDragOver,
  uploadingSrc,
  fileInputRef,
  uploadLocalFile,
  badges,
  audioPanel,
  prompt,
  setPrompt,
  promptOpen,
  setPromptOpen,
  metaPromptText,
  metaLoading,
  setFixOpen,
  metaRefs,
  metaRefCount,
  userRefs,
  removeRef,
  patchUserRef,
  addRefFiles,
  uploadingRefs,
  refsInputRef,
  refsDragOver,
  setRefsDragOver,
  copy: copyOverride,
}: RefineSettingsProps) {
  const { t } = useTranslation()
  const copy: RefineCopy = {
    dropParseFail: t("Не удалось прочитать перетащенное видео"),
    needFile: t("Нужно видео"),
    refsDiskHint: t("Картинки-якоря (персонаж, локация, стиль). Первый кадр исходника подаётся отдельно последним слотом."),
    refsMetaHint: t("Картинки, сохранённые в видео при генерации, плюс его первый кадр — они помогают сохранить персонажей, цвета и свет. Свои референсы добавляются после них."),
    sameTargetHint: t("Размер не меняется — видео просто становится чётче и детальнее."),
    noMetaAnchorHint: t("Нет метаданных: якорем будет только первый кадр."),
    ...(copyOverride ?? {}),
  }

  const sourcePanel = (
    <>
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
                  const raw = e.dataTransfer.getData(dndMime)
                  if (raw) {
                    try {
                      const parsed = JSON.parse(raw) as { filename?: string; subfolder?: string }
                      revokeSource() // (правка 345)
                      setSource({
                        url: `/api/comfy/file?filename=${encodeURIComponent(parsed.filename ?? '')}&subfolder=${encodeURIComponent(parsed.subfolder ?? '')}`,
                        filename: parsed.filename ?? '',
                        subfolder: parsed.subfolder ?? '',
                      })
                      toast.success(t("Источник: {{p1}}", { p1: parsed.filename }))
                    } catch { toast.error(copy.dropParseFail) }
                    return
                  }
                  const f = e.dataTransfer.files?.[0]
                  if (f) void uploadLocalFile(f)
                  else toast.error(copy.needFile)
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
          {preview}
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-medium text-foreground truncate" title={source.filename}>
                    {source.filename}
                  </p>
                  {uploadingSrc && (
                    <p className="text-[10px] text-mode">{t("загрузка…")}</p>
                  )}
                </div>
                {!busy && (
                  <button
                    onClick={() => { revokeSource(); setSource(null) }} // (правка 345)
                    className="text-xs text-muted-foreground hover:text-foreground shrink-0 py-1"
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
                  const raw = e.dataTransfer.getData(dndMime)
                  if (raw) {
                    try {
                      const parsed = JSON.parse(raw) as { filename?: string; subfolder?: string }
                      revokeSource() // (правка 345)
                      setSource({
                        url: `/api/comfy/file?filename=${encodeURIComponent(parsed.filename ?? '')}&subfolder=${encodeURIComponent(parsed.subfolder ?? '')}`,
                        filename: parsed.filename ?? '',
                        subfolder: parsed.subfolder ?? '',
                      })
                      toast.success(t("Источник: {{p1}}", { p1: parsed.filename }))
                    } catch { toast.error(copy.dropParseFail) }
                    return
                  }
                  const f = e.dataTransfer.files?.[0]
                  if (f) void uploadLocalFile(f)
                  else toast.error(copy.needFile)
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
                {sourceIcon ?? <FileVideoIcon className="w-4 h-4 shrink-0" />}
                <span>{t("Кликните для выбора, перетащите карточку из галереи или файл с диска")}</span>
              </div>
            )}
            {/* (правка 274) Скрытый input — клик-выбор видео с диска */}
            <input
              ref={fileInputRef}
              type="file"
              accept={accept}
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0]
                if (f) void uploadLocalFile(f)
                e.target.value = ''
              }}
            />
          </div>

          {badges}
    </>
  )
  if (audioPanel) return <>{sourcePanel}{audioPanel}</>
  return (
    <>
      {sourcePanel}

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
                    className="min-h-[72px] resize-y rounded-xl bg-[var(--surface-2)] border-border text-xs pr-14"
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
                  ? copy.refsDiskHint
                  : copy.refsMetaHint}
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
                    {copy.noMetaAnchorHint}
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
            {refs}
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
                  ? copy.sameTargetHint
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
                сторона — на сервере по реальным размерам mp4-источника;
                здесь — приблизительный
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
      {children}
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
                "Сила refiner-LoRA Open-Regenerate 2K: выше — больше микродетализации и резкости, ниже — мягче. По умолчанию 0% — лора не подключается. Работает в Refine целиком и «Частями»; на обычную генерацию не влияет.",
              )}
              value={Math.round(detail * 100)}
              min={0}
              max={200}
              step={5}
              onChange={(v) => patchParams({ detail: v / 100 })}
              formatValue={() => `${Math.round(detail * 100)}%`}
            />
          </div>
    </>
  )
}
