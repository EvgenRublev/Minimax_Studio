/**
 * Встроенный MCP-сервер студии (Streamable HTTP, stateless; правка 1410).
 *
 * URL: http://127.0.0.1:3000/api/mcp
 * Доступ: пока переключатель в настройках выключен, эндпоинт отвечает 403.
 * Включённый тумблер открывает его локальным агентам без токена (loopback).
 * Для подключения с другого устройства (LAN-режим BIND_HOST) нужен
 * Authorization: Bearer <токен из настроек → MCP-сервер>. Сетевой
 * Host/Origin guard действует как у всего приложения (proxy.ts): браузерные
 * страницы не могут дёргать MCP напрямую.
 */
import { createMcpHandler } from 'mcp-handler'
import { getStudioVersion, isMcpBearerValid, readMcpSettings } from '@/lib/mcp/config'
import { registerBoardTools } from '@/lib/mcp/board-tools'
import { registerFilmLearnTools } from '@/lib/mcp/film-learn-tools'
import { registerMontageTools } from '@/lib/mcp/montage-tools'
import { registerStudioTools } from '@/lib/mcp/tools'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const handler = createMcpHandler(
  (server) => {
    registerStudioTools(server)
    registerMontageTools(server)
    registerBoardTools(server)
    registerFilmLearnTools(server)
  },
  {
    serverInfo: { name: 'minimax-h3-studio', version: getStudioVersion() },
    instructions:
      'Встроенный MCP-сервер MiniMax H3 Studio. Сначала вызовите studio_status и studio_get_options. ' +
      'Правило: если пользователь явно не попросил изменить конкретную настройку — не передавай её и используй значения по умолчанию (настройки студии); меняй только то, что запрошено явно. ' +
      'studio_generate_video, studio_generate_image, studio_extend_video и studio_refine принимают все настройки вкладок «Генерация», «Изображения», «Продление» и Refine ' +
      '(ползунки, галочки, режимы внимания и памяти, апскейлеры, тайлы) и возвращают job_id; опрашивайте studio_get_job до статуса done/error. ' +
      'Каждое действие агента с настройками видно пользователю в центре уведомлений (колокольчик) и в общей очереди; кнопка «Открыть» в уведомлении ведёт на нужную вкладку. ' +
      'Ссылки на референсы — item_id из studio_list_gallery или абсолютный путь к файлу. ' +
      'Инструменты меняют состояние только при вызовах generate/extend/refine/create/cancel и правках монтажа/доски. ' +
      'Монтаж: studio_get_montage → add/update shot/layer/audio → studio_render_montage (синхронная сборка, до ~15 мин). ' +
      'Доска: studio_get_board → add/update/remove/move/order/select, вид и настройки; правки доезжают до вкладки «Доска» в реальном времени. ' +
      'Кинотека: studio_list_films → studio_get_film (кадры с описанием и превью). Обучение: studio_get_learn → studio_read_learn.',
    telemetry: false,
  },
)

function authGate(req: Request): Response | null {
  const settings = readMcpSettings()
  if (!settings.enabled) {
    return Response.json(
      { error: 'MCP-сервер выключен в настройках студии (Настройки → MCP-сервер).' },
      { status: 403 },
    )
  }
  // Локальный агент на этом же компьютере: тумблер уже является разрешением,
  // отдельный токен не нужен. Так агент может подключиться сам, без ручной
  // настройки. Loopback определяется по Host (proxy.ts уже отклонил чужие
  // имена/DNS-rebinding).
  let host = (req.headers.get('host') || '').toLowerCase()
  if (!host) {
    // В реальном HTTP/1.1 Host обязателен; для адаптеров без него берём хост
    // из URL запроса. Сетевой guard всё равно проверяет Host до этого места.
    try { host = new URL(req.url).host.toLowerCase() } catch { /* останется пустым → нужен токен */ }
  }
  const hostname = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0]
  if (hostname === 'localhost' || hostname === '[::1]' || hostname.startsWith('127.')) return null
  if (!isMcpBearerValid(req.headers.get('authorization'))) {
    return Response.json(
      { error: 'Для подключения с другого устройства нужен заголовок Authorization: Bearer <токен из настроек MCP-сервера>.' },
      { status: 401, headers: { 'WWW-Authenticate': 'Bearer realm="MiniMax H3 Studio"' } },
    )
  }
  return null
}

async function handleMcp(req: Request): Promise<Response> {
  const blocked = authGate(req)
  if (blocked) return blocked
  return handler(req)
}

export async function POST(req: Request): Promise<Response> {
  return handleMcp(req)
}

export async function GET(req: Request): Promise<Response> {
  return handleMcp(req)
}
