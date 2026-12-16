'use client'

/**
 * (правка 1352) Вкладка «Кинотека» — локальный справочник кадров фильмов.
 *
 * Это НЕ галерея работ и НЕ ассеты: здесь лежат кадры готовых фильмов
 * (фильмов, мультиков, клипов, роликов) с кредиты — режиссёр, оператор,
 * оформление, год. Два экрана внутри одной вкладки: сетка фильмов (обложка —
 * первый кадр) → экран фильма (кредиты + сетка кадров).
 *
 * (правка 1353) По.feedback юзера:
 *  • сетка кадров и фильмов — на всю ширину области (без узкого max-w);
 *  • «Добавить фильм» — редактор: название + кадры с компьютера, никакого
 *    внешнего ресурса и ссылок;
 *  • просмотр кадра — тот же RefViewerDialog, что в галерее «Изображений»
 *    (полномасштабный показ, ←/→ листание, Esc, Ctrl+C, «Скачать»).
 *
 * (правка 1354) Слой промптов из кадров сядет сюда же: у кадра появится
 * описание сцены, и клик по нему будет приносить промпт, а не только
 * просмотр — место помечено в FilmDetail (слот promptFromFrame).
 *
 * (правка 1355) По.feedback юзера: слайдер размера — «Размер карточек» на
 * сетке фильмов и «Размер кадров» на экране фильма; внутри фильма только
 * ОДИН ползунок (кадры), карточный на экране фильма не дублируется.
 * Число px не показывается — только ползунок (диапазон — в подсказке при
 * наведении). Сетка получает ширину колонки из состояния через inline-style
 * (minmax(px,1fr)) — tailwind-класс из числа не генерируется (урок 1194);
 * значения переживают перезапуск (src/lib/film-library-size.ts).
 *
 * (правка 1356) В шапке вкладки — поиск по фильмам (название + тэги);
 * у каждого фильма на его экране — ручные тэги (чипы + поле ввода),
 * запись через PATCH /api/films (src/lib/film-library.ts → normalizeTags).
 *
 * (правка 1357) Вкладка переименована: «Киноблиотека» → «Кинотека».
 * Нормальный редактор фильма на его экране: название/год/описание
 * (черновик → «Сохранить» через PATCH), управление кадрами (добор с
 * компьютера через /api/films/frames, сдвиг, удаление через PATCH
 * images) и «Удалить» с подтверждением — любое, включая
 * стандартные (DELETE /api/films?folder=…).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from 'react'
import { useTranslation } from 'react-i18next'
import { motion } from 'framer-motion'
import {
  ProjectorIcon,
  PlusIcon,
  RefreshCwIcon,
  ArrowLeftIcon,
  ImageIcon,
  ClapperboardIcon,
  LayoutGridIcon,
  SearchIcon,
  XIcon,
  PencilIcon,
  Trash2Icon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CheckIcon,
  CopyIcon,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Slider } from '@/components/ui/slider'
import {
  CARD_SIZE_MIN,
  CARD_SIZE_MAX,
  CARD_SIZE_DEFAULT,
  FRAME_SIZE_MIN,
  FRAME_SIZE_MAX,
  FRAME_SIZE_DEFAULT,
  SIZE_STEP,
  readCardSize,
  readFrameSize,
  saveCardSize,
  saveFrameSize,
} from '@/lib/film-library-size'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import { toast } from '@/lib/toast'
import { MODE_COLOR } from '@/lib/mode-colors'
import { RefViewerDialog, type RefViewerData } from './ref-viewer-dialog'

interface FilmCredit {
  role: string
  name: string
}

/** (правка 1361) Промпт-описание одного кадра — зеркало серверного
 *  FrameInfo (src/lib/film-library.ts): отдельные поля. (правка 1362)
 *  Описания на английском — идут в промпт генерации. */
interface FrameInfo {
  /** (правка 1362) Что происходит в кадре: герои, действие, обстановка. */
  content: string
  style: string
  colorGrading: string
  lighting: string
  composition: string
}

interface Film {
  folder: string
  title: string
  year: number
  credits: FilmCredit[]
  /** (правка 1352) Адрес страницы-источника из meta.json; в интерфейсе больше
   *  не показывается (правка 1353) — поле живёт в данных старых фильмов. */
  source?: string
  added: string
  images: string[]
  /** (правка 1357) Описание фильма — ручное поле редактора. */
  description: string
  /** (правка 1356) Ручные тэги фильма; у старых фильмов поля может не быть. */
  tags?: string[]
  /** (правка 1361) Описания кадров: имя файла кадра → четыре поля. */
  frameInfo?: Record<string, FrameInfo>
}

function frameUrl(film: Film, name: string): string {
  return `/api/films/image?folder=${encodeURIComponent(film.folder)}&file=${encodeURIComponent(name)}`
}

/**
 * (правка 1355) Компактный слайдер размера сетки для тулбара: значок +
 * ползунок. Число px НЕ показывается (запрос юзера) — диапазон живёт в
 * подсказке при наведении. Значение — минимальная ширина колонки
 * (`auto-fill, minmax(px, 1fr)`), персистится через film-library-size.ts.
 * (правка 1358) Ширина ползунка — параметр: на экране фильма строка
 * держится в одну линию, поэтому там слайдер уже (см. FilmDetail).
 */
function GridSizeSlider({
  Icon,
  label,
  value,
  min,
  max,
  onChange,
  sliderClassName = 'w-32 sm:w-44',
}: {
  Icon: ComponentType<{ className?: string }>
  label: string
  value: number
  min: number
  max: number
  onChange: (value: number) => void
  sliderClassName?: string
}) {
  return (
    <div
      className="flex items-center gap-2 rounded-lg border border-border bg-[var(--surface-2)]/60 px-2.5 py-1.5"
      title={`${label} · ${min}–${max} px`}
    >
      <Icon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
      <Slider
        value={[value]}
        min={min}
        max={max}
        step={SIZE_STEP}
        onValueChange={([v]) => onChange(v)}
        aria-label={label}
        className={`${sliderClassName} [&_[role=slider]]:h-3.5 [&_[role=slider]]:w-3.5 [&_[role=slider]]:border-0 [&_[role=slider]]:bg-primary`}
      />
    </div>
  )
}

