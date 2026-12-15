import { NextRequest, NextResponse } from 'next/server'
import fs from 'fs'
import path from 'path'
import { getAppConfig } from '@/lib/app-config'
import {
  ASSET_KINDS,
  REFMOD_INPUT_MAX_IMAGES,
  REFMOD_INPUT_MAX_VIDEOS,
  clampAssetCopies,
  clampAssetCrop,
  ensureRefmodsDir,
  getAssetIndexEntry,
  normalizeAssetRecipe,
  normalizeFolderPath,
  refmodPathById,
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
  if (images.length > REFMOD_INPUT_MAX_IMAGES || videos.length > REFMOD_INPUT_MAX_VIDEOS) {
    return NextResponse.json(
      { error: st('Слишком много референсов: максимум 16 картинок и 8 видео') },
      { status: 400 },
    )
  }

  // (правка 1204) Пересборка: тот же id — тот же файл. Имя ассета при этом может
  // измениться (title отдельное поле индекса), а id обязан остаться, иначе
  // ссылки на ассет в сайдкарах (`applied_refmods`), в выборе вкладок и в
  // подсказках промпта укажут в никуда, а старый файл останется сиротой.
  const rebuildId = typeof body.id === 'string' ? body.id.trim() : ''
  let previous: ReturnType<typeof getAssetIndexEntry> = undefined
  if (rebuildId) {
    const abs = refmodPathById(rebuildId)
    previous = getAssetIndexEntry(rebuildId)
    if (!abs && !previous?.building) {
      return NextResponse.json({ error: st('Ассет не найден — пересобрать нечего') }, { status: 404 })
    }
  }

  // Имя файла — как его увидит нода-загрузчик (без расширения, по-нашему):
  // без пробелов и запрещённых символов, иначе ComfyUI откажет в пути.
  // (правка 1351) Новый ассет, созданный из папки вкладки, рождается ВНУТРИ
  // неё: id в конвенции «folder/name» (та же, что у drag&drop-переноса) —
  // файл ляжет в models/refmods/<folder>/<name>.safetensors, плитка папки его
  // увидит. У пересборки id уже несёт свою папку — не трогаем.
  const folder = rebuildId ? '' : (normalizeFolderPath(body.folder) ?? '')
  const base = sanitizeAssetName(rebuildId || title) || 'asset'
  ensureRefmodsDir()
  let id = rebuildId || (folder ? `${folder}/${base}` : base)
  if (!rebuildId) {
    for (let n = 2; n < 100; n += 1) {
      if (!fs.existsSync(path.join(refmodsDir(), `${id}.safetensors`))) break
      // (правка 1351) Номерная версия остаётся В ТОЙ ЖЕ папке.
      id = folder ? `${folder}/${base}_${n}` : `${base}_${n}`
    }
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

  // (правка 1204) Рецепт = ровно то, что уйдёт в воркфлоу. Границы и чистку
  // имён считает normalizeAssetRecipe (общие для роута, редактора и теста),
  // поэтому пересборка соберёт файл ТЕМИ ЖЕ числами, а не «примерно теми».
  const recipe = normalizeAssetRecipe({ ...body, images, videos })
  if (!recipe) {
    return NextResponse.json({ error: st('Для ассета нужен хотя бы один референс: картинка или видео') }, { status: 400 })
  }

  // (правка 1371) id — это «folder/name», а нодa извлечения режет '/' в имени
  // в '_' (nodes.py _sanitize_name), поэтому папка обязана ехать отдельным
  // виджетом subfolder: иначе файл из папки «545» ложится в корень как
  // «545_куук.safetensors», запись индекса «545/куук» его не догоняет и
  // карточка в папке висит «создаётся» вечно.
  const idParts = id.split('/')
  const idName = idParts[idParts.length - 1]
  const idFolder = idParts.slice(0, -1).join('/')

  const workflow = buildRefModCreateWorkflow({
    name: idName,
    subfolder: idFolder,
    description,
    conceptType: conceptTypeForKind(kind),
    mode: recipe.mode,
    images: recipe.images,
    videos: recipe.videos,
    refResolution: recipe.refResolution,
    pool: recipe.pool,
    refineSteps: recipe.refineSteps,
    latentFrames: recipe.latentFrames,
    // (правка 1176) `multiplier` ноды (повтор референса В СОСТАВЕ файла) не
    // используем: повтор держим как свойство ассета в индексе и передаём через
    // `copies_i` загрузчика. Так его можно менять, не переизвлекая файл.
    multiplier: 1,
    maxTokens: recipe.maxTokens,
    imageRefs: recipe.imageRefs,
    // (правка 1175) «Слить ракурсы»: одна общая сетка вместо стека кадров.
    // Нода игнорирует её в «Полном» режиме — передаём как есть, решение за нодой.
    merge: recipe.merge,
  })

  // Запись индекса появляется ДО джоба: карточка в галерее сразу видна как
  // «создаётся», а тип/подпись не теряются, если клиент закроет окно.
  // (правка 1204) При пересборке файла это уже нет: старый .refmod на диске,
  // значит карточка остаётся рабочей, а building-флаг ставил бы её «призраком».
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
    // (правка 1204) состав и настройки сборки — чтобы ассет можно было
    // отредактировать и пересобрать
    recipe,
    building: !rebuildId,
    // (правка 1230) метка старта «создаётся»: по ней listRefMods снимает
    // статус у джоба, который был убит и никогда не доедет до диска
    buildingAt: Date.now(),
    createdAt: previous?.createdAt ?? Date.now(),
  })

  try {
    // Единственный «сэмплер» здесь — нода извлечения: по ней и строится шкала
    // прогресса в общей карточке статуса.
    const res = await submitWorkflowJson(workflow, [['rm_extract']])
    return NextResponse.json({ ok: true, id, promptId: res.prompt_id, rebuilt: Boolean(rebuildId) })
  } catch (err) {
    // (правка 1204) Пересборка не имела права стоить старого ассета: возвращаем
    // запись индекса такой, какой она была до запроса (файл на диске не тронут).
    if (rebuildId) {
      if (previous) upsertAssetIndex(id, previous)
    } else {
      removeAssetIndex(id)
    }
    const msg = err instanceof Error ? err.message : String(err)
    return NextResponse.json({ error: msg }, { status: 502 })
  }
}
