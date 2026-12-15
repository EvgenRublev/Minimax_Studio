/**
 * (правка 1352) Отдача кадра кинотеки: /api/films/image?folder=…&file=…
 * Range-стрим через serveLocalFile — те же кэши и ETag, что у галереи.
 */
import type { NextRequest } from 'next/server'
import { serveLocalFile } from '@/lib/local-file'
import { filmFramePath } from '@/lib/film-library'

export async function GET(req: NextRequest) {
  const folder = req.nextUrl.searchParams.get('folder') || ''
  const file = req.nextUrl.searchParams.get('file') || ''
  if (!folder || !file) return new Response('folder и file обязательны', { status: 400 })
  const abs = filmFramePath(folder, file)
  if (!abs) return new Response('Недопустимый путь', { status: 400 })
  const res = await serveLocalFile(req, file, abs)
  return res ?? new Response('Кадр не найден', { status: 404 })
}