/**
 * Внутренний HTTP-клиент инструментов MCP (правка 1410).
 *
 * Инструменты не дублируют бизнес-логику генерации/галереи: они вызывают те
 * же локальные маршруты студии, что и интерфейс. Так сохраняются все валидации,
 * единая очередь GPU, сайдкары метаданных и будущие исправления маршрутов.
 *
 * Запросы идут на loopback-адрес самого сервера. Они не проходят CORS
 * браузера (это Node fetch без Origin), а localRequestGuard пропускает их как
 * локальные не-браузерные запросы. Авторизация MCP проверяется снаружи, на
 * /api/mcp; внутренние маршруты дополнительного токена не требуют.
 */
import { openAsBlob } from 'node:fs'
import { getStudioBaseUrl } from './config'

export class StudioApiError extends Error {
  readonly status: number
  readonly payload: unknown

  constructor(message: string, status: number, payload: unknown) {
    super(message)
    this.name = 'StudioApiError'
    this.status = status
    this.payload = payload
  }
}

export interface StudioApiOptions {
  method?: 'GET' | 'POST' | 'PUT'
  json?: unknown
  form?: FormData
  timeoutMs?: number
}

/** JSON-вызов локального API студии. Ошибки маршрута превращаются в понятный текст. */
export async function studioApi<T = unknown>(path: string, options: StudioApiOptions = {}): Promise<T> {
  const { method = 'GET', json, form, timeoutMs = 60_000 } = options
  const headers: Record<string, string> = { Accept: 'application/json' }
  let body: BodyInit | undefined

  if (form) {
    body = form
  } else if (json !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(json)
  }

  const res = await fetch(`${getStudioBaseUrl()}${path}`, {
    method,
    headers,
    body,
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs),
  })

  const text = await res.text()
  let payload: unknown = null
  if (text) {
    try {
      payload = JSON.parse(text)
    } catch {
      payload = text
    }
  }

  if (!res.ok) {
    const fromPayload = payload && typeof payload === 'object'
      ? (payload as { error?: unknown; detail?: unknown }).error ?? (payload as { detail?: unknown }).detail
      : null
    const message = typeof fromPayload === 'string' && fromPayload.trim()
      ? fromPayload
      : typeof payload === 'string' && payload.trim()
        ? payload.slice(0, 500)
        : `Локальный API студии ответил HTTP ${res.status}`
    throw new StudioApiError(message, res.status, payload)
  }

  return payload as T
}

export function studioGet<T = unknown>(
  path: string,
  query?: Record<string, string | number | boolean | undefined>,
  timeoutMs?: number,
): Promise<T> {
  let suffix = ''
  if (query) {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) params.set(key, String(value))
    }
    const qs = params.toString()
    if (qs) suffix = `?${qs}`
  }
  return studioApi<T>(`${path}${suffix}`, { timeoutMs })
}

export function studioPost<T = unknown>(path: string, body: unknown, timeoutMs?: number): Promise<T> {
  return studioApi<T>(path, { method: 'POST', json: body, timeoutMs })
}

export function studioPut<T = unknown>(path: string, body: unknown, timeoutMs?: number): Promise<T> {
  return studioApi<T>(path, { method: 'PUT', json: body, timeoutMs })
}

/** Загрузка файла multipart'ом (импорт видео/звука монтажки, рейки, кинотеки). */
export function studioUpload<T = unknown>(path: string, form: FormData, timeoutMs = 10 * 60_000): Promise<T> {
  return studioApi<T>(path, { method: 'POST', form, timeoutMs })
}

export interface ComfyUploadResult {
  name: string
  staged?: boolean
  durationSec?: number
  hasAudio?: boolean | null
}

/**
 * Загрузить файл в ComfyUI через штатный /api/comfy/upload.
 * openAsBlob не читает гигабайтный видео-референс в память целиком.
 */
export async function uploadInputFile(filePath: string, filename: string): Promise<ComfyUploadResult> {
  const blob = await openAsBlob(filePath)
  const form = new FormData()
  form.append('image', blob, filename)
  return studioApi<ComfyUploadResult>('/api/comfy/upload', {
    method: 'POST',
    form,
    timeoutMs: 10 * 60_000,
  })
}

/**
 * Скачать локальный бинарный ответ студии (превью/миниатюру).
 * Возвращает null при любой ошибке — деталь не должна ломать карточку работы.
 */
export async function fetchStudioBinary(path: string, timeoutMs = 30_000): Promise<{ bytes: Uint8Array; type: string } | null> {
  try {
    const res = await fetch(`${getStudioBaseUrl()}${path}`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return null
    const type = (res.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim()
    if (!type.startsWith('image/')) return null
    return { bytes: new Uint8Array(await res.arrayBuffer()), type }
  } catch {
    return null
  }
}
