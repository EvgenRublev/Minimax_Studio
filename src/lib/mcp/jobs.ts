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

export type McpJobKind = 'video' | 'image' | 'asset'

export interface McpExternalJob {
  promptId: string
  kind: McpJobKind
  /** Промпт для видео/картинки или название ассета. */
  title: string
  createdAt: number
  previewAspect?: number
  /** Для kind='asset' — id будущего ассета (для вкладки «Ассеты»). */
  assetId?: string
}

const GLOBAL_KEY = '__h3_mcp_external_jobs_v1'
const JOB_TTL_MS = 6 * 60 * 60 * 1000
const MAX_JOBS = 200

type JobGlobal = typeof globalThis & { [GLOBAL_KEY]?: Map<string, McpExternalJob> }

function jobMap(): Map<string, McpExternalJob> {
  const g = globalThis as JobGlobal
  if (!(g[GLOBAL_KEY] instanceof Map)) g[GLOBAL_KEY] = new Map<string, McpExternalJob>()
  return g[GLOBAL_KEY]!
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
    const kind: McpJobKind = input.kind === 'image' || input.kind === 'asset' ? input.kind : 'video'
    const title = String(input.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
    const createdAt = typeof input.createdAt === 'number' && Number.isFinite(input.createdAt) ? input.createdAt : Date.now()
    const job: McpExternalJob = { promptId, kind, title, createdAt }
    if (typeof input.previewAspect === 'number' && Number.isFinite(input.previewAspect) && input.previewAspect > 0) {
      job.previewAspect = input.previewAspect
    }
    if (input.assetId) job.assetId = String(input.assetId).slice(0, 300)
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

/** Полный сброс студии: список внешних уведомлений тоже очищается. */
export function clearMcpExternalJobs(): void {
  jobMap().clear()
}
