'use client'

/**
 * (правка 1175) Полоса «Ассеты (RefMod)» в параметрах режима.
 *
 * Стоит рядом с обычными референсами и делает то, ради чего всё затевалось:
 * ассет подмешивается в РОДНУЮ референс-цепочку H3, поэтому держит персонажа,
 * локацию или предмет сильнее, чем картинка-референс, и стоит при этом в разы
 * меньше токенов. Выбор живёт в `refmod-selection-store` по режимам: у
 * «Генерации» и «Refine» свои наборы и свои силы.
 *
 * Если нод пака нет в текущем ядре (откатное 0.33), полоса честно говорит об
 * этом и не даёт выбирать: сервер такие ассеты всё равно снял бы с графа.
 */
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { motion, AnimatePresence } from 'framer-motion'
import { BoxesIcon, PlusIcon, XIcon, Trash2Icon, SearchIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
// (правка 1197) цвет полосы = единая цветовая кодировка вкладок
import { MODE_COLOR } from '@/lib/mode-colors'
import { colorVar } from '@/components/h3/kit/mode'
import {
  assetKindLabel,
  assetPreviewUrl,
  useRefModLibrary,
  type RefModAssetView,
} from '@/lib/refmods-store'
import {
  useRefModSelection,
  useRefModSelectionFor,
  type RefModMode,
} from '@/lib/refmod-selection-store'
import { REFMOD_MAX_PER_RUN } from '@/lib/comfy/refmod-graph'

/** Одна карточка выбранного ассета: сила + число копий. */
function SelectedAssetRow({
  asset,
  mode,
}: {
  asset: RefModAssetView | undefined
  mode: RefModMode
  id: string
}) {
  const { t } = useTranslation()
  const id = asset?.id ?? ''
  const sel = useRefModSelection()
  const cur = (sel.byMode[mode] ?? []).find((m) => m.id === id)
  if (!asset || !cur) return null
  // (правка 1178) Строку подставили метаданные исходника, а не пользователь.
  const isInherited = (sel.inherited[mode] ?? []).includes(id)
  // (правка 1200) превью было 40 px: на нём нельзя было разобрать, какой это
  // персонаж/локация, — а именно по картинке ассет и выбирают. Учтён и
  // масштаб интерфейса: приложение рисует UI с zoom 0.8 (src/lib/ui-scale.ts),
  // так что 40 CSS-px на экране = 32 px. Теперь 88 CSS-px (≈70 на экране) и
  // серверный ресайз 320, чтобы на hidpi картинка не мылилась.
  const thumb = assetPreviewUrl(asset, 320)

  return (
    /* (правка 1176) Два ряда: шапка (превью, имя, плашки, корзина) и ползунок
       силы с процентами. В одну строку это не влезало — наползало друг на
       друга (на скриншоте видна каша из «1» и «токенов»). Цену в токенах и
       число повторов здесь не показываем: они относятся к самому ассету и
       живут в его карточке. */
    <div className="rounded-lg border border-border bg-[var(--surface-2)]/70 px-2.5 py-2">
      <div className="flex items-center gap-2.5">
        <div className="h-[88px] w-[88px] shrink-0 overflow-hidden rounded-md border border-border bg-black/40">
          {thumb ? (
            <img src={thumb} alt={asset.title} className="h-full w-full object-cover" loading="lazy" />
          ) : (
            <div className="flex h-full w-full items-center justify-center text-base text-muted-foreground">
              {asset.title.slice(0, 2)}
            </div>
          )}
        </div>
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{asset.title}</span>
          {/* (правка 1178) Пометка, что строку подставили НЕ пользователь, а
              метаданные исходника (рефайн берёт ассеты с оригинала). */}
          {isInherited && (
            <span className="shrink-0 rounded border border-mode/30 bg-mode/10 px-1.5 py-0.5 text-[11px] text-mode">
              {t('из оригинала')}
            </span>
          )}
          <span className="shrink-0 rounded border border-mode/30 bg-mode/10 px-1.5 py-0.5 text-[11px] text-mode">
            {assetKindLabel(asset.kind)}
          </span>
        </div>
        <button
          type="button"
          onClick={() => sel.remove(mode, id)}
          title={t('Убрать ассет')}
          className="shrink-0 rounded p-1 text-muted-foreground/60 transition-colors hover:text-destructive"
        >
          <Trash2Icon className="h-4 w-4" />
        </button>
      </div>

      <div className="mt-1.5 flex items-center gap-2">
        <input
          type="range"
          min={0}
          max={100}
          value={Math.round(cur.strength * 100)}
          onChange={(e) => sel.setStrength(mode, id, Number(e.target.value) / 100)}
          title={t('Сила ассета')}
          className="h-1.5 min-w-0 flex-1 accent-[var(--primary)]"
        />
        <span className="w-11 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
          {Math.round(cur.strength * 100)}%
        </span>
      </div>
    </div>
  )
}

/** Диалог выбора: библиотека целиком, поиск, фильтр по типу, чекбоксы. */
function LibraryPickerDialog({
  open,
  onOpenChange,
  mode,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  mode: RefModMode
}) {
  const { t } = useTranslation()
  const assets = useRefModLibrary((st) => st.assets)
  const [q, setQ] = useState('')
  const selected = useRefModSelectionFor(mode)
  const sel = useRefModSelection()

  useEffect(() => {
    // Один запрос на открытие окна: флаг loaded живёт в сторе, поэтому
    // пустая библиотека не превращает эффект в бесконечный цикл запросов.
    if (!open) return
    const lib = useRefModLibrary.getState()
    if (!lib.loaded) void lib.load()
  }, [open])

  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return assets.filter((a) => {
      if (a.building) return false
      if (!needle) return true
      return (
        a.title.toLowerCase().includes(needle) ||
        (a.description || '').toLowerCase().includes(needle) ||
        assetKindLabel(a.kind).toLowerCase().includes(needle)
      )
    })
  }, [assets, q])

  const full = selected.length >= REFMOD_MAX_PER_RUN

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* (правка 1176) Ширина задаётся через sm:-вариант: базовый
          DialogContent ограничен sm:max-w-lg, и max-w-2xl его не перебивает. */}
      <DialogContent className="w-[760px] max-w-[94vw] sm:max-w-[760px] max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <BoxesIcon className="h-5 w-5 text-mode" />
            {t('Ассеты программы')}
          </DialogTitle>
        </DialogHeader>

        <div className="relative">
          <SearchIcon className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground/60" />
          <Input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={t('Поиск по названию или описанию')}
            className="h-10 pl-10 text-sm"
            autoFocus
          />
        </div>

        {shown.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
            {assets.length === 0 ? t('Ассетов пока нет — создайте их на вкладке «Ассеты»') : t('Ничего не найдено')}
          </div>
        ) : (
          <div className="max-h-[54vh] space-y-2 overflow-y-auto pr-1">
            {shown.map((a) => {
              const on = selected.some((m) => m.id === a.id)
              // (правка 1200) в списке выбора превью тоже увеличено — выбирать
              // приходится именно по картинке, а 48 CSS-px с учётом zoom 0.8
              // давали 38 px на экране
              const thumb = assetPreviewUrl(a, 320)
              return (
                <button
                  key={a.id}
                  type="button"
                  disabled={!on && full}
                  onClick={() => (on ? sel.remove(mode, a.id) : sel.add(mode, a.id))}
                  className={cn(
                    'flex w-full items-center gap-3 rounded-lg border p-2.5 text-left transition-colors',
                    on
                      ? 'border-mode/50 bg-mode/10'
                      : 'border-border bg-[var(--surface-2)]/60 hover:bg-[var(--surface-3)]/60',
                    !on && full && 'opacity-40',
                  )}
                >
                  <div className="h-[72px] w-[72px] shrink-0 overflow-hidden rounded-md border border-border bg-black/40">
                    {thumb ? (
                      <img src={thumb} alt={a.title} className="h-full w-full object-cover" loading="lazy" />
                    ) : (
                      <div className="flex h-full w-full items-center justify-center text-base text-muted-foreground">
                        {a.title.slice(0, 2)}
                      </div>
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-foreground">{a.title}</div>
                    <div className="truncate text-xs text-muted-foreground/80">
                      {assetKindLabel(a.kind)}
                      {a.description ? ` · ${a.description}` : ''}
                    </div>
                  </div>
                  {on && <XIcon className="h-4 w-4 shrink-0 text-mode" />}
                </button>
              )
            })}
          </div>
        )}

      </DialogContent>
    </Dialog>
  )
}

