'use client'

import { useState, useMemo, useEffect, useRef } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import {
  MusicIcon,
  Volume2Icon,
  VideoIcon,
  Wand2Icon,
  XIcon,
  Trash2Icon,
  LoaderIcon,
  CheckCircleIcon,
  AlertCircleIcon,
  ClockIcon,
  DownloadIcon,
  XCircleIcon,
  ArrowUpFromLineIcon,
  WaypointsIcon, // (правка 512) ControlNet
  GaugeIcon, // (правка 554) FPS
  Grid3x3Icon,
  ScanFaceIcon,
  FilmIcon,
  ListTodoIcon,
  BoxesIcon, // (правка 1350) создание ассета в общей очереди
} from 'lucide-react'
import { useGenQueue, TYPE_ACCENT, TYPE_LABEL, type QueueItemType } from '@/lib/gen-queue-store'
import { useGenProgress } from '@/lib/gen-progress-store' // (правка 931) чистый сброс карточки при отмене
import { useAssistantPanel } from '@/lib/assistant-panel-store' // (правка 442) отступ от панели ассистента
import { useGalleryRefresh } from '@/lib/gallery-refresh-store'
import { t as i18nT } from '@/lib/i18n'
import { useRefModLibrary } from '@/lib/refmods-store'
import { useRefModSelection } from '@/lib/refmod-selection-store'
import type { McpFileChanges } from '@/lib/mcp/jobs'
import { pushNotification } from '@/lib/notifications-store'
import { isMcpActivityTab, type McpActivityTab } from '@/lib/mcp/jobs'
import { cn } from '@/lib/utils'
import { useTranslation } from 'react-i18next' // (правка 955)

/* ──────────────────── Icon Map ──────────────────── */

const TYPE_ICON: Record<QueueItemType, typeof FilmIcon> = {
  music: MusicIcon,
  sound: Volume2Icon,
  video: VideoIcon,
  refine: Wand2Icon, // (правка 261) рефайн в общей очереди
  upscale: ArrowUpFromLineIcon, // (правка 262) upscale в общей очереди
  controlnet: WaypointsIcon, // (правка 512)
  fps: GaugeIcon, // (правка 554)
  'tile-upscale': Grid3x3Icon,
  'face-refine': ScanFaceIcon,
  refmod: BoxesIcon, // (правка 1350)
}

/* ──────────────────── Status Icons ──────────────────── */

/** Detect if a WanGP status message indicates model downloading */
function isDownloading(message: string | null | undefined): boolean {
  if (!message) return false
  return /download|скачив|загружа/i.test(message)
}

function StatusIcon({ status, color, message }: { status: string; color: string; message?: string | null }) {
  switch (status) {
    case 'submitting':
    case 'queued':
      return <ClockIcon className="w-3 h-3" style={{ color }} />
    case 'running':
      if (isDownloading(message)) {
        return <DownloadIcon className="w-3 h-3 animate-pulse" style={{ color }} />
      }
      return <LoaderIcon className="w-3 h-3 animate-spin" style={{ color }} />
    case 'done':
      return <CheckCircleIcon className="w-3 h-3 text-success" />
    case 'cancelled':
      return <XIcon className="w-3 h-3 text-muted-foreground" />
    case 'error':
      return <AlertCircleIcon className="w-3 h-3 text-destructive" />
    default:
      return null
  }
}

/* ──────────────────── Status Labels ──────────────────── */

const STATUS_LABEL: Record<string, string> = {
  submitting: 'Отправка…',
  queued: 'В очереди',
  running: 'Генерация…',
  done: 'Готово',
  cancelled: 'Отменено',
  error: 'Ошибка',
}

/* ──────────────────── Global poller ──────────────────── */
const GLOBAL_POLL_INTERVAL_MS = 8000

/**
 * Fallback-поллер: держит очередь живой, когда use-video-gen размонтирован
 * (вкладка переключена). Интервал 8с (вместо 4с) — снижает нагрузку на
 * ComfyUI, который во время генерации отвечает медленно (GPU блокирует
 * event-loop). use-video-gen уже поллит каждый 1с — этот поллер дублирует
 * только для edge-case'ов.
 */
