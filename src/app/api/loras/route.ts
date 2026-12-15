import { NextRequest, NextResponse } from 'next/server'
import fs from 'fs'
import path from 'path'
import {
  loadLoras,
  saveLoras,
  lorasDir,
  listLoraFiles,
  checkSafetensorsFile,
  checkLoraFile,
  isRefinerLoraName,
  resolveLoraFile,
  loraFileIsStudioOwn,
} from '@/lib/loras-config'
import { normalizeLoraName } from '@/lib/lora-name'
// (правка 1318) LoRA CodecOPSD исключена из панели LoRA (ставится графом сама).
import { isCodecRefsLoraName } from '@/lib/comfy/codec-refs'
import { comfyBusy } from '@/lib/vram-arbiter'
import {
  readFirstMultipartPart,
  MultipartParseError,
  type MultipartFilePart,
} from '@/lib/multipart-stream'
import { st as stT } from '@/lib/i18n/server'
import { localRequestGuard } from '@/lib/local-request-guard'

/**
 * GET /api/loras
 * Returns the list of available LoRAs (files in folder) merged with settings.
 */
export async function GET(req: NextRequest) {
  const blocked = localRequestGuard(req)
  if (blocked) return blocked
  // (правка 1377) Локальный файл с таким именем? См. diffusion-models/route.ts:
  // та же санитизация, что у POST; внешние коллекции здесь ни при чём.
  const checkName = req.nextUrl.searchParams.get('check')
  if (checkName !== null) {
    try {
      const safeName = path.basename(checkName).replace(/[\\/:*?"<>|]+/g, '_').trim()
      return NextResponse.json({
        exists: safeName ? fs.existsSync(path.join(lorasDir(), safeName)) : false,
      })
    } catch {
      return NextResponse.json({ exists: false })
    }
  }
  try {
    // (правка 1162) встроенных лор в студии нет: список — обычные пользовательские
    // лоры из loras.json (refiner-LoRA отсекает isRefinerLoraName).
    void req
    // (правка 1153) refiner-LoRA управляется ползунком «Детализация», не списком
    // (правка 1318) LoRA CodecOPSD ставится в граф автоматически при включённом
    // ускорении видео-референсов — в пользовательском списке её быть не должно.
    const files = listLoraFiles().filter((n) => !isRefinerLoraName(n) && !isCodecRefsLoraName(n))
    const settings = loadLoras()
    const settingsMap = new Map(settings.map((e) => [e.name, e]))

    // Build the response: all files with their settings.
    // (правка 1162) по умолчанию выключена ЛЮБАЯ лора: студия не включает сама ни одну.
    const result = files.map((name) => {
      const s = settingsMap.get(name)
      return {
        name,
        strength: s?.strength ?? 1.0,
        enabled: s?.enabled ?? false,
        trigger: s?.trigger ?? '',
        size: getFileSize(name),
        // (правка 1317) лора из внешней коллекции («Свои папки моделей»): её
        // файл студии не принадлежит, поэтому «Удалить» снимает только настройку.
        external: !loraFileIsStudioOwn(name),
      }
    })

    // (правка 89) Чистка «призраков»: записи, чьи файлы удалены вручную из
    // папки loras, больше не показываются и не должны оставаться в конфиге
    // (иначе generate-роут обязан фильтровать их по диску — что он и делает,
    // но мусор в loras.json копить незачем).
    // (правка 319) GET не мутирует файл без нужды: перезаписываем loras.json,
    // только если список реально ИЗМЕНИЛСЯ (сравнение по содержимому, а не
    // только по длине — имена/порядок тоже учитываем).
    // (правка 716) Если список файлов ПУСТ — ничего не чистим. listLoraFiles()
    // глотает любую ошибку чтения папки и возвращает [], поэтому при временно
    // недоступной папке (EBUSY/EACCES на Windows, переехал comfy_dir) prune
    // давал [] и saveLoras([]) СТИРАЛ все настройки LoRA (enabled/strength/
    // trigger) — безвозвратно.
    const fileSet = new Set(files)
    if (fileSet.size > 0) {
      // (правка 1046) Включённая повреждённая LoRA не доезжает до ComfyUI
      // (filterBrokenLoras), поэтому «вкл» в панели врал бы — гасим флаг.
      const broken = new Set(files.filter((n) => !checkLoraFile(n).ok))
      const pruned = settings
        .filter((e) => fileSet.has(e.name))
        .map((e) => (broken.has(e.name) && e.enabled ? { ...e, enabled: false } : e))
      const unchanged =
        pruned.length === settings.length &&
        pruned.every((e, i) => e === settings[i])
      if (!unchanged) {
        saveLoras(pruned)
      }
    }

    return NextResponse.json({ loras: result })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}

/**
 * POST /api/loras
 * Body: FormData with 'file' field (.safetensors)
 * Copies the file to the LoRAs folder and adds it to settings.
 *
 * (правка 103) Стриминг — то же, что в /api/comfy/diffusion-models
 * (правки 102/103): `req.formData()` буферизовал ВЕСЬ файл в RAM — на
 * больших LoRAs это OOM-ом убивало процесс ("догружается до 100 %, а
 * лоры нет"). Теперь тело разбирается потоково (@/lib/multipart-stream),
 * байты пишутся в .part-файл, затем атомарный rename. Память O(chunk).
 *
 * (правка 106) Тело запроса читается штатным reader'ом Web-потока
 * (req.body.getReader() внутри парсера) — так же, как рабочий роут
 * /api/upscale/upload; Readable.fromWeb больше не используется
 * (на больших загрузках он вызывал ECONNRESET под Next.js).
 */
export async function POST(req: NextRequest) {
  const blocked = localRequestGuard(req)
  if (blocked) return blocked
  let tmpDest = ''
  let part: MultipartFilePart | null = null
  try {
    const webBody = req.body
    if (!webBody) {
      return NextResponse.json({ error: 'Empty request body' }, { status: 400 })
    }

    // (правка 103) Заголовки части приходят первыми — имя файла известно
    // ДО передачи байтов: 400/409 отдаём до единого записанного байта.
    // (правка 106) req.body — Web-поток, парсер читает его штатным
    // reader'ом (без Readable.fromWeb) — как /api/upscale/upload.
    part = await readFirstMultipartPart(webBody, req.headers.get('content-type'))
    if (!part.filename) {
      abortUpload(part)
      return NextResponse.json({ error: 'No file provided' }, { status: 400 })
    }

    // Имя из multipart может содержать путь (..\..\model.safetensors) —
    // оставляем только базовое имя и выкидываем недопустимые для Windows
    // символы, иначе загрузка превращается в произвольную запись файла.
    const safeName = path.basename(part.filename).replace(/[\\/:*?"<>|]+/g, '_').trim()
    if (!safeName) {
      abortUpload(part)
      return NextResponse.json({ error: 'Invalid file name' }, { status: 400 })
    }
    const ext = path.extname(safeName).toLowerCase()
    if (ext !== '.safetensors') {
      abortUpload(part)
      return NextResponse.json({ error: 'Only .safetensors files are supported' }, { status: 400 })
    }

    const dir = lorasDir()
    fs.mkdirSync(dir, { recursive: true })
    const dest = path.join(dir, safeName)

    // Check name collision
    if (fs.existsSync(dest)) {
      abortUpload(part)
      return NextResponse.json({ error: `File "${safeName}" already exists in LoRAs folder` }, { status: 409 })
    }

    // (правка 103) Остаточный .part от неудачной загрузки чистим заранее.
    const stalePart = dest + '.part'
    if (fs.existsSync(stalePart)) {
      try { fs.unlinkSync(stalePart) } catch { /* ignore */ }
    }

    // (правка 103) Пишем потоково во временный .part, затем атомарный
    // rename — при сбое частичный файл не блокирует повторную загрузку.
    tmpDest = dest + '.part'
    const ws = fs.createWriteStream(tmpDest)
    await new Promise<void>((resolve, reject) => {
      ws.on('finish', resolve)
      ws.on('error', reject)
      part!.stream.on('error', reject)
      part!.stream.pipe(ws)
    })
    fs.renameSync(tmpDest, dest)
    tmpDest = '' // успех — cleanup не нужен

    // (правка 1046) Битый/недокачанный файл не должен попасть в список: ComfyUI
    // падает на его загрузке и обрывает ВСЮ генерацию уже после загрузки
    // моделей («The safetensors file is corrupt or invalid»). Проверяем шапку
    // здесь и удаляем брак — иначе он всплывёт только в логе ComfyUI.
    const check = checkSafetensorsFile(dest)
    if (!check.ok) {
      try { fs.unlinkSync(dest) } catch { /* ignore */ }
      return NextResponse.json(
        {
          error: stT("Файл не похож на .safetensors ({{p1}}). Загрузите LoRA заново.", {
            p1: check.reason ?? 'нет шапки',
          }),
        },
        { status: 400 },
      )
    }

    // Add to settings.
    // (правка 256) Только что ЗАГРУЖЕННАЯ лора включается сразу: загрузка —
    // само по себе намерение использовать (жалоба с YouTube «постоянно
    // забываю нажать включить»). Заводской сброс (resetLorasToDefaults)
    // (правка 1162) не включает ничего: встроенных лор в студии нет.
    const entries = loadLoras()
    entries.push({ name: safeName, strength: 1.0, enabled: true })
    saveLoras(entries)

    let size = 0
    try { size = fs.statSync(dest).size } catch { /* ignore */ }
    return NextResponse.json({ ok: true, name: safeName, size })
  } catch (err) {
    abortUpload(part)
    if (tmpDest) {
      try { fs.unlinkSync(tmpDest) } catch { /* ignore */ }
    }
    const msg = err instanceof Error ? err.message : String(err)
    if (err instanceof MultipartParseError) {
      return NextResponse.json({ error: msg }, { status: 400 })
    }
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}

/** (правка 103) Прерываем загрузку: клиент больше не читает тело. */
function abortUpload(part: MultipartFilePart | null): void {
  try { part?.stream.destroy() } catch { /* уже разрушен */ }
  try { part?.cancel() } catch { /* уже закрыт */ }
}

/**
 * PUT /api/loras
 * Body: { name: string, strength?: number, enabled?: boolean }
 * Updates LoRA settings.
 *
 * (правка 133) При смене enabled (вкл/выкл) автоматически сбрасывает патчи
 * ComfyUI (POST /free), чтобы избежать ошибки «shape ... invalid» при
 * повторном включении. Сброс идёт в фоне — не блокирует ответ.
 */
export async function PUT(req: NextRequest) {
  const blocked = localRequestGuard(req)
  if (blocked) return blocked
  try {
    const body = await req.json()
    const { strength, enabled, trigger } = body as { strength?: number; enabled?: boolean; trigger?: string }
    let { name } = body as { name: string }
    /* (правка 928 → 1317) Раньше требовалось ПЛОСКОЕ имя
       (`path.basename(name) !== name` — защита от «../../…/Local State»). Из-за
       этого лору из подпапки (`styles/my.safetensors`, штатная раскладка
       ComfyUI) было нельзя ни включить, ни настроить: GET её показывал, а PUT
       отвечал 400 «Invalid LoRA name» — «приложение видит, но не подключает».
       Теперь имя проверяется по существу (normalizeLoraName): относительный путь
       внутри папки LoRA, без «..», без буквы диска и без ведущих слэшей; выход
       за корень дополнительно отсекает resolveLoraFile/isInsideDir. */
    const normalized = normalizeLoraName(name)
    if (normalized === null) {
      return NextResponse.json({ error: 'Invalid LoRA name' }, { status: 400 })
    }
    name = normalized
    // (правка 1046) Включить повреждённую LoRA нельзя: ComfyUI упадёт на её
    // загрузке и оборвёт промпт. Причина — сразу в тосте, а не в логе.
    if (enabled === true) {
      const check = checkLoraFile(name)
      if (!check.ok) {
        return NextResponse.json(
          {
            error: stT("LoRA «{{p1}}» повреждена: {{p2}}. Удалите её и загрузите заново.", {
              p1: name,
              p2: check.reason ?? 'файл не читается',
            }),
          },
          { status: 400 },
        )
      }
    }

    const entries = loadLoras()
    let entry = entries.find((e) => e.name === name)
    if (!entry) {
      // (правка 1162) новая запись всегда выключена: ни одна лора не включается сама.
      entry = { name, strength: 1.0, enabled: false }
      entries.push(entry)
    }

    // (правка 133) Запоминаем предыдущее состояние для сброса патчей
    const wasEnabled = entry.enabled

    // (правка 309) Кламп унифицирован с UI-слайдером: −10…+10 (ComfyUI
    // LoraLoader поддерживает отрицательные силы — инверсия); серверный
    // 0…2 молча портил значения, выставленные слайдером.
    // (правка 716) Валидация типов: strength="abc" давал NaN
    // (Math.max(-10, NaN) → NaN → в JSON уходил null), а enabled="false"
    // (строка) — truthy, и LoRA молча включалась.
    if (strength !== undefined) {
      if (typeof strength !== 'number' || !Number.isFinite(strength)) {
        return NextResponse.json({ error: 'Invalid strength (must be a finite number)' }, { status: 400 })
      }
      entry.strength = Math.max(-10, Math.min(10, strength))
    }
    if (enabled !== undefined) {
      if (typeof enabled !== 'boolean') {
        return NextResponse.json({ error: 'Invalid enabled (must be a boolean)' }, { status: 400 })
      }
      entry.enabled = enabled
    }
    // (правка 320) trigger не строка → 400, а не 500 на .trim()
    if (trigger !== undefined) {
      if (typeof trigger !== 'string') {
        return NextResponse.json({ error: 'Invalid trigger' }, { status: 400 })
      }
      entry.trigger = trigger.trim()
    }
    saveLoras(entries)

    // (правка 133) Если enabled изменился — сбрасываем патчи ComfyUI.
    // Это предотвращает ошибку «shape ... invalid» при повторном включении
    // LoRA, когда ComfyUI кэширует патчи в RAM.
    // НО не во время генерации: unload_models посреди исполняющегося промпта
    // убивает задачу (OOM/model-missing). Проверяем занятость ComfyUI.
    if (enabled !== undefined && enabled !== wasEnabled) {
      const busy = await comfyBusy().catch(() => false)
      if (busy) {
        return NextResponse.json({
          ok: true,
          warning: stT("Патчи ComfyUI не сброшены: идёт генерация. Сброс произойдёт при следующем переключении."),
        })
      }
      const COMFY_URL = (process.env.COMFY_URL || 'http://127.0.0.1:8188').replace(/\/+$/, '')
      // fire-and-forget: не ждём ответа, не блокируем UI
      fetch(`${COMFY_URL}/free`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ unload_models: true, free_memory: true }),
        signal: AbortSignal.timeout(5_000),
      }).catch(() => { /* ComfyUI может быть недоступен — молча игнорируем */ })
    }

    return NextResponse.json({ ok: true })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}

/**
 * DELETE /api/loras
 * Body: { name: string, deleteFile?: boolean }
 * Removes LoRA from settings. If deleteFile=true, also deletes the file.
 */
export async function DELETE(req: NextRequest) {
  const blocked = localRequestGuard(req)
  if (blocked) return blocked
  try {
    const body = await req.json()
    const { deleteFile } = body as { deleteFile?: boolean }
    const name = normalizeLoraName((body as { name?: unknown }).name)
    // (правка 95) Лора удаляется наравне с остальными: файл исчезает
    // из папки → generate-роут сам не включит её в workflow.
    if (name === null) {
      return NextResponse.json({ error: 'Invalid LoRA name' }, { status: 400 })
    }

    // Remove from settings
    const entries = loadLoras()
    saveLoras(entries.filter((e) => e.name !== name))

    // Delete file if requested
    if (deleteFile) {
      /* (правка 1317) Файл ищем по полному относительному имени, а не по
         basename: лора из подпапки раньше удалялась «в никуда» (или, что хуже,
         в мусорку попадал одноимённый файл из корня). Наружу из папки LoRA
         выход запрещён (resolveLoraFile + isInsideDir), а файлы внешних
         коллекций («Свои папки моделей») студия не удаляет вовсе — там живёт
         чужая библиотека; для них снимается только запись в настройках. */
      if (loraFileIsStudioOwn(name)) {
        const target = resolveLoraFile(name)
        if (target) {
          try { fs.unlinkSync(target) } catch { /* файл мог быть занят — запись всё равно снята */ }
        }
      }
    }

    return NextResponse.json({ ok: true })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}

/* ─── helper ─── */
function getFileSize(name: string): number {
  try {
    // (правка 928) стат только внутри папки LoRA / заявленных внешних папок —
    // это делает resolveLoraFile (isInsideDir), а не basename: с правки 1317
    // имя может быть относительным (`styles/my.safetensors`).
    const full = resolveLoraFile(name)
    if (!full) return 0
    return fs.statSync(full).size
  } catch {
    return 0
  }
}
