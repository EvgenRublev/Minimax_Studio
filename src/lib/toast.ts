/**
 * Совместимая замена `toast` из sonner: тот же интерфейс (success/error/
 * info/warning), но уведомления складываются в центр уведомлений, а не
 * показываются нижними всплывашками.
 */
import {
  pushNotification,
  type NotificationKind,
} from '@/lib/notifications-store'

interface ToastAction {
  label?: unknown
  onClick?: () => void
}

interface ToastOptions {
  description?: unknown
  action?: ToastAction
  duration?: number
  id?: string | number
  [key: string]: unknown
}

/** Превращает текст или простой React-элемент в строку для хранения. */
function textOf(value: unknown): string {
  if (value == null) return ''
  if (typeof value === 'string' || typeof value === 'number') return String(value)
  if (Array.isArray(value)) return value.map(textOf).join('')
  if (typeof value === 'object') {
    const el = value as { props?: { children?: unknown } }
    if (el.props && 'children' in el.props) return textOf(el.props.children)
  }
  return ''
}

function emit(kind: NotificationKind, message: unknown, options?: ToastOptions): string {
  const action = options?.action
  const actionLabel = action ? textOf(action.label) : ''
  return pushNotification(kind, textOf(message), {
    description: options?.description != null ? textOf(options.description) : undefined,
    action: action
      ? { label: actionLabel, onClick: action.onClick }
      : undefined,
  })
}

type ToastFn = (message: unknown, options?: ToastOptions) => string

export const toast: {
  success: ToastFn
  error: ToastFn
  info: ToastFn
  warning: ToastFn
  message: ToastFn
  loading: ToastFn
  dismiss: (...args: unknown[]) => void
  custom: (...args: unknown[]) => string
} = {
  success: (message, options) => emit('success', message, options),
  error: (message, options) => emit('error', message, options),
  info: (message, options) => emit('info', message, options),
  warning: (message, options) => emit('warning', message, options),
  message: (message, options) => emit('info', message, options),
  loading: (message, options) => emit('info', message, options),
  dismiss: () => {},
  custom: () => '',
}
