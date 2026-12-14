import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'
import { PRESET_NONE, PROMPT_PRESETS, type PresetCategory } from '@/lib/comfy/prompt-presets'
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
  onClick,
}: {
  label: string
  spec: ThumbSpec
  selected: boolean
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={label}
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
  onClick,
}: {
  label: string
  spec: ThumbSpec
  selected: boolean
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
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
  disabled,
}: {
  categories: PresetPickerCategory[]
  selection: Partial<Record<PresetCategory, string>>
  onPick: (cat: PresetCategory, id: string) => void
  onAddCustom?: (cat: PresetCategory) => void
  disabled?: boolean
}) {
  const { t: tt } = useTranslation()
  const customItems = useCustomPresets((s) => s.items)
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
    if (builtin) return tt(builtin.label)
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
                  label={tt(p.label)}
                  spec={thumbFor(cat, p.id) ?? categoryDefaultThumb(cat)}
                  selected={current === p.id}
                  disabled={disabled}
                  onClick={() => onPick(cat, current === p.id ? PRESET_NONE : p.id)}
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
                  label={tt(p.label)}
                  spec={thumbFor(cat, p.id) ?? categoryDefaultThumb(cat)}
                  selected={current === p.id}
                  disabled={disabled}
                  onClick={() => onPick(cat, current === p.id ? PRESET_NONE : p.id)}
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
    </div>
  )
}