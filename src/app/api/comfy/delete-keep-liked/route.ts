import { NextRequest, NextResponse } from 'next/server'
import { promises as fs } from 'fs'
import path from 'path'
import { getAppConfig } from '@/lib/app-config'
import { deleteThumbsFor } from '@/lib/thumb'
import { mediaKey, planPrune, type PruneEntry } from '@/lib/gallery-prune'

/**
 * POST /api/comfy/delete-keep-liked  (правка 1330)
 * Body: { keepFiles?: Array<{ filename: string; subfolder?: string }> }
 *
 * «Удалить всё кроме избранного» (Настройки → Сброс): обход output ComfyUI,
 * где удаляется ВСЯКАЯ работа-файл, кроме:
 *   • отмеченной звёздочкой — флаг liked в сайдкаре .meta.json (тот же, что
 *     ставит /api/comfy/like);
 *   • той, на что лежит карточка «Доски» — keepFiles приходит с клиента,
 *     стор доски клиентский и сервер про карточки не знает.
 * У удаляемого файла уходят вместе с ним: сайдкар, .latent из meta.latent_file
 * (та же защита пути, что у /api/comfy/delete) и кэш превью .thumbs.
 * Папка latents/ работы-файлами НЕ считается (чистится через мету родителя),
 * сами папки output остаются.
 */
export const dynamic = 'force-dynamic'

/** Рекурсивный обход: все FILE-пути относительно root (rel через path.sep). */
async function walkFiles(root: string, rel: string, out: string[]): Promise<void> {
  const abs = rel ? path.join(root, rel) : root
  let entries
  try {
    entries = await fs.readdir(abs, { withFileTypes: true })
  } catch {
    return // папки нет / занята — просто не трогаем
  }
  for (const ent of entries) {
    const nextRel = rel ? rel + path.sep + ent.name : ent.name
    if (ent.isDirectory()) {
      // (правка 1330) latents — не работы: живут, пока жив их mp4 (meta.latent_file)
      if (ent.name === 'latents') continue
      await walkFiles(root, nextRel, out)
    } else if (ent.isFile()) {
      out.push(nextRel)
    }
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as { keepFiles?: unknown }
    // (правка 1330) Ключи «работ на доске» — сравнение с ключами обхода output.
    const board = new Set<string>()
    if (Array.isArray(body.keepFiles)) {
      for (const it of body.keepFiles) {
        const o = it as { filename?: unknown; subfolder?: unknown }
        if (o && typeof o.filename === 'string' && o.filename) {
          board.add(mediaKey(typeof o.subfolder === 'string' ? o.subfolder : '', o.filename))
        }
      }
    }
    const outputRoot = path.resolve(getAppConfig().outputDir || '')
    if (!outputRoot) {
      return NextResponse.json({ error: 'Output dir is not configured' }, { status: 500 })
    }

    const rels: string[] = []
    await walkFiles(outputRoot, '', rels)

    const entries: PruneEntry[] = []
    for (const rel of rels) {
      const name = path.basename(rel)
      // Сайдкары и временные записи — не работы: идут вместе с файлом-родителем
      if (name.endsWith('.meta.json') || name.endsWith('.meta.json.tmp')) continue
      const dir = path.dirname(rel)
      const subfolder = dir === '.' || dir === '' ? '' : dir.split(path.sep).join('/')
      // (правка 1330) Звёздочка читается ДО решения: битого/нет сайдкара —
      // не избранное (та же позиция, что у /api/comfy/like)
      let liked = false
      try {
        const raw = await fs.readFile(path.join(outputRoot, rel) + '.meta.json', 'utf-8')
        const meta = JSON.parse(raw) as { liked?: unknown }
        liked = meta.liked === true
      } catch { /* сайдкара нет / битый — не избранное */ }
      entries.push({
        key: mediaKey(subfolder, name),
        liked,
        onBoard: board.has(mediaKey(subfolder, name)),
      })
    }

    const plan = planPrune(entries)
    const norm = (x: string) => (process.platform === 'win32' ? x.toLowerCase() : x)
    let deleted = 0
    for (const key of plan.deleteKeys) {
      const target = path.resolve(outputRoot, ...key.split('/').filter(Boolean))
      // (правка 350) цель строго внутри output/ — чужие ключи не трогаем
      if (!target.startsWith(outputRoot + path.sep)) continue
      const name = path.basename(target)
      const relDir = path.relative(outputRoot, path.dirname(target))
      const subfolder = relDir === '' || relDir === '.' ? '' : relDir.split(path.sep).join('/')
      // Мету читаем ДО удаления сайдкара (урок правки 391): latent_file
      let latentFile: string | null = null
      try {
        const metaRaw = await fs.readFile(target + '.meta.json', 'utf-8')
        const meta = JSON.parse(metaRaw) as { latent_file?: unknown }
        if (typeof meta.latent_file === 'string' && meta.latent_file) latentFile = meta.latent_file
      } catch { /* нет меты — латента нет */ }
      let removed = false
      try {
        await fs.unlink(target)
        removed = true
      } catch { /* файл исчез между обходом и удалением */ }
      await fs.unlink(target + '.meta.json').catch(() => {})
      if (removed && latentFile) {
        const latentPath = path.resolve(outputRoot, latentFile)
        if (
          norm(latentPath) !== norm(outputRoot) &&
          norm(latentPath).startsWith(norm(outputRoot) + path.sep)
        ) {
          await fs.unlink(latentPath).catch(() => {})
        }
      }
      if (removed) {
        // (правка 355) Кэш превью удалённого файла
        await deleteThumbsFor(`output_${subfolder ? subfolder + '_' : ''}${name}`)
        deleted += 1
      }
    }
    return NextResponse.json({ ok: true, deleted, kept: plan.keepKeys.length })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}
