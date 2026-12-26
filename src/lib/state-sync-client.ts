/**
 * Клиентский доступ к /api/state (документы «Монтаж» и «Доска»).
 * Общий для обоих синков: чтение снимка/меты и запись с проверкой ревизии.
 */

export type StateDocName = 'montage' | 'board'

export interface ClientStateSnapshot<T = unknown> {
  rev: number
  updatedAt: number
  data: T
}

export type PutStateResult<T = unknown> =
  | { ok: true; snapshot: ClientStateSnapshot<T> }
  | { ok: false; conflict: true; snapshot: ClientStateSnapshot<T> | null }
  | { ok: false; conflict: false; error: string }

export async function fetchStateSnapshot<T = unknown>(doc: StateDocName, timeoutMs = 8000): Promise<ClientStateSnapshot<T> | null> {
  const res = await fetch(`/api/state?doc=${encodeURIComponent(doc)}`, {
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(`state ${doc}: HTTP ${res.status}`)
  const json = (await res.json()) as { ok?: boolean; snapshot?: ClientStateSnapshot<T> | null }
  const snap = json?.snapshot
  if (!snap || typeof snap.rev !== 'number' || !Number.isFinite(snap.rev)) return null
  return snap
}

export async function fetchStateMeta(
  doc: StateDocName,
  timeoutMs = 5000,
): Promise<{ rev: number; updatedAt: number } | null> {
  const res = await fetch(`/api/state?doc=${encodeURIComponent(doc)}&meta=1`, {
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(`state meta ${doc}: HTTP ${res.status}`)
  const json = (await res.json()) as { ok?: boolean; meta?: { rev?: number; updatedAt?: number } | null }
  const meta = json?.meta
  if (!meta || typeof meta.rev !== 'number' || !Number.isFinite(meta.rev)) return null
  return { rev: meta.rev, updatedAt: typeof meta.updatedAt === 'number' ? meta.updatedAt : 0 }
}

export async function putStateDoc<T = unknown>(
  doc: StateDocName,
  data: unknown,
  baseRev?: number,
  timeoutMs = 12000,
): Promise<PutStateResult<T>> {
  let res: Response
  try {
    res = await fetch('/api/state', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ doc, data, baseRev }),
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    return { ok: false, conflict: false, error: e instanceof Error ? e.message : String(e) }
  }
  let json: { ok?: boolean; error?: string; conflict?: boolean; snapshot?: ClientStateSnapshot<T> | null } = {}
  try {
    json = (await res.json()) as typeof json
  } catch { /* пустой ответ */ }
  if (res.status === 409) {
    const snap = json?.snapshot && typeof json.snapshot.rev === 'number' ? json.snapshot : null
    return { ok: false, conflict: true, snapshot: snap }
  }
  if (!res.ok || !json?.ok || !json.snapshot) {
    return { ok: false, conflict: false, error: typeof json?.error === 'string' ? json.error : `HTTP ${res.status}` }
  }
  return { ok: true, snapshot: json.snapshot }
}
