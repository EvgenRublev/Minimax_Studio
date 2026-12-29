/**
 * Реестр MCP-задач для интерфейса студии (правка 1413).
 *
 * MCP-инструменты запускают генерацию прямо через серверный API, поэтому
 * клиентская очередь (Zustand в localStorage) о них не знает. Здесь лишь
 * одноразовые объявления «появилась задача X»: UI забирает их и добавляет
 * в общую очередь, дальше статус/прогресс идут штатными поллерами.
 *
 * Хранилище намеренно in-memory (globalThis — переживает пересборку модулей
 * в dev): если сервер перезапустился, то и задач ComfyUI уже нет. UI
 * подтверждает получение (ack), чтобы не импортировать одну задачу дважды.
 */

export type McpJobKind = 'video' | 'image' | 'extend' | 'refine' | 'refine_photo' | 'asset'

/** Вкладка студии, на которую ведёт уведомление о действии агента. */
export type McpActivityTab = 'generate' | 'photo' | 'extend' | 'refine' | 'photo-refine' | 'assets' | 'montage' | 'board' | 'films' | 'learn'

export interface McpExternalJob {
  promptId: string
  kind: McpJobKind
  /** Промпт для видео/картинки или название ассета. */
  title: string
  createdAt: number
  previewAspect?: number
  /** Для kind='asset' — id будущего ассета (для вкладки «Ассеты»). */
  assetId?: string
  /** (правка 1422) Имя MCP-инструмента, которым создана задача. */
  tool?: string
  /** (правка 1422) Человекочитаемая сводка настроек агента для очереди/уведомления. */
  settings?: string
  /** (правка 1422) Куда перейти, чтобы увидеть изменения в интерфейсе. */
  tab?: McpActivityTab
}

/** (правка 1422) Короткое событие без собственного job_id (например, отмена задачи). */
export interface McpActivityEvent {
  id: string
  message: string
  description?: string
  tab?: McpActivityTab
  createdAt: number
  files?: McpFileChanges
}

export interface McpFileChanges {
  gallery?: boolean
  assets?: boolean
  assetIds?: Array<[from: string, to: string, kind: 'file' | 'folder']>
}

const GLOBAL_KEY = '__h3_mcp_external_jobs_v1'
const GLOBAL_EVENTS_KEY = '__h3_mcp_external_events_v1'
const JOB_TTL_MS = 6 * 60 * 60 * 1000
const MAX_JOBS = 200
const MAX_EVENTS = 100
const ACTIVITY_TABS: readonly McpActivityTab[] = ['generate', 'photo', 'extend', 'refine', 'photo-refine', 'assets', 'montage', 'board', 'films', 'learn']

type JobGlobal = typeof globalThis & { [GLOBAL_KEY]?: Map<string, McpExternalJob> }
type EventGlobal = typeof globalThis & { [GLOBAL_EVENTS_KEY]?: Map<string, McpActivityEvent> }

function jobMap(): Map<string, McpExternalJob> {
  const g = globalThis as JobGlobal
  if (!(g[GLOBAL_KEY] instanceof Map)) g[GLOBAL_KEY] = new Map<string, McpExternalJob>()
  return g[GLOBAL_KEY]!
}

function eventMap(): Map<string, McpActivityEvent> {
  const g = globalThis as EventGlobal
  if (!(g[GLOBAL_EVENTS_KEY] instanceof Map)) g[GLOBAL_EVENTS_KEY] = new Map<string, McpActivityEvent>()
  return g[GLOBAL_EVENTS_KEY]!
}

export function isMcpActivityTab(value: unknown): value is McpActivityTab {
  return typeof value === 'string' && (ACTIVITY_TABS as readonly string[]).includes(value)
}

function pruneJobs(): Map<string, McpExternalJob> {
  const map = jobMap()
  const now = Date.now()
  for (const [id, job] of map) {
    if (!job || now - job.createdAt > JOB_TTL_MS) map.delete(id)
  }
  if (map.size > MAX_JOBS) {
    const oldest = [...map.values()].sort((a, b) => a.createdAt - b.createdAt).slice(0, map.size - MAX_JOBS)
    for (const job of oldest) map.delete(job.promptId)
  }
  return map
}

