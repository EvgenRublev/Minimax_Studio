import { NextRequest, NextResponse } from 'next/server'
import { existsSync } from 'fs'
import fs from 'fs'
import path from 'path'
import { getAppConfig } from '@/lib/app-config'
import {
  ASSET_KINDS,
  clampAssetCopies,
  clampAssetCrop,
  deleteRefMod,
  deleteRefModFolder,
  ensureRefmodsDir,
  listRefMods,
  moveRefModToFolder,
  listRefmodFolders,
  normalizeFolderPath,
  refmodsDir,
  renameRefModFolder,
  sanitizeFolderName,
  sanitizeInputName,
  upsertAssetIndex,
  walkRefmodFiles,
  type AssetKind,
} from '@/lib/refmod-config'
import { refmodNodesAvailable } from '@/lib/comfy/refmod-nodes'
import { localRequestGuard } from '@/lib/local-request-guard'
import { st } from '@/lib/i18n/server'

/**
 * (правка 1175) GET /api/refmods — библиотека «Ассетов» (RefMod).
 *
 * Отдаёт файлы из `<comfyCore>/models/refmods` (обход с подпапками), обогащённые
 * нашим индексом `data/refmods.json` (тип, подпись, превью) и метаданными из
 * заголовка самого `.safetensors` (токены, режим, concept_type). Отдельно
 * сообщается, доступны ли ноды RefMod-пака в текущем ядре: без них вкладка
 * работает как просмотр, но создание и применение в графах недоступны.
 */
export async function GET(req: NextRequest) {
  const blocked = localRequestGuard(req)
  if (blocked) return blocked

  ensureRefmodsDir()
  const assets = listRefMods()
  const nodesAvailable = await refmodNodesAvailable()
  return NextResponse.json({
    assets,
    // (правка 1340) каталоги с диска: пустые папки видны сразу после создания
    folders: listRefmodFolders(),
    nodesAvailable,
    dir: refmodsDir(),
    kinds: ASSET_KINDS,
  })
}

/**
 * PATCH /api/refmods — правка пользовательской меты (тип, название, описание,
 * превью и его кроп, повтор). Сами веса не трогаются: `description`/`concept_type`
 * внутри файла остаются как при создании, а здесь живёт то, что нужно только
 * галерее.
 *
 * (правка 1180) Превью — отдельная картинка в ComfyUI input/, которая НИ В ЧЁМ
 * не участвует при генерации: ни в загрузчике пака, ни в ноде извлечения. Её
 * можно выбрать свою и обрезать; оригинал до кропа хранится отдельно
 * (`previewSource`), чтобы повторный кроп начинался с целой картинки.
 */
export async function PATCH(req: NextRequest) {
  const blocked = localRequestGuard(req)
  if (blocked) return blocked

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: st('Несчитываемое тело запроса') }, { status: 400 })
  }
  const b = body as {
    id?: unknown
    title?: unknown
    kind?: unknown
    description?: unknown
    preview?: unknown
    previewSource?: unknown
    previewCrop?: unknown
    copies?: unknown
  }
  if (typeof b?.id !== 'string' || !b.id) {
    return NextResponse.json({ error: st('Не передан идентификатор ассета') }, { status: 400 })
  }

  const patch: Parameters<typeof upsertAssetIndex>[1] = {}
  if (typeof b.title === 'string') patch.title = b.title.trim().slice(0, 80)
  if (typeof b.description === 'string') patch.description = b.description.trim().slice(0, 500)
  if (typeof b.kind === 'string' && (ASSET_KINDS as string[]).includes(b.kind)) patch.kind = b.kind as AssetKind
  // (правка 1176) повтор ассета правится здесь же, где имя/тип/описание
  if (b.copies !== undefined) patch.copies = clampAssetCopies(b.copies)
  // (правка 1180) превью и его кроп. Имя — только basename и только существующий
  // файл в input/: карточка рисует его через /api/comfy/file?type=input, и
  // «обещать» картинку, которой нет, нельзя.
  if (b.preview !== undefined) {
    const name = sanitizeInputName(b.preview)
    if (name) {
      const abs = path.join(getAppConfig().inputDir, name)
      if (!existsSync(abs)) {
        return NextResponse.json({ error: st('Нет этого файла превью в папке входов ComfyUI') }, { status: 400 })
      }
    }
    patch.preview = name
    // кроп без оригинала теряет смысл: запоминаем, с чего кроить в следующий раз
    if (b.previewSource === undefined && !patch.previewSource) patch.previewSource = name
  }
  if (b.previewSource !== undefined) patch.previewSource = sanitizeInputName(b.previewSource)
  if (b.previewCrop !== undefined) patch.previewCrop = clampAssetCrop(b.previewCrop) ?? undefined

  upsertAssetIndex(b.id, patch)
  const asset = listRefMods().find((a) => a.id === b.id)
  if (!asset) return NextResponse.json({ error: st('Ассет не найден') }, { status: 404 })
  return NextResponse.json({ asset })
}

/**
 * POST /api/refmods — папки библиотеки (правка 1309).
 *
 * Папка — это обычный подкаталог models/refmods: id ассета и есть относительный
 * путь, поэтому операции над папками — это переезды файлов + переезд записей
 * индекса. Тело:
 *  • {action:'create', name} — завести папку в текущей (folder, '' = корень);
 *  • {action:'rename', from, name} — переименовать папку со всем содержимым;
 *  • {action:'delete', folder, withAssets} — снести папку; withAssets=false —
 *    ассеты уезжают в корень, а не удаляются;
 *  • {action:'move', id, folder} — drag&drop карточки в папку/из папки.
 */
