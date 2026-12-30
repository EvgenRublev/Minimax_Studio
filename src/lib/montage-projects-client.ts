/** Клиент файловых проектов «Монтажа» (/api/montage/projects). */
import type {
  MontageProjectAction,
  MontageProjectsMetaResponse,
  MontageProjectsResponse,
} from './montage-projects-shared'

async function responseError(res: Response): Promise<string> {
  try {
    const json = (await res.json()) as { error?: unknown }
    if (typeof json?.error === 'string' && json.error) return json.error
  } catch { /* пустой ответ */ }
  return `HTTP ${res.status}`
}

export function fetchMontageProjects(metaOnly?: false, timeoutMs?: number): Promise<MontageProjectsResponse>
export function fetchMontageProjects(metaOnly: true, timeoutMs?: number): Promise<MontageProjectsMetaResponse>
export function fetchMontageProjects(
  metaOnly: boolean,
  timeoutMs?: number,
): Promise<MontageProjectsResponse | MontageProjectsMetaResponse>
export async function fetchMontageProjects(
  metaOnly = false,
  timeoutMs = 5000,
): Promise<MontageProjectsResponse | MontageProjectsMetaResponse> {
  const res = await fetch(`/api/montage/projects${metaOnly ? '?meta=1' : ''}`, {
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(await responseError(res))
  const json = (await res.json()) as Partial<MontageProjectsResponse> | null
  if (!json?.ok || !Array.isArray(json.projects) || typeof json.activeId !== 'string' && json.activeId !== null) {
    throw new Error('Не удалось прочитать проекты монтажа')
  }
  return json as MontageProjectsResponse | MontageProjectsMetaResponse
}

export async function postMontageProjectAction(
  action: MontageProjectAction,
  timeoutMs = 12000,
): Promise<MontageProjectsResponse> {
  let res: Response
  try {
    res = await fetch('/api/montage/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(action),
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    throw new Error(e instanceof Error ? e.message : String(e))
  }
  if (!res.ok) throw new Error(await responseError(res))
  const json = (await res.json()) as Partial<MontageProjectsResponse> | null
  if (!json?.ok || !Array.isArray(json.projects) || typeof json.activeId !== 'string' && json.activeId !== null) {
    throw new Error('Сервер вернул некорректный список проектов')
  }
  return json as MontageProjectsResponse
}