/** Запомнить MCP-задачу для показа в UI. Ошибки не должны ломать генерацию. */
export function recordMcpExternalJob(input: Omit<McpExternalJob, 'createdAt'> & { createdAt?: number }): void {
  try {
    const promptId = String(input.promptId || '').trim()
    if (!promptId) return
    const kind: McpJobKind = input.kind === 'image' || input.kind === 'asset'
      || input.kind === 'extend' || input.kind === 'refine' || input.kind === 'refine_photo'
      ? input.kind
      : 'video'
    const title = String(input.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
    const createdAt = typeof input.createdAt === 'number' && Number.isFinite(input.createdAt) ? input.createdAt : Date.now()
    const job: McpExternalJob = { promptId, kind, title, createdAt }
    if (typeof input.previewAspect === 'number' && Number.isFinite(input.previewAspect) && input.previewAspect > 0) {
      job.previewAspect = input.previewAspect
    }
    if (input.assetId) job.assetId = String(input.assetId).slice(0, 300)
    if (input.tool) job.tool = String(input.tool).slice(0, 80)
    if (input.settings) job.settings = String(input.settings).replace(/\r\n/g, '\n').trim().slice(0, 2000)
    if (isMcpActivityTab(input.tab)) job.tab = input.tab
    pruneJobs().set(promptId, job)
  } catch { /* объявление для UI — не критичная часть запуска */ }
}

export function listMcpExternalJobs(): McpExternalJob[] {
  return [...pruneJobs().values()].sort((a, b) => a.createdAt - b.createdAt).map((j) => ({ ...j }))
}

/** UI забрал объявления — больше их не отдаём (иначе после F5 появятся дубли). */
export function ackMcpExternalJobs(ids: unknown): number {
  if (!Array.isArray(ids)) return 0
  const map = pruneJobs()
  let removed = 0
  for (const raw of ids) {
    if (typeof raw !== 'string') continue
    if (map.delete(raw)) removed += 1
  }
  return removed
}

function pruneEvents(): Map<string, McpActivityEvent> {
  const map = eventMap()
  const now = Date.now()
  for (const [id, event] of map) {
    if (!event || now - event.createdAt > JOB_TTL_MS) map.delete(id)
  }
  if (map.size > MAX_EVENTS) {
    const oldest = [...map.values()].sort((a, b) => a.createdAt - b.createdAt).slice(0, map.size - MAX_EVENTS)
    for (const event of oldest) map.delete(event.id)
  }
  return map
}

/** (правка 1422) Запомнить действие агента, у которого нет задачи в очереди (например, отмену). */
export function recordMcpActivity(input: {
  message: string
  description?: string
  tab?: McpActivityTab
  createdAt?: number
  files?: McpFileChanges
}): string {
  try {
    const message = String(input.message || '').trim().slice(0, 300)
    if (!message) return ''
    const id = `ev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
    const event: McpActivityEvent = {
      id,
      message,
      createdAt: typeof input.createdAt === 'number' && Number.isFinite(input.createdAt) ? input.createdAt : Date.now(),
    }
    if (input.description) event.description = String(input.description).trim().slice(0, 2000)
    if (input.files) event.files = input.files
    if (isMcpActivityTab(input.tab)) event.tab = input.tab
    pruneEvents().set(id, event)
    return id
  } catch {
    return ''
  }
}

export function listMcpActivityEvents(): McpActivityEvent[] {
  return [...pruneEvents().values()].sort((a, b) => a.createdAt - b.createdAt).map((e) => ({ ...e }))
}

export function ackMcpActivityEvents(ids: unknown): number {
  if (!Array.isArray(ids)) return 0
  const map = pruneEvents()
  let removed = 0
  for (const raw of ids) {
    if (typeof raw !== 'string') continue
    if (map.delete(raw)) removed += 1
  }
  return removed
}

/** Полный сброс студии: список внешних уведомлений тоже очищается. */
export function clearMcpExternalJobs(): void {
  jobMap().clear()
  eventMap().clear()
}
