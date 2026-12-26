import { NextResponse } from 'next/server'
import { localRequestGuard } from '@/lib/local-request-guard'
import { isStateDoc, readState, readStateMeta, writeState } from '@/lib/state-store'
import { st } from '@/lib/i18n/server'

export const dynamic = 'force-dynamic'

/**
 * /api/state — ревизионное хранилище состояния «Монтажа» и «Доски».
 *
 *   GET  /api/state?doc=montage             → { ok, snapshot: {rev,updatedAt,data}|null }
 *   GET  /api/state?doc=montage&meta=1      → { ok, meta: {rev,updatedAt}|null }
 *   PUT  { doc, data, baseRev? }            → { ok, snapshot } | 409 { ok:false, conflict:true, snapshot }
 *
 * Доступ только с локального хоста (localRequestGuard): как и остальные
 * локальные API студии, loopback-запросы MCP-инструментов проходят без Origin.
 */
export async function GET(req: Request) {
  const blocked = localRequestGuard(req)
  if (blocked) return blocked

  const url = new URL(req.url)
  const doc = url.searchParams.get('doc')
  if (!isStateDoc(doc)) {
    return NextResponse.json({ ok: false, error: st("Неизвестный документ состояния") }, { status: 400 })
  }
  if (url.searchParams.get('meta') === '1') {
    return NextResponse.json({ ok: true, meta: readStateMeta(doc) })
  }
  return NextResponse.json({ ok: true, snapshot: readState(doc) })
}

export async function PUT(req: Request) {
  const blocked = localRequestGuard(req)
  if (blocked) return blocked

  let body: { doc?: unknown; data?: unknown; baseRev?: unknown }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ ok: false, error: st("Ожидался JSON") }, { status: 400 })
  }
  if (!isStateDoc(body?.doc)) {
    return NextResponse.json({ ok: false, error: st("Неизвестный документ состояния") }, { status: 400 })
  }
  if (body.data === undefined || body.data === null || typeof body.data !== 'object') {
    return NextResponse.json({ ok: false, error: st("Нет данных состояния") }, { status: 400 })
  }
  const baseRev = typeof body.baseRev === 'number' && Number.isFinite(body.baseRev) ? Math.floor(body.baseRev) : undefined
  const result = await writeState(body.doc, body.data, baseRev)
  if (!result.ok) {
    if (result.reason === 'conflict') {
      return NextResponse.json(
        { ok: false, conflict: true, error: st("Документ изменён в другом месте"), snapshot: result.snapshot },
        { status: 409 },
      )
    }
    return NextResponse.json({ ok: false, error: st("Слишком большой документ состояния") }, { status: 413 })
  }
  return NextResponse.json({ ok: true, snapshot: result.snapshot })
}