/** Карточка фильма в сетке: обложка — первый кадр, под ней название и год.
 *  (правка 1359) Режиссёр с карточки убран — запрос юзера. */
function FilmCard({ film, onOpen }: { film: Film; onOpen: () => void }) {
  const { t } = useTranslation()
  return (
    <motion.button
      type="button"
      onClick={onOpen}
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      className="group flex flex-col overflow-hidden rounded-xl border border-border bg-[var(--surface-2)]/60 text-left transition-colors hover:border-foreground/25"
    >
      <div className="relative aspect-video overflow-hidden bg-[var(--surface-2)]">
        {film.images[0] ? (
          <img
            src={frameUrl(film, film.images[0])}
            alt={film.title}
            loading="lazy"
            className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center text-muted-foreground">
            <ClapperboardIcon className="h-8 w-8" />
          </div>
        )}
        <span className="absolute bottom-2 right-2 rounded-md bg-black/70 px-2 py-0.5 text-xs font-medium tabular-nums text-white">
          {film.images.length} {t('Кадров')}
        </span>
      </div>
      <div className="flex flex-col gap-1 p-3">
        <div className="flex items-baseline gap-2">
          <span className="min-w-0 truncate font-semibold">{film.title}</span>
          {!!film.year && (
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{film.year}</span>
          )}
        </div>
      </div>
    </motion.button>
  )
}

/**
 * (правка 1356) Тэги фильма: чипы с удалением + поле ручного ввода —
 * Enter или запятая добавляют (дубликаты не различаются регистром, сервер
 * нормализует список ещё раз). Сохранение — через onTagsChange: список
 * обновляется сразу, PATCH /api/films пишет meta.json.
 */
function FilmTags({
  film,
  onTagsChange,
}: {
  film: Film
  onTagsChange: (folder: string, tags: string[]) => void
}) {
  const { t } = useTranslation()
  const [draft, setDraft] = useState('')
  const tags = film.tags ?? []

  const commit = (raw: string) => {
    const next = [...tags]
    for (const part of raw.split(',')) {
      const tag = part.replace(/\s+/g, ' ').trim()
      if (tag && !next.some((x) => x.toLowerCase() === tag.toLowerCase())) next.push(tag)
    }
    setDraft('')
    if (next.length !== tags.length) onTagsChange(film.folder, next)
  }

  return (
    <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border/60 pt-3">
      <span className="text-xs font-medium text-muted-foreground">{t('Тэги')}</span>
      {tags.map((tag) => (
        <span
          key={tag.toLowerCase()}
          className="flex items-center gap-1 rounded-full border border-border bg-[var(--surface-2)] px-2 py-0.5 text-xs"
        >
          {tag}
          <button
            type="button"
            onClick={() => onTagsChange(film.folder, tags.filter((x) => x !== tag))}
            className="text-muted-foreground transition-colors hover:text-foreground"
            title={t('Убрать тэг')}
            aria-label={t('Убрать тэг')}
          >
            <XIcon className="h-3 w-3" />
          </button>
        </span>
      ))}
      <input
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ',') {
            e.preventDefault()
            commit(draft)
          }
        }}
        onBlur={() => {
          if (draft.trim()) commit(draft)
        }}
        placeholder={t('Добавить тэг')}
        aria-label={t('Добавить тэг')}
        className="h-7 w-40 rounded-md border border-border bg-[var(--surface-2)] px-2 text-xs focus:border-ring focus:outline-none focus:ring-1 focus:ring-ring/40"
      />
    </div>
  )
}

/**
 * (правка 1361) Четыре поля описания кадра: стиль, колор-грейд, освещение,
 * композиция — каждый отдельно (запрос юзера). Черновики наполняются при
 * открытии; «Сохранить» отдаёт кадр целиком, «Отмена» просто закрывает.
 */
function FrameInfoFields({
  film,
  name,
  onSave,
  onCancel,
}: {
  film: Film
  name: string
  onSave: (info: FrameInfo) => void
  onCancel: () => void
}) {
  const { t } = useTranslation()
  const existing = film.frameInfo?.[name]
  // (правка 1362) Пятое поле — «Содержание кадра»: что происходит в кадре.
  // Описания на английском: всё вместе пойдёт в промпт.
  const [content, setContent] = useState(existing?.content ?? '')
  const [style, setStyle] = useState(existing?.style ?? '')
  const [colorGrading, setColorGrading] = useState(existing?.colorGrading ?? '')
  const [lighting, setLighting] = useState(existing?.lighting ?? '')
  const [composition, setComposition] = useState(existing?.composition ?? '')

  // Черновики синхронизируются при смене кадра/фильма.
  useEffect(() => {
    const f = film.frameInfo?.[name]
    setContent(f?.content ?? '')
    setStyle(f?.style ?? '')
    setColorGrading(f?.colorGrading ?? '')
    setLighting(f?.lighting ?? '')
    setComposition(f?.composition ?? '')
  }, [film.folder, name])

  const fields = [
    {
      label: t('Содержание кадра'),
      value: content,
      set: setContent,
      placeholder: t('Содержание кадра: что происходит — герои, действие, обстановка; по-английски, пойдёт в промпт'),
    },
    {
      label: t('Стиль'),
      value: style,
      set: setStyle,
      placeholder: t('Стиль кадра: жанр, манера съёмки, визуальная эпоха, режиссёрская манера; по-английски'),
    },
    {
      label: t('Колор-грейд'),
      value: colorGrading,
      set: setColorGrading,
      placeholder: t('Колор-грейд: палитра, контраст, температура, плёночность; по-английски'),
    },
    {
      label: t('Освещение'),
      value: lighting,
      set: setLighting,
      placeholder: t('Освещение: источники, направление, характер и мягкость света; по-английски'),
    },
    {
      label: t('Композиция'),
      value: composition,
      set: setComposition,
      placeholder: t('Композиция: кадрирование, ракурс, план, ритм и расстановка планов; по-английски'),
    },
  ]

  return (
    <div className="flex flex-col gap-3">
      {fields.map((f) => (
        <div key={f.label} className="flex flex-col gap-1">
          <Label className="text-xs font-medium text-muted-foreground">{f.label}</Label>
          <Textarea
            value={f.value}
            onChange={(e) => f.set(e.target.value)}
            rows={3}
            placeholder={f.placeholder}
            className="min-h-16 text-sm"
          />
        </div>
      ))}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={onCancel}>
          {t('Отмена')}
        </Button>
        <Button size="sm" onClick={() => onSave({ content, style, colorGrading, lighting, composition })}>
          <CheckIcon className="h-4 w-4" /> {t('Сохранить')}
        </Button>
      </div>
    </div>
  )
}

