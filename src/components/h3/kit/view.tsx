'use client'

/* (правка 1197) Примитивы каркаса вкладок — см. комментарий в ./mode.ts.
 * Один модуль: шапка вкладки, группа параметров, панель-контейнер, поле с
 * подписью, сегментированный выбор, пилюля, главная кнопка, индикатор.
 * Все они одеты в классы `.ui-*` из src/app/globals.css, где цвет, радиус и
 * высота берутся из токенов темы; цвет вкладки приходит через `--mode`.
 */

import * as React from 'react'
import { RotateCcwIcon } from 'lucide-react'
import { cn } from '@/lib/utils'
import type { ModeColorKey } from '@/lib/mode-colors'
import { modeStyle } from './mode'

/* ─────────────────────────── Шапка вкладки ─────────────────────────── */

/**
 * Шапка вкладки: метка режима (иконка в цвете вкладки, без градиента и без
 * цветной тени), заголовок, одна строка пояснения, справа — действия.
 * `compact` — для шапки узкой колонки параметров (Refine, Generate, …).
 */
export function ViewHeader({
  mode,
  icon: Icon,
  title,
  sub,
  actions,
  compact,
  flat,
  className,
}: {
  mode?: ModeColorKey | string
  icon?: React.ComponentType<{ className?: string }>
  title: React.ReactNode
  sub?: React.ReactNode
  actions?: React.ReactNode
  compact?: boolean
  /** Без нижней разделительной линии под шапкой. */
  flat?: boolean
  className?: string
}) {
  return (
    <div
      className={cn('ui-view-head', flat && 'ui-view-head--flat', compact && 'py-2.5 px-3 border-b-0', className)}
      style={modeStyle(mode)}
    >
      {Icon && (
        <span className="ui-mode-mark" aria-hidden="true">
          <Icon className="h-4 w-4" />
        </span>
      )}
      <div className="min-w-0 flex-1">
        <h1 className={cn('ui-view-title truncate', compact && 'text-sm')}>{title}</h1>
        {sub && <p className="ui-view-sub mt-0.5 truncate">{sub}</p>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
    </div>
  )
}

/* ───────────────────────── сброс панели настроек ───────────────────────── */

/**
 * (правка 1436) Маленькая кнопка «вернуть заводские настройки этой панели».
 * Только иконка, чтобы не раздувать шапку; смысл — в title/aria-label.
 * Что именно сбрасывается, решает вызывающая вкладка (контент — промпт,
 * референсы, выбранный файл — не трогаем).
 */
export function ResetPanelButton({
  onClick,
  label,
  disabled,
  className,
}: {
  onClick: () => void
  label: string
  disabled?: boolean
  className?: string
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={label}
      aria-label={label}
      className={cn(
        'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-border bg-[var(--surface-2)] text-muted-foreground transition-colors hover:border-mode/40 hover:text-mode focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-mode/50 disabled:cursor-not-allowed disabled:opacity-40',
        className,
      )}
    >
      <RotateCcwIcon className="h-3.5 w-3.5" aria-hidden="true" />
    </button>
  )
}

/* ─────────────────────── Группа параметров внутри вкладки ─────────────────────── */

/**
 * Группа параметров одной вкладки. Рамки нет: группы разделяет hairline
 * (его даёт родитель-контейнер `.ui-stack`), а рамка у каждой группы
 * превращала колонку в «стопу карточек».
 */
export function Group({
  label,
  labelTitle,
  hint,
  actions,
  children,
  className,
}: {
  label?: React.ReactNode
  labelTitle?: string
  hint?: React.ReactNode
  actions?: React.ReactNode
  children: React.ReactNode
  className?: string
}) {
  return (
    <section className={cn('space-y-2.5', className)}>
      {(label || actions) && (
        <header className="flex items-center gap-2">
          {label && (
            <span className="ui-label min-w-0 flex-1" title={labelTitle}>
              {label}
            </span>
          )}
          {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
        </header>
      )}
      <div className="space-y-2.5">{children}</div>
      {hint && <p className="ui-hint">{hint}</p>}
    </section>
  )
}

/** Панель-контейнер: один уровень поверхности + hairline-рамка, без теней. */
export function Panel({
  title,
  hint,
  actions,
  children,
  className,
  bodyClassName,
}: {
  title?: React.ReactNode
  hint?: React.ReactNode
  actions?: React.ReactNode
  children: React.ReactNode
  className?: string
  bodyClassName?: string
}) {
  return (
    <div className={cn('ui-panel', className)}>
      {(title || actions) && (
        <div className="ui-panel__head">
          {title && <span className="ui-panel__title min-w-0 flex-1">{title}</span>}
          {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
        </div>
      )}
      <div className={cn('ui-panel__body', bodyClassName)}>{children}</div>
      {hint && <div className="ui-panel__foot"><p className="ui-hint">{hint}</p></div>}
    </div>
  )
}

/* ───────────────────────────── Поле ───────────────────────────── */

/** Подпись + контрол (подпись сверху) или подпись слева и контрол справа. */
export function Field({
  label,
  labelTitle,
  value,
  hint,
  children,
  inline,
  className,
}: {
  label: React.ReactNode
  labelTitle?: string
  value?: React.ReactNode
  hint?: React.ReactNode
  children: React.ReactNode
  inline?: boolean
  className?: string
}) {
  if (inline) {
    return (
      <div className={cn('flex items-center gap-3', className)}>
        <span className="ui-label min-w-0 flex-1" title={labelTitle}>
          {label}
        </span>
        <div className="shrink-0">{children}</div>
      </div>
    )
  }
  return (
    <div className={cn('space-y-1.5', className)}>
      <div className="flex items-baseline gap-2">
        <span className="ui-label min-w-0 flex-1" title={labelTitle}>
          {label}
        </span>
        {value && <span className="ui-num shrink-0 text-xs text-foreground/80">{value}</span>}
      </div>
      {children}
      {hint && <p className="ui-hint">{hint}</p>}
    </div>
  )
}

/* ─────────────────────── Сегментированный выбор ─────────────────────── */

/**
 * Переключатель режима/качества. Активный вариант подсвечен цветом вкладки
 * (`--mode`), а не отдельным «фирменным» бирюзовым — так подсветка не спорит
 * с цветовой кодировкой самой вкладки.
 */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  mode,
  cols,
  label,
  className,
}: {
  value: T
  options: Array<{ value: T; label: React.ReactNode; title?: string; disabled?: boolean }>
  onChange: (next: T) => void
  mode?: ModeColorKey | string
  cols?: number
  /** подпись группы для скринридера (визуально её рисует соседний `Field`) */
  label?: string
  className?: string
}) {
  return (
    <div
      className={cn('ui-seg', className)}
      style={{ ...modeStyle(mode), gridTemplateColumns: `repeat(${cols ?? options.length}, minmax(0, 1fr))` }}
      role="radiogroup"
      aria-label={label}
    >
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          title={o.title}
          disabled={o.disabled}
          role="radio"
          aria-checked={value === o.value}
          onClick={() => onChange(o.value)}
          className="ui-seg__item truncate disabled:opacity-45"
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

/* ─────────────────────────── Пилюля / кнопка ─────────────────────────── */

/** Пилюля-метка: тип работы, «улучшено», «избрано». Цвет = переданный смысл. */
export function Pill({
  color,
  icon: Icon,
  children,
  title,
  className,
  onClick,
}: {
  color?: string
  icon?: React.ComponentType<{ className?: string }>
  children: React.ReactNode
  title?: string
  className?: string
  onClick?: React.MouseEventHandler<HTMLSpanElement>
}) {
  return (
    <span
      className={cn('ui-pill', className)}
      style={color ? modeStyle(color) : undefined}
      title={title}
      onClick={onClick}
    >
      {Icon && <Icon className="h-3 w-3" />}
      {children}
    </span>
  )
}

/** Спокойная кнопка (второстепенное действие). */
export const QuietButton = React.forwardRef<HTMLButtonElement, React.ComponentProps<'button'>>(
  function QuietButton({ className, ...props }, ref) {
    return <button ref={ref} type="button" className={cn('ui-btn', className)} {...props} />
  },
)

/** Главная кнопка вкладки («Запустить…»). Акцент темы, без градиентов и свечения. */
export const GoButton = React.forwardRef<HTMLButtonElement, React.ComponentProps<'button'>>(
  function GoButton({ className, ...props }, ref) {
    return <button ref={ref} type="button" className={cn('ui-btn ui-btn--primary ui-btn--go', className)} {...props} />
  },
)

/**
 * Групповой индикатор ресурса: полоса нейтральная, цвет — только у состояния.
 * (правка 1197) доступность: role="progressbar" с текущим значением, иначе
 * скринридер читает пустой <div>.
 */
export function Meter({
  pct,
  state = 'idle',
  title,
  label,
  className,
}: {
  pct: number
  state?: 'idle' | 'busy' | 'warn'
  title?: string
  label?: string
  className?: string
}) {
  const value = Math.max(0, Math.min(100, Math.round(pct)))
  return (
    <div
      className={cn('ui-meter', state === 'warn' && 'ui-meter--warn', state === 'busy' && 'ui-meter--busy', className)}
      title={title}
      role="progressbar"
      aria-valuenow={value}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-label={label || title}
    >
      <div className="ui-meter__fill" style={{ width: `${value}%` }} />
    </div>
  )
}
