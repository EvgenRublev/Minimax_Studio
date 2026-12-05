import { NextRequest, NextResponse } from 'next/server'
import { existsSync } from 'fs'
import path from 'path'
import { getAppConfig } from '@/lib/app-config'
import {
  ASSET_KINDS,
  clampAssetCopies,
  clampAssetCrop,
  deleteRefMod,
  ensureRefmodsDir,
  listRefMods,
  refmodsDir,
  sanitizeInputName,
  upsertAssetIndex,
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