function useGlobalQueuePoller() {
  const items = useGenQueue((s) => s.items)
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const activeJobIds = useMemo(
    () =>
      items
        .filter((it) => (it.status === 'submitting' || it.status === 'queued' || it.status === 'running') && it.promptId)
        .map((it) => it.promptId as string),
    [items],
  )

  useEffect(() => {
    if (activeJobIds.length === 0) {
      if (pollRef.current) {
        clearInterval(pollRef.current)
        pollRef.current = null
      }
      return
    }

    if (pollRef.current) return // already polling

    // Slow requests must not stack ticks — skip while one is in flight
    let busy = false
    // (фикс) Счётчик ПОДРЯД идущих 'unknown' для каждого видео. Живёт в замыкании
    // эффекта, а не внутри тика: раньше Map пересоздавалась каждый тик, счётчик
    // никогда не накапливался и порог 15 был недостижим.
    const unknownCountMap = new Map<string, number>()
    // (фикс) Порог 15: во время активной генерации ComfyUI event-loop
    // заблокирован GPU-операциями, и /history может не уложиться в 30с →
    // ложный 502. 15 × 8с = 2 мин непрерывного недоступа.
    const UNKNOWN_THRESHOLD = 15
    pollRef.current = setInterval(async () => {
      if (busy) return
      busy = true
      try {
        const store = useGenQueue.getState()
        const active = store.items.filter(
          (it) => (it.status === 'submitting' || it.status === 'queued' || it.status === 'running') && it.promptId,
        )
        if (active.length === 0) {
          if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null }
          return
        }

        // (правка 141) Счётчик подряд идущих 'unknown' для каждого видео.
        // Если ComfyUI недоступен N раз подряд — показываем ошибку, но НЕ удаляем
        // сразу: даём пользователю время перезапустить ComfyUI.
        // (фикс) unknownCountMap/UNKNOWN_THRESHOLD — см. объявление выше.

        // (фикс) Параллельные запросы: 3 видео = 3 параллельных fetch
        // вместо 3 последовательных. ComfyUI во время генерации отвечает
        // медленно (GPU блокирует event-loop) — последовательные запросы
        // накапливали задержку, и часть падала в 502.
        await Promise.allSettled(active.map(async (item) => {
          try {
            const res = await fetch(`/api/comfy/status?prompt_id=${encodeURIComponent(item.promptId!)}`)
            if (!res.ok) {
              const count = (unknownCountMap.get(item.id) ?? 0) + 1
              unknownCountMap.set(item.id, count)
              if (count >= UNKNOWN_THRESHOLD) {
                store.setStatus(item.id, 'error', 'ComfyUI не отвечает. Перезапустите start.bat.')
              }
              return
            }
            unknownCountMap.delete(item.id)
            const s = await res.json()

            // Re-check: элемент могли отменить/удалить во время запроса
            const fresh = useGenQueue.getState().items.find((it) => it.id === item.id)
            if (!fresh || fresh.status === 'cancelled' || fresh.status === 'done' || fresh.status === 'error') return

            if (s.detail) store.setMessage(item.id, s.detail)

            if (s.status === 'running') {
              try {
                const progRes = await fetch(`/api/comfy/progress?prompt_id=${encodeURIComponent(item.promptId!)}`)
                if (progRes.ok) {
                  const progData = await progRes.json()
                  if (progData.progress) {
                    store.setProgress(item.id, progData.progress.percent, 100)
                  }
                }
              } catch { /* non-critical */ }
            }

            if (s.status === 'running') {
              // (фикс) Terminal-status guard: элемент мог стать error/done/cancelled
              // между fresh-check выше и этим вызовом (race с rehydration effect).
              // Без этого: error → running (resurrection).
              const guard = useGenQueue.getState().items.find((it) => it.id === item.id)
              if (guard && !['done', 'error', 'cancelled'].includes(guard.status)) {
                if (guard.status !== 'running') store.setStatus(item.id, 'running')
              }
            } else if (s.status === 'queued') {
              const guard = useGenQueue.getState().items.find((it) => it.id === item.id)
              if (guard && !['done', 'error', 'cancelled'].includes(guard.status)) {
                if (guard.status !== 'queued') store.setStatus(item.id, 'queued')
              }
            } else if (s.status === 'unknown') {
              // (фикс) ComfyUI отвечает, но prompt_id отсутствует — задача
              // отклонена или потеряна. Раньше 'unknown' обрабатывался ТОЛЬКО
              // через !res.ok (502), и при 200+unknown элемент вечно крутил
              // «В очереди». Теперь: счётчик + честная ошибка.
              const count = (unknownCountMap.get(item.id) ?? 0) + 1
              unknownCountMap.set(item.id, count)
              if (count >= UNKNOWN_THRESHOLD) {
                const isNotFound = s.detail?.includes('не найдена') || s.detail?.includes('отклонена')
                const errMsg = isNotFound
                  ? 'Задача не найдена в ComfyUI — отклонена или потеряна'
                  : 'ComfyUI не отвечает'
                store.setStatus(item.id, 'error', errMsg)
              }
              return
            } else if (s.status === 'error') {
              // (фикс) Только если элемент ещё не имеет статус 'error'
              const fresh = useGenQueue.getState().items.find((it) => it.id === item.id)
              if (fresh && fresh.status !== 'error') {
                console.warn(`[queue-poll] ${item.id}: SETTING ERROR — ${s.detail}`)
                store.setStatus(item.id, 'error', s.detail || 'Ошибка')
              }
            } else if (s.status === 'done') {
              // (правка 332) refine-элементы из UI-раннера этот поллер НЕ финализирует:
              // раньше он ставил done без legacy-stitch покусочных
              // refinepart_* и без bump галереи. Финализация refine — в
              // refine-queue (раннер в живой сессии, recoverOrphanRefineItem
              // после перезагрузки).
              // (правка 1420) MCP-Refine не проходит через refine-queue:
              // его статус ведёт только этот глобальный поллер, поэтому
              // доводим MCP-элемент до done здесь (файл уже сохранил сервер).
              if (item.type === 'refine' && item.origin !== 'mcp') return
              // (фикс) Только если элемент ещё не имеет статус 'done'
              // (use-video-gen уже обработал 'done' и запустил таймер удаления)
              const fresh = useGenQueue.getState().items.find((it) => it.id === item.id)
              if (fresh && fresh.status !== 'done') {
                if (item.type === 'refine') store.setProgress(item.id, 100, 100)
                store.setStatus(item.id, 'done')
                // Локальный поллер вкладки мог не успеть сделать bump: с
                // единым FIFO следующая задача стартует сразу после done, а
                // старый поллер уже видит новый promptId и выходит. Галерею
                // обновляем здесь, чтобы результат не потерялся.
                if (
                  item.type === 'controlnet' ||
                  item.type === 'fps' ||
                  item.type === 'tile-upscale' ||
                  item.type === 'face-refine' ||
                  // (правка 1413) MCP-задачи не проходят через вкладку-источник:
                  // галерею после них обновляем из глобального поллера.
                  item.origin === 'mcp'
                ) {
                  useGalleryRefresh.getState().bump()
                }
              }
            }
          } catch {
            /* transient network error — keep polling */
          }
        }))
      } finally {
        busy = false
      }
    }, GLOBAL_POLL_INTERVAL_MS)

    return () => {
      if (pollRef.current) {
        clearInterval(pollRef.current)
        pollRef.current = null
      }
    }
  }, [activeJobIds.length > 0]) // eslint-disable-line react-hooks/exhaustive-deps
}

