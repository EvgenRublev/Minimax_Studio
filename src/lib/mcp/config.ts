/**
 * Настройки встроенного MCP-сервера студии (правка 1410).
 *
 * Хранятся отдельно от config.ini — в data/mcp.json. Это пользовательский
 * секрет и переключатель доступа, а не настройка пайплайна: полный сброс
 * стирает файл (MCP снова выключен, старый токен недействителен).
 *
 * Файл пишется атомарно (tmp + rename), чтобы обрыв на середине записи не
 * оставил обрезанный токен. Наружу токен отдаёт только локальный
 * /api/mcp/config (тот же Origin, тот же сетевой guard, что у остальных
 * настроек).
 */
import { createHash, randomBytes, timingSafeEqual } from 'crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'

export interface McpSettings {
  enabled: boolean
  token: string
  updatedAt: number
}

const MCP_SETTINGS_FILE = join(process.cwd(), 'data', 'mcp.json')
const TOKEN_RE = /^h3mcp_[A-Za-z0-9_-]{24,64}$/

function newToken(): string {
  // 24 случайных байта → 32 символа base64url; префикс делает токен узнаваемым
  return 'h3mcp_' + randomBytes(24).toString('base64url')
}

function sanitize(raw: unknown): McpSettings | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const token = typeof r.token === 'string' && TOKEN_RE.test(r.token) ? r.token : ''
  return {
    enabled: r.enabled === true && token.length > 0,
    token,
    updatedAt: typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : 0,
  }
}

export function readMcpSettings(): McpSettings {
  try {
    if (!existsSync(MCP_SETTINGS_FILE)) return { enabled: false, token: '', updatedAt: 0 }
    const parsed = sanitize(JSON.parse(readFileSync(MCP_SETTINGS_FILE, 'utf8')))
    return parsed ?? { enabled: false, token: '', updatedAt: 0 }
  } catch {
    // Битый/недочитанный файл = MCP выключен. Не роняем приложение из-за
    // пользовательского файла настроек.
    return { enabled: false, token: '', updatedAt: 0 }
  }
}

function writeMcpSettings(next: McpSettings): McpSettings {
  mkdirSync(dirname(MCP_SETTINGS_FILE), { recursive: true })
  const tmp = MCP_SETTINGS_FILE + '.tmp'
  writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 })
  try {
    renameSync(tmp, MCP_SETTINGS_FILE)
  } catch {
    // На Windows rename поверх существующего обычно работает; если нет —
    // убираем цель и пробуем ещё раз (тот же приём, что у app-config.ts).
    rmSync(MCP_SETTINGS_FILE, { force: true })
    renameSync(tmp, MCP_SETTINGS_FILE)
  }
  return next
}

/** Включить/выключить MCP. При первом включении создаётся токен. */
export function setMcpEnabled(enabled: boolean): McpSettings {
  const cur = readMcpSettings()
  const token = cur.token || newToken()
  return writeMcpSettings({ enabled, token, updatedAt: Date.now() })
}

/** Выпустить новый токен. Старый немедленно перестаёт работать. */
export function rotateMcpToken(): McpSettings {
  const cur = readMcpSettings()
  return writeMcpSettings({ enabled: cur.enabled, token: newToken(), updatedAt: Date.now() })
}

/** Удалить настройки MCP (полный сброс студии). */
export function clearMcpSettings(): void {
  rmSync(MCP_SETTINGS_FILE, { force: true })
  rmSync(MCP_SETTINGS_FILE + '.tmp', { force: true })
}

function sameToken(a: string, b: string): boolean {
  // Сравниваем хеши одинаковой длины: timingSafeEqual не падает на разной длине
  // и не выдаёт длину/содержимое токена по времени ответа.
  const ha = createHash('sha256').update(a, 'utf8').digest()
  const hb = createHash('sha256').update(b, 'utf8').digest()
  return timingSafeEqual(ha, hb)
}

/**
 * Проверка заголовка Authorization: Bearer <токен>.
 * Выключенный MCP не принимает даже правильный токен.
 */
export function isMcpBearerValid(authorization: string | null): boolean {
  const settings = readMcpSettings()
  if (!settings.enabled || !settings.token) return false
  if (!authorization) return false
  const match = /^Bearer\s+(.+?)\s*$/i.exec(authorization)
  if (!match) return false
  return sameToken(match[1], settings.token)
}

/**
 * Базовый URL локального веб-сервера студии — для внутренних вызовов из MCP.
 * Штатно это http://127.0.0.1:3000. BIND_HOST=0.0.0.0 слушает loopback тоже,
 * поэтому специально заменяем wildcard на 127.0.0.1. Если задан конкретный
 * LAN-адрес, ходим на него (сервер может быть привязан только к нему).
 */
export function getStudioBaseUrl(): string {
  const rawHost = (process.env.BIND_HOST || '').trim()
  let host = rawHost
  if (!host || host === '0.0.0.0' || host === '::' || host === '[::]') host = '127.0.0.1'
  if (host.includes(':') && !host.startsWith('[')) host = `[${host}]`
  const parsedPort = parseInt(process.env.PORT || '3000', 10)
  const port = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 3000
  return `http://${host}:${port}`
}

/** Полный URL MCP-эндпоинта для копирования в настройки внешнего агента. */
export function getMcpEndpointUrl(): string {
  return `${getStudioBaseUrl()}/api/mcp`
}

/** Версия студии из package.json (для serverInfo MCP и витрины настроек). */
export function getStudioVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as { version?: unknown }
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}