export async function POST(req: NextRequest) {
  const blocked = localRequestGuard(req)
  if (blocked) return blocked

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: st('Несчитываемое тело запроса') }, { status: 400 })
  }
  const b = body as { action?: unknown; name?: unknown; folder?: unknown; from?: unknown; id?: unknown; withAssets?: unknown }
  const action = typeof b?.action === 'string' ? b.action : ''

  if (action === 'create') {
    const name = sanitizeFolderName(typeof b.name === 'string' ? b.name : '')
    if (!name) return NextResponse.json({ error: st('Некорректное имя папки') }, { status: 400 })
    const parent = normalizeFolderPath(b.folder ?? '')
    if (parent === null) return NextResponse.json({ error: st('Некорректное имя папки') }, { status: 400 })
    const dir = refmodsDir()
    ensureRefmodsDir()
    const abs = path.join(dir, parent, name)
    const rel = path.relative(dir, abs)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return NextResponse.json({ error: st('Некорректное имя папки') }, { status: 400 })
    }
    if (existsSync(abs)) return NextResponse.json({ error: st('Папка с таким именем уже есть') }, { status: 409 })
    try {
      fs.mkdirSync(abs, { recursive: true })
    } catch (e) {
      return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 })
    }
    // (правка 1340) свежий список каталогов: новая папка видна сразу,
    // даже пустая
    return NextResponse.json({ ok: true, folder: parent ? `${parent}/${name}` : name, folders: listRefmodFolders() })
  }

  if (action === 'rename') {
    const name = sanitizeFolderName(typeof b.name === 'string' ? b.name : '')
    const from = normalizeFolderPath(b.from)
    if (!name || from === null || !from) {
      return NextResponse.json({ error: st('Некорректное имя папки') }, { status: 400 })
    }
    const parent = path.posix.dirname(from)
    const to = normalizeFolderPath(parent === '.' || parent === '' ? name : `${parent}/${name}`)
    if (to === null) return NextResponse.json({ error: st('Некорректное имя папки') }, { status: 400 })
    const res = renameRefModFolder(from, to)
    if (!res.ok) {
      return NextResponse.json({ error: st(res.error ?? 'Не удалось переименовать папку') }, { status: 400 })
    }
    return NextResponse.json({ ok: true, folder: to, moved: res.moved, assets: listRefMods(), folders: listRefmodFolders() })
  }

  if (action === 'delete') {
    const folder = normalizeFolderPath(b.folder)
    if (!folder) return NextResponse.json({ error: st('Нельзя удалить корень библиотеки') }, { status: 400 })
    const withAssets = b.withAssets !== false
    if (!withAssets) {
      // «только папку»: содержимое (включая вложенные папки) переезжает в корень
      const dir = refmodsDir()
      const abs = path.join(dir, folder)
      if (!existsSync(abs)) return NextResponse.json({ error: st('Папка не найдена') }, { status: 404 })
      let moved = 0
      for (const rel of walkRefmodFiles(abs)) {
        const id = `${folder}/${rel.replace(/\.safetensors$/i, '')}`
        const r = moveRefModToFolder(id, '')
        if (!r.ok) return NextResponse.json({ error: st(r.error ?? 'Не удалось перенести ассеты из папки') }, { status: 500 })
        moved++
      }
      // вложенные пустые (или с чужими файлами) папки снимает deleteRefModFolder
      const rm = deleteRefModFolder(folder, false)
      if (!rm.ok) return NextResponse.json({ error: st(rm.error ?? 'Не удалось удалить папку') }, { status: 500 })
      return NextResponse.json({ ok: true, moved, assets: listRefMods(), folders: listRefmodFolders() })
    }
    const res = deleteRefModFolder(folder, true)
    if (!res.ok) {
      return NextResponse.json({ error: st(res.error ?? 'Не удалось удалить папку') }, { status: 500 })
    }
    return NextResponse.json({ ok: true, deleted: res.deleted, assets: listRefMods(), folders: listRefmodFolders() })
  }

  if (action === 'move') {
    if (typeof b?.id !== 'string' || !b.id) {
      return NextResponse.json({ error: st('Не передан идентификатор ассета') }, { status: 400 })
    }
    const folder = normalizeFolderPath(b.folder ?? '')
    if (folder === null) return NextResponse.json({ error: st('Некорректное имя папки') }, { status: 400 })
    const res = moveRefModToFolder(b.id, folder)
    if (!res.ok) {
      return NextResponse.json({ error: st(res.error ?? 'Не удалось перенести ассет') }, { status: 500 })
    }
    return NextResponse.json({ ok: true, id: res.newId, assets: listRefMods(), folders: listRefmodFolders() })
  }

  return NextResponse.json({ error: st('Неизвестное действие с папкой') }, { status: 400 })
}

/**
 * DELETE /api/refmods — удаляет файл ассета из models/refmods и запись индекса.
 * Пользовательские исходники (input/) не трогаем: они могут быть нужны галерее.
 */
export async function DELETE(req: NextRequest) {
  const blocked = localRequestGuard(req)
  if (blocked) return blocked

  let id = ''
  try {
    const body = (await req.json()) as { id?: unknown }
    if (typeof body?.id === 'string') id = body.id
  } catch {
    id = new URL(req.url).searchParams.get('id') ?? ''
  }
  if (!id) return NextResponse.json({ error: st('Не передан идентификатор ассета') }, { status: 400 })

  const res = deleteRefMod(id)
  if (!res.ok) {
    // st() прозрачен для технических сообщений fs (ключа в каталоге нет —
    // строка уходит как есть), но «некорректное имя ассета» переводит.
    return NextResponse.json({ error: st(res.error ?? 'Не удалось удалить ассет') }, { status: 500 })
  }
  return NextResponse.json({ ok: true, assets: listRefMods() })
}
