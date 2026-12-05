'use client'

/**
 * (правка 1175) Вкладка «Ассеты» — библиотека RefMod.
 *
 * Отдельная галерея, никак не связанная с галереей видео: здесь карточка — это
 * не ролик, а ОДИН закреплённый референс (`.safetensors` в `models/refmods`),
 * который можно подмешивать в генерацию и Refine вместо картинок-референсов
 * или вместе с ними.
 *
 * Правила интерфейса, о которых просил пользователь:
 *  • первой карточкой всегда идёт «+» — создать ассет;
 *  • у ассета есть тип (персонаж / локация / объект), по нему работает фильтр
 *    и сортировка;
 *  • имя и описание редактируются прямо на карточке, превью — первый же
 *    исходник, из которого ассет собран.
 *
 * Визуально вкладка собрана из тех же примитивов и токенов темы, что галерея
 * (`--surface-*`, `border-border`, портальное меню карточки, `Dialog` для
 * подтверждения удаления), чтобы «Ассеты» не выглядели чужой страницей.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { motion, AnimatePresence } from 'framer-motion'
import { createPortal } from 'react-dom'
import {
  BoxesIcon, PlusIcon, RefreshCwIcon, SearchIcon, Trash2Icon, PencilIcon,
  MoreVerticalIcon, FilmIcon, ImageIcon, SparklesIcon, XIcon,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
// (правка 1197) цветовой код вкладки + примитивы каркаса
import { MODE_COLOR } from '@/lib/mode-colors'
import { colorVar } from '@/components/h3/kit/mode'
// (правка 1175) единицы размера — через словарь, чтобы в английском интерфейсе
// было KB/MB, а не Кириллица.
import { t as tr } from '@/lib/i18n'
import {
  assetKindLabel,
  assetPreviewUrl,
  useRefModLibrary,
  type AssetKind,
  type RefModAssetView,
} from '@/lib/refmods-store'
import { AssetCreateDialog } from './asset-create-dialog'
// (правка 1180) превью карточки с кропом — общий пикер для создания и правки
import { AssetPreviewPicker, EMPTY_PREVIEW, type AssetPreviewValue } from './asset-preview-picker'
import { useRefModSelection } from '@/lib/refmod-selection-store'

type KindFilter = 'all' | AssetKind
type SortKey = 'new' | 'old' | 'name' | 'tokens'

const KIND_FILTERS: { key: KindFilter; label: string }[] = [
  { key: 'all', label: 'Все' },
  { key: 'person', label: 'Персонажи' },
  { key: 'location', label: 'Локации' },
  { key: 'object', label: 'Объекты' },
]

function fmtBytes(n: number): string {
  if (!n) return '—'
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} ${tr('КБ')}`
  return `${(n / 1024 / 1024).toFixed(1)} ${tr('МБ')}`
}

/** Карточка «+» — всегда первая в сетке. */
function CreateCard({ onClick, disabled, hint }: { onClick: () => void; disabled: boolean; hint: string }) {
  const { t } = useTranslation()
  return (
    <motion.button
      type="button"
      onClick={onClick}
      disabled={disabled}
      initial={{ opacity: 0, scale: 0.94 }}
      animate={{ opacity: 1, scale: 1 }}
      title={hint}
      className={cn(
        'group relative flex aspect-video flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed transition-colors',
        disabled
          ? 'cursor-not-allowed border-border/60 bg-[var(--surface-2)]/40 text-muted-foreground/40'
          : 'border-warning/40 bg-warning/5 text-warning/90 hover:border-warning/70 hover:bg-warning/10',
      )}
    >
      <span className="flex h-11 w-11 items-center justify-center rounded-full border border-warning/40 bg-warning/10 transition-transform group-hover:scale-110">
        <PlusIcon className="h-5 w-5" />
      </span>
      <span className="text-sm font-semibold">{t('Создать ассет')}</span>
      <span className="px-4 text-center text-xs leading-snug text-muted-foreground/80">
        {t('Картинки или видео одного и того же → один закреплённый референс')}
      </span>
    </motion.button>
  )
}

