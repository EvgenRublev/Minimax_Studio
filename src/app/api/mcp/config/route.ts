import { NextResponse } from 'next/server'
import { POST as pickFolder } from '@/app/api/dialog/folder/route'
import {
  addMcpFolder,
  revokeMcpFolder,
  getMcpEndpointUrl,
  getStudioVersion,
  readMcpSettings,
  rotateMcpToken,
  setMcpEnabled,
} from '@/lib/mcp/config'
import { STUDIO_MCP_TOOL_NAMES } from '@/lib/mcp/tool-names'
import { st } from '@/lib/i18n/server'

export const dynamic = 'force-dynamic'

/**
 * Локальные настройки MCP из окна настроек студии (правка 1410).
 * GET  → { enabled, token, url, tools, folders, version }
 * POST → { action: 'enable' | 'disable' | 'rotate' | 'add-folder' | 'revoke-folder', id? } → тот же вид.
 *
 * Это не MCP-инструмент и не доступно внешнему агенту: маршрут живёт в том же
 * Origin/CSRF guard, что и остальные настройки. MCP-эндпоинт отдельно проверяет
 * Bearer-токен.
 */
function view() {
  const settings = readMcpSettings()
  return {
    enabled: settings.enabled,
    token: settings.token,
    url: getMcpEndpointUrl(),
    tools: [...STUDIO_MCP_TOOL_NAMES],
    folders: settings.folders ?? [],
    version: getStudioVersion(),
  }
}

export async function GET() {
  return NextResponse.json(view())
}

export async function POST(req: Request) {
  let action = ''
  let id = ''
  try {
    const body = (await req.json()) as { action?: unknown; id?: unknown }
    action = typeof body?.action === 'string' ? body.action : ''
    if (typeof body?.id === 'string') id = body.id
  } catch {
    return NextResponse.json({ error: st("Ожидался JSON") }, { status: 400 })
  }

  try {
    if (action === 'enable') setMcpEnabled(true)
    else if (action === 'disable') setMcpEnabled(false)
    else if (action === 'rotate') rotateMcpToken()
    else if (action === 'add-folder') {
      // Путь принимаем только от локального диалога, никогда из тела запроса.
      const result = await pickFolder(new Request(req.url, {
        method: 'POST', body: JSON.stringify({ title: st('Разрешить MCP-агентам менять и удалять файлы в выбранной папке и её подпапках') }),
      }))
      if (!result.ok) return result
      const { path } = await result.json()
      if (path) addMcpFolder(path)
    } else if (action === 'revoke-folder') revokeMcpFolder(id)
    else return NextResponse.json({ error: st("Неизвестное действие настроек MCP") }, { status: 400 })
    return NextResponse.json(view())
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return NextResponse.json(
      { error: st("Не удалось сохранить настройки MCP: {{p1}}", { p1: message }) },
      { status: 500 },
    )
  }
}
