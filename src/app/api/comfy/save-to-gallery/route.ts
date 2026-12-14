import { NextResponse } from 'next/server'
import { writeFile, mkdir } from 'fs/promises'
import { join } from 'path'
import { getAppConfig } from '@/lib/app-config'

/**
 * POST /api/comfy/save-to-gallery  (правка 1335)
 * Body: { dataUrl: string, filename?: string }
 *
 * «В галерею» у подвкладки «Изображения → Редактор»: PNG (data-URL) пишется
 * в output ComfyUI — так работа редактора появляется рядом с генерациями.
 * Путь берётся от comfyCore (resolveComfyCore), а не от имени папки бэкенда:
 * обе раскладки (новая плоская и старая ComfyUI-Easy-Install) поддерживаются.
 *
 * Возвращает: { filename, subfolder, type, url }.
 */
export const dynamic = 'force-dynamic'

export async function POST(req: Request) {
  let body: { dataUrl?: string; filename?: string }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Неверный JSON.' }, { status: 400 })
  }

  const dataUrl = (body.dataUrl || '').trim()
  if (!dataUrl) {
    return NextResponse.json({ error: 'Не указан dataUrl.' }, { status: 400 })
  }

  // принимаем любой графический data-URL, расширение приводим к фактическому
  // типу; исходную кодировку не пересжимаем — прозрачность сохраняется точно.
  const match = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp|bmp);base64,(.+)$/)
  if (!match) {
    return NextResponse.json(
      { error: 'dataUrl должен быть data: URL изображения (png/jpeg/webp/bmp).' },
      { status: 400 },
    )
  }
  const ext = match[1] === 'jpeg' ? 'jpg' : match[1]
  const base64 = match[2]

  let buf: Buffer
  try {
    buf = Buffer.from(base64, 'base64')
  } catch {
    return NextResponse.json({ error: 'Не удалось декодировать base64.' }, { status: 400 })
  }

  // Имя файла — безопасное и уникальное; пути пользователя вычищаются.
  const rawName = (body.filename || '').trim() || `editor_${Date.now()}.${ext}`
  const safeName = rawName.replace(/[^a-zA-Z0-9._-]/g, '_')
  const finalName = safeName.replace(/\.(png|jpe?g|webp|bmp)$/i, `.${ext}`)

  try {
    const outputDir = getAppConfig().outputDir // = join(comfyCore, 'output')
    await mkdir(outputDir, { recursive: true })
    await writeFile(join(outputDir, finalName), buf)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return NextResponse.json(
      { error: `Не удалось записать файл в галерею: ${message}` },
      { status: 500 },
    )
  }

  return NextResponse.json({
    filename: finalName,
    subfolder: '',
    type: 'output',
    url: `/api/comfy/file?filename=${encodeURIComponent(finalName)}&type=output`,
  })
}