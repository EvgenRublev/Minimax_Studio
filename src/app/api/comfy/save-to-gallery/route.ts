import { NextRequest, NextResponse } from 'next/server'
import { writeFile, mkdir } from 'fs/promises'
import { join } from 'path'
import { getAppConfig } from '@/lib/app-config'
import { localRequestGuard } from '@/lib/local-request-guard'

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

export async function POST(req: NextRequest) {
  // (правка 1392) Маршрут выведен из matcher'а proxy: иначе Next 16 буферизует
  // JSON с PNG до 10 МБ и большие работы редактора не сохраняются. Guard
  // вызываем здесь сами, как у остальных тяжёлых upload-маршрутов.
  const blocked = localRequestGuard(req)
  if (blocked) return blocked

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
  const imageExt = /\.(png|jpe?g|webp|bmp)$/i
  // (правка 1392) Если имя без расширения — дописываем фактическое; иначе
  // меняем расширение под тип data-URL.
  const finalName = imageExt.test(safeName)
    ? safeName.replace(imageExt, `.${ext}`)
    : `${safeName}.${ext}`
  const stem = finalName.replace(imageExt, '')

  try {
    const outputDir = getAppConfig().outputDir // = join(comfyCore, 'output')
    await mkdir(outputDir, { recursive: true })
    // (правка 1392) Имя из комментария «уникальное» теперь действительно
    // уникальное: wx не перезаписывает существующую работу, а добавляет -N.
    for (let n = 0; n < 10_000; n++) {
      const name = n === 0 ? finalName : `${stem}-${n}.${ext}`
      try {
        await writeFile(join(outputDir, name), buf, { flag: 'wx' })
        return NextResponse.json({
          filename: name,
          subfolder: '',
          type: 'output',
          url: `/api/comfy/file?filename=${encodeURIComponent(name)}&type=output`,
        })
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue
        throw err
      }
    }
    return NextResponse.json(
      { error: 'Не удалось подобрать свободное имя файла в галерее.' },
      { status: 500 },
    )
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return NextResponse.json(
      { error: `Не удалось записать файл в галерею: ${message}` },
      { status: 500 },
    )
  }
}
