import { NextResponse } from 'next/server'
import { promises as fs } from 'fs'
import path from 'path'
import { getAppConfig, resetConfigToDefaults } from '@/lib/app-config'
import { resetLorasToDefaults } from '@/lib/loras-config'
import { writeExtraModelPathsYaml } from '@/lib/extra-model-paths'
import { clearInflight } from '@/lib/inflight-journal'
import { clearAllMirrors } from '@/lib/settings-mirror' // (правка 804)
import { purgeRefModLibrary } from '@/lib/refmod-config' // (правка 1230)
import { stopLlm } from '@/lib/llm-runner'
import { stopStt } from '@/lib/stt-runner'
import { clearMcpExternalJobs } from '@/lib/mcp/jobs'
import { st } from '@/lib/i18n/server'

export const dynamic = 'force-dynamic'

/**
 * POST /api/reset/full — полный сброс «как с завода» (серверная часть).
 *
 * (полный сброс) Удаляет ВСЁ, что создал пользователь:
 *   • ComfyUI/input          — референсы, кадры, загрузки
 *   • ComfyUI/output         — сгенерированные видео и .meta.json
 *   • ComfyUI/temp           — временные файлы ComfyUI
 *   • data/chat-attachments  — вложения чатов ассистента
 *   • data/upscale-*         — входы/выходы апскейла
 *   • upscale/outputs|jobs|logs — результаты и журналы апскейла
 *   • ComfyUI/models/refmods + data/refmods.json — библиотека «Ассетов»
 *     (правка 1230): сами ассеты студия создаёт из загрузок пользователя,
 *     а превью живут в input/
 *   • .local-input           — офлайн-загрузки
 *   • data/assistant-chats.json, data/inflight-generate.json — чаты и журнал задач
 *   • ComfyUI/user         — логи ComfyUI (содержат промпты), comfyui.db,
 *                            воркфлоу, кэш менеджера (занятые файлы
 *                            обнуляются — см. purgeComfyUserDir)
 *   • start_error.log        — лог запуска (может содержать текст промптов)
 *   • data/loras.json        — настройки LoRA → заводские
 *   • data/mcp.json          — (правка 1410) настройки MCP: сервер выключен, токен отозван
 *   • ComfyUI/extra_model_paths.yaml — внешние папки моделей → пусто
 *   • config/config.ini      — настройки → заводские
 *
 * Сами каталоги сохраняются (удаляется только содержимое), поэтому
 * ComfyUI и приложение продолжают работать без переустановки.
 * Модели, custom_nodes и код программы НЕ трогаются — кроме models/refmods:
 * это не скачанные модели, а RefMod-кодировки, которые студия собрала из
 * загрузок пользователя (правка 1230).
 *
 * Клиентская часть (localStorage, Zustand-сторы, очередь ComfyUI)
 * очищается в settings-dialog.tsx.
 */

