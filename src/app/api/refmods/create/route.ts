import { NextRequest, NextResponse } from 'next/server'
import fs from 'fs'
import path from 'path'
import { getAppConfig } from '@/lib/app-config'
import {
  ASSET_KINDS,
  clampAssetCopies,
  clampAssetCrop,
  ensureRefmodsDir,
  refmodsDir,
  removeAssetIndex,
  sanitizeAssetName,
  sanitizeInputName,
  upsertAssetIndex,
  type AssetKind,
} from '@/lib/refmod-config'
import { buildRefModCreateWorkflow, conceptTypeForKind } from '@/lib/comfy/refmod-graph'
import { refmodNodesAvailable } from '@/lib/comfy/refmod-nodes'
import { submitWorkflowJson } from '@/lib/comfy/minimax-h3-client'
import { localRequestGuard } from '@/lib/local-request-guard'
import { st } from '@/lib/i18n/server'

/**
 * (правка 1175) POST /api/refmods/create — собрать RefMod из картинок/видео.
 *
 * Исходники к этому моменту уже лежат в ComfyUI `input/` (загрузка — обычный
 * `/api/comfy/upload`), поэтому здесь только граф:
 *   LoadImage / VHS_LoadVideo → MiniMaxH3RefModExtract(save=true).
 * DiT в графе нет вообще: работает один VAE, поэтому создание дешёвое и
 * не зависит от VRAM-плана.
 *
 * Заметки по контракту ноды (схема читалась из вендорного пака):
 *  • автослоты референсов в API-формате — `refs_image.ref_image_<i>` и
 *    `refs_video.ref_video_<i>`, счёт с 0 (тот же autogrow-формат, что у
 *    `ref_images.ref_image_<i>` в генерации);
 *  • `mode` — человекочитаемое значение пака ('Compressed Reference' /
 *    'Full Reference'); «сжатый» дешевле по токенам, «полный» держит
 *    идентичность лица;
 *  • файл ложится в `models/refmods/<name>.safetensors`, а его мета
 *    (токены, режим, concept_type, description) — в заголовок safetensors.
 *
 * Ответ — prompt_id; прогресс клиент смотрит штатным `/api/comfy/status`.
 */
