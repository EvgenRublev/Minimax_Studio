'use client'

/**
 * Центр уведомлений в верхней панели (слева от очереди генераций).
 * Кнопка-колокольчик загорается при наличии непрочитанных уведомлений,
 * по клику раскрывается список с действиями и кнопкой «Очистить все».
 */
import { useEffect, useRef, useSyncExternalStore, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  BellIcon,
  CheckCircleIcon,
  InfoIcon,
  XIcon,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { MODE_COLOR } from '@/lib/mode-colors'
import {
  clearNotifications,
  getNotificationsServerSnapshot,
  getNotificationsSnapshot,
  hasNotificationAction,
  hydrateNotifications,
  markNotificationsRead,
  removeNotification,
  runNotificationAction,
  subscribeNotifications,
  type AppNotification,
} from '@/lib/notifications-store'

const KIND_ICON = {
  success: CheckCircleIcon,
  error: AlertCircleIcon,
  warning: AlertTriangleIcon,
  info: InfoIcon,
} as const

const KIND_COLOR = {
  success: 'text-success',
  error: 'text-destructive',
  warning: 'text-warning',
  info: 'text-[var(--mode,var(--primary))]',
} as const

// (редизайн MINIMAL) единый акцент режимов — без hex-классов в разметке
const ACCENT = MODE_COLOR.generate

function NotificationRow({ item }: { item: AppNotification }) {
  const { t } = useTranslation()
  const Icon = KIND_ICON[item.kind]
  return (
    <div className="group flex items-start gap-2 rounded-lg px-2 py-2 transition-colors hover:bg-[var(--surface-2)]">
      <Icon className={cn('mt-0.5 h-3.5 w-3.5 shrink-0', KIND_COLOR[item.kind])} />
      <div className="min-w-0 flex-1">
        <p className="break-words text-xs leading-snug text-foreground">{item.message}</p>
        {item.description && (
          <p className="mt-0.5 whitespace-pre-line break-words text-[11px] leading-snug text-muted-foreground">
            {item.description}
          </p>
        )}
        <div className="mt-1 flex items-center gap-2">
          <span className="text-[10px] text-muted-foreground">
            {new Date(item.createdAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}
          </span>
          {item.actionLabel && hasNotificationAction(item.id) && (
            <button
              type="button"
              onClick={() => runNotificationAction(item.id)}
              className="rounded-md border border-border px-2 py-0.5 text-[11px] text-foreground transition-colors hover:bg-[var(--surface-3)]"
            >
              {item.actionLabel}
            </button>
          )}
        </div>
      </div>
      <button
        type="button"
        onClick={() => removeNotification(item.id)}
        title={t('Удалить')}
        className="shrink-0 rounded-md p-1 text-muted-foreground opacity-0 transition-opacity hover:text-foreground group-hover:opacity-100"
      >
        <XIcon className="h-3 w-3" />
      </button>
    </div>
  )
}

export function NotificationCenter() {
  const { t } = useTranslation()
  const items = useSyncExternalStore(
    subscribeNotifications,
    getNotificationsSnapshot,
    getNotificationsServerSnapshot,
  )
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    hydrateNotifications()
  }, [])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const unread = items.filter((i) => !i.read).length

  const toggle = () => {
    const next = !open
    setOpen(next)
    if (next) markNotificationsRead()
  }

  return (
    <div ref={rootRef} className="relative flex items-center">
      <button
        type="button"
        onClick={toggle}
        aria-label={t('Уведомления')}
        aria-expanded={open}
        title={t('Уведомления')}
        className={cn(
          'relative flex h-8 w-8 items-center justify-center rounded-lg border transition-colors',
          unread > 0
            ? ''
            : 'border-transparent text-muted-foreground hover:bg-[var(--surface-2)] hover:text-foreground',
        )}
        style={unread > 0 ? {
          borderColor: `color-mix(in srgb, ${ACCENT} 60%, transparent)`,
          backgroundColor: `color-mix(in srgb, ${ACCENT} 15%, transparent)`,
          color: ACCENT,
        } : undefined}
      >
        <BellIcon className="h-4 w-4" />
        {unread > 0 && (
          <span
            className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[9px] font-semibold leading-none"
            style={{ backgroundColor: ACCENT, color: 'var(--background)' }}
          >
            {unread > 99 ? '99+' : unread}
          </span>
        )}
      </button>

      {open && (
        <div className="absolute right-0 top-full z-50 mt-2 w-[360px] max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl border border-border bg-[var(--surface-1)]">
          <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
            <span className="text-xs font-medium text-foreground">{t('Уведомления')}</span>
            {items.length > 0 && (
              <button
                type="button"
                onClick={clearNotifications}
                className="rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-[var(--surface-2)] hover:text-foreground"
              >
                {t('Очистить все')}
              </button>
            )}
          </div>
          <div className="max-h-[380px] space-y-0.5 overflow-y-auto p-1.5">
            {items.length === 0 ? (
              <div className="px-2 py-6 text-center text-xs text-muted-foreground">
                {t('Уведомлений нет')}
              </div>
            ) : (
              items.map((item) => <NotificationRow key={item.id} item={item} />)
            )}
          </div>
        </div>
      )}
    </div>
  )
}
