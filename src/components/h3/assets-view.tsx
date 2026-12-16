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
 *
 * (правка 1309) Библиотека умеет папки: подкаталоги models/refmods. Ряд под
 * фильтрами показывает крошки текущего каталога; карточка перетаскивается на
 * папку/крошку (MIME `REFMOD_DND_MIME`), папки создаются, переименовываются и
 * удаляются (с содержимым или с выносом содержимого в корень). id ассета —
 * путь, поэтому переезд переписывает id и в выборе вкладок
 * (refmod-selection-store.renameIds), иначе ассет выпадет из генерации.
 *
 * (правка 1342) Папки — не плитки в строке, а КАРТОЧКИ в сетке рядом с
 * ассетами: клик входит в папку, drag&drop переносит, при наведении —
 * переименование/удаление; «+ Новая папка» — карточка в той же сетке.
 * В строке остаются только крошки-навигация.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { motion, AnimatePresence } from 'framer-motion'
import { createPortal } from 'react-dom'
import {
  BoxesIcon, PlusIcon, RefreshCwIcon, SearchIcon, Trash2Icon, PencilIcon,
  MoreVerticalIcon, FilmIcon, ImageIcon, SparklesIcon, XIcon,
  // (правка 1309) папки библиотеки
  FolderIcon, FolderPlusIcon,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import { toast } from '@/lib/toast'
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
// (правка 1204) пикер превью больше не нужен здесь: правка ассета живёт в
// AssetCreateDialog, и превью с кропом настраивается там же
import { useRefModSelection } from '@/lib/refmod-selection-store'

/* (правка 1309) MIME перетаскиваемой карточки ассета: на него реагируют только
   плитки папок этой вкладки — чужие зоны (борд, референсы) его не берут. */
export const REFMOD_DND_MIME = 'application/x-h3-refmod'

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

/**
 * (правка 1342) Карточка папки библиотеки — в сетке, рядом с ассетами:
 * клик — войти, drag&drop карточки ассета — перенести, при наведении —
 * переименование/удаление (раньше папки были плитками в строке над сеткой).
 */
function FolderCard({
  name,
  count,
  hot,
  onOpen,
  onRename,
  onDelete,
  onDragEnter,
  onDragLeave,
  onDrop,
}: {
  name: string
  count: number
  /** цель под drag&drop подсвечена */
  hot: boolean
  onOpen: () => void
  onRename: () => void
  onDelete: () => void
  onDragEnter: (e: React.DragEvent) => void
  onDragLeave: () => void
  onDrop: (e: React.DragEvent) => void
}) {
  const { t } = useTranslation()
  return (
    <motion.div
      role="button"
      tabIndex={0}
      initial={{ opacity: 0, scale: 0.94 }}
      animate={{ opacity: 1, scale: 1 }}
      onClick={onOpen}
      onKeyDown={(e) => { if (e.key === 'Enter') onOpen() }}
      onDragEnter={onDragEnter}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      title={count === 0 ? t('Пустая папка') : `${count} ${count === 1 ? t('ассет') : t('ассетов')}`}
      className={cn(
        'group relative flex aspect-video cursor-pointer flex-col items-center justify-center gap-2 overflow-hidden rounded-xl border transition-colors',
        hot
          ? 'border-2 border-dashed border-mode bg-mode/10'
          : 'border-border bg-[var(--surface-2)] hover:border-mode/40',
      )}
    >
      <span className={cn(
        'flex h-11 w-11 items-center justify-center rounded-full border transition-transform group-hover:scale-110',
        hot ? 'border-mode/50 bg-mode/15 text-mode' : 'border-border bg-[var(--surface-3)] text-muted-foreground',
      )}>
        <FolderIcon className="h-5 w-5" />
      </span>
      <span className="max-w-[85%] truncate text-sm font-semibold text-foreground">{name}</span>
      <span className="px-4 text-center text-xs tabular-nums text-muted-foreground/80">
        {count === 0 ? t('Пустая папка') : `${count} ${count === 1 ? t('ассет') : t('ассетов')}`}
      </span>
      <div className="absolute right-1.5 top-1.5 flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100">
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onRename() }}
          title={t('Переименовать папку')}
          className="rounded-md border border-white/10 bg-black/55 p-1.5 text-white/70 backdrop-blur-sm transition-colors hover:bg-black/75 hover:text-white"
        >
          <PencilIcon className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onDelete() }}
          title={t('Удалить папку')}
          className="rounded-md border border-white/10 bg-black/55 p-1.5 text-white/70 backdrop-blur-sm transition-colors hover:bg-destructive/25 hover:text-destructive"
        >
          <Trash2Icon className="h-3.5 w-3.5" />
        </button>
      </div>
    </motion.div>
  )
}