/* ──────────────────── Cancel handler ──────────────────── */

async function cancelQueueItem(item: { id: string; promptId: string | null; type: QueueItemType }) {
  const { setStatus, remove } = useGenQueue.getState()
  // (правка 329) upscale: у очереди нет promptId, ветка !promptId просто
  // удаляла элемент, а серверный DLSS-рендер продолжал работать зомби.
  // Теперь — реальная отмена (статус + задача из Map + cancel на мосту).
  if (item.type === 'upscale') {
    const { cancelUpscaleItem } = await import('@/lib/upscale-queue')
    await cancelUpscaleItem(item.id)
    return
  }
  // (правка 334) refine: отмена через refine-queue — чистит tasks Map от
  // незапущенных задач (иначе запись оставалась сиротой навсегда).
  if (item.type === 'refine') {
    const { cancelRefineItem } = await import('@/lib/refine-queue')
    await cancelRefineItem(item.id)
    return
  }
  // (правка 555) ControlNet/FPS: помечаем promptId как отменяемый ДО
  // /api/comfy/cancel — иначе собственный модульный поллер вкладки увидит
  // от ComfyUI 'error' (interrupted) и нарисует красный баннер «Ошибка
  // генерации» вместо чистой отмены. Дальше — общий путь (cancel + статус).
  if (item.type === 'controlnet' && item.promptId) {
    const { markControlNetCancelRequested } = await import('@/lib/controlnet-job-store')
    markControlNetCancelRequested(item.promptId)
  }
  if (item.type === 'fps' && item.promptId) {
    const { markFpsCancelRequested } = await import('@/lib/fps-job-store')
    markFpsCancelRequested(item.promptId)
  }
  if (item.type === 'tile-upscale' && item.promptId) {
    const { markTileUpscaleCancelRequested } = await import('@/lib/tile-upscale-job-store')
    markTileUpscaleCancelRequested(item.promptId)
  }
  if (item.type === 'face-refine' && item.promptId) {
    const { markFaceRefineCancelRequested } = await import('@/lib/face-refine-job-store')
    markFaceRefineCancelRequested(item.promptId)
  }
  // (правка 1350) Ассет: та же отметка — ComfyUI докладывает interrupt как
  // error, без неё поллер джоба рисовал «Создание ассета прервалось».
  if (item.type === 'refmod' && item.promptId) {
    const { markRefmodCancelRequested } = await import('@/lib/refmods-store')
    markRefmodCancelRequested(item.promptId)
  }
  // (правка 1212) Видео/картинка: та же отметка. ComfyUI докладывает
  // /interrupt как error (execution_interrupted) — без неё поллер вкладки или
  // галереи рисовал красную «Ошибку генерации» вместо чистой отмены.
  if (item.type === 'video' && item.promptId) {
    const { markGenCancelRequested } = await import('@/hooks/use-video-gen')
    markGenCancelRequested(item.promptId)
  }
  if (!item.promptId) {
    // No job yet — just remove from queue
    remove(item.id)
    return
  }
  // Mark cancelled FIRST so the status pollers stop tracking this prompt
  // (they watch for 'cancelled' / removed items) before we hit the API.
  setStatus(item.id, 'cancelled')
  // (правка 931) Видео-карточка «Генерации» следит за promptId напрямую. Если
  // её не сбросить, поллер галереи через 2–3 тика увидит ComfyUI-ответ
  // «error» (execution_interrupted) и нарисует красную «Ошибку» — хотя
  // пользователь просто отменил задачу. Сбрасываем карточку сразу.
  const card = useGenProgress.getState().video
  if (item.type === 'video' && item.promptId && card.promptId === item.promptId) {
    useGenProgress.getState().resetVideoGen()
  }
  try {
    await fetch('/api/comfy/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt_id: item.promptId }),
    })
  } catch { /* ignore */ }
}

