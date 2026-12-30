import { NextResponse } from 'next/server'
import { localRequestGuard } from '@/lib/local-request-guard'
import { st } from '@/lib/i18n/server'
import {
  MontageProjectError,
  montageProjectsResponse,
  runMontageProjectAction,
} from '@/lib/montage-projects'

export const dynamic = 'force-dynamic'

/**
 * /api/montage/projects — файловые проекты «Монтажа» (правка 1458).
 *
 *   GET  /api/montage/projects        → список + полный снимок активного проекта
 *   GET  /api/montage/projects?meta=1 → список + rev/updatedAt активного проекта
 *   POST { action: 'create'|'select'|'rename'|'duplicate'|'delete', … }
 *
 * Доступ только с локального хоста, как и у остальных локальных API студии.
 */
export async function GET(req: Request) {
  const blocked = localRequestGuard(req)
  if (blocked) return blocked
  const metaOnly = new URL(req.url).searchParams.get('meta') === '1'
  return NextResponse.json(montageProjectsResponse(metaOnly))
}

export async function POST(req: Request) {
  const blocked = localRequestGuard(req)
  if (blocked) return blocked

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ ok: false, error: st('Ожидался JSON') }, { status: 400 })
  }
  try {
    return NextResponse.json(await runMontageProjectAction(body))
  } catch (e) {
    if (e instanceof MontageProjectError) {
      return NextResponse.json({ ok: false, error: e.message }, { status: e.status })
    }
    return NextResponse.json({ ok: false, error: st('Не удалось изменить проекты монтажа') }, { status: 500 })
  }
}
