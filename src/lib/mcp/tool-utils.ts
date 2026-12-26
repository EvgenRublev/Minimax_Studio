/**
 * Общие обёртки инструментов MCP (правка 1430).
 *
 * Вынесено из tools.ts, чтобы новые модули (монтаж, доска, кинотека, обучение)
 * строили ответы в том же формате — `content` + `structuredContent` — и не
 * импортировали ядро генерации. Поведение совпадает с прежним один в один.
 */
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/server'
import { StudioApiError } from './internal-api'

export type Payload = Record<string, unknown>
export type ToolImage = { data: string; mimeType: string }

export const READ_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
}

export const WRITE_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
}

/** Удаление/очистка: идемпотентно, но старое состояние стирается. */
export const DESTRUCTIVE_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function jsonResult(data: Payload, images: ToolImage[] = []): CallToolResult {
  const content: CallToolResult['content'] = [{ type: 'text', text: JSON.stringify(data) }]
  for (const img of images) {
    content.push({ type: 'image', data: img.data, mimeType: img.mimeType })
  }
  return { content, structuredContent: data }
}

export function toolError(err: unknown): CallToolResult {
  const message = errorText(err)
  const data: Payload = { error: message }
  if (err instanceof StudioApiError) data.http_status = err.status
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
    structuredContent: data,
  }
}

/** Обёртка вызова: синхронные и асинхронные обработчики одинаково. */
export async function runTool(fn: () => CallToolResult | Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn()
  } catch (err) {
    return toolError(err)
  }
}

/** ms → ISO-8601; нечисловые/NaN значения → null (как у карточек галереи). */
export function isoFromMs(ms: number | null | undefined): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null
  const d = new Date(ms)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

/** Округление до миллисекунд — таймлайн отдаёт агенту без 0.30000000000004. */
export function sec3(n: number): number {
  return Math.round(Math.max(0, Number.isFinite(n) ? n : 0) * 1000) / 1000
}