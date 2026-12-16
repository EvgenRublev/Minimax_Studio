/**
 * Хранилище уведомлений приложения (центр уведомлений в верхней панели).
 *
 * Заменяет всплывающие тосты Sonner: все уведомления попадают в список,
 * который сохраняется в localStorage и доступен по кнопке слева от очереди.
 * Хук useNotifications() подключается в клиентском компоненте; здесь нет
 * зависимостей от React, поэтому модуль безопасен и для серверного кода.
 */

export type NotificationKind = 'success' | 'error' | 'warning' | 'info'

export interface AppNotification {
  id: string
  kind: NotificationKind
  message: string
  description?: string
  createdAt: number
  read: boolean
  actionLabel?: string
}

export interface PushNotificationOptions {
  description?: string
  action?: { label?: string; onClick?: () => void }
}

const STORAGE_KEY = 'h3-notifications-v1'
const MAX_ITEMS = 100

let items: AppNotification[] = []
let hydrated = false
const EMPTY: AppNotification[] = []
const listeners = new Set<() => void>()
/** Обработчики действий (кнопки «Скачать», «Отменить» и т.п.) живут только
 *  в текущей сессии: функции нельзя сохранить в localStorage. После
 *  перезагрузки у уведомления остаётся только текст и подпись. */
const actionHandlers = new Map<string, () => void>()

function notify() {
  for (const listener of listeners) listener()
}

function persist() {
  if (typeof window === 'undefined') return
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(items))
  } catch {
    /* localStorage недоступен — уведомления остаются только в памяти */
  }
}

function sanitize(raw: unknown): AppNotification[] {
  if (!Array.isArray(raw)) return []
  const out: AppNotification[] = []
  for (const value of raw) {
    if (!value || typeof value !== 'object') continue
    const r = value as Record<string, unknown>
    if (typeof r.message !== 'string') continue
    const kind: NotificationKind =
      r.kind === 'success' || r.kind === 'error' || r.kind === 'warning' || r.kind === 'info'
        ? r.kind
        : 'info'
    out.push({
      id: typeof r.id === 'string' && r.id ? r.id : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      kind,
      message: r.message,
      description: typeof r.description === 'string' && r.description ? r.description : undefined,
      createdAt: typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : Date.now(),
      read: r.read === true,
      actionLabel: typeof r.actionLabel === 'string' && r.actionLabel ? r.actionLabel : undefined,
    })
  }
  return out.slice(0, MAX_ITEMS)
}

/** Загрузить сохранённые уведомления. Вызывается при монтировании центра
 *  уведомлений и перед первым добавлением, чтобы ничего не потерялось. */
export function hydrateNotifications() {
  if (hydrated || typeof window === 'undefined') return
  hydrated = true
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    const stored = raw ? sanitize(JSON.parse(raw)) : []
    if (stored.length) {
      const existingIds = new Set(items.map((i) => i.id))
      items = [...items, ...stored.filter((i) => !existingIds.has(i.id))]
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, MAX_ITEMS)
    }
    persist()
    notify()
  } catch {
    /* повреждённое хранилище — начинаем с пустого списка */
  }
}

export function subscribeNotifications(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getNotificationsSnapshot(): AppNotification[] {
  return items
}

export function getNotificationsServerSnapshot(): AppNotification[] {
  return EMPTY
}

export function pushNotification(
  kind: NotificationKind,
  message: string,
  options?: PushNotificationOptions,
): string {
  hydrateNotifications()
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const action = options?.action
  const actionLabel = action?.label ? action.label.trim() : ''
  if (actionLabel && action?.onClick) {
    actionHandlers.set(id, action.onClick)
  }
  const item: AppNotification = {
    id,
    kind,
    message,
    description: options?.description || undefined,
    createdAt: Date.now(),
    read: false,
    actionLabel: actionLabel || undefined,
  }
  items = [item, ...items].slice(0, MAX_ITEMS)
  persist()
  notify()
  return id
}

export function markNotificationsRead() {
  if (!items.some((i) => !i.read)) return
  items = items.map((i) => (i.read ? i : { ...i, read: true }))
  persist()
  notify()
}

export function clearNotifications() {
  actionHandlers.clear()
  items = []
  persist()
  notify()
}

export function removeNotification(id: string) {
  actionHandlers.delete(id)
  items = items.filter((i) => i.id !== id)
  persist()
  notify()
}

export function hasNotificationAction(id: string): boolean {
  return actionHandlers.has(id)
}

export function runNotificationAction(id: string) {
  const handler = actionHandlers.get(id)
  if (!handler) return
  try {
    handler()
  } catch {
    /* действие уведомления не должно ломать интерфейс */
  }
}