/** (правка 1361) Панель описания кадра в галерейном просмотре — КАДР
 *  СЛЕВА, категории СПРАВА: четыре поля (стиль, колор-грейд, освещение,
 *  композиция) показаны списком, пустые помечены «Не заполнено».
 *  (правка 1361.3) Текст целиком по центру по высоте (скролл-контейнер
 *  получает явную высоту — flex-1, иначе min-h-full не срабатывает);
 *  у каждой заполненной категории — маленькая иконка «Скопировать»,
 *  видимая при наведении на категорию. */
function FrameInfoPanel({
  film,
  name,
  index,
}: {
  film: Film
  name: string
  index: number
}) {
  const { t } = useTranslation()
  const info = film.frameInfo?.[name]
  // (правка 1362) «Содержание кадра» — первое: что происходит в кадре.
  const categories = [
    { label: t('Содержание кадра'), value: info?.content },
    { label: t('Стиль'), value: info?.style },
    { label: t('Колор-грейд'), value: info?.colorGrading },
    { label: t('Освещение'), value: info?.lighting },
    { label: t('Композиция'), value: info?.composition },
  ]

  const copyField = (value: string) => {
    void navigator.clipboard.writeText(value).then(
      () => toast.success(t('Скопировано')),
      () => toast.error(t('Сервер не ответил — попробуйте позже')),
    )
  }

  // (правка 1366) Всё описание одним текстом — все заполненные категории
  // подряд (содержание, стиль, колор-грейд, освещение, композиция),
  // через пустую строку; буфер для вставки в промпт целиком.
  const allText = categories
    .map((c) => c.value)
    .filter((v): v is string => !!v)
    .join('\n\n')

  return (
    /* flex-1 у скролл-контейнера — явная высота, иначе min-h-full
       внутри не центрирует (родитель был по контенту). */
    <div className="w-full flex-1 min-h-0 overflow-y-auto">
      <div className="min-h-full flex flex-col justify-center gap-5 py-2 text-white">
        <div>
          <div className="flex items-center justify-between gap-2">
            <div className="text-lg font-semibold">{t('Описание кадра')}</div>
            {/* (правка 1366) «Скопировать всё» — напротив заголовка:
                весь текст кадра одним куском в буфер. */}
            <button
              type="button"
              onClick={() => copyField(allText)}
              disabled={!allText}
              title={t('Скопировать всё')}
              className="grid h-7 w-7 shrink-0 place-items-center rounded-md text-white/60 transition-colors hover:text-white disabled:opacity-40 disabled:hover:text-white/60"
            >
              <CopyIcon className="h-4 w-4" />
            </button>
          </div>
          <div className="text-sm text-white/60">
            {film.title} — {index + 1}
          </div>
        </div>
        {categories.map((c) => (
          <div key={c.label} className="group">
            <div className="flex items-center gap-1.5">
              <div className="text-xs font-medium uppercase tracking-wide text-white/50">
                {c.label}
              </div>
              {/* (правка 1361.3) Копирование значения — маленькая иконка
                  у названия категории, появляется при наведении. */}
              {c.value && (
                <button
                  type="button"
                  onClick={() => copyField(c.value as string)}
                  title={t('Скопировать')}
                  className="opacity-0 group-hover:opacity-100 transition-opacity text-white/50 hover:text-white"
                >
                  <CopyIcon className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            <div
              className={`mt-1 whitespace-pre-line text-sm leading-relaxed ${
                c.value ? 'text-white/90' : 'text-white/40 italic'
              }`}
            >
              {c.value || t('Не заполнено')}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

/** Экран фильма: описание (редактируемое прямо на месте), тэги и сетка
 *  кадров на всю ширину. Кредиты (режиссёры и прочее) с экрана убраны
 *  (правка 1359).
 *  (правка 1355) Размер кадров регулируется слайдером в строке «Назад».
 *  (правка 1356) Тэги фильма редактируются в карточке кредитов.
 *  (правка 1357) Нормальный редактор: кнопка «Редактировать» даёт
 *  поля названия/года/описания (Черновик → «Сохранить» через PATCH) и
 *  управление кадрами — добавить с компьютера, убрать, сдвинуть; отдельно
 *  «Удалить» с подтверждением (в том числе стандартные). */
function FilmDetail({
  film,
  onBack,
  onOpenFrame,
  frameSize,
  onFrameSize,
  onTagsChange,
  onSaveMeta,
  onFramesChange,
  onAddFrames,
  onDeleteFilm,
  onRefresh,
  onOpenFrameInfo,
}: {
  film: Film
  onBack: () => void
  onOpenFrame: (index: number) => void
  frameSize: number
  onFrameSize: (value: number) => void
  onTagsChange: (folder: string, tags: string[]) => void
  onSaveMeta: (folder: string, patch: { title: string; year: number; description: string }) => void
  onFramesChange: (folder: string, images: string[]) => void
  onAddFrames: (folder: string, files: File[]) => void
  onDeleteFilm: (folder: string) => void
  onRefresh: () => void
  /** (правка 1361) Клик по кадру в режиме «Редактировать» открывает
   *  описание кадра; сам диалог живёт на уровне LibraryView — там же
   *  галерейный просмотр кадра с панелью описания. */
  onOpenFrameInfo: (name: string) => void
}) {
  const { t } = useTranslation()
  // (правка 1357) Редактор: черновики текстовых полей наполняются при входе
  // в режим редактирования и при смене фильма; кадры/тэги живут сразу.
  const [editing, setEditing] = useState(false)
  const [title, setTitle] = useState(film.title)
  const [year, setYear] = useState(film.year ? String(film.year) : '')
  const [description, setDescription] = useState(film.description ?? '')
  const [confirmOpen, setConfirmOpen] = useState(false)
  const addFramesRef = useRef<HTMLInputElement>(null)

  // Черновики синхронизируются с фильмом (переключение/перезагрузка списка).
  useEffect(() => {
    setTitle(film.title)
    setYear(film.year ? String(film.year) : '')
    setDescription(film.description ?? '')
    setEditing(false)
  }, [film.folder, film.title, film.year, film.description])

  const startEdit = () => {
    setTitle(film.title)
    setYear(film.year ? String(film.year) : '')
    setDescription(film.description ?? '')
    setEditing(true)
  }

  const save = () => {
    onSaveMeta(film.folder, {
      title: title.trim() || film.title,
      year: Number.parseInt(year, 10) || 0,
      description,
    })
    setEditing(false)
  }

  const moveFrame = (i: number, dir: number) => {
    const images = [...film.images]
    const j = i + dir
    if (j < 0 || j >= images.length) return
    ;[images[i], images[j]] = [images[j], images[i]]
    onFramesChange(film.folder, images)
  }

  const removeFrame = (i: number) => {
    onFramesChange(film.folder, film.images.filter((_, k) => k !== i))
  }

  return (
    <div className="flex flex-col gap-4">
      {/* (правка 1358) Тулбар — строго ОДНА строка (flex-wrap убран, зазор
          gap-2): кнопки сидят слева, слайдер прижат вправо и сжимается
          (ml-auto min-w-0), поэтому на двух строках больше не расползается. */}
      <div className="flex items-center gap-2">
        <Button variant="ghost" size="sm" onClick={onBack}>
          <ArrowLeftIcon className="h-4 w-4" /> {t('Назад к фильмам')}
        </Button>
        {/* (правка 1357/1358) Редактор: «Редактировать» ↔ «Сохранить»/«Отмена».
            Подпись нейтральная — в кинотеке могут быть не только фильмы,
            но и клипы и видео (запрос юзера). */}
        {editing ? (
          <>
            <Button size="sm" onClick={save} disabled={!title.trim()}>
              <CheckIcon className="h-4 w-4" /> {t('Сохранить')}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setEditing(false)}>
              {t('Отмена')}
            </Button>
          </>
        ) : (
          <Button variant="outline" size="sm" onClick={startEdit}>
            <PencilIcon className="h-4 w-4" /> {t('Редактировать')}
          </Button>
        )}
        {/* (правка 1357) Удаление фильма — с подтверждением, любое, в том
            числе стандартное (Dark Shadows): каталог — источник правды. */}
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setConfirmOpen(true)}
          className="text-destructive hover:text-destructive"
        >
          <Trash2Icon className="h-4 w-4" /> {t('Удалить')}
        </Button>
        {/* (правка 1355/1358) Правая группа экрана фильма: «Обновить»
            РЯДОМ со слайдером размера (раньше обновить стояло в шапке —
            над слайдером; запрос юзера). Слайдер компактный и сжимается,
            строка держится в одну линию. */}
        <div className="ml-auto flex min-w-0 items-center gap-2">
          <Button variant="ghost" size="sm" onClick={onRefresh} title={t('Обновить')}>
            <RefreshCwIcon className="h-4 w-4" />
          </Button>
          <div className="min-w-0 shrink">
            <GridSizeSlider
              Icon={ImageIcon}
              label={t('Размер кадров')}
              value={frameSize}
              min={FRAME_SIZE_MIN}
              max={FRAME_SIZE_MAX}
              onChange={onFrameSize}
              sliderClassName="w-24 sm:w-36"
            />
          </div>
        </div>
      </div>

      <div className="rounded-xl border border-border bg-[var(--surface-2)]/60 p-4">
        {editing ? (
          // (правка 1357) Поля редактора: название + год + описание; тэги —
          // тем же FilmTags (живая запись, как и раньше).
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap gap-3">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <Label className="text-xs font-medium text-muted-foreground">{t('Название')}</Label>
                <Input value={title} onChange={(e) => setTitle(e.target.value)} className="h-8 text-sm" />
              </div>
              <div className="flex w-24 flex-col gap-1">
                <Label className="text-xs font-medium text-muted-foreground">{t('Год')}</Label>
                <Input
                  value={year}
                  onChange={(e) => setYear(e.target.value.replace(/\D/g, ''))}
                  inputMode="numeric"
                  className="h-8 text-sm tabular-nums"
                />
              </div>
            </div>
            <div className="flex flex-col gap-1">
              <Label className="text-xs font-medium text-muted-foreground">{t('Описание')}</Label>
              <Textarea
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                rows={4}
                placeholder={t('Описание фильма — о чём он, чем интересны кадры')}
                className="min-h-24 text-sm"
              />
            </div>
            <FilmTags film={film} onTagsChange={onTagsChange} />
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <h3 className="text-xl font-semibold">{film.title}</h3>
              {!!film.year && <span className="text-sm tabular-nums text-muted-foreground">{film.year}</span>}
              <span className="text-xs text-muted-foreground">
                {film.images.length} {t('Кадров')}
              </span>
            </div>
            {/* (правка 1359) Кредиты (режиссёр, оператор, художники) убраны
                с экрана фильма — запрос юзера. Описание стало редактируемым
                прямо на месте: клик по описанию (или по пустому месту)
                включает режим «Редактировать». */}
            <button
              type="button"
              onClick={startEdit}
              title={t('Нажмите, чтобы отредактировать описание')}
              className={
                film.description
                  ? 'mt-3 flex w-full items-start gap-2 rounded-lg border border-transparent px-2 py-1.5 text-left text-sm text-foreground/85 transition-colors hover:border-border hover:bg-[var(--surface-2)]/50'
                  : 'mt-3 flex w-full items-center gap-2 rounded-lg border-2 border-dashed border-border px-3 py-2 text-left text-sm text-muted-foreground transition-colors hover:border-foreground/25 hover:text-foreground'
              }
            >
              <PencilIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 opacity-60" aria-hidden />
              {film.description ? (
                <span className="min-w-0 whitespace-pre-line">{film.description}</span>
              ) : (
                <span>{t('Описание не заполнено — нажмите, чтобы написать')}</span>
              )}
            </button>
            {/* (правка 1356) Тэги: чипы + ручное поле — в той же карточке;
                поиск по тэгам работает из шапки вкладки. */}
            <FilmTags film={film} onTagsChange={onTagsChange} />
          </>
        )}
      </div>

      {/* (правка 1354) СЛОТ ПРОМПТОВ ИЗ КАДРОВ: слой промптов сядет здесь —
          у кадра появится описание сцены и кнопка «в промпт». Пока клик
          открывает просмотрщик. */}
      {/* (правка 1353) Сетка кадров — на всю ширину экрана фильма (узкая
          фикс-обёртка убрана); кадры держат свой размер, auto-fill.
          (правка 1355) Минимальная ширина колонка — из слайдера размера,
          через inline-style (число в tailwind-класс не генерируется).
          (правка 1357) В редакторе: плитка «Добавить кадры» в начале сетки
          и контролы у каждого кадра (сдвиг/убрать); клик-просмотрщик только
          вне редактора. Плитка-control — div (кнопка внутри кнопки не
          валидна), в просмотре — как была, button.
          (правка 1360) Плитки кадров — без обводки, как карточки галереи
          «Изображений»: rounded-lg + фон --surface-2, ховер — тень. */}
      <div
        className="grid gap-2"
        style={{ gridTemplateColumns: `repeat(auto-fill,minmax(${frameSize}px,1fr))` }}
      >
        {editing && (
          <>
            <button
              type="button"
              onClick={() => addFramesRef.current?.click()}
              className="flex aspect-video flex-col items-center justify-center gap-1 rounded-md border-2 border-dashed border-border text-muted-foreground transition-colors hover:border-foreground/25 hover:text-foreground"
            >
              <PlusIcon className="h-5 w-5" />
              <span className="text-xs">{t('Добавить кадры')}</span>
            </button>
            <input
              ref={addFramesRef}
              type="file"
              accept="image/*"
              multiple
              className="hidden"
              onChange={(e) => {
                const list = e.target.files
                if (list && list.length) onAddFrames(film.folder, [...list])
                e.target.value = ''
              }}
            />
          </>
        )}
        {film.images.map((name, i) => {
          const img = (
            <img
              src={frameUrl(film, name)}
              alt={`${film.title} — ${i + 1}`}
              loading="lazy"
              className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
            />
          )
          const frameTitle = `${film.title} — ${i + 1}`
          // (правка 1364) Бейдж «есть описание» убран с обеих плиток:
          // у всех кадров описания есть по определению — отмечать нечего.
          if (!editing) {
            return (
              <button
                key={name}
                type="button"
                onClick={() => onOpenFrame(i)}
                className="group relative aspect-video overflow-hidden rounded-lg bg-[var(--surface-2)] transition-shadow hover:shadow-md"
                title={frameTitle}
              >
                {img}
              </button>
            )
          }
          return (
            <div
              key={name}
              className="group relative aspect-video overflow-hidden rounded-lg bg-[var(--surface-2)] cursor-pointer"
              onClick={() => onOpenFrameInfo(name)}
              title={`${frameTitle} — ${t('Клик — редактировать описание кадра')}`}
            >
              {img}
              {/* (правка 1361) Клик по контролам не открывает диалог описания. */}
              <span
                className="absolute inset-x-0 bottom-0 flex items-center justify-between bg-black/65 px-1 py-0.5"
                onClick={(e) => e.stopPropagation()}
              >
                <button
                  type="button"
                  onClick={() => moveFrame(i, -1)}
                  disabled={i === 0}
                  title={t('Сдвинуть кадр влево')}
                  aria-label={t('Сдвинуть кадр влево')}
                  className="rounded p-0.5 text-white/80 transition-colors hover:text-white disabled:opacity-30"
                >
                  <ChevronLeftIcon className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => removeFrame(i)}
                  title={t('Убрать кадр')}
                  aria-label={t('Убрать кадр')}
                  className="rounded p-0.5 text-white/80 transition-colors hover:text-destructive"
                >
                  <XIcon className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => moveFrame(i, 1)}
                  disabled={i === film.images.length - 1}
                  title={t('Сдвинуть кадр вправо')}
                  aria-label={t('Сдвинуть кадр вправо')}
                  className="rounded p-0.5 text-white/80 transition-colors hover:text-white disabled:opacity-30"
                >
                  <ChevronRightIcon className="h-4 w-4" />
                </button>
              </span>
            </div>
          )
        })}
      </div>

      {/* (правка 1357) Подтверждение удаления фильма. */}
      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>{t('Удалить')}</DialogTitle>
            <DialogDescription>
              {t('Удалить «{{p1}}» целиком? Кадры и данные исчезнут из кинотеки.', { p1: film.title })}
            </DialogDescription>
          </DialogHeader>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setConfirmOpen(false)}>
              {t('Отмена')}
            </Button>
            <Button
              variant="destructive"
              size="sm"
              onClick={() => {
                setConfirmOpen(false)
                onDeleteFilm(film.folder)
              }}
            >
              <Trash2Icon className="h-4 w-4" /> {t('Удалить')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
      {/* (правка 1361) Диалог «Описание кадра» поднят на уровень
          LibraryView: его открывают и плитка в редакторе, и панель
          описания в галерейном просмотре кадра. */}
    </div>
  )
}

/** Редактор добавления фильма: название + кадры с компьютера (правка 1353).
 *  Внешнего ресурса нет: пользователь сам называет фильм и сам грузит кадры. */
function AddFilmDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation()
  const [title, setTitle] = useState('')
  const [frames, setFrames] = useState<File[]>([])
  const [busy, setBusy] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  const reset = () => {
    setTitle('')
    setFrames([])
    if (fileRef.current) fileRef.current.value = ''
  }

  const pickFiles = (list: FileList | null) => {
    if (!list) return
    setFrames([...list])
  }

  const submit = async () => {
    if (busy) return
    setBusy(true)
    try {
      const form = new FormData()
      form.append('title', title)
      for (const f of frames) form.append('frames', f, f.name)
      const res = await fetch('/api/films', { method: 'POST', body: form })
      const data = (await res.json().catch(() => ({}))) as { error?: string; count?: number }
      if (res.ok) {
        toast.success(t('Фильм добавлен'), data.count ? { description: `${data.count} ${t('Кадров')}` } : undefined)
        reset()
        onOpenChange(false)
        window.dispatchEvent(new CustomEvent('h3:films-refresh'))
      } else if (data.error === 'no_title') toast.error(t('Укажите название'))
      else if (data.error === 'no_frames') toast.error(t('Добавьте хотя бы один кадр'))
      else if (data.error === 'bad_file') toast.error(t('Среди файлов есть не-картинки'))
      else if (data.error === 'exists') toast.error(t('Фильм уже есть в кинотеке'))
      else toast.error(t('Сервер не ответил — попробуйте позже'))
    } catch {
      toast.error(t('Сервер не ответил — попробуйте позже'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('Добавить фильм')}</DialogTitle>
          <DialogDescription>
            {t('Название — как захотите назвать фильм, мультик, клип или ролик; кадры грузятся с компьютера и ложатся рядом с данными студии')}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <Input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t('Название фильма, мультика, клипа или видео')}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && title.trim() && frames.length) void submit()
            }}
          />
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            multiple
            className="hidden"
            onChange={(e) => pickFiles(e.target.files)}
          />
          <Button
            variant="outline"
            size="sm"
            onClick={() => fileRef.current?.click()}
            disabled={busy}
          >
            <ImageIcon className="h-4 w-4" /> {t('Кадры с компьютера')}
          </Button>
          {frames.length > 0 && (
            <p className="text-xs text-muted-foreground">
              {t('Выбрано кадров: {{p1}}', { p1: frames.length })}
              {' — '}
              <span className="break-all">{frames.map((f) => f.name).join(', ')}</span>
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)} disabled={busy}>
              {t('Отмена')}
            </Button>
            <Button size="sm" onClick={() => void submit()} disabled={busy || !title.trim() || !frames.length}>
              {busy ? t('Добавление…') : t('Добавить')}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export function LibraryView() {
  const { t } = useTranslation()
  const [films, setFilms] = useState<Film[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [openFolder, setOpenFolder] = useState<string | null>(null)
  const [addOpen, setAddOpen] = useState(false)
  const [viewerIndex, setViewerIndex] = useState<number | null>(null)
  // (правка 1361) Описание кадра, который редактируется: { folder, name };
  // открывают и плитка в «Редактировать», и «Редактировать» из панели
  // описания в галерейном просмотре кадра.
  const [infoTarget, setInfoTarget] = useState<{ folder: string; name: string } | null>(null)
  // (правка 1355) Размеры карточек и кадров — читаются из хранилища после
  // гидрации (дефолты на сервере, чтобы не было расхождения разметки).
  const [cardSize, setCardSize] = useState(CARD_SIZE_DEFAULT)
  const [frameSize, setFrameSize] = useState(FRAME_SIZE_DEFAULT)
  // (правка 1356) Поиск по фильмам: название + тэги, регистр не важен.
  const [query, setQuery] = useState('')

  useEffect(() => {
    setCardSize(readCardSize())
    setFrameSize(readFrameSize())
  }, [])

  const changeCardSize = useCallback((value: number) => {
    setCardSize(value)
    saveCardSize(value)
  }, [])
  const changeFrameSize = useCallback((value: number) => {
    setFrameSize(value)
    saveFrameSize(value)
  }, [])

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/films', { signal: AbortSignal.timeout(15_000) })
      const data = (await res.json()) as { films: Film[] }
      setFilms(Array.isArray(data.films) ? data.films : [])
      setError(null)
    } catch {
      setError(t('Не удалось загрузить кинотеку'))
    }
  }, [t])

  // (правка 1356) Запись тэгов: список обновляется сразу (оптимистично),
  // PATCH пишет meta.json; при отказе — тост и перезагрузка с сервера.
  // (стоит ПОСЛЕ load — зависимость в депах и в теле).
  const updateTags = useCallback(
    async (folder: string, tags: string[]) => {
      setFilms((prev) => (prev ? prev.map((f) => (f.folder === folder ? { ...f, tags } : f)) : prev))
      try {
        const res = await fetch('/api/films', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ folder, tags }),
          signal: AbortSignal.timeout(15_000),
        })
        if (!res.ok) throw new Error(String(res.status))
      } catch {
        toast.error(t('Сервер не ответил — попробуйте позже'))
        void load()
      }
    },
    [load, t],
  )

  // (правка 1357) Поля фильма (название/год/описание): оптимистично + PATCH;
  // при отказе — тост и перезагрузка с сервера.
  const saveMeta = useCallback(
    async (folder: string, patch: { title: string; year: number; description: string }) => {
      setFilms((prev) => (prev ? prev.map((f) => (f.folder === folder ? { ...f, ...patch } : f)) : prev))
      try {
        const res = await fetch('/api/films', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ folder, ...patch }),
          signal: AbortSignal.timeout(15_000),
        })
        if (!res.ok) throw new Error(String(res.status))
        toast.success(t('Сохранено'))
      } catch {
        toast.error(t('Сервер не ответил — попробуйте позже'))
        void load()
      }
    },
    [load, t],
  )

  // (правка 1357) Кадры: новый порядок/состав (сдвиг/убрать) — PATCH images.
  const framesChange = useCallback(
    async (folder: string, images: string[]) => {
      setFilms((prev) => (prev ? prev.map((f) => (f.folder === folder ? { ...f, images } : f)) : prev))
      try {
        const res = await fetch('/api/films', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ folder, images }),
          signal: AbortSignal.timeout(15_000),
        })
        if (!res.ok) throw new Error(String(res.status))
      } catch {
        toast.error(t('Сервер не ответил — попробуйте позже'))
        void load()
      }
    },
    [load, t],
  )

  // (правка 1361) Описание кадра: точечная запись frameInfo через PATCH
  // ({ "<имя кадра>": { style, colorGrading, lighting, composition } });
  // оптимистично, при отказе — тост и перезагрузка с сервера.
  const saveFrameInfo = useCallback(
    async (folder: string, name: string, info: FrameInfo) => {
      setFilms((prev) =>
        prev
          ? prev.map((f) =>
              f.folder === folder
                ? { ...f, frameInfo: { ...(f.frameInfo ?? {}), [name]: info } }
                : f,
            )
          : prev,
      )
      try {
        const res = await fetch('/api/films', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ folder, frameInfo: { [name]: info } }),
          signal: AbortSignal.timeout(15_000),
        })
        if (!res.ok) throw new Error(String(res.status))
        toast.success(t('Сохранено'))
      } catch {
        toast.error(t('Сервер не ответил — попробуйте позже'))
        void load()
      }
    },
    [load, t],
  )

  // (правка 1357) Добор кадров в существующий фильм: multipart на отдельный
  // роут; успех — тост и обновление списка (фильм остаётся открытым).
  const addFrames = useCallback(
    async (folder: string, files: File[]) => {
      try {
        const form = new FormData()
        form.append('folder', folder)
        for (const f of files) form.append('frames', f, f.name)
        const res = await fetch('/api/films/frames', {
          method: 'POST',
          body: form,
          signal: AbortSignal.timeout(60_000),
        })
        const data = (await res.json().catch(() => ({}))) as { error?: string; count?: number }
        if (res.ok) {
          toast.success(t('Кадры добавлены'), data.count ? { description: `+${data.count} ${t('Кадров')}` } : undefined)
          window.dispatchEvent(new CustomEvent('h3:films-refresh'))
        } else if (data.error === 'bad_file') toast.error(t('Среди файлов есть не-картинки'))
        else toast.error(t('Сервер не ответил — попробуйте позже'))
      } catch {
        toast.error(t('Сервер не ответил — попробуйте позже'))
      }
    },
    [t],
  )

  // (правка 1357) Удаление фильма целиком — в том числе стандартного:
  // DELETE ?folder=…, затем список обновляется и экран фильма закрывается.
  const deleteFilm = useCallback(
    async (folder: string) => {
      try {
        const res = await fetch(`/api/films?folder=${encodeURIComponent(folder)}`, {
          method: 'DELETE',
          signal: AbortSignal.timeout(15_000),
        })
        if (!res.ok) throw new Error(String(res.status))
        toast.success(t('Удалено'))
        setOpenFolder(null)
        setViewerIndex(null)
        window.dispatchEvent(new CustomEvent('h3:films-refresh'))
      } catch {
        toast.error(t('Не удалось удалить'))
      }
    },
    [t],
  )

  useEffect(() => {
    void load()
    const onRefresh = () => void load()
    window.addEventListener('h3:films-refresh', onRefresh)
    return () => window.removeEventListener('h3:films-refresh', onRefresh)
  }, [load])

  const openFilm = openFolder ? (films?.find((f) => f.folder === openFolder) ?? null) : null

  // (правка 1356) Фильтр списка: фильм проходит поиск, если запрос есть в
  // названии или в любом из тэгов (подстрока, регистр не важен). Пустой
  // запрос — весь список как есть.
  const visibleFilms = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!films || !q) return films
    return films.filter(
      (f) =>
        f.title.toLowerCase().includes(q) ||
        (f.tags ?? []).some((tag) => tag.toLowerCase().includes(q)),
    )
  }, [films, query])
  const openFilmFromCard = (folder: string) => {
    setOpenFolder(folder)
    setViewerIndex(null)
  }
  const closeFilm = () => {
    setOpenFolder(null)
    setViewerIndex(null)
  }
  const stepViewer = (dir: number) => {
    if (!openFilm || viewerIndex === null) return
    const total = openFilm.images.length
    setViewerIndex((viewerIndex + dir + total) % total)
  }

  // (правка 1353) Просмотр кадра — тот же RefViewerDialog, что в галерее
  // «Изображений»: полномасштабный показ, ←/→, Esc, Ctrl+C, «Скачать».
  const viewerData: RefViewerData | null =
    openFilm && viewerIndex !== null && openFilm.images[viewerIndex]
      ? {
          kind: 'image',
          name: `${openFilm.title} — ${viewerIndex + 1}`,
          path: openFilm.images[viewerIndex],
          url: frameUrl(openFilm, openFilm.images[viewerIndex]),
          downloadUrl: frameUrl(openFilm, openFilm.images[viewerIndex]),
        }
      : null

  return (
    // (правка 1353) Корень вкладки — flex-элемент внутри строки в page.tsx
    // (motion.div «h-full flex»): без w-full/min-w-0 его ширина = ширина
    // контента (shrink-to-fit), и на широком экране сетка вставала полосой
    // слева с пустой правой половиной. Width берём от области явно.
    <div className="h-full w-full min-w-0 min-h-0 overflow-y-auto">
      {/* (правка 1353) Вся вкладка — на всю ширину области: старая узкая
          обёртка убрана, иначе сетка кадров стояла полосой слева. */}
      <div className="flex w-full flex-col gap-4 p-4 md:p-6">
        {/* Шапка вкладки */}
        <div className="flex flex-wrap items-center gap-3">
          <span
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg"
            style={{
              background: `color-mix(in srgb, ${MODE_COLOR.library} 16%, transparent)`,
              color: MODE_COLOR.library,
            }}
          >
            <ProjectorIcon className="h-5 w-5" />
          </span>
          <div className="min-w-0">
            <h2 className="text-lg font-semibold leading-tight">{t('Кинотека')}</h2>
            <p className="text-xs text-muted-foreground">
              {films === null ? t('Загрузка…') : `${films.length} ${t('Фильмов')}`}
            </p>
          </div>
          {/* (правка 1358) Правая часть шапки — строго ОДНА строка
              (flex-wrap убран, зазор gap-2): на узкой ширине поиск и
              слайдер сжимаются (min-w-0 shrink), а не падают на вторую
              строку — та же болезнь, что у тулбара экрана фильма. */}
          <div className="ml-auto flex items-center gap-2">
            {/* (правка 1356) Поиск — вверху вкладки, на экране списка
                фильмов: название + тэги. (правка 1355) Размер карточек —
                только там же; внутри фильма свой ползунок не дублируем. */}
            {!openFilm && (
              <>
                <div className="relative min-w-0 shrink">
                  <SearchIcon
                    className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                    aria-hidden
                  />
                  <Input
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={t('Поиск по фильмам и тэгам')}
                    aria-label={t('Поиск по фильмам и тэгам')}
                    className="w-40 min-w-0 rounded-lg border-border bg-[var(--surface-2)]/60 pl-8 text-sm sm:w-72"
                  />
                </div>
                <div className="min-w-0 shrink">
                  <GridSizeSlider
                    Icon={LayoutGridIcon}
                    label={t('Размер карточек')}
                    value={cardSize}
                    min={CARD_SIZE_MIN}
                    max={CARD_SIZE_MAX}
                    onChange={changeCardSize}
                    sliderClassName="w-24 sm:w-36"
                  />
                </div>
              </>
            )}
            {/* (правка 1358) «Обновить» и «Добавить фильм» — только на
                экране списка: внутри фильма обновить переехало в тулбар
                РЯДОМ со слайдером размера (запрос юзера), а добавление
                фильмов живёт на экране списка/в пустом состоянии. */}
            {!openFilm && (
              <>
                <Button variant="ghost" size="sm" onClick={() => void load()} title={t('Обновить')}>
                  <RefreshCwIcon className="h-4 w-4" />
                </Button>
                <Button size="sm" onClick={() => setAddOpen(true)}>
                  <PlusIcon className="h-4 w-4" /> {t('Добавить фильм')}
                </Button>
              </>
            )}
          </div>
        </div>

        {error && (
          <div className="rounded-xl border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
            {error}{' — '}
            <button type="button" className="underline underline-offset-2" onClick={() => void load()}>
              {t('Повторить')}
            </button>
          </div>
        )}

        {!error && films === null && (
          <p className="px-1 text-sm text-muted-foreground">{t('Загрузка…')}</p>
        )}

        {!error && films && films.length === 0 && (
          <div className="flex flex-col items-center gap-3 rounded-xl border-2 border-dashed border-border p-10 text-center">
            <ProjectorIcon className="h-8 w-8 text-muted-foreground" />
            <p className="text-sm text-muted-foreground">
              {t('Фильмов пока нет — добавьте фильм: укажите название и загрузите кадры с компьютера')}
            </p>
            <Button size="sm" onClick={() => setAddOpen(true)}>
              <PlusIcon className="h-4 w-4" /> {t('Добавить фильм')}
            </Button>
          </div>
        )}

        {/* (правка 1353) Сетка на всю ширину области (узкая фикс-обёртка
            убрана), но карточки держат естественный размер: auto-fill, а не
            auto-fit — одиночная карточка не растягивается в баннер на всю
            ширину (жалоба на первую версию правки: «карточка огромная»).
            (правка 1355) Минимальная ширина колонки — из слайдера размера,
            через inline-style (число в tailwind-класс не генерируется).
            (правка 1356) Список — из фильтра поиска (название + тэги). */}
        {!error && films && films.length > 0 && !openFilm && visibleFilms && visibleFilms.length > 0 && (
          <div
            className="grid gap-4"
            style={{ gridTemplateColumns: `repeat(auto-fill,minmax(${cardSize}px,1fr))` }}
          >
            {visibleFilms.map((film) => (
              <FilmCard key={film.folder} film={film} onOpen={() => openFilmFromCard(film.folder)} />
            ))}
          </div>
        )}

        {/* (правка 1356) Поиск не нашёл ни одного фильма — короткая строка
            вместо пустой сетки. */}
        {!error && films && films.length > 0 && !openFilm && visibleFilms && visibleFilms.length === 0 && (
          <p className="px-1 text-sm text-muted-foreground">{t('Ничего не найдено')}</p>
        )}

        {openFilm && (
          <FilmDetail
            film={openFilm}
            onBack={closeFilm}
            onOpenFrame={(i) => setViewerIndex(i)}
            frameSize={frameSize}
            onFrameSize={changeFrameSize}
            onTagsChange={(folder, tags) => void updateTags(folder, tags)}
            onSaveMeta={(folder, patch) => void saveMeta(folder, patch)}
            onFramesChange={(folder, images) => void framesChange(folder, images)}
            onAddFrames={(folder, files) => void addFrames(folder, files)}
            onDeleteFilm={(folder) => void deleteFilm(folder)}
            onRefresh={() => void load()}
            onOpenFrameInfo={(name) => setInfoTarget({ folder: openFilm.folder, name })}
          />
        )}
      </div>

      <AddFilmDialog open={addOpen} onOpenChange={setAddOpen} />
      <RefViewerDialog
        data={viewerData}
        onOpenChange={(v) => {
          if (!v) setViewerIndex(null)
        }}
        // (правка 1361) КАДР СЛЕВА — категории СПРАВА: панель описания
        // кадра (стиль/колор-грейд/освещение/композиция + «Редактировать»).
        // В галерее «Изображений» панели нет — просмотр как был.
        // (правка 1368) Кинотека растягивает кадр на всю область (как в 1361);
        // остальные вкладки остаются «пиксел в пиксел» (1367).
        fillArea
        infoPanel={
          openFilm && viewerIndex !== null && openFilm.images[viewerIndex] ? (
            <FrameInfoPanel
              film={openFilm}
              name={openFilm.images[viewerIndex]}
              index={viewerIndex}
            />
          ) : undefined
        }
        nav={
          openFilm && viewerIndex !== null
            ? {
                index: viewerIndex,
                total: openFilm.images.length,
                onPrev: () => stepViewer(-1),
                onNext: () => stepViewer(1),
              }
            : undefined
        }
      />

      {/* (правка 1361) Диалог «Описание кадра» — четыре отдельных поля.
          Открывают два входа: клик по кадру в режиме «Редактировать»
          и кнопка «Редактировать» в панели описания просмотрщика. */}
      <Dialog
        open={!!(openFilm && infoTarget && infoTarget.folder === openFilm.folder)}
        onOpenChange={(open) => {
          if (!open) setInfoTarget(null)
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>
              {t('Описание кадра')}
              {openFilm && infoTarget && (
                <span className="ml-2 text-xs font-normal text-muted-foreground">
                  {openFilm.title} — {openFilm.images.indexOf(infoTarget.name) + 1}
                </span>
              )}
            </DialogTitle>
            <DialogDescription>
              {t('Содержание кадра и три аспекта — каждое поле отдельно; описания на английском, всё вместе складывается в промпт кадра.')}
            </DialogDescription>
          </DialogHeader>
          {openFilm && infoTarget && infoTarget.folder === openFilm.folder && (
            <FrameInfoFields
              film={openFilm}
              name={infoTarget.name}
              onSave={(info) => {
                saveFrameInfo(openFilm.folder, infoTarget.name, info)
                setInfoTarget(null)
              }}
              onCancel={() => setInfoTarget(null)}
            />
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}