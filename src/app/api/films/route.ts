/**
 * (правка 1352) «Кинотека» — список фильмов и добавление нового.
 *
 * GET  → все фильмы с метаданными (data/film-library/<фильм>/meta.json).
 * POST → редактор фильма (правка 1353): multipart-форма — название и кадры
 *        с компьютера пользователя. Фильм регистрируется папкой с meta.json;
 *        никакого внешнего ресурса и ссылок — кадры грузит сам юзер.
 * PATCH → (правка 1356/1357) запись полей фильма: { folder, title?, year?,
 *          description?, tags?, images? } — что пришло, то и пишется;
 *          images сверяется с файлами на диске (перестановка/удаление кадров).
 * DELETE → (правка 1357) удаление фильма целиком: ?folder=… — папка с
 *          кадрами и meta.json, в том числе стандартные фильмы.
 */
import fs from 'fs'
import path from 'path'
import type { NextRequest } from 'next/server'
import {
  filmLibraryRoot,
  listFilms,
  normalizeFrameInfoMap,
  normalizeTags,
  safeFileName,
  sanitizeFolderName,
  type FilmMeta,
} from '@/lib/film-library'

export const dynamic = 'force-dynamic'

/** Расширения кадров, которые библиотека принимает (то, что показывает <img>). */
const IMAGE_EXT = /\.(jpe?g|png|webp|gif|bmp)$/i

export async function GET() {
  return Response.json({ films: await listFilms() })
}

export async function POST(req: NextRequest) {
  const form = await req.formData().catch(() => null)
  if (!form) return Response.json({ error: 'bad_form' }, { status: 400 })

  const title = String(form.get('title') ?? '').trim()
  if (!title) return Response.json({ error: 'no_title' }, { status: 400 })

  const entries = form.getAll('frames')
  const files = entries.filter(
    (e): e is File =>
      typeof e === 'object' && e !== null &&
      typeof (e as File).arrayBuffer === 'function' &&
      typeof (e as File).name === 'string',
  )
  if (!files.length) return Response.json({ error: 'no_frames' }, { status: 400 })

  // Сначала весь список имён (расширение + коллизии), потом запись: папка не
  // остаётся с половиной кадров из-за битого файла в середине списка.
  const taken = new Set<string>()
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

  const folder = sanitizeFolderName(title, 0)
  const dir = path.join(filmLibraryRoot(), folder)
  if (fs.existsSync(path.join(dir, 'meta.json'))) {
    return Response.json({ error: 'exists' }, { status: 409 })
  }
  // Папка создаётся ДО записи кадров: у нового фильма каталога ещё нет,
  // иначе первый writeData падает на ENOENT.
  await fs.promises.mkdir(dir, { recursive: true })

  const images: string[] = []
  for (const p of prepared) {
    const buf = Buffer.from(await p.file.arrayBuffer())
    if (!buf.length) continue
    await fs.promises.writeFile(path.join(dir, p.name), buf)
    images.push(p.name)
  }
  if (!images.length) return Response.json({ error: 'no_frames' }, { status: 400 })

  const meta: FilmMeta = {
    title,
    year: 0,
    credits: [],
    description: '', // (правка 1357) описание добавляет пользователь в редакторе
    source: '',
    added: new Date().toISOString().slice(0, 10),
    images,
    tags: [], // (правка 1356) тэги добавляет пользователь на экране фильма
  }
  await fs.promises.writeFile(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf-8')

  return Response.json({ folder, count: images.length }, { status: 201 })
}

/**
 * (правка 1356/1357/1361) PATCH → запись полей фильма: { folder, title?,
 * year?, description?, tags?, images?, frameInfo? }. Пишется только то,
 * что пришло; meta.json читается целиком, меняется нужное, пишется
 * обратно. Folder проверяется на выход за корень (те же правила, что у
 * filmFramePath). images — новый порядок/состав кадров: имена сверяются
 * с файлами на диске. frameInfo (правка 1361) — точечная запись описаний
 * кадров: { "<имя кадра>": { content, style, colorGrading, lighting,
 * composition } } (правка 1362: content — что происходит в кадре;
 * описания на английском, идут в промпт);
 * ключ сверяется со списком кадров фильма, стёртое описание удаляет запись.
 */
export async function PATCH(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as {
    folder?: unknown
    title?: unknown
    year?: unknown
    description?: unknown
    tags?: unknown
    images?: unknown
    frameInfo?: unknown
  } | null
  if (!body || typeof body.folder !== 'string' || !body.folder.trim()) {
    return Response.json({ error: 'no_folder' }, { status: 400 })
  }

  const root = path.resolve(filmLibraryRoot())
  const target = path.resolve(root, body.folder)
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

  if (typeof body.title === 'string' && body.title.trim()) {
    meta.title = body.title.replace(/\s+/g, ' ').trim().slice(0, 200)
  }
  if (body.year !== undefined) {
    const y = Math.round(Number(body.year))
    if (Number.isFinite(y)) meta.year = Math.min(Math.max(y, 0), 2100)
  }
  if (typeof body.description === 'string') {
    meta.description = body.description.trim().slice(0, 4000)
  }
  if (body.tags !== undefined) meta.tags = normalizeTags(body.tags)
  if (body.frameInfo !== undefined) {
    // (правка 1361) Точечная запись описаний кадров: ключ — имя файла
    // кадра; чужие имена отбрасываются, стёртое описание удаляет запись.
    const incoming = normalizeFrameInfoMap(body.frameInfo)
    const known = new Set((meta.images ?? []).map((n) => String(n)))
    const current = normalizeFrameInfoMap(meta.frameInfo)
    for (const [name, info] of Object.entries(incoming)) {
      if (!known.has(name)) continue
      if (info.content || info.style || info.colorGrading || info.lighting || info.composition) {
        current[name] = info
      } else {
        delete current[name]
      }
    }
    meta.frameInfo = current
  }
  if (Array.isArray(body.images)) {
    // Порядок и состав кадров — целиком: имя сверяется с файлами на диске,
    // дубликаты и выдуманные имена отбрасываются.
    let onDisk: string[] = []
    try {
      onDisk = await fs.promises.readdir(target)
    } catch { /* папка нечитаема — состав кадров не изменится */ }
    const available = new Set(onDisk)
    const seen = new Set<string>()
    const next: string[] = []
    for (const raw of body.images) {
      if (typeof raw !== 'string') continue
      const name = path.basename(raw)
      if (!available.has(name) || seen.has(name)) continue
      seen.add(name)
      next.push(name)
    }
    meta.images = next
  }

  await fs.promises.writeFile(metaPath, JSON.stringify(meta, null, 2), 'utf-8')
  return Response.json({ folder: body.folder, meta })
}

/**
 * (правка 1357) DELETE → удаление фильма целиком: ?folder=… — папка с
 * кадрами и meta.json. Стандартные фильмы (Dark Shadows) удаляются так же,
 * как пользовательские: каталог на диске — единственный источник правды.
 */
export async function DELETE(req: NextRequest) {
  const folder = new URL(req.url).searchParams.get('folder') ?? ''
  if (!folder.trim()) return Response.json({ error: 'no_folder' }, { status: 400 })

  const root = path.resolve(filmLibraryRoot())
  const target = path.resolve(root, folder)
  const rel = path.relative(root, target)
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    return Response.json({ error: 'no_folder' }, { status: 400 })
  }
  if (!fs.existsSync(path.join(target, 'meta.json'))) {
    return Response.json({ error: 'no_film' }, { status: 404 })
  }

  await fs.promises.rm(target, { recursive: true, force: true })
  return Response.json({ folder, deleted: true })
}