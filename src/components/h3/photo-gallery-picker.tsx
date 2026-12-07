'use client'

/**
 * (правка 1214) Панель «взять картинку из галереи программы».
 *
 * До правки и исходники ассета, и его превью принимали только файлы с диска:
 * картинку, которую программа сгенерировала сама, приходится качать из
 * папки вывода (общая папка или папка проекта) и тащить обратно руками — хотя
 * она уже лежит в той же
 * папке ComfyUI, только на уровень выше.
 *
 * Панель нерядивая (не отдельное окно, а раскрывающийся блок внутри формы):
 * список исходников остаётся видимым рядом, поэтому сразу видно, какие ракурсы
 * уже добавлены и сколько осталось мест. Копию в `input/` делает вызывающий код
 * (`copyPhotoToInput`) — панель только отдаёт выбранный файл.
 */
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { CheckIcon, ImageIcon, Loader2Icon, RefreshCcwIcon, SearchIcon, StarIcon, XIcon } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { usePhotoGallery, type PhotoFile } from '@/lib/photo-store'

/** Ключ фото в списке: тот же, что у галереи картинок. */
export function photoKey(f: PhotoFile): string {
  return `${f.subfolder}/${f.filename}`
}

/** Серверная миниатюра: та же раздача, что у карточек галереи. */
function thumbUrl(f: PhotoFile): string {
  return `/api/comfy/file?filename=${encodeURIComponent(f.filename)}&subfolder=${encodeURIComponent(f.subfolder)}&type=output&_t=${f.mtime}&width=240`
}

export function PhotoGalleryPicker({
  onPick,
  takenKeys = [],
  onClose,
  pickHint,
}: {
  onPick: (f: PhotoFile) => void | Promise<void>
  /** Картинки, которые уже взяты: показываем галочку и не даём взять второй раз. */
  takenKeys?: string[]
  onClose: () => void
  /** Подпись под шапкой — чем панель отличается в конкретном месте. */
  pickHint?: string
}) {
  const { t } = useTranslation()
  const photos = usePhotoGallery((s) => s.photos)
  const loaded = usePhotoGallery((s) => s.loaded)
  const loading = usePhotoGallery((s) => s.loading)
  const error = usePhotoGallery((s) => s.error)
  const load = usePhotoGallery((s) => s.load)
  const [query, setQuery] = useState('')
  const [pending, setPending] = useState<Set<string>>(new Set())

  useEffect(() => {
    if (!loaded) void load()
  }, [loaded, load])

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return photos
    return photos.filter((f) => f.filename.toLowerCase().includes(q))
  }, [photos, query])

  const taken = useMemo(() => new Set(takenKeys), [takenKeys])

  const pick = async (f: PhotoFile) => {
    const key = photoKey(f)
    if (pending.has(key) || taken.has(key) || taken.has(f.filename)) return
    setPending((prev) => new Set(prev).add(key))
    try {
      await onPick(f)
    } finally {
      setPending((prev) => {
        const next = new Set(prev)
        next.delete(key)
        return next
      })
    }
  }

  return (
    <div className="mt-3 rounded-lg border border-border bg-[var(--surface-2)]/60 p-2">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[160px] flex-1">
          <SearchIcon className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('Поиск по имени картинки')}
            className="h-7 pl-7 text-[12px]"
          />
        </div>
        <button
          type="button"
          onClick={() => void load()}
          disabled={loading}
          title={t('Обновить')}
          className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-[var(--surface-3)] hover:text-foreground"
        >
          <RefreshCcwIcon className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />
        </button>
        <button
          type="button"
          onClick={onClose}
          title={t('Закрыть')}
          className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-[var(--surface-3)] hover:text-foreground"
        >
          <XIcon className="h-3.5 w-3.5" />
        </button>
      </div>

      {pickHint && (
        <p className="mt-1.5 text-[11px] leading-snug text-muted-foreground/80">{pickHint}</p>
      )}

      {photos.length === 0 ? (
        <div className="flex flex-col items-center gap-1 py-6 text-center text-[12px] text-muted-foreground">
          <ImageIcon className="h-5 w-5 opacity-40" />
          {error
            ? t('Галерея недоступна: {{p1}}', { p1: error })
            : loaded ? t('В галерее картинок пока нет') : t('Загружаю галерею…')}
        </div>
      ) : (
        <div className="mt-2 grid max-h-[264px] grid-cols-[repeat(auto-fill,minmax(84px,1fr))] gap-2 overflow-y-auto pr-0.5">
          {shown.map((f) => {
            const key = photoKey(f)
            // taken может прийти и полным ключом галереи ('photos/x.png'), и
            // просто именем файла в input/ — так вызывающему коду не нужно
            // знать про подпапку галереи.
            const isTaken = taken.has(key) || taken.has(f.filename)
            const busy = pending.has(key)
            return (
              <button
                key={key}
                type="button"
                onClick={() => void pick(f)}
                disabled={isTaken || busy}
                title={isTaken ? t('Уже взято') : f.filename}
                className={cn(
                  'group relative aspect-square overflow-hidden rounded-lg border border-border bg-black/40 transition-colors',
                  isTaken ? 'opacity-50' : 'hover:border-mode/70 hover:ring-1 hover:ring-mode/40',
                )}
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={thumbUrl(f)} alt={f.filename} loading="lazy" className="h-full w-full object-cover" />
                {f.liked && (
                  <StarIcon className="absolute left-1 top-1 h-3 w-3 fill-[var(--warning)] text-[var(--warning)]" />
                )}
                <span className="absolute inset-x-1 bottom-1 truncate rounded bg-black/60 px-1 py-0.5 text-[10px] text-white/80">
                  {/* имя длинное (Minimax_Studio_00163_00001.png) — показываем хвост со счётчиком */}
                  {f.filename.replace(/^Minimax_Studio_/, '')}
                </span>
                {isTaken && (
                  <span className="absolute right-1 top-1 rounded bg-black/60 p-1 text-mode">
                    <CheckIcon className="h-3 w-3" />
                  </span>
                )}
                {busy && (
                  <span className="absolute inset-0 grid place-items-center bg-black/50">
                    <Loader2Icon className="h-4 w-4 animate-spin text-mode" />
                  </span>
                )}
              </button>
            )
          })}
          {shown.length === 0 && (
            <div className="col-span-full py-4 text-center text-[12px] text-muted-foreground">
              {t('Ничего не найдено по «{{p1}}»', { p1: query })}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