/* ──────────────────── MCP jobs sync (правка 1413) ──────────────────── */

const MCP_JOBS_POLL_MS = 2000

interface McpUiJob {
  promptId?: unknown
  kind?: unknown
  title?: unknown
  createdAt?: unknown
  previewAspect?: unknown
  assetId?: unknown
  tool?: unknown
  settings?: unknown
  tab?: unknown
}

interface McpUiEvent {
  id?: unknown
  message?: unknown
  description?: unknown
  tab?: unknown
  files?: McpFileChanges
}

const MCP_TAB_EVENT: Record<McpActivityTab, string> = {
  generate: 'h3:goto-generate',
  photo: 'h3:goto-photo',
  extend: 'h3:goto-extend',
  refine: 'h3:goto-refine',
  'photo-refine': 'h3:goto-photo-refine',
  assets: 'h3:goto-assets',
  montage: 'h3:goto-montage',
  board: 'h3:goto-board',
  films: 'h3:goto-library',
  learn: 'h3:goto-learn',
}

function mcpTabAction(tab: unknown): { label: string; onClick: () => void } | undefined {
  if (!isMcpActivityTab(tab)) return undefined
  return { label: i18nT('Открыть'), onClick: () => window.dispatchEvent(new Event(MCP_TAB_EVENT[tab])) }
}

const MCP_ACTION_TEXT: Record<'video' | 'image' | 'extend' | 'refine' | 'refine_photo' | 'asset', string> = {
  video: 'Агент запустил генерацию видео',
  image: 'Агент запустил генерацию изображения',
  extend: 'Агент запустил продление видео',
  refine: 'Агент запустил Refine видео',
  refine_photo: 'Агент запустил Refine изображения',
  asset: 'Агент создаёт ассет',
}

function notifyMcpJob(
  job: McpUiJob,
  kind: 'video' | 'image' | 'extend' | 'refine' | 'refine_photo' | 'asset',
  title: string,
): void {
  const cleanTitle = title.replace(/\s+/g, ' ').trim()
  const settings = typeof job.settings === 'string' ? job.settings.trim() : ''
  pushNotification('info', MCP_ACTION_TEXT[kind], {
    description: [cleanTitle, settings].filter(Boolean).join('\n') || undefined,
    action: mcpTabAction(job.tab),
  })
}

function notifyMcpEvent(event: McpUiEvent): void {
  const message = typeof event.message === 'string' ? event.message.trim() : ''
  if (!message) return
  const description = typeof event.description === 'string' ? event.description.trim() : ''
  pushNotification('info', message, {
    description: description || undefined,
    action: mcpTabAction(event.tab),
  })
}

function mcpQueueLabel(kind: 'video' | 'image' | 'extend' | 'asset' | 'refine' | 'refine_photo', title: string): string {
  const clean = title.replace(/\s+/g, ' ').trim()
  // (правка 1420) фото-Refine узнаётся вкладкой по префиксу PHOTO_REFINE_LABEL,
  // поэтому метка обязана начинаться с «Refine фото».
  if (kind === 'refine_photo') {
    return clean ? `Refine фото · MCP: ${clean.slice(0, 64)}` : 'Refine фото · MCP'
  }
  if (kind === 'refine') {
    return clean ? `MCP · Refine: ${clean.slice(0, 64)}` : 'MCP · Refine'
  }
  if (kind === 'extend') {
    return clean ? `MCP · Продление: ${clean.slice(0, 64)}` : 'MCP · Продление'
  }
  const kindLabel = kind === 'video' ? i18nT('Видео') : kind === 'image' ? i18nT('Изображение') : i18nT('Ассет')
  return clean ? `MCP · ${kindLabel}: ${clean.slice(0, 64)}` : `MCP · ${kindLabel}`
}

