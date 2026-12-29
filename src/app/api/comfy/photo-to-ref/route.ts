import { NextRequest, NextResponse } from 'next/server'
import fs from 'fs/promises'
import { constants, existsSync } from 'fs'
import { randomUUID } from 'node:crypto'
import { referenceContentTag, unchanged } from '@/lib/reference-file'
import path from 'path'
import { getAppConfig } from '@/lib/app-config'
// (правка 1257) картинку можно брать из любой папки output — константа
// PHOTO_OUTPUT_SUBFOLDER больше не ограничивает этот маршрут
import { st } from '@/lib/i18n/server'

/**
 * POST /api/comfy/photo-to-ref
 * Body: { path: 'photos/Minimax_Studio_00001_00001.png' }
 *
 * (правка 1181) «Править картинку» во вкладке «Изображения»: PNG результата
 * копируется в input/ ComfyUI и становится обычным картинкой-референсом, а
 * карточка предзаполняется промптом из его сайдкара. Правка делается РОДНОЙ
 * цепочкой «Референсы» (Ref2VA): картинка уходит в `<Picture 1>`, рядом —
 * инструкция. Это осознанный выбор: ключевые кадры (FLF) модель держит
 * намертво (доп. энкод в extra_conds), поэтому «правка» через них не работает,
 * а референс-цепочка как раз и создана менять содержимое по картинке-якорю.
 *
 * Возвращает { name, meta } — имя в input/ и поля сайдкара (промпт, референсы,
 * ассеты, разрешение, сид) для предзаполнения панели.
 */
export const dynamic = 'force-dynamic'

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp'])

export async function POST(req: NextRequest) {
  const cfg = getAppConfig()
  if (!cfg?.outputDir || !cfg?.inputDir) {
    return NextResponse.json({ error: st('Папки ComfyUI не настроены') }, { status: 500 })
  }

  const body = (await req.json().catch(() => null)) as { path?: unknown } | null
  const rel = typeof body?.path === 'string' ? body.path.replace(/\\/g, '/').replace(/^\/+/, '') : ''
  if (!rel) {
    return NextResponse.json({ error: st('Нужен путь к картинке') }, { status: 400 })
  }

  // Путь проверяем так же, как /api/comfy/meta (правка 340): нормализуем и
  // сверяем префикс с границей по разделителю, иначе '../' и ведущий '/'
  // пролезают наружу output/.
  const outRoot = path.resolve(cfg.outputDir)
  const src = path.resolve(outRoot, rel)
  if (src !== outRoot && !src.startsWith(outRoot + path.sep)) {
    return NextResponse.json({ error: 'Invalid path' }, { status: 400 })
  }
  const safeName = path.basename(src)
  /* (правка 1257) картинка теперь живёт там же, где выбранная папка вывода
     (общая папка или папка проекта), поэтому прежнее ограничение «только из
     photos» снято: править можно любую картинку из output — путь уже
     ограничен выше выходом за output/. */
  if (!IMAGE_EXTS.has(path.extname(safeName).toLowerCase())) {
    return NextResponse.json({ error: st('Это не картинка: {{p1}}', { p1: safeName }) }, { status: 400 })
  }
  if (!existsSync(src)) {
    return NextResponse.json({ error: st('Файл не найден: {{p1}}', { p1: safeName }) }, { status: 404 })
  }

  // (правка 1443) В двух папках галереи бывают разные кадры с одним именем
  // и размером. Старые привязки в input не перезаписываем даже при гонке.
  await fs.mkdir(cfg.inputDir, { recursive: true })
  const before = await fs.stat(src)
  const ext = path.extname(safeName)
  const stem = safeName.slice(0, -ext.length)
  let tag: string | null = null
  let name = safeName
  for (;;) {
    const dest = path.join(cfg.inputDir, name)
    try {
      await fs.copyFile(src, dest, constants.COPYFILE_EXCL)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    tag ??= await referenceContentTag(src, req.signal)
    if (!tag) return NextResponse.json({ error: st('Не удалось добавить картинку в референсы') }, { status: 409 })
    const existing = await fs.stat(dest).catch(() => null)
    if (existing?.size === before.size && await referenceContentTag(dest, req.signal) === tag) break
    const suffix = name === safeName ? tag.slice(0, 16) : randomUUID()
    name = `${stem.slice(0, 180)}_edit_${suffix}${ext}`
  }
  if (!(await unchanged(src, before))) {
    return NextResponse.json({ error: st('Не удалось добавить картинку в референсы') }, { status: 409 })
  }

  // Сайдкар результата: промпт, референсы, ассеты, разрешение, сид.
  let meta: Record<string, unknown> | null = null
  try {
    const raw = await fs.readFile(`${src}.meta.json`, 'utf-8')
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) meta = parsed as Record<string, unknown>
  } catch { /* сайдкара нет — предзаполним только картинку */ }

  return NextResponse.json({ name, meta })
}
