import { NextResponse } from 'next/server'
import { ackMcpExternalJobs, listMcpExternalJobs } from '@/lib/mcp/jobs'
import { st } from '@/lib/i18n/server'

export const dynamic = 'force-dynamic'

/**
 * Внутренний канал UI: объявления о MCP-задачах (правка 1413).
 * GET  → { jobs: [{ promptId, kind, title, createdAt, previewAspect?, assetId? }] }
 * POST → { ack: string[] } — UI подтверждает, что задачи уже добавлены в очередь.
 *
 * Это не MCP-инструмент; доступ локальный, как у остальных API настроек.
 */
export async function GET() {
  return NextResponse.json(
    { jobs: listMcpExternalJobs() },
    { headers: { 'Cache-Control': 'no-store, no-cache, must-revalidate' } },
  )
}

export async function POST(req: Request) {
  try {
    const body = (await req.json()) as { ack?: unknown }
    return NextResponse.json({ ok: true, removed: ackMcpExternalJobs(body?.ack) })
  } catch {
    return NextResponse.json({ ok: false, error: st("Ожидался JSON") }, { status: 400 })
  }
}