/** Рекурсивно очищает содержимое каталога. Возвращает число удалённых элементов. */
async function cleanDirectory(dir: string): Promise<{ deleted: number; error?: string }> {
  try {
    await fs.stat(dir)
  } catch {
    return { deleted: 0 } // каталога нет — уже пусто
  }

  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch (e) {
    return { deleted: 0, error: e instanceof Error ? e.message : String(e) }
  }

  let deleted = 0
  const failed: string[] = []
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    try {
      await fs.rm(full, { recursive: true, force: true })
      deleted++
    } catch (e) {
      failed.push(`${entry.name}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return { deleted, error: failed.length ? failed.join('; ') : undefined }
}

/**
 * (полный сброс) ComfyUI/user — внутренние данные ComfyUI: логи (содержат
 * тексты промптов пользователя), comfyui.db, сохранённые воркфлоу, кэш
 * менеджера нод. Активный лог и БД заперты работающим ComfyUI — удаляем всё,
 * что не занято, а занятые ФАЙЛЫ обнуляем (truncate работает даже у открытых
 * на запись логов): тексты промптов исчезают, ComfyUI пересоздаёт файлы
 * в полном виде после перезапуска программы.
 */
async function purgeComfyUserDir(
  dir: string,
): Promise<{ deleted: number; truncated: number; failed: string[] }> {
  const out = { deleted: 0, truncated: 0, failed: [] as string[] }
  let entries: import('fs').Dirent[]
  try {
    await fs.stat(dir)
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return out // каталога нет — уже пусто
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    try {
      await fs.rm(full, { recursive: true, force: true })
      out.deleted++
    } catch {
      if (entry.isFile()) {
        try {
          await fs.writeFile(full, '')
          out.truncated++
          continue
        } catch { /* ниже — в failed */ }
      }
      out.failed.push(entry.name)
    }
  }
  return out
}

/** Удаляет файл, если он есть. Возвращает 1 при удалении, иначе 0. */
async function removeFile(file: string): Promise<number> {
  try {
    await fs.unlink(file)
    return 1
  } catch {
    return 0
  }
}

/**
 * (правка 1230) Просим ComfyUI выгрузить модели ПОЗДНО: загруженный RefMod
 * ядро держит как mmap-секцию, и такой файл Windows не отдаёт на удаление.
 * Отказ не фатален — purgeRefModLibrary кладёт незакрытые файлы в очередь
 * дозачистки, а её поднимает src/instrumentation.ts на следующем старте.
 */
async function releaseComfyModels(): Promise<void> {
  const url = (process.env.COMFY_URL || 'http://127.0.0.1:8188').replace(/\/+$/, '')
  try {
    await fetch(`${url}/free`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unload_models: true, free_memory: true }),
      signal: AbortSignal.timeout(8_000),
    })
    // /free асинхронен на стороне ComfyUI: даю ему секунду отпустить файлы
    await new Promise((r) => setTimeout(r, 1000))
  } catch { /* ComfyUI не запущен — держать нечего */ }
}

export async function POST(req: Request) {

  // (правка 926) Вторая линия защиты от «drive-by» сброса (первая — CSRF-guard
  // в src/proxy.ts): сервер требует явный токен подтверждения в теле.
  let body: { confirm?: unknown } = {}
  try {
    body = (await req.json()) as { confirm?: unknown }
  } catch {
    /* не JSON — провалим проверку ниже */
  }
  if (body.confirm !== 'RESET') {
    return NextResponse.json({ error: st("Требуется подтверждение: body confirm=\"RESET\"") }, { status: 400 })
  }
  const cwd = process.cwd()
  // Конфиг читаем ДО сброса: пути input/output берутся из текущего backend,
  // а не из заводского (у пользователя может быть своя папка ComfyUI).
  const cfg = getAppConfig()

  // errors — то, из-за чего сброс нельзя считать полным (остались файлы);
  // warnings — некритичные сбои (сервис не остановился, YAML не переписался).
  const errors: string[] = []
  const warnings: string[] = []
  const details: Record<string, number> = {}
  let deleted = 0

  // 1) Останавливаем локальные модели, чтобы отпустили файлы и VRAM.
  //    Ошибки не фатальны: сброс данных важнее.
  try {
    await stopLlm()
  } catch (e) {
    warnings.push(`LLM: ${e instanceof Error ? e.message : String(e)}`)
  }
  try {
    await stopStt()
  } catch (e) {
    warnings.push(`STT: ${e instanceof Error ? e.message : String(e)}`)
  }

  // 2) Каталоги с пользовательским контентом.
  const dirs: Array<[string, string]> = [
    ['ComfyUI/input', cfg.inputDir],
    ['ComfyUI/output', cfg.outputDir],
    ['ComfyUI/temp', path.join(cfg.comfyCore, 'temp')],
    ['data/chat-attachments', path.join(cwd, 'data', 'chat-attachments')],
    ['data/upscale-input', path.join(cwd, 'data', 'upscale-input')],
    ['data/upscale-output', path.join(cwd, 'data', 'upscale-output')],
    ['upscale/outputs', path.join(cwd, 'upscale', 'outputs')],
    ['upscale/jobs', path.join(cwd, 'upscale', 'jobs')],
    ['upscale/logs', path.join(cwd, 'upscale', 'logs')],
    ['.local-input', path.join(cwd, '.local-input')],
  ]
  for (const [label, dir] of dirs) {
    const r = await cleanDirectory(dir)
    details[label] = r.deleted
    deleted += r.deleted
    if (r.error) errors.push(`${label}: ${r.error}`)
  }

  // 2.5) ComfyUI/user — логи с промптами пользователя, comfyui.db,
  //      воркфлоу, кэш менеджера. Занятые файлы обнуляются, а не удаляются
  //      (см. purgeComfyUserDir): сбои идут в warnings, а не errors — сброс
  //      не считается неполным из-за работающего ComfyUI; после перезапуска
  //      программы папка пересоздаётся чистой.
  const user = await purgeComfyUserDir(path.join(cfg.comfyCore, 'user'))
  deleted += user.deleted + user.truncated
  details['ComfyUI/user'] = user.deleted + user.truncated
  if (user.failed.length) {
    warnings.push(
      `ComfyUI/user (заняты работающим ComfyUI, обнулятся после перезапуска): ${user.failed.join(', ')}`,
    )
  }

  // 2.6) (правка 1230) Библиотека «Ассетов» (RefMod): сами .safetensors и наш
  //      индекс data/refmods.json. Без этого шага после сброса оставались
  //      ПУСТЫЕ карточки: превью ассета живёт в input/ (её чистит шаг 2), а
  //      файл ассета и запись индекса — нет; описания и типа такой карточка
  //      тоже не несёт. Загруженный ассет ComfyUI держит как mmap-секцию,
  //      поэтому сначала просим /free, а что не отдалось — уходит в очередь
  //      дозачистки; её поднимает retryPendingRefModPurge на следующем старте.
  await releaseComfyModels()
  try {
    const assets = purgeRefModLibrary()
    deleted += assets.deleted
    details['ComfyUI/models/refmods'] = assets.deleted
    if (assets.failed.length) {
      warnings.push(
        `Ассеты (файлы заняты работающим ComfyUI, удалятся после перезапуска программы): ${assets.failed.join(', ')}`,
      )
    }
  } catch (e) {
    errors.push(`Ассеты: ${e instanceof Error ? e.message : String(e)}`)
  }

  // 3) Файлы с пользовательскими данными.
  const files = [
    path.join(cwd, 'data', 'assistant-chats.json'),
    path.join(cwd, 'data', 'assistant-chats.json.tmp'),
    path.join(cwd, 'data', 'inflight-generate.json'),
    path.join(cwd, 'data', 'mcp.json'),
    path.join(cwd, 'data', 'mcp.json.tmp'),
    path.join(cwd, 'start_error.log'),
  ]
  for (const f of files) {
    deleted += await removeFile(f)
  }
  // Журнал inflight мог быть пересоздан параллельным запросом — чистим ещё раз.
  clearInflight()
  clearMcpExternalJobs()

  // 4) LoRA и внешние папки моделей → заводские (до сброса config.ini,
  //    чтобы пути брались из фактического backend).
  try {
    resetLorasToDefaults()
  } catch (e) {
    warnings.push(`LoRA: ${e instanceof Error ? e.message : String(e)}`)
  }
  try {
    writeExtraModelPathsYaml([])
  } catch (e) {
    warnings.push(`extra_model_paths: ${e instanceof Error ? e.message : String(e)}`)
  }

  // 5) Настройки → заводские.
  try {
    resetConfigToDefaults()
  } catch (e) {
    errors.push(`config.ini: ${e instanceof Error ? e.message : String(e)}`)
  }

  // (правка 804) Серверное зеркало клиентских настроек (data/settings/*.json).
  // Если его не удалить, следующий старт восстановит настройки из зеркала и
  // «заводской сброс» отменится сам собой.
  try {
    clearAllMirrors()
  } catch (e) {
    warnings.push(`settings-mirror: ${e instanceof Error ? e.message : String(e)}`)
  }

  return NextResponse.json({
    ok: errors.length === 0,
    deleted,
    details,
    errors,
    warnings,
  })
}
