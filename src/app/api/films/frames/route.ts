/**
 * (правка 1357) Кинотека — добор кадров существующего фильма.
 *
 * POST /api/films/frames — multipart: `folder` + `frames` (файлы с
 * компьютера). Имена чистятся так же, как при добавлении фильма
 * (safeFileName из film-library.ts), коллизии с уже имеющимися кадрами
 * разрешаются суффиксами; meta.images дополняется хвостом. Кадров
 * «задним числом» не переставляет — новый материал встаёт в конец.
 */
import fs from 'fs'
import path from 'path'
import type { NextRequest } from 'next/server'
import { filmLibraryRoot, safeFileName, type FilmMeta } from '@/lib/film-library'

export const dynamic = 'force-dynamic'

/** Расширения кадров, которые библиотека принимает (то, что показывает <img>). */
const IMAGE_EXT = /\.(jpe?g|png|webp|gif|bmp)$/i

export async function POST(req: NextRequest) {
  const form = await req.formData().catch(() => null)
  if (!form) return Response.json({ error: 'bad_form' }, { status: 400 })

  const folder = String(form.get('folder') ?? '').trim()
  if (!folder) return Response.json({ error: 'no_folder' }, { status: 400 })

  const root = path.resolve(filmLibraryRoot())
  const target = path.resolve(root, folder)
  const rel = path.relative(root, target)
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    return Response.json({ error: 'no_folder' }, { status: 400 })
  }

  const metaPath = path.join(target, 'meta.json')
  let meta: FilmMeta
  try {
    meta = JSON.parse(await fs.promises.readFile(metaPath, 'utf-8')) as FilmMeta
  } catch {
    return Response.json({ error: 'no_film' }, { status: 404 })
  }
  if (!Array.isArray(meta.images)) meta.images = []

  const entries = form.getAll('frames')
  const files = entries.filter(
    (e): e is File =>
      typeof e === 'object' && e !== null &&
      typeof (e as File).arrayBuffer === 'function' &&
      typeof (e as File).name === 'string',
  )
  if (!files.length) return Response.json({ error: 'no_frames' }, { status: 400 })

  // Имена не должны столкнуться с уже лежащими кадрами — те же суффиксы,
  // что у добавления фильма.
  const taken = new Set(meta.images.map((n) => String(n).toLowerCase()))
  const prepared: { name: string; file: File }[] = []
  for (const f of files) {
    const name = safeFileName(f.name)
    if (!IMAGE_EXT.test(name)) return Response.json({ error: 'bad_file' }, { status: 400 })
    const stem = name.replace(IMAGE_EXT, '')
    const ext = name.slice(stem.length)
    let candidate = name
    let n = 2
    while (taken.has(candidate.toLowerCase())) {
      candidate = `${stem}-${n}${ext}`
      n++
    }
    taken.add(candidate.toLowerCase())
    prepared.push({ name: candidate, file: f })
  }

  const added: string[] = []
  for (const p of prepared) {
    const buf = Buffer.from(await p.file.arrayBuffer())
    if (!buf.length) continue
    await fs.promises.writeFile(path.join(target, p.name), buf)
    meta.images.push(p.name)
    added.push(p.name)
  }
  if (!added.length) return Response.json({ error: 'no_frames' }, { status: 400 })

  await fs.promises.writeFile(metaPath, JSON.stringify(meta, null, 2), 'utf-8')
  return Response.json({ folder, count: added.length, images: meta.images }, { status: 201 })
}