/** Карточка ассета: превью, тип, токены, меню действий. */
function AssetCard({
  asset, onEdit, onDelete, onUse, menuId, openMenuId, setOpenMenuId,
}: {
  asset: RefModAssetView
  onEdit: () => void
  onDelete: () => void
  onUse: () => void
  menuId: string
  openMenuId: string | null
  setOpenMenuId: (v: string | null) => void
}) {
  const { t } = useTranslation()
  const [mounted, setMounted] = useState(false)
  const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  useEffect(() => setMounted(true), [])

  // Клик мимо меню — закрыть (тот же приём, что у карточки видео-галереи:
  // меню живёт в портале, поэтому ищем клик по data-атрибуту).
  useEffect(() => {
    if (openMenuId !== menuId) return
    const onDown = (e: MouseEvent) => {
      const el = e.target as HTMLElement | null
      if (el?.closest?.(`[data-asset-menu="${menuId}"]`)) return
      setOpenMenuId(null)
    }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [openMenuId, menuId, setOpenMenuId])

  const thumb = assetPreviewUrl(asset, 640)
  const accent = asset.kind === 'person'
    ? 'text-mode border-mode/30 bg-mode/10'
    : asset.kind === 'location'
      ? 'text-success border-success/30 bg-success/10'
      : 'text-warning border-warning/30 bg-warning/10'

  const openMenu = (e: React.MouseEvent) => {
    e.stopPropagation()
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
    setAnchor({ x: r.right, y: r.bottom + 4 })
    setOpenMenuId(menuId)
  }

  return (
    <motion.div
      initial={{ opacity: 0, scale: 0.94 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.94 }}
      className="group relative aspect-video overflow-hidden rounded-xl border border-border bg-[var(--surface-2)]"
    >
      {asset.building ? (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-[var(--surface-2)]">
          <div className="h-full w-full animate-pulse rounded-xl bg-[var(--surface-3)]/60" />
          <div className="absolute inset-x-0 bottom-0 flex items-center gap-2 bg-black/55 px-2.5 py-2 text-[13px] text-warning backdrop-blur-sm">
            <RefreshCwIcon className="h-3.5 w-3.5 animate-spin" />
            <span className="min-w-0 truncate">{t('Собирается из референсов…')}</span>
          </div>
        </div>
      ) : thumb ? (
        <img src={thumb} alt={asset.title} className="h-full w-full object-cover" loading="lazy" />
      ) : (
        <div className="flex h-full w-full items-center justify-center bg-[var(--surface-3)]/50 text-xs text-muted-foreground">
          {asset.title.slice(0, 2).toUpperCase()}
        </div>
      )}

      {/* (правка 1176) Плашка слева сверху: тип и размер/состав. Раньше она
          тянулась на всю ширину (inset-x-0 + justify-between), и её правый конец
          лежал ровно под кнопками действий в правом верхнем углу — на карточке
          получалась каша из цифр и иконок. Теперь справа сверху только кнопки. */}
      <div className="pointer-events-none absolute left-1.5 top-1.5 flex flex-col items-start gap-1">
        <span className={cn('rounded border px-1.5 py-0.5 text-xs font-semibold backdrop-blur-sm', accent)}>
          {assetKindLabel(asset.kind)}
        </span>
        <span className="rounded border border-white/10 bg-black/55 px-1.5 py-0.5 text-xs tabular-nums text-white/70 backdrop-blur-sm">
          {fmtBytes(asset.size)}
          {/* сколько референсов внутри — важно: бандл платит токенами суммарно
              по всем участникам */}
          {asset.members > 1 ? ` · ${asset.members} ${t('реф.')}` : ''}
        </span>
      </div>

      {/* нижняя плашка: имя + токены + кнопка «в генерацию» */}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 via-black/45 to-transparent px-2.5 pb-2 pt-6">
        <div className="flex items-end justify-between gap-2">
          <div className="min-w-0">
            <div className="truncate text-sm font-semibold text-white">{asset.title}</div>
            {asset.description && (
              <div className="truncate text-xs leading-snug text-white/60">{asset.description}</div>
            )}
          </div>
          <div className="shrink-0 text-right text-xs tabular-nums leading-tight text-white/65">
            {(asset.tokens || 0).toLocaleString('ru-RU')}
            <div className="text-[11px] opacity-70">
              {t('токенов')}{asset.copies > 1 ? ` · ×${asset.copies}` : ''}
            </div>
          </div>
        </div>
      </div>

      {/* действия карточки (появляются на hover, как в галерее видео) */}
      <div className="absolute right-1.5 top-1.5 flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100">
        <button
          type="button"
          onClick={onUse}
          title={t('Добавить в генерацию')}
          className="pointer-events-auto rounded-md border border-white/10 bg-black/55 p-1.5 text-white/70 backdrop-blur-sm transition-colors hover:bg-mode/25 hover:text-mode"
        >
          <SparklesIcon className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          data-asset-menu={menuId}
          onClick={openMenu}
          title={t('Действия')}
          className="pointer-events-auto rounded-md border border-white/10 bg-black/55 p-1.5 text-white/70 backdrop-blur-sm transition-colors hover:bg-black/75 hover:text-white"
        >
          <MoreVerticalIcon className="h-3.5 w-3.5" />
        </button>
      </div>

      {mounted && openMenuId === menuId && anchor && createPortal(
        <div
          data-asset-menu={menuId}
          ref={menuRef}
          className="fixed z-[300] min-w-[210px] rounded-lg border border-border bg-[var(--surface-1)] p-1 shadow-xl"
          style={{ left: Math.max(8, anchor.x - 210), top: anchor.y }}
        >
          <button
            type="button"
            onClick={onEdit}
            className="flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-xs text-foreground transition-colors hover:bg-[var(--surface-3)]"
          >
            <PencilIcon className="h-3.5 w-3.5 text-muted-foreground" />
            {t('Имя, тип и повтор')}
          </button>
          <button
            type="button"
            onClick={onUse}
            className="flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-xs text-foreground transition-colors hover:bg-[var(--surface-3)]"
          >
            <SparklesIcon className="h-3.5 w-3.5 text-muted-foreground" />
            {t('Добавить в генерацию')}
          </button>
          <div className="my-1 h-px bg-border/60" />
          <button
            type="button"
            onClick={onDelete}
            className="flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-xs text-destructive transition-colors hover:bg-destructive/10"
          >
            <Trash2Icon className="h-3.5 w-3.5" />
            {t('Удалить ассет')}
          </button>
        </div>,
        document.body,
      )}
    </motion.div>
  )
}

/** Быстрая правка имени/типа/описания и повтора без пересоздания ассета. */
function AssetEditDialog({ asset, onClose }: { asset: RefModAssetView | null; onClose: () => void }) {
  const { t } = useTranslation()
  const [title, setTitle] = useState('')
  const [kind, setKind] = useState<AssetKind>('person')
  const [description, setDescription] = useState('')
  // (правка 1176) повтор ассета правится здесь — это его свойство, а не
  // настройка конкретного прогона.
  const [copies, setCopies] = useState(1)
  // (правка 1180) превью карточки + кроп. Отдельная картинка галереи: в
  // генерацию она не входит никогда, здесь правится то, что показывает сетка.
  const [preview, setPreview] = useState<AssetPreviewValue>(EMPTY_PREVIEW)
  // (правка 1182) редактор кропа превью — портал ВНЕ диалога; пока он открыт,
  // клики по нему не должны закрывать саму правку ассета (см. guard'ы ниже)
  const [cropEditorOpen, setCropEditorOpen] = useState(false)
  useEffect(() => {
    if (!asset) return
    setTitle(asset.title)
    setKind(asset.kind)
    setDescription(asset.description || '')
    setCopies(Math.min(3, Math.max(1, asset.copies || 1)))
    setPreview({
      preview: asset.preview || '',
      previewSource: asset.previewSource || asset.preview || '',
      previewCrop: asset.previewCrop ?? null,
    })
  }, [asset])

  if (!asset) return null

  return (
    <Dialog open onOpenChange={(v) => { if (!v) onClose() }}>
      <DialogContent
        className="w-[560px] max-w-[94vw] sm:max-w-[560px]"
        // (правка 1182) не закрывать правку, пока открыт редактор кропа превью
        onInteractOutside={(e) => { if (cropEditorOpen) e.preventDefault() }}
        onEscapeKeyDown={(e) => { if (cropEditorOpen) e.preventDefault() }}
      >
        <DialogHeader>
          <DialogTitle className="text-base">{t('Правка ассета')}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <Input value={title} onChange={(e) => setTitle(e.target.value)} className="h-10 text-sm" maxLength={80} />
          <div className="flex gap-2">
            {(['person', 'location', 'object'] as AssetKind[]).map((k) => (
              <button
                key={k}
                type="button"
                onClick={() => setKind(k)}
                className={cn(
                  'flex-1 rounded-lg border px-2 py-2 text-sm transition-colors',
                  kind === k
                    ? 'border-mode/60 bg-mode/15 text-mode'
                    : 'border-border bg-[var(--surface-2)]/60 text-muted-foreground hover:bg-[var(--surface-3)]/60',
                )}
              >
                {assetKindLabel(k)}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <span className="shrink-0 text-[13px] text-muted-foreground">{t('Повтор ассета')}</span>
            <div className="flex gap-1.5">
              {[1, 2, 3].map((n) => (
                <button
                  key={n}
                  type="button"
                  onClick={() => setCopies(n)}
                  title={t('Копии референса (сильнее, но дороже по VRAM)')}
                  className={cn(
                    'h-9 w-12 rounded-lg border text-sm tabular-nums transition-colors',
                    copies === n
                      ? 'border-mode/60 bg-mode/15 text-mode'
                      : 'border-border bg-[var(--surface-2)]/60 text-muted-foreground hover:bg-[var(--surface-3)]/60',
                  )}
                >
                  ×{n}
                </button>
              ))}
            </div>
            <span className="ml-auto shrink-0 text-xs tabular-nums text-muted-foreground/70">
              {(asset.tokens || 0).toLocaleString('ru-RU')} {t('токенов')}
            </span>
          </div>
          {/* (правка 1180) Превью карточки: отдельная картинка с кропом.
              В генерацию она не входит — это только облик ассета в галерее. */}
          <div className="rounded-lg border border-border bg-[var(--surface-2)]/40 p-2.5">
            <div className="mb-2 text-[13px] font-semibold text-muted-foreground">
              {t('Превью в галерее')}
            </div>
            <AssetPreviewPicker value={preview} onChange={setPreview} onCropEditorChange={setCropEditorOpen} />
          </div>
          <textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            className="min-h-[92px] w-full rounded-md border border-border bg-[var(--surface-1)] px-3 py-2.5 text-sm leading-snug text-foreground outline-none focus:ring-1 focus:ring-mode/40"
            placeholder={t('Описание')}
            maxLength={500}
          />
        </div>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose}>{t('Отмена')}</Button>
          <Button
            type="button"
            disabled={!title.trim()}
            onClick={async () => {
              // Превью отправляем, только если человек его реально трогал:
              // сервер проверяет, что файл есть в input/, а исходники ассета
              // имеют свойство переживать чистку входа — зря получить 400 из-за
              // «неизменного» превью, которого уже нет на диске, нельзя.
              const previewTouched =
                preview.preview !== (asset.preview || '')
                || preview.previewSource !== (asset.previewSource || asset.preview || '')
                || JSON.stringify(preview.previewCrop) !== JSON.stringify(asset.previewCrop ?? null)
              await useRefModLibrary.getState().patchAsset(asset.id, {
                title: title.trim(),
                kind,
                description: description.trim(),
                copies,
                ...(previewTouched
                  ? { preview: preview.preview, previewSource: preview.previewSource, previewCrop: preview.previewCrop }
                  : {}),
              })
              const err = useRefModLibrary.getState().error
              if (err) toast.error(t('Не сохранилось'), { description: err })
              else toast.success(t('Ассет обновлён'))
              onClose()
            }}
          >
            {t('Сохранить')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export function AssetsView() {
  const { t } = useTranslation()
  // Подписка на срезы, а не на весь стор: эффект-загрузчик, зависящий от
  // объекта стора, гонял бы fetch по кругу (новое состояние ⇒ новый объект ⇒
  // новый эффект), особенно пока библиотека пуста.
  const assets = useRefModLibrary((s) => s.assets)
  const loading = useRefModLibrary((s) => s.loading)
  const error = useRefModLibrary((s) => s.error)
  const nodesAvailable = useRefModLibrary((s) => s.nodesAvailable)
  const dir = useRefModLibrary((s) => s.dir)
  const jobCount = useRefModLibrary((s) => s.jobs.length)
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState<KindFilter>('all')
  const [sort, setSort] = useState<SortKey>('new')
  const [createOpen, setCreateOpen] = useState(false)
  const [editing, setEditing] = useState<RefModAssetView | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<RefModAssetView | null>(null)
  const [openMenuId, setOpenMenuId] = useState<string | null>(null)

  const load = useCallback(() => { void useRefModLibrary.getState().load() }, [])
  useEffect(() => { load() }, [load])

  // Пока есть незавершённые джобы создания — опрашиваем статус, чтобы карточка
  // «собирается» превратилась в готовый ассет без перезагрузки страницы.
  // Интервал пересоздаётся только при изменении ЧИСЛА джобов, а не прогресса.
  useEffect(() => {
    if (jobCount === 0) return
    const id = setInterval(() => { void useRefModLibrary.getState().pollJobs() }, 2000)
    return () => clearInterval(id)
  }, [jobCount])

  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase()
    const list = assets.filter((a) => {
      if (kind !== 'all' && a.kind !== kind) return false
      if (!needle) return true
      return (
        a.title.toLowerCase().includes(needle) ||
        (a.description || '').toLowerCase().includes(needle) ||
        assetKindLabel(a.kind).toLowerCase().includes(needle)
      )
    })
    const by: Record<SortKey, (a: RefModAssetView, b: RefModAssetView) => number> = {
      new: (a, b) => (b.createdAt || 0) - (a.createdAt || 0),
      old: (a, b) => (a.createdAt || 0) - (b.createdAt || 0),
      name: (a, b) => a.title.localeCompare(b.title, 'ru'),
      tokens: (a, b) => (b.tokens || 0) - (a.tokens || 0),
    }
    // Стройки «создаётся» всегда держим первыми после карточки «+»: их видно,
    // пока процесс идёт, иначе пользователь думает, что создание упало.
    return [...list.filter((a) => a.building), ...list.filter((a) => !a.building).sort(by[sort])]
  }, [assets, query, kind, sort])

  const useInGeneration = async (asset: RefModAssetView) => {
    useRefModSelection.getState().add('generate', asset.id)
    toast.success(t('Ассет добавлен в генерацию'), {
      description: `${asset.title} · ${assetKindLabel(asset.kind)}`,
    })
    window.dispatchEvent(new CustomEvent('h3:goto-generate'))
  }

  return (
    <div className="flex h-full flex-col" style={colorVar(MODE_COLOR.assets)}>
      {/* ── Шапка (правка 1197) ── общий вид: метка в цветовом коде вкладки,
          заголовок 15 px, одна строка пояснения; без размытых цветных пятен
          и без подписи, залитой градиентом */}
      <div className="px-4 pt-4 pb-3 shrink-0 border-b border-border">
        <div className="flex flex-wrap items-center gap-3">
          <div className="ui-mode-mark">
            <BoxesIcon className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1">
            <h1 className="ui-view-title">{t('Ассеты')}</h1>
            <p className="ui-view-sub mt-0.5">
              {t('Закреплённые референсы: персонаж, локация или предмет одним файлом — для генерации и Refine')}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <div className="relative">
              <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/60" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t('Поиск по ассетам')}
                className="h-9 w-[240px] pl-9 text-sm"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground/60 hover:text-foreground"
                >
                  <XIcon className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            <select
              value={sort}
              onChange={(e) => setSort(e.target.value as SortKey)}
              className="h-9 rounded-md border border-border bg-[var(--surface-1)] px-2.5 text-sm text-foreground outline-none"
              title={t('Сортировка')}
            >
              <option value="new">{t('Сначала новые')}</option>
              <option value="old">{t('Сначала старые')}</option>
              <option value="name">{t('По имени')}</option>
              <option value="tokens">{t('По токенам')}</option>
            </select>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-8 gap-1.5 text-xs"
              onClick={load}
              title={t('Обновить список')}
            >
              <RefreshCwIcon className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />
            </Button>
          </div>
        </div>

        {/* фильтры по типу */}
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          {KIND_FILTERS.map((f) => {
            const count = f.key === 'all'
              ? assets.length
              : assets.filter((a) => a.kind === f.key).length
            return (
              <button
                key={f.key}
                type="button"
                onClick={() => setKind(f.key)}
                className={cn(
                  'rounded-full border px-3 py-1.5 text-[13px] transition-colors',
                  kind === f.key
                    ? 'border-mode/50 bg-mode/15 text-mode'
                    : 'border-border bg-[var(--surface-2)]/60 text-muted-foreground hover:bg-[var(--surface-3)]/60',
                )}
              >
                {t(f.label)} <span className="tabular-nums opacity-60">{count}</span>
              </button>
            )
          })}
          <span className="ml-auto text-xs text-muted-foreground/70">
            {dir ? `${t('папка')}: ${dir}` : ''}
          </span>
        </div>

        {!nodesAvailable && !loading && (
          <p className="mt-2 rounded-lg border border-warning/25 bg-warning/5 px-3 py-2 text-[13px] leading-snug text-warning/90">
            {t('Ядро ComfyUI сейчас без нод RefMod: смотреть библиотеку можно, создавать и применять ассеты — нет. Проверьте обновление ядра ComfyUI в настройках программы.')}
          </p>
        )}
      </div>

      {/* ── Сетка ── */}
      <div className="flex-1 overflow-y-auto px-6 pb-6 min-h-0">
        {error && (
          <p className="mb-3 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
            {error}
          </p>
        )}
        <div className="grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-3">
          <CreateCard
            onClick={() => setCreateOpen(true)}
            disabled={!nodesAvailable}
            hint={nodesAvailable ? t('Создать ассет') : t('Ноды RefMod недоступны в этом ядре ComfyUI')}
          />
          <AnimatePresence initial={false}>
            {shown.map((a) => (
              <AssetCard
                key={a.id}
                asset={a}
                menuId={`asset-${a.id}`}
                openMenuId={openMenuId}
                setOpenMenuId={setOpenMenuId}
                onEdit={() => setEditing(a)}
                onUse={() => void useInGeneration(a)}
                onDelete={() => setConfirmDelete(a)}
              />
            ))}
          </AnimatePresence>
        </div>

        {assets.length === 0 && !loading && (
          <div className="mt-6 rounded-xl border border-dashed border-border p-8 text-center">
            <FilmIcon className="mx-auto h-6 w-6 text-muted-foreground/40" />
            <p className="mt-2 text-sm text-muted-foreground">{t('Ассетов пока нет')}</p>
            <p className="mt-1 text-xs text-muted-foreground/70">
              {t('Начните с карточки «+»: соберите персонажа, локацию или предмет из нескольких картинок — и дальше используйте их как референсы в любой генерации.')}
            </p>
          </div>
        )}
        {assets.length === 0 && loading && (
          <div className="mt-3 grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-3">
            {[0, 1, 2].map((i) => (
              <div key={i} className="aspect-video rounded-xl bg-[var(--surface-2)] animate-pulse" />
            ))}
          </div>
        )}
      </div>

      <AssetCreateDialog open={createOpen} onOpenChange={setCreateOpen} />
      <AssetEditDialog asset={editing} onClose={() => setEditing(null)} />

      {/* Удаление — с подтверждением (как в галерее видео) */}
      <Dialog open={Boolean(confirmDelete)} onOpenChange={(v) => { if (!v) setConfirmDelete(null) }}>
        <DialogContent className="w-[520px] max-w-[94vw] sm:max-w-[520px]">
          <DialogHeader>
            <DialogTitle className="text-base">{t('Удалить ассет?')}</DialogTitle>
            <DialogDescription className="text-xs">
              {t('Файл весов удалится из папки RefMod, а исходники, из которых он собран, останутся в галерее входов.')}
            </DialogDescription>
          </DialogHeader>
          {confirmDelete && (
            <div className="flex items-center gap-2.5 rounded-lg border border-border bg-[var(--surface-2)]/60 p-3">
              <ImageIcon className="h-5 w-5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate text-sm">{confirmDelete.title}</span>
              <span className="shrink-0 text-xs text-muted-foreground">{fmtBytes(confirmDelete.size)}</span>
            </div>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setConfirmDelete(null)}>
              {t('Отмена')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={async () => {
                if (!confirmDelete) return
                await useRefModLibrary.getState().removeAsset(confirmDelete.id)
                toast.success(t('Ассет удалён'))
                setConfirmDelete(null)
              }}
            >
              {t('Удалить')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
