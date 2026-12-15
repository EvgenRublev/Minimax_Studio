import { useState, type MouseEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'
import { PRESET_NONE, PROMPT_PRESETS, type PresetCategory } from '@/lib/comfy/prompt-presets'
import { usePresetOverrides } from '@/lib/comfy/preset-overrides'
import type { PresetEditTarget } from './preset-editor'
import { usePresetView, type PresetViewMode } from '@/lib/comfy/preset-view-store'
import {
  PRESET_NONE_THUMB,
  categoryDefaultThumb,
  customThumb,
  thumbFor,
  type ThumbSpec,
} from '@/lib/comfy/preset-thumbs'
import { useCustomPresets } from '@/lib/comfy/preset-custom-store'
import { PresetThumb } from './preset-thumb'

/**
 * (правка 1331) Грид мини-карточек пресетов вместо выпадающих списков:
 * у каждой карточки — процедурное превью (пресеты 1331) и подпись. Клик по
 * выбранной карточке снимает выбор («Не применять»); карточка «+ Свой пресет»
 * в каждой категории открывает редактор (правка 1332).
 *
 * Выбор хранит родитель (стор вкладки) — компонент только рисует и шлёт
 * onPick(cat, id). Общий для «Генерации» и «Изображений».
 *
 * (правка 1333) Каждая категория сворачивается отдельно: заголовок группы —
 * переключатель со стрелкой. По умолчанию все группы развёрнуты, превью на
 * виду; свёрнутая группа показывает имя выбранного в ней пресета.
 *
 * (правка 1334) Два вида отображения, переключаются кнопками «Плитка» /
 * «Список» и хранятся в сторе: «Плитка» — грид карточек (1331/1333),
 * «Список» — аккордеон: строка категории раскрывается, внутри — пресеты
 * группы строками с превью (превью слева, подпись рядом).
 */

export interface PresetPickerCategory {
  cat: PresetCategory
  label: string
  title: string
}

/** Имя поля выбора в сторе вкладки: motion → presetMotion, style → presetStyle. */
export function presetFieldFor(cat: PresetCategory): string {
  return 'preset' + cat.charAt(0).toUpperCase() + cat.slice(1)
}

function PresetCard({
  label,
  spec,
  selected,
  disabled,
  edited,
  onClick,
  onContextMenu,
}: {
  label: string
  spec: ThumbSpec
  selected: boolean
  disabled?: boolean
  /** (правка 1338) встроенный пресет с правкой пользователя — метка в тултипе */
  edited?: boolean
  onClick: () => void
  /** (правка 1338) правый клик — контекстное меню (править/удалить/сброс) */
  onContextMenu?: (e: MouseEvent) => void
}) {
  const { t: tt } = useTranslation()
  return (
    <button
      type="button"
      onClick={onClick}
      onContextMenu={onContextMenu}
      disabled={disabled}
      title={edited ? `${label} · ${tt('изменён')}` : label}
      className={cn(
        'flex w-[84px] flex-col items-center gap-1 rounded-lg border p-1.5 transition-all',
        selected
          ? 'border-[var(--mode)] ring-1 ring-[var(--mode)] bg-[var(--surface-3)]'
          : 'border-border bg-[var(--surface-2)] hover:border-mode/40',
      )}
    >
      <PresetThumb spec={spec} className="h-[40px] w-full rounded-md" />
      <span
        className={cn(
          'line-clamp-2 text-center text-[9px] leading-tight',
          selected ? 'text-foreground' : 'text-muted-foreground',
        )}
      >
        {label}
      </span>
    </button>
  )
}

/**
 * (правка 1334) Строка списка: превью слева, подпись рядом. Тот же выбор и
 * те же палитры, что у карточки грида — вид отличается только раскладкой.
 */
function PresetRow({
  label,
  spec,
  selected,
  disabled,
  edited,
  onClick,
  onContextMenu,
}: {
  label: string
  spec: ThumbSpec
  selected: boolean
  disabled?: boolean
  edited?: boolean
  onClick: () => void
  onContextMenu?: (e: MouseEvent) => void
}) {
  const { t: tt } = useTranslation()
  return (
    <button
      type="button"
      onClick={onClick}
      onContextMenu={onContextMenu}
      disabled={disabled}
      title={edited ? `${label} · ${tt('изменён')}` : undefined}
      className={cn(
        'flex w-full items-center gap-2 rounded-md border p-1.5 transition-all text-left',
        selected
          ? 'border-[var(--mode)] ring-1 ring-[var(--mode)] bg-[var(--surface-3)]'
          : 'border-border bg-[var(--surface-2)] hover:border-mode/40',
      )}
    >
      <PresetThumb spec={spec} className="h-[32px] w-[52px] shrink-0 rounded-sm" />
      <span className={cn('text-xs leading-tight', selected ? 'text-foreground' : 'text-muted-foreground')}>
        {label}
      </span>
    </button>
  )
}

export function PresetPicker({
  categories,
  selection,
  onPick,
  onAddCustom,
  onEdit,
  disabled,
}: {
  categories: PresetPickerCategory[]
  selection: Partial<Record<PresetCategory, string>>
  onPick: (cat: PresetCategory, id: string) => void
  onAddCustom?: (cat: PresetCategory) => void
  /** (правка 1338) правый клик → «Редактировать»: свой или встроенный пресет */
  onEdit?: (cat: PresetCategory, target: PresetEditTarget) => void
  disabled?: boolean
}) {
  const { t: tt } = useTranslation()
  const customItems = useCustomPresets((s) => s.items)
  const removeCustom = useCustomPresets((s) => s.remove)
  const overrides = usePresetOverrides((s) => s.byId)
  const resetOverride = usePresetOverrides((s) => s.reset)
  // (правка 1338) контекстное меню: позиция и на что оно открыто
  const [ctx, setCtx] = useState<
    { x: number; y: number; cat: PresetCategory; kind: 'builtin' | 'custom'; id: string } | null
  >(null)
  const openCtx = (e: MouseEvent, cat: PresetCategory, kind: 'builtin' | 'custom', id: string) => {
    e.preventDefault()
    setCtx({ x: e.clientX, y: e.clientY, cat, kind, id })
  }
  // (правка 1334) вид отображения: плитка (грид карточек) или список
  // (аккордеон строк). Выбор хранится в сторе — общий для обеих вкладок.
  const mode = usePresetView((s) => s.mode)
  const setMode = usePresetView((s) => s.setMode)
  // (правка 1333/1334) состояние сворачивания групп: плитка по умолчанию
  // развёрнута (превью на виду), список — свёрнут (раскрываешь по строке).
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(categories.map((c) => [c.cat, mode === 'list'] as const)),
  )
  const toggle = (cat: PresetCategory) =>
    setCollapsed((s) => ({ ...s, [cat]: !s[cat] }))
  const switchMode = (m: PresetViewMode) => {
    setMode(m)
    setCollapsed(Object.fromEntries(categories.map((c) => [c.cat, m === 'list'] as const)))
  }

  /** Имя выбранного пресета категории для свёрнутой строки: встроенное —
   * через tt, своё — как есть, ничего — null. */
  const selectedName = (cat: PresetCategory, id: string): string | null => {
    if (!id || id === PRESET_NONE) return null
    const builtin = PROMPT_PRESETS[cat].find((p) => p.id === id)
    if (builtin) return overrides[id]?.label ?? tt(builtin.label)
    return customItems.find((it) => it.id === id)?.label ?? null
  }

  return (
    <div className="space-y-3">
      {/* (правка 1334) Переключатель вида: плитка / список. */}
      <div className="flex items-center justify-end gap-1">
        {([
          { m: 'grid' as PresetViewMode, label: tt('Плитка') },
          { m: 'list' as PresetViewMode, label: tt('Список') },
        ]).map(({ m, label }) => (
          <button
            key={m}
            type="button"
            onClick={() => switchMode(m)}
            className={cn(
              'px-2 py-0.5 rounded-md border text-[10px] transition-all',
              mode === m
                ? 'border-[var(--mode)] bg-[var(--surface-3)] text-foreground'
                : 'border-border bg-[var(--surface-2)] text-muted-foreground hover:border-mode/30',
            )}
          >
            {label}
          </button>
        ))}
      </div>
      {categories.map(({ cat, label, title }) => {
        const current = selection[cat] || PRESET_NONE
        const customs = customItems.filter((it) => it.category === cat)
        const isCollapsed = collapsed[cat] ?? false
        const selName = selectedName(cat, current)
        return (
          <div key={cat} className="space-y-1">
            {/* (правка 1333) Заголовок группы — переключатель сворачивания. */}
            <button
              type="button"
              onClick={() => toggle(cat)}
              title={title}
              className="w-full flex items-center justify-between px-2 py-1 rounded-md hover:bg-[var(--surface-2)] transition-all text-left"
            >
              <span className="text-xs font-medium text-muted-foreground">
                {label}
                {isCollapsed && selName ? ` · ${selName}` : !isCollapsed && customs.length > 0 ? ` · ${customs.length}` : ''}
              </span>
              <span className={cn('text-[10px] text-muted-foreground transition-transform', !isCollapsed && 'rotate-180')}>▼</span>
            </button>
            {!isCollapsed && mode === 'grid' && (
            <div className="flex flex-wrap gap-2">
              <PresetCard
                label={tt('Не применять')}
                spec={PRESET_NONE_THUMB}
                selected={current === PRESET_NONE}
                disabled={disabled}
                onClick={() => onPick(cat, PRESET_NONE)}
              />
              {PROMPT_PRESETS[cat].map((p) => (
                <PresetCard
                  key={p.id}
                  label={overrides[p.id]?.label ?? tt(p.label)}
                  edited={!!overrides[p.id]}
                  spec={thumbFor(cat, p.id) ?? categoryDefaultThumb(cat)}
                  selected={current === p.id}
                  disabled={disabled}
                  onClick={() => onPick(cat, current === p.id ? PRESET_NONE : p.id)}
                  onContextMenu={(e) => openCtx(e, cat, 'builtin', p.id)}
                />
              ))}
              {customs.map((it) => (
                <PresetCard
                  key={it.id}
                  label={it.label}
                  spec={customThumb(it.label)}
                  selected={current === it.id}
                  disabled={disabled}
                  onClick={() => onPick(cat, current === it.id ? PRESET_NONE : it.id)}
                  onContextMenu={(e) => openCtx(e, cat, 'custom', it.id)}
                />
              ))}
              {onAddCustom && (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => onAddCustom(cat)}
                  title={tt('Свой пресет')}
                  className="flex w-[84px] flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-border p-1.5 text-muted-foreground transition-all hover:border-mode/40"
                >
                  <span className="flex h-[40px] w-full items-center justify-center rounded-md bg-[var(--surface-2)] text-lg">
                    +
                  </span>
                  <span className="text-[9px] leading-tight text-center">{tt('Свой пресет')}</span>
                </button>
              )}
            </div>
            )}
            {/* (правка 1334) Список: строка категории раскрывается, внутри —
                пресеты группы строками с превью (превью слева, подпись). */}
            {!isCollapsed && mode === 'list' && (
            <div className="space-y-1">
              <PresetRow
                label={tt('Не применять')}
                spec={PRESET_NONE_THUMB}
                selected={current === PRESET_NONE}
                disabled={disabled}
                onClick={() => onPick(cat, PRESET_NONE)}
              />
              {PROMPT_PRESETS[cat].map((p) => (
                <PresetRow
                  key={p.id}
                  label={overrides[p.id]?.label ?? tt(p.label)}
                  edited={!!overrides[p.id]}
                  spec={thumbFor(cat, p.id) ?? categoryDefaultThumb(cat)}
                  selected={current === p.id}
                  disabled={disabled}
                  onClick={() => onPick(cat, current === p.id ? PRESET_NONE : p.id)}
                  onContextMenu={(e) => openCtx(e, cat, 'builtin', p.id)}
                />
              ))}
              {customs.map((it) => (
                <PresetRow
                  key={it.id}
                  label={it.label}
                  spec={customThumb(it.label)}
                  selected={current === it.id}
                  disabled={disabled}
                  onClick={() => onPick(cat, current === it.id ? PRESET_NONE : it.id)}
                  onContextMenu={(e) => openCtx(e, cat, 'custom', it.id)}
                />
              ))}
              {onAddCustom && (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => onAddCustom(cat)}
                  className="flex w-full items-center gap-2 rounded-md border border-dashed border-border p-1.5 text-left text-muted-foreground transition-all hover:border-mode/40"
                >
                  <span className="flex h-[32px] w-[52px] shrink-0 items-center justify-center rounded-sm bg-[var(--surface-2)] text-lg">+</span>
                  <span className="text-xs leading-tight">{tt('Свой пресет')}</span>
                </button>
              )}
            </div>
            )}
          </div>
        )
      })}
      {/* (правка 1338) контекстное меню карточки пресета: правка / удаление /
          сброс встроенного к оригиналу. Задним фоном гасится по клику и по
          правому клику в стороне. */}
      {ctx && (
        <>
          <div
            className="fixed inset-0 z-40"
            onClick={() => setCtx(null)}
            onContextMenu={(e) => {
              e.preventDefault()
              setCtx(null)
            }}
          />
          <div
            className="fixed z-50 w-52 rounded-md border border-border bg-[var(--surface-3)] p-1 shadow-lg"
            style={{
              left: Math.min(ctx.x, window.innerWidth - 220),
              top: Math.min(ctx.y, window.innerHeight - 160),
            }}
          >
            <button
              type="button"
              className="w-full rounded px-2 py-1.5 text-left text-xs text-foreground hover:bg-[var(--surface-2)]"
              onClick={() => {
                const t = ctx
                setCtx(null)
                onEdit?.(t.cat, { kind: t.kind, id: t.id })
              }}
            >
              {tt('Редактировать')}
            </button>
            {ctx.kind === 'custom' && (
              <button
                type="button"
                className="w-full rounded px-2 py-1.5 text-left text-xs text-destructive hover:bg-[var(--surface-2)]"
                onClick={() => {
                  const t = ctx
                  setCtx(null)
                  removeCustom(t.id)
                  // удалённый из-под выбора: снимает выбор, чтобы вкладка не
                  // осталась с невидимым id
                  if (selection[t.cat] === t.id) onPick(t.cat, PRESET_NONE)
                }}
              >
                {tt('Удалить')}
              </button>
            )}
            {ctx.kind === 'builtin' && overrides[ctx.id] && (
              <button
                type="button"
                className="w-full rounded px-2 py-1.5 text-left text-xs text-muted-foreground hover:bg-[var(--surface-2)]"
                onClick={() => {
                  const t = ctx
                  setCtx(null)
                  resetOverride(t.id)
                }}
              >
                {tt('Сбросить к оригиналу')}
              </button>
            )}
          </div>
        </>
      )}
    </div>
  )
}