/** Карточка «+ Новая папка» — создаёт папку в текущем каталоге. */
function NewFolderCard({ onClick }: { onClick: () => void }) {
  const { t } = useTranslation()
  return (
    <button
      type="button"
      onClick={onClick}
      className="group relative flex aspect-video flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-border transition-colors hover:border-mode/50 hover:bg-mode/5"
    >
      <span className="flex h-11 w-11 items-center justify-center rounded-full border border-border bg-[var(--surface-2)] text-muted-foreground transition-transform group-hover:scale-110 group-hover:text-mode">
        <FolderPlusIcon className="h-5 w-5" />
      </span>
      <span className="text-sm font-semibold text-muted-foreground group-hover:text-mode">{t('Новая папка')}</span>
    </button>
  )
}

/** Карточка ассета: превью, тип, токены, меню действий. */
function AssetCard({
  asset, onEdit, onDelete, onUse, menuId, openMenuId, setOpenMenuId, rebuilding = false,
}: {
  asset: RefModAssetView
  onEdit: () => void
  onDelete: () => void
  onUse: () => void
  menuId: string
  openMenuId: string | null
  setOpenMenuId: (v: string | null) => void
  /** (правка 1204) по этому ассету идёт пересборка (джоб в stоре библиотеки) */
  rebuilding?: boolean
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
      draggable
      onDragStart={(e) => {
        // (правка 1309) drag&drop карточки в папку. motion.div уже живёт в
        // framer-координатах, поэтому native drag прямо здесь.
        const dt = (e as unknown as React.DragEvent).dataTransfer
        if (dt) {
          dt.setData(REFMOD_DND_MIME, asset.id)
          dt.setData('text/plain', asset.id)
          dt.effectAllowed = 'move'
        }
      }}
      className="group relative aspect-video cursor-grab active:cursor-grabbing overflow-hidden rounded-xl border border-border bg-[var(--surface-2)]"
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
        {/* (правка 1204) пересборка НЕ прячет карточку: старый файл на диске и
            работает, пока ComfyUI дописывает новый. Но что-то происходит — видно
            вот по этой плашке. */}
        {rebuilding && (
          <span className="flex items-center gap-1 rounded border border-warning/30 bg-black/55 px-1.5 py-0.5 text-xs text-warning backdrop-blur-sm">
            <RefreshCwIcon className="h-3 w-3 animate-spin" />
            {t('Пересобирается…')}
          </span>
        )}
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
            {/* (правка 1204) Правка теперь показывает ВЕСЬ состав ассета и умеет
                пересобрать файл, поэтому старая подпись «имя, тип и повтор» врёт. */}
            {t('Изменить состав и пересобрать')}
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

/**
 * (правка 1204) Быстрой «правки имени/типа/повтора» больше нет: открывать
 * ассет значит показывать его состав целиком, а это тот же диалог, что и при
 * создании (AssetCreateDialog в режиме editAsset) — иначе два редактора на один
 * объект разъезжаются по полям и подписям.
 */

export function AssetsView() {
  const { t } = useTranslation()
  // Подписка на срезы, а не на весь стор: эффект-загрузчик, зависящий от
  // объекта стора, гонял бы fetch по кругу (новое состояние ⇒ новый объект ⇒
  // новый эффект), особенно пока библиотека пуста.
  const assets = useRefModLibrary((s) => s.assets)
  // (правка 1340) каталоги с диска: пустая папка видна сразу после создания
  const folders = useRefModLibrary((s) => s.folders)
  const loading = useRefModLibrary((s) => s.loading)
  const error = useRefModLibrary((s) => s.error)
  const nodesAvailable = useRefModLibrary((s) => s.nodesAvailable)
  const jobCount = useRefModLibrary((s) => s.jobs.length)
  // (правка 1204) Пересборка идёт поверх существующего файла, поэтому `building`
  // у карточки остаётся false (старый ассет рабочий). Прогресс показываем
  // отдельной плашкой по id джоба — иначе человек жмёт «Пересобрать» и не видит
  // ничего, кроме тоста.
  const jobs = useRefModLibrary((s) => s.jobs)
  const rebuildingIds = useMemo(
    () => new Set(
      jobs.filter((j) => j.rebuild && (j.state === 'queued' || j.state === 'running')).map((j) => j.id),
    ),
    [jobs],
  )
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState<KindFilter>('all')
  const [sort, setSort] = useState<SortKey>('new')
  const [createOpen, setCreateOpen] = useState(false)
  const [editing, setEditing] = useState<RefModAssetView | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<RefModAssetView | null>(null)
  const [openMenuId, setOpenMenuId] = useState<string | null>(null)
  /* (правка 1309) каталоги: текущий путь ('' = корень), диалоги имени и
     подтверждение удаления каталога, подсветка цели под drag&drop. */
  const [folderPath, setFolderPath] = useState('')
  const [folderModal, setFolderModal] = useState<{ mode: 'create' | 'rename'; from?: string } | null>(null)
  const [folderNameDraft, setFolderNameDraft] = useState('')
  const [confirmFolder, setConfirmFolder] = useState<string | null>(null)
  const [dropTarget, setDropTarget] = useState<string | null>(null)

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

  /* ── (правка 1309) Папки: вид, перенос drag&drop, переименование, удаление ── */

  /** Ассеты текущего каталога (без вложенных папок) — идут в сетку. */
  const gridAssets = useMemo(
    () => shown.filter((a) => a.folder === folderPath),
    [shown, folderPath],
  )
  /** Плитки подпапок текущего каталога: имя сегмента + счётчик всего, что внутри. */
  const childFolders = useMemo(() => {
    const prefix = folderPath ? `${folderPath}/` : ''
    const map = new Map<string, number>()
    for (const a of assets) {
      if (!a.folder.startsWith(prefix)) continue
      const seg = a.folder.slice(prefix.length).split('/')[0]
      if (seg) map.set(seg, (map.get(seg) ?? 0) + 1)
    }
    // (правка 1340) каталоги с диска — источник правды: ПУСТАЯ папка (только
    // что созданная или без ассетов) обязана быть видна, счётчик 0 — честный.
    for (const f of folders) {
      if (!f.startsWith(prefix)) continue
      const seg = f.slice(prefix.length).split('/')[0]
      if (seg && !map.has(seg)) map.set(seg, 0)
    }
    return [...map.entries()].sort((x, y) => x[0].localeCompare(y[0], 'ru'))
  }, [assets, folders, folderPath])
  const crumbs = useMemo(
    () => (folderPath ? folderPath.split('/').filter(Boolean) : []),
    [folderPath],
  )

  const dragIsAsset = (e: React.DragEvent) =>
    Array.from(e.dataTransfer.types).includes(REFMOD_DND_MIME)
  const moveAssetTo = async (id: string, target: string) => {
    const cur = useRefModLibrary.getState().assets.find((a) => a.id === id)
    if (cur && cur.folder === target) return
    const res = await useRefModLibrary.getState().folderOp('move', { id, folder: target })
    if (!res.ok) {
      toast.error(t('Не удалось перенести ассет'), { description: res.error })
      return
    }
    if (res.id && res.id !== id) {
      useRefModSelection.getState().renameIds({ [id]: res.id })
    }
    toast.success(t('Ассет перенесён'), { description: target ? target : t('корень библиотеки') })
  }

  const submitFolderName = async () => {
    const name = folderNameDraft.trim()
    if (!name || !folderModal) return
    if (folderModal.mode === 'create') {
      const res = await useRefModLibrary.getState().folderOp('create', { name, folder: folderPath })
      if (!res.ok) toast.error(t('Не удалось создать папку'), { description: res.error })
      else toast.success(t('Папка создана'))
    } else {
      const from = folderModal.from ?? ''
      const res = await useRefModLibrary.getState().folderOp('rename', { from, name })
      if (!res.ok) toast.error(t('Не удалось переименовать папку'), { description: res.error })
      else {
        // переезд меняет id всех ассетов внутри — выбор вкладок обязан последовать
        if (res.folder) useRefModSelection.getState().renameIds({ [from]: res.folder })
        if (folderPath === from || folderPath.startsWith(`${from}/`)) {
          setFolderPath(res.folder ? res.folder + folderPath.slice(from.length) : folderPath)
        }
        toast.success(t('Папка переименована'))
      }
    }
    setFolderModal(null)
    setFolderNameDraft('')
  }

  const deleteFolder = async (folder: string, withAssets: boolean) => {
    const res = await useRefModLibrary.getState().folderOp('delete', { folder, withAssets })
    if (!res.ok) {
      toast.error(t('Не удалось удалить папку'), { description: res.error })
      return
    }
    if (!withAssets) {
      // ассеты уехали в корень: id меняются, выбор обязан переписать их следом.
      // Картируем по id из ВЫБОРА, а не по списку библиотеки: вложенные папки
      // переезжают целиком, и их id может не быть в свежем ответе в момент правки.
      const map: Record<string, string> = {}
      const sel = useRefModSelection.getState()
      const selIds = (): string[] => (['generate', 'refine', 'photo'] as const).flatMap(
        (m) => [...(sel.byMode[m] ?? []).map((x) => x.id), ...(sel.inherited[m] ?? [])],
      )
      for (const id of selIds()) {
        if (id.startsWith(`${folder}/`)) map[id] = id.slice(folder.length + 1)
      }
      useRefModSelection.getState().renameIds(map)
    } else {
      // сюда же попадают ассеты из вложенных папок: '' = строка уходит из выбора
      const map: Record<string, string> = {}
      const sel = useRefModSelection.getState()
      const selIds = (): string[] => (['generate', 'refine', 'photo'] as const).flatMap(
        (m) => [...(sel.byMode[m] ?? []).map((x) => x.id), ...(sel.inherited[m] ?? [])],
      )
      for (const id of selIds()) {
        if (id === folder || id.startsWith(`${folder}/`)) map[id] = ''
      }
      useRefModSelection.getState().renameIds(map)
    }
    if (folderPath === folder || folderPath.startsWith(`${folder}/`)) setFolderPath('')
    setConfirmFolder(null)
    toast.success(withAssets ? t('Папка удалена вместе с ассетами') : t('Папка удалена, ассеты перенесены в корень'))
  }

  return (
    // (правка 1207) Корень вкладки обязан тянуться на всю ширину. Обёртка вкладок
    // в page.tsx — flex-РЯД (`h-full flex`), а блок без flex-1 сжимается до
    // собственной широковатой, но НЕ полной ширины: на широком окне сетка
    // ассетов считала колонки по узкому контейнеру, карточки уезжали на вторую
    // строку, а справа оставалась пустая чёрная область.
    <div className="flex h-full flex-1 min-w-0 flex-col" style={colorVar(MODE_COLOR.assets)}>
      {/* ── Шапка (правка 1197) ── общий вид: метка в цветовом коде вкладки,
          заголовок 15 px, одна строка пояснения; без размытых цветных пятен
          и без подписи, залитой градиентом */}
      <div className="px-4 pt-4 pb-3 shrink-0">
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
            <Select value={sort} onValueChange={(v) => setSort(v as SortKey)}>
              <SelectTrigger className="h-9 w-[150px] text-sm" title={t('Сортировка')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="new">{t('Сначала новые')}</SelectItem>
                <SelectItem value="old">{t('Сначала старые')}</SelectItem>
                <SelectItem value="name">{t('По имени')}</SelectItem>
                <SelectItem value="tokens">{t('По токенам')}</SelectItem>
              </SelectContent>
            </Select>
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
          {/* (правка 1207) путь к models/refmods убран из шапки: он уже написан
              в подписи заголовка, а здесь только шумел и ломал ряд фильтров */}
        </div>

        {/* (правка 1309) ряд каталогов: крошки текущего пути + плитки подпапок.
            Плитки и крошки принимают drag&drop карточки: бросил на «Герои» —
            ассет уедет в models/refmods/Герои. */}
        <div
          className="mt-3 flex flex-wrap items-center gap-1.5"
          onDragOver={(e) => { if (dragIsAsset(e)) e.preventDefault() }}
          onDrop={(e) => {
            const id = e.dataTransfer.getData(REFMOD_DND_MIME)
            setDropTarget(null)
            if (id) void moveAssetTo(id, folderPath)
          }}
        >
          <button
            type="button"
            onClick={() => setFolderPath('')}
            onDragEnter={(ev) => { if (dragIsAsset(ev)) setDropTarget('\u0000root') }}
            onDragLeave={() => setDropTarget((v) => (v === '\u0000root' ? null : v))}
            onDrop={(e) => {
              e.stopPropagation()
              const id = e.dataTransfer.getData(REFMOD_DND_MIME)
              setDropTarget(null)
              if (id) void moveAssetTo(id, '')
            }}
            className={cn(
              'shrink-0 rounded-full border px-3 py-1.5 text-[13px] transition-colors',
              folderPath === ''
                ? 'border-mode/50 bg-mode/15 text-mode'
                : 'border-border bg-[var(--surface-2)]/60 text-muted-foreground hover:bg-[var(--surface-3)]/60',
              dropTarget === '\u0000root' && 'border-dashed border-mode text-mode',
            )}
          >
            {t('Все ассеты')}
          </button>
          {crumbs.map((seg, i) => {
            const crumbPath = crumbs.slice(0, i + 1).join('/')
            const last = i === crumbs.length - 1
            return (
              <span key={crumbPath} className="flex min-w-0 items-center gap-1.5">
                <span className="text-muted-foreground/40">/</span>
                <button
                  type="button"
                  onClick={() => setFolderPath(crumbPath)}
                  onDragEnter={(ev) => { if (dragIsAsset(ev)) setDropTarget(`\u0000crumb:${crumbPath}`) }}
                  onDragLeave={() => setDropTarget((v) => (v === `\u0000crumb:${crumbPath}` ? null : v))}
                  onDrop={(ev) => {
                    ev.stopPropagation()
                    const id = ev.dataTransfer.getData(REFMOD_DND_MIME)
                    setDropTarget(null)
                    if (id) void moveAssetTo(id, crumbPath)
                  }}
                  className={cn(
                    'max-w-[180px] truncate rounded-full border px-3 py-1.5 text-[13px] transition-colors',
                    last
                      ? 'border-mode/50 bg-mode/15 text-mode'
                      : 'border-border bg-[var(--surface-2)]/60 text-muted-foreground hover:bg-[var(--surface-3)]/60',
                    dropTarget === `\u0000crumb:${crumbPath}` && 'border-dashed border-mode text-mode',
                  )}
                >
                  {seg}
                </button>
                {last && (
                  <>
                    <button
                      type="button"
                      title={t('Переименовать папку')}
                      onClick={() => {
                        setFolderModal({ mode: 'rename', from: crumbPath })
                        setFolderNameDraft(seg)
                      }}
                      className="rounded-md p-1.5 text-muted-foreground hover:bg-[var(--surface-3)]/60 hover:text-foreground"
                    >
                      <PencilIcon className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      title={t('Удалить папку')}
                      onClick={() => setConfirmFolder(crumbPath)}
                      className="rounded-md p-1.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                    >
                      <Trash2Icon className="h-3.5 w-3.5" />
                    </button>
                  </>
                )}
              </span>
            )
          })}
          {/* (правка 1342) папки переехали в сетку карточками — в строке
              остались только крошки-навигация (клик по крошке = вверх) */}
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
        <div
          className="grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-3"
          onDragOver={(e) => { if (dragIsAsset(e)) e.preventDefault() }}
        >
          <CreateCard
            onClick={() => { setEditing(null); setCreateOpen(true) }}
            disabled={!nodesAvailable}
            hint={nodesAvailable ? t('Создать ассет') : t('Ноды RefMod недоступны в этом ядре ComfyUI')}
          />
          {/* (правка 1342) папки — карточки в сетке, как ассеты: клик входит,
              drag&drop переносит, при наведении — переименование/удаление */}
          {childFolders.map(([name, count]) => {
            const target = folderPath ? `${folderPath}/${name}` : name
            return (
              <FolderCard
                key={target}
                name={name}
                count={count}
                hot={dropTarget === target}
                onOpen={() => setFolderPath(target)}
                onRename={() => {
                  setFolderModal({ mode: 'rename', from: target })
                  setFolderNameDraft(name)
                }}
                onDelete={() => setConfirmFolder(target)}
                onDragEnter={(ev) => { if (dragIsAsset(ev)) setDropTarget(target) }}
                onDragLeave={() => setDropTarget((v) => (v === target ? null : v))}
                onDrop={(ev) => {
                  ev.stopPropagation()
                  const id = ev.dataTransfer.getData(REFMOD_DND_MIME)
                  setDropTarget(null)
                  if (id) void moveAssetTo(id, target)
                }}
              />
            )
          })}
          <NewFolderCard onClick={() => { setFolderModal({ mode: 'create' }); setFolderNameDraft('') }} />
          <AnimatePresence initial={false}>
            {gridAssets.map((a) => (
              <AssetCard
                key={a.id}
                asset={a}
                menuId={`asset-${a.id}`}
                openMenuId={openMenuId}
                setOpenMenuId={setOpenMenuId}
                onEdit={() => setEditing(a)}
                onUse={() => void useInGeneration(a)}
                onDelete={() => setConfirmDelete(a)}
                rebuilding={rebuildingIds.has(a.id)}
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
        {/* (правка 1309) внутри каталога пусто — честная заглушка этого места:
            перетащите сюда карточку или создайте ассет с этим названием */}
        {assets.length > 0 && !loading && gridAssets.length === 0 && childFolders.length === 0 && (
          <div className="mt-6 rounded-xl border border-dashed border-border p-8 text-center">
            <FolderIcon className="mx-auto h-6 w-6 text-muted-foreground/40" />
            <p className="mt-2 text-sm text-muted-foreground">{t('В папке пока нет ассетов')}</p>
            <p className="mt-1 text-xs text-muted-foreground/70">
              {t('Перетащите карточку ассета на плитку папки, чтобы перенести её сюда.')}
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

      {/* (правка 1204) Диалог один: он же создание, он же правка. Для правки
          передаётся `editAsset` — форма открывается на том, что уже собрано, а
          кнопка запуска пересобирает файл по тому же id. */}
      <AssetCreateDialog
        open={createOpen || editing !== null}
        onOpenChange={(v) => {
          if (v) return
          setCreateOpen(false)
          setEditing(null)
        }}
        editAsset={editing}
        folder={folderPath}
      />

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

      {/* (правка 1309) создание/переименование каталога — Enter подтверждает */}
      <Dialog open={folderModal !== null} onOpenChange={(v) => { if (!v) { setFolderModal(null); setFolderNameDraft('') } }}>
        <DialogContent className="w-[440px] max-w-[94vw] sm:max-w-[440px]">
          <DialogHeader>
            <DialogTitle className="text-base">
              {folderModal?.mode === 'rename' ? t('Переименовать папку') : t('Создать папку')}
            </DialogTitle>
            <DialogDescription className="text-xs">
              {folderModal?.mode === 'rename'
                ? t('Ассеты внутри сохранятся и останутся выбранными в генерации — изменится только путь в models/refmods.')
                : t('Папка — это подкаталог models/refmods: карточку можно перетащить в неё в любой момент.')}
            </DialogDescription>
          </DialogHeader>
          <Input
            autoFocus
            value={folderNameDraft}
            maxLength={60}
            placeholder={t('Название папки')}
            onChange={(e) => setFolderNameDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                void submitFolderName()
              }
            }}
          />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => { setFolderModal(null); setFolderNameDraft('') }}>
              {t('Отмена')}
            </Button>
            <Button type="button" disabled={!folderNameDraft.trim()} onClick={() => void submitFolderName()}>
              {folderModal?.mode === 'rename' ? t('Переименовать') : t('Создать')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* (правка 1309) удаление каталога: два исхода — содержимое в корень или всё следом.
          (правка 1343) диалог шире, ряд кнопок переносится: три подписи не умещались
          в 520 px и вылезали за правый край */}
      <Dialog open={confirmFolder !== null} onOpenChange={(v) => { if (!v) setConfirmFolder(null) }}>
        <DialogContent className="w-[640px] max-w-[94vw] sm:max-w-[640px]">
          <DialogHeader>
            <DialogTitle className="text-base">{t('Удалить папку?')}</DialogTitle>
            <DialogDescription className="text-xs">
              {t('Удалите папку с ассетами — файлы уйдут из models/refmods. Или только папку: тогда ассеты переедут в корень библиотеки.')}
            </DialogDescription>
          </DialogHeader>
          {confirmFolder && (
            <div className="flex items-center gap-2.5 rounded-lg border border-border bg-[var(--surface-2)]/60 p-3">
              <FolderIcon className="h-5 w-5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate text-sm">{confirmFolder}</span>
              <span className="shrink-0 text-xs text-muted-foreground">
                {assets.filter((a) => a.folder === confirmFolder || a.folder.startsWith(`${confirmFolder}/`)).length}
              </span>
            </div>
          )}
          {/* (правка 1343) flex-wrap: три кнопки («Отмена», «…в корень»,
              «…с ассетами») не умещались в ряд — последняя вылезала за край */}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setConfirmFolder(null)}>
              {t('Отмена')}
            </Button>
            {confirmFolder && (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  const f = confirmFolder
                  setConfirmFolder(null)
                  void deleteFolder(f, false)
                }}
              >
                {t('Удалить папку, ассеты в корень')}
              </Button>
            )}
            {confirmFolder && (
              <Button
                type="button"
                variant="destructive"
                onClick={() => {
                  const f = confirmFolder
                  setConfirmFolder(null)
                  void deleteFolder(f, true)
                }}
              >
                {t('Удалить с ассетами')}
              </Button>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
