import { NextResponse } from 'next/server'
import {
  ackMcpActivityEvents,
  ackMcpExternalJobs,
  listMcpActivityEvents,
  listMcpExternalJobs,
} from '@/lib/mcp/jobs'
import { st } from '@/lib/i18n/server'

export const dynamic = 'force-dynamic'

/**
 * Внутренний канал UI: объявления о MCP-задачах (правка 1413).
 * GET  → { jobs: [{ promptId, kind, title, createdAt, previewAspect?, assetId?, tool?, settings?, tab? }],
 *           events: [{ id, message, description?, tab?, createdAt }] }
 * POST → { ack: string[], event_ack?: string[] } — UI подтверждает, что задачи/события показаны.
 *
 * Это не MCP-инструмент; доступ локальный, как у остальных API настроек.
 */
export async function GET() {
  return NextResponse.json(
    { jobs: listMcpExternalJobs(), events: listMcpActivityEvents() },
    { headers: { 'Cache-Control': 'no-store, no-cache, must-revalidate' } },
  )
}

export async function POST(req: Request) {
  try {
    const body = (await req.json()) as { ack?: unknown; event_ack?: unknown }
    return NextResponse.json({
      ok: true,
      removed: ackMcpExternalJobs(body?.ack),
      removed_events: ackMcpActivityEvents(body?.event_ack),
    })
  } catch {
    return NextResponse.json({ ok: false, error: st("Ожидался JSON") }, { status: 400 })
  }
}