export async function POST(req: NextRequest) {
  const blocked = localRequestGuard(req)
  if (blocked) return blocked

  let body: Record<string, unknown>
  try {
    body = (await req.json()) as Record<string, unknown>
  } catch {
    return NextResponse.json({ error: st('Несчитываемое тело запроса') }, { status: 400 })
  }

  if (!(await refmodNodesAvailable())) {
    return NextResponse.json(
      { error: st('Ноды RefMod недоступны в этом ядре ComfyUI — ассеты создать нельзя') },
      { status: 409 },
    )
  }

  const title = String(body.title ?? '').trim()
  const kind = (ASSET_KINDS as string[]).includes(String(body.kind)) ? (body.kind as AssetKind) : 'object'
  const description = String(body.description ?? '').trim().slice(0, 500)
  const images = Array.isArray(body.images) ? body.images.filter((v) => typeof v === 'string' && v) : []
  const videos = Array.isArray(body.videos) ? body.videos.filter((v) => typeof v === 'string' && v) : []

  if (!title) return NextResponse.json({ error: st('Ассету нужно имя') }, { status: 400 })
  if (images.length === 0 && videos.length === 0) {
    return NextResponse.json({ error: st('Для ассета нужен хотя бы один референс: картинка или видео') }, { status: 400 })
  }
  if (images.length > 16 || videos.length > 8) {
    return NextResponse.json(
      { error: st('Слишком много референсов: максимум 16 картинок и 8 видео') },
      { status: 400 },
    )
  }

  // Имя файла — как его увидит нода-загрузчик (без расширения, по-нашему):
  // без пробелов и запрещённых символов, иначе ComfyUI откажет в пути.
  const base = sanitizeAssetName(title) || 'asset'
  ensureRefmodsDir()
  let id = base
  for (let n = 2; n < 100; n += 1) {
    if (!fs.existsSync(path.join(refmodsDir(), `${id}.safetensors`))) break
    id = `${base}_${n}`
  }

  // Референсы обязаны лежать в input/ — иначе LoadImage/VHS_LoadVideo упадут
  // уже в исполняемом промпте, а не здесь.
  const cfg = getAppConfig()
  const missing = [...images, ...videos].filter((name) => {
    const rel = String(name).replace(/\\/g, '/')
    if (rel.startsWith('..') || path.isAbsolute(rel)) return true
    return !fs.existsSync(path.join(cfg.inputDir, rel))
  })
  if (missing.length) {
    return NextResponse.json(
      { error: `${st('Нет этих файлов в папке входов ComfyUI')}: ${missing.join(', ')}` },
      { status: 400 },
    )
  }

  // (правка 1180) Превью — отдельная картинка, которая НЕ участвует в сборке
  // ассета: её нет в images/videos, её не видит ни загрузчик пака, ни нода
  // извлечения. Она нужна только чтобы карточка в галерее показывала ракурс,
  // который выбрал человек (например анфас, а не первый попавшийся кадр), и
  // умеет кропиться. Не выбрали — остаётся первая картинка из исходников.
  const previewName = sanitizeInputName(body.preview)
  const hasPreviewFile = previewName
    && !previewName.startsWith('..')
    && fs.existsSync(path.join(cfg.inputDir, previewName))
  if (previewName && !hasPreviewFile) {
    console.warn(`[refmods] превью «${previewName}» нет в input/ — ставим первую картинку из исходников`)
  }
  const preview = hasPreviewFile ? previewName : (images[0] ?? videos[0] ?? '')
  // Оригинал для повторного кропа: если его не прислали, оригиналом считается
  // само превью (кропа пока нет).
  const previewSource = sanitizeInputName(body.previewSource) || preview
  const previewCrop = clampAssetCrop(body.previewCrop)

  const mode: 'compressed' | 'full' = body.mode === 'full' ? 'full' : 'compressed'
  const num = (v: unknown, dflt: number, min: number, max: number) => {
    const n = Number(v)
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : dflt
  }

  const workflow = buildRefModCreateWorkflow({
    name: id,
    description,
    conceptType: conceptTypeForKind(kind),
    mode,
    images,
    videos,
    refResolution: num(body.refResolution, 1024, 256, 2048),
    pool: num(body.pool, 16, 2, 64),
    refineSteps: num(body.refineSteps, 300, 0, 2000),
    latentFrames: num(body.latentFrames, 16, 1, 128),
    // (правка 1176) `multiplier` ноды (повтор референса В СОСТАВЕ файла) не
    // используем: повтор держим как свойство ассета в индексе и передаём через
    // `copies_i` загрузчика. Так его можно менять, не переизвлекая файл.
    multiplier: 1,
    maxTokens: num(body.maxTokens, 5120, 0, 200000),
    imageRefs: body.imageRefs === 'separate' ? 'separate' : 'stack',
    // (правка 1175) «Слить ракурсы»: одна общая сетка вместо стека кадров.
    // Нода игнорирует её в «Полном» режиме — передаём как есть, решение за нодой.
    merge: body.merge === true,
  })

  // Запись индекса появляется ДО джоба: карточка в галерее сразу видна как
  // «создаётся», а тип/подпись не теряются, если клиент закроет окно.
  upsertAssetIndex(id, {
    id,
    title,
    kind,
    description,
    // (правка 1176) повтор ассета — наш, индексный: загрузчик пака получает его
    // как `copies_i`, поэтому менять можно без переизвлечения файла.
    copies: clampAssetCopies(body.copies),
    // (правка 1180) превью живёт в индексе и ни в каком узле графа не участвует
    preview,
    previewSource,
    previewCrop: previewCrop ?? undefined,
    building: true,
    createdAt: Date.now(),
  })

  try {
    // Единственный «сэмплер» здесь — нода извлечения: по ней и строится шкала
    // прогресса в общей карточке статуса.
    const res = await submitWorkflowJson(workflow, [['rm_extract']])
    return NextResponse.json({ ok: true, id, promptId: res.prompt_id })
  } catch (err) {
    removeAssetIndex(id)
    const msg = err instanceof Error ? err.message : String(err)
    return NextResponse.json({ error: msg }, { status: 502 })
  }
}
