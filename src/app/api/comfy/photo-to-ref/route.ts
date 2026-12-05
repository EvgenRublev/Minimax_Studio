import { NextRequest, NextResponse } from 'next/server'
import fs from 'fs/promises'
import { existsSync } from 'fs'
import path from 'path'
import { getAppConfig } from '@/lib/app-config'
import { PHOTO_OUTPUT_SUBFOLDER } from '@/lib/comfy/minimax-h3-template'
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
  const sub = path.relative(outRoot, path.dirname(src)).split(path.sep).join('/')
  // Править разрешаем только свои картинки из подпапки режима.
  if (sub.split('/')[0] !== PHOTO_OUTPUT_SUBFOLDER) {
    return NextResponse.json({ error: st('Править можно только картинки из папки {{p1}}', { p1: PHOTO_OUTPUT_SUBFOLDER }) }, { status: 400 })
  }
  if (!IMAGE_EXTS.has(path.extname(safeName).toLowerCase())) {
    return NextResponse.json({ error: st('Это не картинка: {{p1}}', { p1: safeName }) }, { status: 400 })
  }
  if (!existsSync(src)) {
    return NextResponse.json({ error: st('Файл не найден: {{p1}}', { p1: safeName }) }, { status: 404 })
  }

  // Копия output → input. Повторная правка той же картинки НЕ должна плодить
  // копии: если файл с таким именем уже есть и совпадает по размеру — это он же.
  await fs.mkdir(cfg.inputDir, { recursive: true })
  const srcSize = (await fs.stat(src)).size
  let name = safeName
  let dest = path.join(cfg.inputDir, name)
  if (existsSync(dest)) {
    if ((await fs.stat(dest)).size === srcSize) {
      // тот же файл — переписывать нечего
    } else {
      const ext = path.extname(name)
      const stem = name.slice(0, name.length - ext.length)
      let n = 1
      while (existsSync(dest) && n <= 100) {
        name = `${stem}_edit${n++}${ext}`
        dest = path.join(cfg.inputDir, name)
      }
      await fs.copyFile(src, dest)
    }
  } else {
    await fs.copyFile(src, dest)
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