export function RefModStrip({ mode }: { mode: RefModMode }) {
  const { t } = useTranslation()
  const assets = useRefModLibrary((st) => st.assets)
  const nodesAvailable = useRefModLibrary((st) => st.nodesAvailable)
  // (правка 1176) общий для всех режимов флаг подсказки в промпте
  const hintOn = useRefModSelection((st) => st.hint)
  const selected = useRefModSelectionFor(mode)
  const [pickOpen, setPickOpen] = useState(false)

  useEffect(() => {
    void useRefModLibrary.getState().load(true)
    // один запрос на монтировании полосы — список общий для всех режимов
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // (правка 1176) суммарные токены здесь больше не считаем: цена относится к
  // ассету и показывается в его карточке, а не в списке референсов.
  const missing = selected.filter((m) => !assets.some((a) => a.id === m.id))

  return (
    <div className="space-y-2" style={colorVar(MODE_COLOR.assets)}>
      <div className="flex items-center gap-2">
        {/* (правка 1197) Без ALL-CAPS-«надзаголовка»: трекнутые заглавные буквы
            над каждой секцией — один из главных признаков шаблонной вёрстки.
            Подпись обычным регистром, цвет — кодировка вкладки «Ассеты». */}
        <span className="flex items-center gap-1.5 text-[13px] font-semibold text-mode">
          <BoxesIcon className="h-4 w-4" />
          {t('Ассеты')}
        </span>
        <span className="text-xs text-muted-foreground/70">
          {selected.length > 0
            ? t('выбрано') + ': ' + selected.length
            : t('референсы из библиотеки')}
        </span>
        <div className="ml-auto flex items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-8 gap-1.5 border-mode/30 bg-mode/5 text-[13px] text-foreground hover:bg-mode/10"
            onClick={() => setPickOpen(true)}
            disabled={!nodesAvailable}
            title={nodesAvailable ? t('Выбрать ассеты') : t('Ноды RefMod недоступны в этом ядре ComfyUI')}
          >
            <PlusIcon className="h-4 w-4" />
            {t('Добавить ассет')}
          </Button>
        </div>
      </div>

      {!nodesAvailable && (
        <p className="rounded-md border border-warning/25 bg-mode/5 p-2.5 text-xs leading-snug text-mode">
          {t('Ядро ComfyUI без нод RefMod: ассеты в этот прогон не добавляются. Поможет обновление ядра ComfyUI в настройках программы.')}
        </p>
      )}

      {/* (правка 1176) Текстовая подсказка: тегов у RefMod нет, единственный
          текстовый канал — описания ассетов. Пояснение здесь не пишем: UI и так
          занят, а смысл понятен из названия. */}
      {selected.length > 0 && (
        <label className="flex items-center gap-2 text-[13px] text-muted-foreground cursor-pointer">
          <input
            type="checkbox"
            checked={hintOn}
            onChange={(e) => useRefModSelection.getState().setHint(e.target.checked)}
            className="h-4 w-4 accent-[var(--warning)]"
          />
          <span className="min-w-0">{t('Дописать описания ассетов в промпт')}</span>
        </label>
      )}

      <AnimatePresence initial={false}>
        {selected.map((m) => {
          const asset = assets.find((a) => a.id === m.id)
          return (
            <motion.div
              key={m.id}
              initial={{ opacity: 0, y: -4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={{ duration: 0.18 }}
            >
              {asset
                ? <SelectedAssetRow asset={asset} mode={mode} id={m.id} />
                : (
                  <div className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-2.5 py-2 text-[13px] text-destructive">
                    <span className="min-w-0 flex-1 truncate">
                      {t('Ассет пропал из библиотеки')}: {m.id}
                    </span>
                    <button
                      type="button"
                      onClick={() => useRefModSelection.getState().remove(mode, m.id)}
                      className="shrink-0 text-destructive/70 hover:text-destructive"
                    >
                      <XIcon className="h-4 w-4" />
                    </button>
                  </div>
                )}
            </motion.div>
          )
        })}
      </AnimatePresence>

      {missing.length > 0 && (
        <p className="text-[10px] text-muted-foreground/70">{t('Часть выбранных ассетов больше не существует — они будут пропущены.')}</p>
      )}

      <LibraryPickerDialog open={pickOpen} onOpenChange={setPickOpen} mode={mode} />
    </div>
  )
}
