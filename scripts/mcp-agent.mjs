#!/usr/bin/env node
/**
 * Тонкий MCP-клиент для агентов без встроенной поддержки MCP (правка 1410).
 *
 * Студия сама является MCP-сервером (Streamable HTTP, /api/mcp). Этот скрипт
 * говорит с ней по JSON-RPC 2.0 и не требует токена, пока запрос идёт на
 * loopback-адрес и в настройках студии включён тумблер «MCP-сервер».
 *
 * Примеры (из корня студии):
 *   runtime\node.exe scripts\mcp-agent.mjs tools
 *   runtime\node.exe scripts\mcp-agent.mjs call studio_status "{}"
 *   runtime\node.exe scripts\mcp-agent.mjs call studio_get_job "{\"job_id\":\"…\"}" --save-preview preview-01
 *   runtime\node.exe scripts\mcp-agent.mjs call studio_list_gallery "{\"limit\":5}"
 *
 * Переменные окружения (необязательно):
 *   MINIMAX_MCP_URL   — другой адрес MCP (по умолчанию http://127.0.0.1:3000/api/mcp)
 *   MINIMAX_MCP_TOKEN — Bearer-токен для подключения с другого устройства (BIND_HOST)
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const MCP_URL = (process.env.MINIMAX_MCP_URL || 'http://127.0.0.1:3000/api/mcp').trim()
const TOKEN = (process.env.MINIMAX_MCP_TOKEN || '').trim()
const PROTOCOL = '2025-06-18'
let nextId = 1

function headers() {
  const h = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  }
  if (TOKEN) h.Authorization = `Bearer ${TOKEN}`
  return h
}

/** Streamable HTTP может ответить JSON либо SSE-потоком с строками data:. */
function parseBody(text) {
  const trimmed = text.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return JSON.parse(trimmed)
  const dataLines = trimmed.split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter(Boolean)
  const messages = []
  for (const line of dataLines) {
    try { messages.push(JSON.parse(line)) } catch { /* пропускаем не-JSON строки */ }
  }
  if (!messages.length) throw new Error(`Не удалось разобрать ответ MCP: ${text.slice(0, 300)}`)
  return messages.find((m) => m && typeof m === 'object' && ('result' in m || 'error' in m)) ?? messages.at(-1)
}

export async function rpc(method, params) {
  const id = nextId++
  let res
  try {
    res = await fetch(MCP_URL, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      signal: AbortSignal.timeout(method === 'tools/call' && params?.name === 'studio_render_montage' ? 16 * 60_000
        : method === 'tools/call' && params?.name === 'studio_preview_montage' ? 160_000 : 120_000),
    })
  } catch (err) {
    throw new Error(`Студия недоступна по ${MCP_URL}: ${err instanceof Error ? err.message : String(err)}. Она запущена?`)
  }
  const text = await res.text()
  if (!res.ok) {
    let detail = text
    try {
      const data = JSON.parse(text)
      detail = data?.error?.message || data?.error || text
    } catch { /* текст как есть */ }
    if (res.status === 403) {
      detail += '\nПохоже, тумблер MCP выключен. Попросите пользователя включить: Настройки → MCP-сервер.'
    }
    throw new Error(`MCP HTTP ${res.status}: ${detail}`)
  }
  const body = parseBody(text)
  if (body?.error) throw new Error(`${body.error.code}: ${body.error.message}`)
  return body?.result
}

async function initialize() {
  await rpc('initialize', {
    protocolVersion: PROTOCOL,
    capabilities: {},
    clientInfo: { name: 'minimax-studio-agent-cli', version: '1.0.0' },
  })
}

function print(value) {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n')
}

export async function main([command, ...rest], output = print) {
  if (!command || command === '--help' || command === '-h') {
    output({
      usage: [
        'node scripts/mcp-agent.mjs tools',
        'node scripts/mcp-agent.mjs call <tool> [json-arguments]',
        'node scripts/mcp-agent.mjs call studio_get_job <json-arguments> --save-preview <new-directory>',
        'node scripts/mcp-agent.mjs call studio_get_gallery_item <json-arguments> --save-preview <new-directory>',
        'node scripts/mcp-agent.mjs call studio_preview_montage <json-arguments> --save-preview <new-directory>',
      ],
      url: MCP_URL,
      token_configured: Boolean(TOKEN),
    })
    return
  }

  await initialize()

  if (command === 'tools') {
    const result = await rpc('tools/list', {})
    output(result?.tools ?? [])
    return
  }

  if (command === 'call') {
    const name = rest[0]
    if (!name) throw new Error('Укажите имя инструмента: call <tool> [json-arguments]')
    let savePreview
    if (rest.at(-2) === '--save-preview') {
      if (!['studio_get_job', 'studio_get_gallery_item', 'studio_preview_montage'].includes(name) || !rest.at(-1)) {
        throw new Error('--save-preview доступен для studio_get_job, studio_get_gallery_item и studio_preview_montage, укажите новую папку')
      }
      savePreview = resolve(rest.pop())
      rest.pop()
    }
    let args = {}
    if (rest[1]) {
      try {
        args = JSON.parse(rest.slice(1).join(' '))
      } catch (err) {
        throw new Error(`Аргументы должны быть корректным JSON: ${err instanceof Error ? err.message : String(err)}`)
      }
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        throw new Error('Аргументы инструмента должны быть JSON-объектом, например {"job_id":"…"}')
      }
    }
    if (savePreview && name === 'studio_get_job') args.include_preview = true
    if (savePreview && name === 'studio_get_gallery_item') args.preview_frames ??= 4
    const result = await rpc('tools/call', { name, arguments: args })
    const images = result?.content?.filter((block) => block.type === 'image' && block.mimeType === 'image/jpeg')
    if (savePreview && images?.length && !result.isError) {
      await mkdir(savePreview, { mode: 0o700 })
      const paths = []
      for (const [i, image] of images.entries()) {
        const file = join(savePreview, `frame-${String(i + 1).padStart(2, '0')}.jpg`)
        await writeFile(file, Buffer.from(image.data, 'base64'), { flag: 'wx', mode: 0o600 })
        paths.push(file)
      }
      output({ ...result.structuredContent, preview_paths: paths })
    } else {
      output(result?.structuredContent ?? result)
    }
    if (result?.isError) process.exitCode = 1
    return
  }

  throw new Error(`Неизвестная команда «${command}». Используйте: tools | call <tool> [json]`)
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exitCode = 1
  })
}