/** Вкладка «Ассеты» опрашивает задания из своего стора; для MCP-сборки
 *  добавляем туда лёгкую запись, чтобы карточка «собирается» сама обновилась. */
function ensureMcpAssetJob(queueId: string): void {
  const item = useGenQueue.getState().items.find((it) => it.id === queueId)
  if (!item || item.origin !== 'mcp' || item.type !== 'refmod' || !item.promptId) return
  if (!['submitting', 'queued', 'running'].includes(item.status)) return
  useRefModLibrary.getState().adoptExternalJob({
    queueId,
    promptId: item.promptId,
    title: item.label,
    assetId: item.assetId ?? null,
  })
}

/**
 * MCP-инструменты стартуют задачи в обход клиентской очереди. Сервер держит
 * для UI короткий список объявлений «появилась MCP-задача»; этот глобальный
 * синк (верхняя панель смонтирована на всех вкладках) переносит их в
 * useGenQueue, после чего работают штатные поллеры прогресса/статуса.
 */
function useExternalMcpJobsSync(): void {
  const seenEventIds = useRef<Set<string>>(new Set())
  useEffect(() => {
    let stopped = false
    let inFlight = false

    const tick = async () => {
      if (stopped || inFlight) return
      inFlight = true
      try {
        const res = await fetch('/api/mcp/jobs', { cache: 'no-store' })
        if (res.ok) {
          const data = (await res.json().catch(() => null)) as { jobs?: McpUiJob[]; events?: McpUiEvent[] } | null
          const jobs = Array.isArray(data?.jobs) ? data.jobs : []
          const events = Array.isArray(data?.events) ? data.events : []
          const ackIds: string[] = []
          for (const job of jobs) {
            if (!job || typeof job.promptId !== 'string' || !job.promptId) continue
            const promptId = job.promptId
            ackIds.push(promptId)
            const kind = job.kind === 'asset' ? 'asset'
              : job.kind === 'image' ? 'image'
                : job.kind === 'video' ? 'video'
                  : job.kind === 'extend' ? 'extend'
                    : job.kind === 'refine' ? 'refine'
                      : job.kind === 'refine_photo' ? 'refine_photo' : null
            if (!kind) continue
            const qs = useGenQueue.getState()
            const existing = qs.items.find((it) => it.promptId === promptId)
            const type: QueueItemType = kind === 'asset' ? 'refmod'
              : kind === 'refine' || kind === 'refine_photo' ? 'refine'
                : 'video'
            let queueId = existing?.id ?? null
            if (!queueId) {
              const title = typeof job.title === 'string' ? job.title : ''
              queueId = qs.adoptExternalJob({
                promptId,
                type,
                label: mcpQueueLabel(kind, title),
                createdAt: typeof job.createdAt === 'number' ? job.createdAt : undefined,
                previewAspect: typeof job.previewAspect === 'number' ? job.previewAspect : undefined,
                origin: 'mcp',
                assetId: kind === 'asset' && typeof job.assetId === 'string' ? job.assetId : undefined,
                mcpSettings: typeof job.settings === 'string' ? job.settings : undefined,
                mcpTool: typeof job.tool === 'string' ? job.tool : undefined,
              })
              // (правка 1422) Уведомление «что сделал агент» — с настройками и переходом на вкладку.
              if (queueId) notifyMcpJob(job, kind, title)
            }
            if (kind === 'asset' && queueId) ensureMcpAssetJob(queueId)
          }
          const eventAckIds: string[] = []
          let refreshGallery = false, refreshAssets = false
          for (const event of events) {
            if (!event || typeof event.id !== 'string' || !event.id) continue
            eventAckIds.push(event.id)
            if (!seenEventIds.current.has(event.id)) {
              seenEventIds.current.add(event.id)
              if (event.files?.gallery) refreshGallery = true
              if (event.files?.assets) refreshAssets = true
              for (const [from, to, kind] of event.files?.assetIds ?? []) {
                useRefModSelection.getState().renameIds({ [from]: { to, kind } })
              }
              notifyMcpEvent(event)
            }
          }
          if (refreshGallery) useGalleryRefresh.getState().bump()
          if (refreshAssets) void useRefModLibrary.getState().load(true)
          if (ackIds.length || eventAckIds.length) {
            await fetch('/api/mcp/jobs', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                ...(ackIds.length ? { ack: ackIds } : {}),
                ...(eventAckIds.length ? { event_ack: eventAckIds } : {}),
              }),
            }).catch(() => {})
          }
        }
        // После F5 refmods.jobs (он не persist) теряется — восстановим опрос
        // активных MCP-ассетов из сохранённой общей очереди.
        for (const it of useGenQueue.getState().items) {
          if (it.origin === 'mcp' && it.type === 'refmod') ensureMcpAssetJob(it.id)
        }
      } catch { /* сеть моргнула — повторим на следующем тике */ }
      finally { inFlight = false }
    }

    void tick()
    const timer = setInterval(() => { void tick() }, MCP_JOBS_POLL_MS)
    return () => { stopped = true; clearInterval(timer) }
  }, [])
}

