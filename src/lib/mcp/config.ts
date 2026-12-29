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
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'fs'
import { dirname, isAbsolute, join, parse, relative, sep } from 'path'
import { homedir } from 'os'
import { getAppConfig } from '../app-config'

export interface McpFolder { id: string; path: string }

export interface McpSettings {
  enabled: boolean
  token: string
  updatedAt: number
  folders?: McpFolder[]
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
    folders: Array.isArray(r.folders) ? r.folders.filter((f) => f && typeof f.path === 'string' && isAbsolute(f.path)
      && typeof f.id === 'string' && /^folder_[a-f0-9]{16}$/.test(f.id)) : [],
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
  return writeMcpSettings({ ...cur, enabled, token, updatedAt: Date.now() })
}

/** Выпустить новый токен. Старый немедленно перестаёт работать. */
export function rotateMcpToken(): McpSettings {
  const cur = readMcpSettings()
  return writeMcpSettings({ ...cur, token: newToken(), updatedAt: Date.now() })
}

/** (правка 1452) Только каталоги, выбранные владельцем через системное окно. */
function inside(parent: string, child: string) {
  const rel = relative(parent, child)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

export function checkedExternalFolder(dir: string): string {
  if (!isAbsolute(dir) || !statSync(dir).isDirectory()) throw new Error('Выберите папку проекта')
  const root = realpathSync.native(dir)
  const home = homedir()
  const cfg = getAppConfig()
  const protectedDirs = [process.cwd(), cfg.comfyRoot, cfg.comfyCore, cfg.outputDir,
    process.env.SystemRoot, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData,
    process.env.APPDATA, process.env.LOCALAPPDATA, join(home, '.ssh'), join(home, '.config')]
  if (root === parse(root).root || inside(root, home) || protectedDirs.some((d) => {
    if (!d) return false
    const p = existsSync(d) ? realpathSync.native(d) : d
    return inside(root, p) || inside(p, root)
  })) throw new Error('Выберите отдельную папку проекта вне системных каталогов, студии и ComfyUI')
  return root
}

export function addMcpFolder(dir: string): void {
  const path = checkedExternalFolder(dir)
  const cur = readMcpSettings()
  const folders = cur.folders ?? []
  if (!cur.enabled) throw new Error('MCP-сервер выключен')
  if (folders.some((f) => inside(f.path, path) || inside(path, f.path))) throw new Error('Папка уже доступна или содержит доступную папку')
  const id = `folder_${randomBytes(8).toString('hex')}`
  writeMcpSettings({ ...cur, folders: [...folders, { id, path }], updatedAt: Date.now() })
}

export function revokeMcpFolder(id: string): void {
  const cur = readMcpSettings()
  writeMcpSettings({ ...cur, folders: (cur.folders ?? []).filter((f) => f.id !== id), updatedAt: Date.now() })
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