/* ──────────────────── Component ──────────────────── */

export function QueueIndicator({ activeTab, embedded = false }: { activeTab?: string; embedded?: boolean } = {}) {
  const { t } = useTranslation() // (правка 955)

  const [expanded, setExpanded] = useState(false)
  // The queue store is persisted — on first client render it may already
  // contain items while SSR rendered none → hydration mismatch (React #418).
  // Render only after mount.
  const [mounted, setMounted] = useState(false)
  useEffect(() => setMounted(true), [])

  // Global poller: keeps queue alive even when source tab is unmounted
  useGlobalQueuePoller()
  // (правка 1413) Подхватываем задачи, запущенные MCP-агентом
  useExternalMcpJobsSync()

  // (правка 442) На вкладках с панелью ассистента справа («Генерация»,
  // «Продление») индикатор сдвигается левее панели, чтобы не перекрывать
  // поле ввода чата. Развёрнутая панель — её ширина, свёрнутый рейл — 46px.
  const panelSpace = useAssistantPanel((s) => (s.collapsed ? 46 : s.width))

  // Single subscription — compute everything from items
  const items = useGenQueue((s) => s.items)
  const clearFinished = useGenQueue((s) => s.clearFinished)
  const remove = useGenQueue((s) => s.remove)

  const activeItems = useMemo(
    () => items.filter((it) => it.status !== 'done' && it.status !== 'error' && it.status !== 'cancelled'),
    [items]
  )
  const activeCount = activeItems.length
  const currentRunning = useMemo(
    () => items.find((it) => it.status === 'running' || it.status === 'submitting' || it.status === 'queued'),
    [items]
  )

  // Don't render anything before mount (SSR). Встроенный в верхнюю панель
  // вариант показываем всегда — даже с пустой очередью, чтобы место было
  // предсказуемым; плавающий по-прежнему скрывается при пустой очереди.
  if (!mounted) return null
  if (!embedded && items.length === 0) return null

  const accent = TYPE_ACCENT[currentRunning?.type ?? 'video']
  const progressPercent =
    currentRunning && currentRunning.progressMax > 0
      ? Math.round((currentRunning.progressValue / currentRunning.progressMax) * 100)
      : 0

  // (правка 442) Отступ справа: панель ассистента на generate/extend
  // (правка 502: и controlnet) + зазор 16px. (правка 1181: и photo)
  const rightOffset =
    (activeTab === 'generate' || activeTab === 'extend' || activeTab === 'controlnet' || activeTab === 'photo' ? panelSpace : 0) + 16

  return (
    // (правка 987) embedded — индикатор живёт в правом краю верхней панели,
    // панель раскрывается вниз; иначе прежняя плавающая кнопка.
    <div
      className={cn(
        'flex flex-col-reverse items-end gap-2',
        embedded
          ? 'relative pointer-events-auto'
          : 'fixed bottom-4 z-50 pointer-events-none transition-[right] duration-200 ease-in-out',
      )}
      style={embedded ? undefined : { right: rightOffset }}
    >
      {/* Main floating pill */}
      <motion.div
        layout
        initial={{ opacity: 0, y: embedded ? 4 : -20, scale: 0.9 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={{ opacity: 0, y: embedded ? 4 : -20, scale: 0.9 }}
        className="pointer-events-auto"
      >
        <button
          onClick={() => setExpanded(!expanded)}
          className={cn(
            'flex items-center gap-2.5 pl-3 pr-2 py-2 rounded-xl border backdrop-blur-xl transition-colors',
            'bg-[var(--surface-1)]/90 border-border hover:border-border shadow-lg shadow-black/30',
            embedded && 'h-8 gap-2 rounded-lg border-border/70 bg-transparent px-2.5 py-0 text-[11px] text-muted-foreground shadow-none hover:bg-[var(--surface-2)] hover:text-foreground',
            activeCount > 0 && 'border-opacity-100'
          )}
          style={activeCount > 0 ? { borderColor: `color-mix(in srgb, ${accent} 25%, transparent)` } : undefined}
        >
          {/* Spinning/pulsing dot — только у плавающего варианта */}
          {!embedded && (
            <div className="relative">
              {currentRunning && (
                <motion.div
                  className="absolute inset-0 rounded-full"
                  style={{ backgroundColor: accent }}
                  animate={{ scale: [1, 1.6, 1], opacity: [0.4, 0, 0.4] }}
                  transition={{ duration: 2, repeat: Infinity, ease: 'easeInOut' }}
                />
              )}
              <div
                className="relative w-2 h-2 rounded-full"
                style={{
                  backgroundColor: activeCount > 0 ? accent : '#52525b',
                }}
              />
            </div>
          )}

          {embedded && (
            <ListTodoIcon className="h-3.5 w-3.5 shrink-0" style={activeCount > 0 ? { color: accent } : undefined} />
          )}

          {/* Label */}
          <div className="flex flex-col items-start min-w-0">
            <span className={cn('text-xs font-medium leading-tight', embedded ? 'text-inherit' : 'text-foreground')}>
              {embedded
                ? t("Очередь")
                : activeCount > 0
                  ? currentRunning
                    ? `${t(TYPE_LABEL[currentRunning.type])}: ${t(STATUS_LABEL[currentRunning.status])}`
                    : t("{{p1}} в очереди", { p1: activeCount })
                  : t("Очередь пуста")}
            </span>
            {/* Real-time message from WanGP (e.g. "Downloading model...") */}
            {!embedded && currentRunning?.message && (
              <span className="text-[10px] text-mode leading-tight max-w-[180px] truncate">
                {t(currentRunning.message)}
              </span>
            )}
            {!embedded && currentRunning && currentRunning.progressMax > 0 && (
              <span className="text-[10px] text-muted-foreground font-mono leading-tight">
                {progressPercent}% · {currentRunning.progressValue}/{currentRunning.progressMax}
              </span>
            )}
          </div>

          {/* Queue count badge */}
          {(activeCount > 0 || embedded) && (
            <div
              className={cn(
                'flex items-center justify-center min-w-[20px] h-5 px-1.5 rounded-md text-[10px] font-medium',
                activeCount > 0 && 'text-background',
                activeCount === 0 && 'bg-[var(--surface-3)] text-muted-foreground',
              )}
              style={activeCount > 0 ? { backgroundColor: accent } : undefined}
            >
              {activeCount}
            </div>
          )}

          {/* Expand/collapse chevron */}
          <svg
            className={cn(
              'w-3.5 h-3.5 text-muted-foreground transition-transform',
              embedded ? (expanded && 'rotate-180') : (!expanded && 'rotate-180')
            )}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <polyline points="6 9 12 15 18 9" />
          </svg>
        </button>
      </motion.div>

      {/* Expanded panel */}
      <AnimatePresence>
        {expanded && (
          <motion.div
            initial={{ opacity: 0, y: -8, scale: 0.95 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -8, scale: 0.95 }}
            transition={{ duration: 0.15 }}
            className={cn(
              'pointer-events-auto w-[380px] max-w-[calc(100vw-2rem)] max-h-[400px] flex flex-col rounded-xl border bg-[var(--surface-1)]/95 backdrop-blur-xl border-border shadow-xl shadow-black/40 overflow-hidden',
              embedded && 'absolute right-0 top-full z-[60] mt-2',
            )}
          >
            {/* Header */}
            <div className="flex items-center justify-between px-3 py-2.5 border-b border-border">
              <span className="text-xs font-semibold text-foreground">
                {t("Очередь генераций")}
              </span>
              <div className="flex items-center gap-1">
                {items.some((it) => it.status === 'done' || it.status === 'error' || it.status === 'cancelled') && (
                  <button
                    onClick={clearFinished}
                    className="p-1 rounded-md text-muted-foreground hover:text-foreground hover:bg-[var(--surface-3)] transition-colors"
                    title={t("Очистить завершённые")}
                  >
                    <Trash2Icon className="w-3 h-3" />
                  </button>
                )}
                <button
                  onClick={() => setExpanded(false)}
                  className="p-1 rounded-md text-muted-foreground hover:text-foreground hover:bg-[var(--surface-3)] transition-colors"
                >
                  <XIcon className="w-3 h-3" />
                </button>
              </div>
            </div>

            {/* Item list */}
            <div className="flex-1 overflow-y-auto p-2 space-y-1">
              {items.length === 0 && (
                <p className="px-2 py-3 text-center text-[11px] text-muted-foreground/70">
                  {t("Очередь пуста")}
                </p>
              )}
              {[...items].reverse().map((item) => {
                const Icon = TYPE_ICON[item.type]
                const itemAccent = TYPE_ACCENT[item.type]
                const isActive =
                  item.status === 'submitting' ||
                  item.status === 'queued' ||
                  item.status === 'running'
                const itemProgress =
                  item.progressMax > 0
                    ? Math.round((item.progressValue / item.progressMax) * 100)
                    : 0

                return (
                  <motion.div
                    key={item.id}
                    layout
                    initial={{ opacity: 0, x: 20 }}
                    animate={{ opacity: 1, x: 0 }}
                    exit={{ opacity: 0, x: -20 }}
                    className={cn(
                      'flex items-center gap-2 p-2 rounded-lg transition-colors group',
                      isActive
                        ? 'bg-[var(--surface-3)]'
                        : 'bg-[var(--surface-2)]/60'
                    )}
                  >
                    {/* Type icon */}
                    <div
                      className="w-7 h-7 rounded-md flex items-center justify-center shrink-0"
                      style={{ backgroundColor: `color-mix(in srgb, ${itemAccent} 8.24%, transparent)` }}
                    >
                      <Icon className="w-3.5 h-3.5" style={{ color: itemAccent }} />
                    </div>

                    {/* Info */}
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-1.5">
                        <StatusIcon status={item.status} color={itemAccent} message={item.message ?? ''} />
                        <span className="text-xs font-medium text-foreground truncate">
                          {t(item.label)}
                        </span>
                      </div>
                      <div className="flex items-center gap-2 mt-0.5">
                        <span className="text-[10px] text-muted-foreground">
                          {isDownloading(item.message) ? t("Скачивание модели…") : t(STATUS_LABEL[item.status])}
                        </span>
                        {isActive && item.progressMax > 0 && (
                          <span className="text-[10px] text-muted-foreground font-mono">
                            {itemProgress}%
                          </span>
                        )}
                      </div>
                      {item.mcpSettings && (
                        <p
                          className="mt-0.5 whitespace-pre-line break-words text-[10px] leading-snug text-muted-foreground/80 line-clamp-4"
                          title={item.mcpSettings}
                        >
                          {item.mcpSettings}
                        </p>
                      )}
                      {/* Real-time message (e.g. "Downloading model...") */}
                      {item.message && isActive && (
                        <p className={cn("text-[10px] mt-0.5 truncate", isDownloading(item.message) ? "text-mode" : "text-mode")}>
                          {t(item.message)}
                        </p>
                      )}
                      {/* (фикс M4) Причина ошибки — раньше панель показывала
                          только «Ошибка», без объяснения. */}
                      {item.error && !isActive && (
                        <p className="text-[10px] mt-0.5 truncate text-destructive" title={t(item.error)}>
                          {t(item.error)}
                        </p>
                      )}
                      {/* Mini progress bar for active items */}
                      {isActive && (
                        <div className="mt-1 h-1 bg-[var(--surface-3)] rounded-full overflow-hidden">
                          {item.progressMax > 0 ? (
                            <motion.div
                              className="h-full rounded-full"
                              style={{ backgroundColor: itemAccent }}
                              initial={false}
                              animate={{ width: `${itemProgress}%` }}
                              transition={{ duration: 0.3 }}
                            />
                          ) : (
                            <motion.div
                              className="h-full rounded-full"
                              style={{ backgroundColor: itemAccent }}
                              animate={{ width: ['0%', '60%', '40%', '70%'] }}
                              transition={{ duration: 3, repeat: Infinity, ease: 'easeInOut' }}
                            />
                          )}
                        </div>
                      )}
                    </div>

                    {/* Cancel button (for active items) */}
                    {isActive && (
                      <button
                        onClick={() => cancelQueueItem(item)}
                        className="p-1 rounded-md text-muted-foreground/50 hover:text-destructive hover:bg-destructive/10/20 transition-colors opacity-0 group-hover:opacity-100"
                        title={t("Отменить")}
                      >
                        <XCircleIcon className="w-3.5 h-3.5" />
                      </button>
                    )}

                    {/* Remove button (only for finished items) */}
                    {!isActive && (
                      <button
                        onClick={() => remove(item.id)}
                        className="p-1 rounded-md text-muted-foreground/50 hover:text-foreground hover:bg-[var(--surface-3)] transition-colors opacity-0 group-hover:opacity-100"
                      >
                        <XIcon className="w-3 h-3" />
                      </button>
                    )}
                  </motion.div>
                )
              })}
            </div>

            {/* Footer */}
            {activeCount > 0 && (
              <div className="px-3 py-2 border-t border-border">
                <p className="text-[10px] text-muted-foreground text-center">
                  {activeCount} {activeCount === 1 ? t("задача") : activeCount < 5 ? t("задачи") : t("задач")} {' '}{t("в")}{' '}{t("в очереди")}
                </p>
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
