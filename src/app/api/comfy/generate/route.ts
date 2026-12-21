import { NextRequest, NextResponse } from 'next/server'
import fs from 'fs'
import path from 'path'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { submitVideo, uploadImage, uploadExtenderRef, COMFY_URL } from '@/lib/comfy/minimax-h3-client'
// (правка 1175) Ассеты (RefMod): разбор выбора + проверка нод пака.
import { resolveRefMods } from '@/lib/refmod-select'
import { appendRefModHint } from '@/lib/comfy/refmod-graph'
import { refmodNodesAvailable } from '@/lib/comfy/refmod-nodes'
// (правка 1318) Ускорение видео-референсов CodecOPSD: вердикт по живому бэкенду.
import { codecRefsSageAvailable, codecRefsVerdict } from '@/lib/comfy/codec-refs-state'
import type { ExtenderRefDescriptor } from '@/lib/comfy/minimax-h3-client'
import { setActivePrompt } from '@/lib/comfy/progress-tracker'
// (правка 1273) пресеты-добавки вкладки «Изображения» — серверный резолвер
import { resolvePresetFragments } from '@/lib/comfy/prompt-presets'
import { isPhotoQuality } from '@/lib/comfy/photo-quality'
import { readStaged, deleteStaged } from '@/lib/staging'
import { recordPendingMeta } from '@/lib/pending-meta'
import { recordInflight } from '@/lib/inflight-journal'
import { loadLoras, listLoraFiles, filterBrokenLoras } from '@/lib/loras-config'
import { getAppConfig } from '@/lib/app-config'
import { coreSupportsVeda } from '@/lib/comfy/core-version' // (правка 1115)
import { sanitizeFolderPath } from '@/lib/gallery-folders' // (правка 495)
import { resolveSourceLatent } from '@/lib/refine-meta' // (правка 420)
import { resolveFfmpeg } from '@/lib/thumb'
import { probeVideoFile, probeHasAudio } from '@/lib/video-probe'
import { compressRefVideo480 } from '@/lib/ref-video-compress' // (правка 493)
import { runGeneration, assertGenerationAllowed } from '@/lib/vram-arbiter'
import type { MiniMaxH3Params } from '@/lib/comfy/minimax-h3-template'
import { clampRefinerStrength } from '@/lib/comfy/refiner-lora'
import { modelExists, resolveConfiguredDiffusionModel, vedaPredictorAvailable } from '@/lib/model-downloader' // (правка 1282)
import { framesForDuration, finalDimsFromMegapixels, h3TransientGB, EXTEND_CLIP_MAX_SECONDS, EXTEND_CLIP_MAX_FRAMES, PHOTO_DURATION_SECONDS, PHOTO_PROMPT_SUFFIX, resolveGenerationFinalDims, computePass1Canvas, clampLowResMP, pass1EnforcesFloor, boundedTokenChunk, autoChunkFFChunks } from '@/lib/comfy/minimax-h3-template' // (правка 1047, 1092, 1095, 1096, 1164, 1181, 1208, 1280, 1419)
// (правка 1164) Потолок «Свободного разрешения» по объёму VRAM.
import { freeMaxMpForVram } from '@/lib/comfy/resolution-tiers'
import { gpuVramTotalGb, resolveBoundedAttention, normalizeBoundedAttentionMode } from '@/lib/comfy/gpu-vram' // (правка 1088, 1089)
import { autotuneH3Chunks, formatH3Autotune } from '@/lib/comfy/h3-attention-autotune' // (правка 1312)
import { planH3Vram, formatH3VramPlan, estimateH3Peak, h3FitsBudget } from '@/lib/comfy/h3-vram-plan' // (правка 1131, 1419)
import { st } from '@/lib/i18n/server'
import { resolveSeed } from '@/lib/comfy/seed'

const execFileAsync = promisify(execFile)

/**
 * POST /api/comfy/generate
 * Body: MiniMaxH3Params (prompt, refImages[], aspectRatio, duration, seed, finalResolution?, lowResMP?, sigmaVariant?)
 * If refImages contains base64 data, uploads them first.
 * Staged reference names (uploaded while ComfyUI was down) are transferred
 * to ComfyUI's input/ here; the response carries `staged_transfers`
 * (stagedName → comfyName) so the client can update its references.
 */
export const dynamic = 'force-dynamic'

export async function POST(req: NextRequest) {

  try {
    // (правка 716) Лимит тела. Везде в проекте загрузки идут потоком с
    // явным лимитом (multipart-stream.ts, 1 ГБ на загрузку), а здесь
    // req.json() буферизует тело целиком, включая refImagesBase64 — клиент
    // мог прислать сотни мегабайт и уронить процесс Next.js по памяти.
    const MAX_BODY_BYTES = 256 * 1024 * 1024
    const declared = Number(req.headers.get('content-length') || 0)
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      return NextResponse.json(
        { error: st("Запрос слишком большой (максимум 256 МБ). Загрузите референсы через /api/comfy/upload.") },
        { status: 413 },
      )
    }
    // (правка 1047) Битый JSON — это 400, а не «неожиданный конец ввода» в 500.
    const body = (await req.json().catch(() => null)) as (MiniMaxH3Params & {
      /** (правка 1153) Сила refiner-LoRA (ползунок «Детализация», 0..2). */
      refinerDetail?: number
      refImagesBase64?: string[]
      extendRefsBase64?: string[]
      /** (правка 385, ОТКАЧЕНА правкой 417; возвращено правкой 420 в новом
       *  качестве) extend: адрес оригинала в output/. Используется ТОЛЬКО
       *  для резолва первозданного латента исходника под пост-сборку
       *  combined-латента (правка 420) — в генерацию не подаётся. */
      extendSourceName?: string
      extendSourceSubfolder?: string
      /** (правка 1089) Настройка пользователя: 'auto' | 'on' | 'off'. */
      boundedAttentionMode?: unknown
      /** (правка 1095) head_chunks MiniMaxLowVRAMAttention (1–56) и token_chunk
       *  MiniMaxStudioBoundedAttention (0 = авторазмер по VRAM). Клампится в
       *  шаблоне, поэтому в теле допускается любое число. */
      lowVramHeadChunks?: number
      boundedTokenChunk?: number
      /** (правка 1095) Сервер подставляет фактическую VRAM карты. */
      vramTotalGb?: number | null
      /** (правка 1312) Сервер: задача влезает без поблочного attention — шаблон
       *  не размножает группы голов и чанки FFN. */
      vramFitsFull?: boolean
      /** (правка 1313) Настройка «не дробить ничего»: 'auto' | 'off'. */
      h3Splitting?: 'auto' | 'off'
      /** (правка 1131) Авто-временные окна в «Генерации» (default true). */
      autoContextWindows?: boolean
      /**
       * (правка 1176) Дописывать ли в промпт подсказку из описаний ассетов
       * (format пакового prompt_hint). undefined/true — дописывать, false — нет.
       */
      refModHint?: boolean
      /**
       * (правки 1273/1274) Пресеты вкладок «Изображения» и «Генерация»
       * (id из PROMPT_PRESETS): style/grade/film/camera/motion. Фрагменты
       * доклеиваются к промпту напрямую, минуя ассистента.
       */
      promptPresets?: Partial<Record<'style' | 'grade' | 'film' | 'camera' | 'motion', string>>
      /**
       * (правка 1332) Свои пресеты пользователя: id → их английский фрагмент.
       * Справочник сервера о них не знает — id живут в localStorage вкладки,
       * фрагменты едут рядом. Применяются только если id выбран в promptPresets.
       */
      promptPresetsCustom?: Record<string, string>
      /**
       * (правка 1338) Правки встроенных пресетов: id → правленый фрагмент из
       * override-стора клиента. Для выбранного id ставятся выше каталога.
       */
      promptPresetsOverrides?: Record<string, string>
    }) | null

    if (!body) {
      return NextResponse.json({ error: st("Ожидается JSON-тело запроса") }, { status: 400 })
    }

    if (typeof body?.prompt !== 'string' || !body.prompt.trim()) {
      return NextResponse.json({ error: 'Prompt is required.' }, { status: 400 })
    }

    // (правка 1181) «Изображения» идут по тому же тракту, что и «Генерация»:
    // картинка = один кадр короткого клипа (модель H3 не умеет меньше 5, сетка
    // 17n+5; сейчас клип 22 кадра — правка 1186).
    // Нормализация ДО валидации длительности — служебная длительность картинки
    // (22/24 с) ниже пользовательского минимума в 1 с, и ниже неё считать кадры
    // должен именно шаблон.
    if (body.photoMode === true) {
      body.duration = PHOTO_DURATION_SECONDS
      body.loop = false
      body.autoContextWindows = false
      body.contextWindow = undefined
      // (правка 1181) живое превью НЕ глушим: узел '46:19c' берёт кадры клипа —
      // при 22 кадрах превью лезет целиком, карточка превью в сетке картинок
      // работает. Режим цепочки (текст/референсы) — обычный; кадры и продление
      // не при чём.
      // (правка 1190) Пайплайн в картинках ВСЕГДА двухпроходный: однопроходного
      // («Драфт») режима в режиме нет ни в UI, ни здесь — иначе старый клиент
      // или ручной вызов API получил бы черновой PNG.
      body.pipeline = 'full'
      if (body.mode === 'flf' || body.mode === 'extend') body.mode = 'ref'
      // (правка 1190) в режиме «Текст» картинок не должно быть ни референсов, ни
      // ассетов: чистим вход, чтобы выбор, оставшийся в сторе (или присланный
      // вручную), не поехал в граф.
      if (body.mode !== 'ref') {
        body.refImages = []
        body.refImagesBase64 = []
        body.refVideos = []
        body.refMods = undefined
        body.refModHint = undefined
      }
    }

    // (правка 1047) Строгая валидация числовых и структурных полей. Без неё
    // прямой вызов API мог уронить построение воркфлоу (500) или поставить в
    // ComfyUI задачу на миллиарды кадров: duration уходил в framesForDuration
    // и в узел значения без клампа, а refImages/extendClips принимались
    // любой формы.
    // (правка 1280) Потолок — РЕАЛЬНЫЙ предел ноды (EXTEND_CLIP_MAX_FRAMES =
    // 3592 кадра = 17·211+5 ≈ 150 с), а не «30 с из ползунка». Ползунок в UI
    // по-прежнему кончается на 30 с (frames_maximum в model-options), но ручной
    // ввод выше 30 с теперь проходит: юзер ставит 45–60 с осознанно, а прежний
    // лимит 719+17 отбивал это со словами «разрешено 1–30 с» (жалоба: вручную
    // прописал больше 30 с — генерация не стартует).
    const MAX_GEN_FRAMES = EXTEND_CLIP_MAX_FRAMES
    const MAX_GEN_SECONDS = Math.floor(EXTEND_CLIP_MAX_FRAMES / 24) // 149 с: 150 с = 3600 кадров > 3592
    const durationSec = Number(body.duration ?? 5)
    // (правка 1181) нижняя граница 1 с — пользовательская; в «Изображениях»
    // длительность служебная (22 кадра = 22/24 с, правка 1186).
    if (!Number.isFinite(durationSec) || (body.photoMode !== true && durationSec < 1) || framesForDuration(durationSec) > MAX_GEN_FRAMES) {
      return NextResponse.json(
        { error: st("Недопустимая длительность: {{p1}} (разрешено 1–{{p2}} с)", { p1: String(body.duration), p2: String(MAX_GEN_SECONDS) }) },
        { status: 400 },
      )
    }
    body.duration = durationSec
    if (body.seed != null && !Number.isFinite(body.seed)) body.seed = -1
    // (правка 1385) В граф и сайдкар уходит фактический seed, а не -1:
    // иначе прямой вызов API/восстановление не воспроизведут прогон.
    body.seed = resolveSeed(body.seed)
    if (body.refImages != null
        && (!Array.isArray(body.refImages) || body.refImages.some((r) => typeof r !== 'string'))) {
      return NextResponse.json({ error: st("refImages — массив имён файлов") }, { status: 400 })
    }
    body.refImages = body.refImages ?? []
    if (body.refVideos != null
        && (!Array.isArray(body.refVideos) || body.refVideos.some((v) => !v || typeof v.path !== 'string'))) {
      return NextResponse.json({ error: st("refVideos — массив объектов с полем path") }, { status: 400 })
    }
    // (правка 1175) Ассеты (RefMod). Имена сверяются с диском ЗДЕСЬ: нода
    // MiniMaxH3RefModsLoader валидирует их по своему списку и на неизвестном
    // имени роняет ВЕСЬ промпт с HTTP 400 (урок правки 901). Если пака нод нет
    // в текущем ядре (откатное 0.33), ассеты молча снимаются — граф уходит
    // ровно прежний, а клиент получает флаг и честно пишет подсказку.
    const resolvedMods = resolveRefMods(body.refMods)
    if (resolvedMods.unknown.length) {
      return NextResponse.json(
        { error: `${st("Ассетов нет в библиотеке")}: ${resolvedMods.unknown.join(', ')}` },
        { status: 400 },
      )
    }
    let refModsSkipped = false
    if (resolvedMods.mods.length > 0 && !(await refmodNodesAvailable())) {
      refModsSkipped = true
      console.log('[refmod] ноды MiniMaxH3RefMod* не отвечают в /object_info — ассеты в этот прогон не добавлены')
    }
    body.refMods = refModsSkipped ? undefined : resolvedMods.mods
    if (body.mode === 'extend') {
      const clips = body.extendClips ?? []
      if (!Array.isArray(clips) || clips.length === 0 || clips.length > 64) {
        return NextResponse.json(
          { error: st("extendClips: от 1 до 64 клипов") },
          { status: 400 },
        )
      }
      // (правка 1096) Ограничение ДЕЙСТВУЕТ ТОЛЬКО НА ОДИН КЛИП: 150 с — потолок
      // conditioning-ноды MiniMaxH3ReferenceToVideo (length ≤ 3600 кадров при
      // 24 fps, comfy_extras/nodes_minimax_h3.py); обученный диапазон модели при
      // этом 124–362 кадра, так что длиннее = «untested», но не запрещено.
      // Суммарной границы по всем клипам нет намеренно: длинное видео собирается
      // их числом (перекрытие шва отнимает 56 кадров контекста на каждый шов).
      for (const c of clips) {
        const cd = Number(c?.duration ?? 5)
        if (!c || typeof c.prompt !== 'string' || !Number.isFinite(cd) || cd < 1 || cd > EXTEND_CLIP_MAX_SECONDS) {
          return NextResponse.json(
            { error: st("Клип продления: промпт обязателен, длительность 1–{{p1}} с", { p1: String(EXTEND_CLIP_MAX_SECONDS) }) },
            { status: 400 },
          )
        }
        c.duration = cd
      }
    }
    const cfg = getAppConfig()
    if (body.photoMode === true) {
      // (правка 1420) Явное качество из API (MCP) важнее настройки студии;
      // неизвестное значение — как раньше, берём текущую настройку «Качество изображений».
      body.photoQuality = isPhotoQuality(body.photoQuality) ? body.photoQuality : cfg.photoQuality
    }

    // (правка 91) Папка проекта — дальше уходит в filename_prefix VHS
    // («folder/Minimax_Studio») и в пути сайдкаров. Клиент шлёт '' (общая)
    // или путь существующей папки.
    // (правка 495) Вложенные папки: многоуровневый относительный путь
    // ('a/b'), каждый сегмент санитизируется, '.'/'..' отбрасываются.
    body.outputSubfolder = sanitizeFolderPath(String(body.outputSubfolder ?? ''))

    // Fast-path 409 (до загрузки референсов): ассистент занят — не тратим
    // время на upload и не оставляем осиротевших файлов в input/ ComfyUI.
    // Полная проверка выполняется под mutex в runGeneration.
    const quickBlock = assertGenerationAllowed()
    if (quickBlock) {
      return NextResponse.json({ error: quickBlock }, { status: 409 })
    }

    // (правка 587) Имена, залитые в input/ ComfyUI в ЭТОМ запросе: если
    // генерация будет отбита ПОЗЖЕ (409/503 под mutex — быстрый чек выше не
    // ловит окно между ним и runGeneration), удаляем их, не оставляя сирот.
    const uploadedThisRequest: string[] = []

    // Upload base64 images if provided
    if (body.refImagesBase64?.length) {
      // (правка 716) Потолок на число картинок: модель принимает до 9
      // изображений-референсов. Без ограничения клиент мог прислать
      // тысячи base64-картинок — каждая декодировалась и писалась на диск.
      const MAX_REF_IMAGES = 9
      if (body.refImagesBase64.length > MAX_REF_IMAGES) {
        return NextResponse.json(
          { error: st("Слишком много референсов (максимум {{p1}})", { p1: MAX_REF_IMAGES }) },
          { status: 400 },
        )
      }
      for (let i = 0; i < body.refImagesBase64.length; i++) {
        const b64 = body.refImagesBase64[i].replace(/^data:image\/\w+;base64,/, '')
        const buf = Buffer.from(b64, 'base64')
        const ext = body.refImagesBase64[i].includes('/png') ? 'png' : 'jpg'
        const name = `ref_${Date.now()}_${i}.${ext}`
        const uploaded = await uploadImage(buf, name)
        uploadedThisRequest.push(uploaded)
        body.refImages = body.refImages || []
        // (правка 341) push, а не присваивание по индексу: staged-имена уже
        // лежат в refImages[0..n], и base64-загрузка затирала их по индексу.
        body.refImages.push(uploaded)
      }
    }

    // Transfer staged reference files (uploaded while ComfyUI was down)
    const transfers: Record<string, string> = {}
    const transferStaged = async (name: string) => {
      const staged = await readStaged(name)
      if (staged) {
        const comfyName = await uploadImage(staged, name)
        uploadedThisRequest.push(comfyName)
        transfers[name] = comfyName
        // Локальную копию удаляем: клиент обновляет пути через
        // staged_transfers, а .local-input/ иначе растёт бесконечно и
        // продолжает затенять превью (file-роут смотрит staging первым).
        await deleteStaged(name)
        return comfyName
      }
      return name
    }
    if (body.refImages?.length) {
      for (let i = 0; i < body.refImages.length; i++) {
        body.refImages[i] = await transferStaged(body.refImages[i])
      }
    }
    if (body.refVideos?.length) {
      for (let i = 0; i < body.refVideos.length; i++) {
        body.refVideos[i].path = await transferStaged(body.refVideos[i].path)
      }
    }
    // (правка 784) Страховка от «ошибка останавливает очередь»: если у
    // видео-рефа нет аудиопотка, принудительно выключаем «использовать звук»
    // — LoadAudio на видео без дорожки падал уже в очереди ComfyUI. Ловятся
    // все пути: старые сайдкары («Повторить» до правки 785 возвращал
    // включённую галочку), ассистент, рефы добавленные до правки 783.
    // hasAudio === null (ffprobe недоступен) — не трогаем.
    if (body.refVideos?.length) {
      const cfgGen = getAppConfig()
      for (const v of body.refVideos) {
        if (v.includeAudio === false) continue
        const vp = path.join(cfgGen.inputDir, path.basename(v.path))
        if (fs.existsSync(vp) && (await probeHasAudio(vp)) === false) {
          v.includeAudio = false
        }
      }
    }
    // (правка 493) «Сжать видео»: референсы с флагом compress ресайзятся до
    // 480p (короткая сторона, пропорции сохраняются). Подменяем путь ТОЛЬКО
    // для сабмита — в мету уходит оригинальный файл + флаг compress (так
    // «Повторить» восстановит исходник и сожмёт его заново, а сжатые копии
    // кэшируются — повторный прогон бесплатен).
    let refVideosForSubmit = body.refVideos
    if (body.refVideos?.some((v) => v.compress === true)) {
      refVideosForSubmit = []
      for (const v of body.refVideos) {
        if (v.compress === true) {
          try {
            refVideosForSubmit.push({ ...v, path: await compressRefVideo480(v.path) })
          } catch (e) {
            return NextResponse.json(
              { error: st("Сжатие видео-референса «{{p1}}»: {{p2}}", { p1: v.path, p2: e instanceof Error ? e.message : String(e) }) },
              { status: 500 },
            )
          }
        } else {
          refVideosForSubmit.push(v)
        }
      }
    }
    if (body.refAudios?.length) {
      for (let i = 0; i < body.refAudios.length; i++) {
        body.refAudios[i] = await transferStaged(body.refAudios[i])
      }
    }
    // (правка 146) Кадры режима flf — тот же staged-трансфер, что у референсов
    if (body.firstFrame) body.firstFrame = await transferStaged(body.firstFrame)
    if (body.lastFrame) body.lastFrame = await transferStaged(body.lastFrame)
    // (правка 164) Источник видео для продления — staged transfer
    // (правка 421) basename(): если файла нет в стейджинге, transferStaged
    // возвращает сырое клиентское имя, а оно дальше уходит в
    // path.join(input/, ...) — то же, что basename у outputSubfolder (91).
    if (body.extendSourceVideo) body.extendSourceVideo = path.basename(await transferStaged(body.extendSourceVideo))

    // (правка 807) Все референсы должны реально лежать в input/ ComfyUI.
    // «Повторить»/«Восстановить» подставляют имена из метаданных, но файлы
    // могли быть загружены в ДРУГОЙ установке, удалены из input/ или
    // почищены вручную. Раньше ComfyUI отвечал невнятным «Invalid image
    // file» / падал на LoadVideoPath уже в очереди — пользователь не понимал,
    // что делать. Проверяем заранее и объясняем причину.
    {
      const missing: Array<{ kind: string; name: string }> = []
      const checkFile = (kind: string, raw: unknown) => {
        if (typeof raw !== 'string' || !raw) return
        const name = path.basename(raw)
        if (!fs.existsSync(path.join(cfg.inputDir, name))) missing.push({ kind, name })
      }
      for (const n of body.refImages ?? []) checkFile('картинка-референс', n)
      for (const v of body.refVideos ?? []) checkFile('видео-референс', v?.path)
      for (const n of body.refAudios ?? []) checkFile('аудио-референс', n)
      checkFile('первый кадр', body.firstFrame)
      checkFile('последний кадр', body.lastFrame)
      checkFile('исходное видео для продления', body.extendSourceVideo)
      if (missing.length > 0) {
        const list = missing.map((m) => `${m.kind} «${m.name}»`).join('; ')
        return NextResponse.json(
          {
            error:
              st("Не найдены файлы в папке input/ ComfyUI: {{p1}}. Так бывает, если видео/настройки восстановлены после переустановки или файлы удалены из input/ ComfyUI вручную. Уберите эти референсы из списка и загрузите их заново — либо верните файлы в папку input/ ComfyUI.", { p1: list }),
            missingRefs: missing,
          },
          { status: 400 },
        )
      }
    }

    // (правка 212) Extend: итоговое разрешение клипов = РАЗМЕР ИСХОДНИКА.
    // Раньше оставался дефолт (16:9 + finalResolution) — клипы генерились
    // в чужом разрешении, и на шве «оригинал → продолжение» был виден
    // скачок масштаба. ffmpeg -i даёт точные W×H исходника.
    if (body.mode === 'extend' && body.extendSourceVideo) {
      try {
        const srcPath = path.join(cfg.inputDir, body.extendSourceVideo)
        if (fs.existsSync(srcPath)) {
          const ffmpegBin = await resolveFfmpeg()
          if (ffmpegBin) {
            const probe = await execFileAsync(ffmpegBin, ['-hide_banner', '-i', srcPath], { timeout: 15_000 })
              .then(() => '')
              .catch((e: unknown) => ((e as { stderr?: string }).stderr ?? ''))
            // (правка 359) Разрешение ищем ТОЛЬКО в строке видеопотока —
            // общий /\d+x\d+/ мог зацепить размер из метаданных/тегов.
            const videoLine = probe.split('\n').find((l) => /Stream #.*Video:/.test(l)) ?? probe
            const m = /(\d{2,5})x(\d{2,5})/.exec(videoLine)
            if (m) {
              let w = parseInt(m[1], 10)
              let h = parseInt(m[2], 10)
              // (правка 218) SAR≠1: генерируем в DISPLAY-аспекте — как файл
              // выглядит при воспроизведении (конкат склейки тоже считает
              // цель по DAR), иначе клип и исходник расходятся по пропорции.
              const sarM = /SAR (\d+):(\d+) DAR (\d+):(\d+)/.exec(probe)
              if (sarM) {
                const sw = parseInt(sarM[1], 10)
                const sh = parseInt(sarM[2], 10)
                if (sw > 0 && sh > 0 && sw !== sh) {
                  w = w * sw
                  h = h * sh
                }
              }
              // чётные стороны — yuv420p не умеет нечётные
              body.targetDimensions = {
                width: 2 * Math.round(w / 2),
                height: 2 * Math.round(h / 2),
              }
            }
          }
        }
      } catch {
        // проба не удалась — остаётся путь по aspectRatio, как раньше
      }

      // (правка 254) Фактическая длина исходника в кадрах: план хвоста
      // латент-маскирующей цепочки клампится к ней в билдере. Без этого
      // короткий исходник давал сдвиг preserved-зоны маски → «чистый шум»
      // в начале первого клипа.
      try {
        const srcPath2 = path.join(cfg.inputDir, body.extendSourceVideo)
        if (fs.existsSync(srcPath2)) {
          const pr = await probeVideoFile(srcPath2)
          if (Number.isFinite(pr.frames) && pr.frames > 0) {
            body.extendSourceFrames = pr.frames
          }
          // (правка 420) Резолв первозданного латента исходника — НЕ для
          // генерации (сид остаётся пиксельным, правки 409/419), а для
          // ПОСТ-СБОРКИ combined-латента итога: таймлайн склейки собирается
          // из латентных кусков ПОСЛЕ сэмплеров и сохраняется файлом
          // (lossless-рефайн/апскейл продлённого видео). Латента нет или он
          // не бьётся с mp4 — билдер сам энкоднет исходник целиком (fallback).
          const srcName = typeof body.extendSourceName === 'string' ? path.basename(body.extendSourceName) : ''
          const srcSubRaw = typeof body.extendSourceSubfolder === 'string'
            ? body.extendSourceSubfolder.split(/[\\/]/).filter(Boolean)
            : []
          if (srcName && srcSubRaw.length <= 1 && !srcSubRaw.some((x) => x === '.' || x === '..')) {
            const resolved = resolveSourceLatent(srcSubRaw[0] ?? '', srcName, pr, (reason) =>
              console.warn(`[generate/extend] первозданный латент не используется (${srcName}): ${reason}`),
            )
            if (resolved) {
              body.extendSourceLatentFile = resolved.file
              // (правка 1044) канва latent-файла может быть шире mp4 после
              // финального crop; билдер центрированно обрежет её до цели.
              body.extendSourceLatentWidth = resolved.width
              body.extendSourceLatentHeight = resolved.height
            }
          }
        }
      } catch {
        // проба кадров не удалась — билдер останется на плане по длительности
      }
    }

    // (правка 161) extend-рефы: картинки загружаются в ВНУТРЕННИЙ кэш
    // Extender-ноды через /h3_extender/ref/upload — нода ожидает
    // content-addressed descriptor (id = 64 hex), а НЕ имя файла из
    // input/ ComfyUI. Поэтому: (1) staged-файл читаем локально;
    // (2) upload в кэш ноды;
    // (3) в body.extendRefsDescriptor[] — descriptors (не имена файлов),
    //     body.extendRefs — оставляем имена для метаданных («Повторить»).
    // (правка 161) Клиент может прислать extendRefsBase64 — массив base64
    // (data-URI), если картинки ещё не загружены в staged.
    const extendRefDescriptors: ExtenderRefDescriptor[] = []
    const extendRefsStaged: string[] = []
    if (body.extendRefs?.length) {
      for (const rawName of body.extendRefs) {
        // (правка 421) basename(): имя приходит от клиента и дальше уходит в
        // path.join(input/, ...) — единообразно с остальными роутами.
        const name = path.basename(String(rawName))
        const staged = await readStaged(name)
        if (staged) {
          const desc = await uploadExtenderRef(staged, name)
          extendRefDescriptors.push(desc)
          extendRefsStaged.push(name)
          await deleteStaged(name)
        } else {
          // Файл уже в ComfyUI input/ — читаем с диска и upload в кэш ноды.
          const filePath = path.join(cfg.inputDir, name)
          if (!fs.existsSync(filePath)) {
            return NextResponse.json(
              { error: st("Реф продления «{{p1}}» не найден в input/ ComfyUI — удалите его из списка и загрузите заново.", { p1: name }) },
              { status: 400 },
            )
          }
          const buf = fs.readFileSync(filePath)
          const desc = await uploadExtenderRef(buf, name)
          extendRefDescriptors.push(desc)
          extendRefsStaged.push(name)
        }
      }
    }
    if (body.extendRefsBase64?.length) {
      for (let i = 0; i < body.extendRefsBase64.length; i++) {
        const raw = body.extendRefsBase64[i]
        const b64 = raw.replace(/^data:image\/\w+;base64,/, '')
        const buf = Buffer.from(b64, 'base64')
        const ext = raw.includes('/png') ? 'png' : 'jpg'
        const name = `extref_${Date.now()}_${i}.${ext}`
        const desc = await uploadExtenderRef(buf, name)
        extendRefDescriptors.push(desc)
        extendRefsStaged.push(name)
      }
    }
    if (extendRefDescriptors.length > 0) {
      body.extendRefDescriptors = extendRefDescriptors as unknown as Array<Record<string, unknown> & { id: string }>
      if (extendRefsStaged.length > 0) {
        // Обновляем имена (staged → comfy) для метаданных.
        body.extendRefs = extendRefsStaged.map((n) => transfers[n] ?? n)
      }
    }

    // Custom LoRAs: inject enabled ones from config (правка 44).
    // (правка 89) Сверка с файлами на диске: запись в loras.json, файл
    // которой удалён вручную мимо приложения, — «призрак», ComfyUI упал бы
    // на загрузке несуществующей лоры. Такие записи молча пропускаем.
    // (правка 1046) Повреждённые файлы (пустая/недокачанная LoRA) отсекаем:
    // ComfyUI падает на LoraLoaderModelOnly и обрывает промпт целиком.
    //
    // (правка 1162) Встроенных лор в студии нет: через customLoras идут
    // только пользовательские лоры (рефайнер управляется ползунком
    // «Детализация», а refiner-LoRA отсекает фильтр в loras-config).
    const loraFiles = new Set(listLoraFiles())
    const loraEntries = filterBrokenLoras(
      loadLoras().filter((e) => e.enabled && loraFiles.has(e.name)),
    )
    // (правка 89) Исходный промпт БЕЗ триггеров — уйдёт в метаданные,
    // иначе «Повторить генерацию» допишет триггеры к уже дописанному
    // промпту и они начнут накапливаться с каждым повтором.
    const promptForMeta = body.prompt
    // (правка 483) То же для extend-клипов: conditioning продления строится
    // из extendClips[i].prompt (а не body.prompt), поэтому триггеры
    // дописываем в КАЖДЫЙ клип. Оригиналы сохраняем — в мету уходят чистые,
    // иначе «Повторить» накапливал бы триггеры в клипах.
    const extendClipsForMeta = body.extendClips
    body.customLoras = loraEntries.length > 0
      ? loraEntries.map((e) => ({ name: e.name, strength: e.strength }))
      : undefined
    // (правка 1153) Refiner-LoRA Open-Regenerate 2K — ТОЛЬКО Pass 2
    // двухпроходной генерации (pipeline 'full'); в draft её нет. Файл
    // обязательный (реестр 1151); нет на диске — молча выключаем.
    const refinerStrength = clampRefinerStrength(body.refinerDetail)
    body.refinerLoraStrength =
      body.pipeline !== 'draft' && refinerStrength > 0 && modelExists('lora_open_regenerate_2k')
        ? refinerStrength
        : 0
    if (loraEntries.length > 0) {
      // Append trigger words to the prompt (правка 46)
      const triggers = loraEntries
        .map((e) => e.trigger?.trim())
        .filter((t): t is string => !!t)
      if (triggers.length > 0) {
        const suffix = ' ' + triggers.join(', ')
        body.prompt = body.prompt + suffix
        // (правка 483) extend: триггеры в промпт каждого клипа
        if (body.mode === 'extend' && body.extendClips?.length) {
          body.extendClips = body.extendClips.map((c) => ({ ...c, prompt: c.prompt + suffix }))
        }
      }
    }

    // (правка 1176) Подсказка из описаний ассетов — в том же формате, что у
    // пакового выхода prompt_hint («identity: …; background: …»). Делается ПОСЛЕ
    // capture promptForMeta и триггеров LoRA: в мету уходит чистый промпт, иначе
    // «Повторить генерацию» дописывал бы подсказку поверх уже дописанного.
    // Флаг refModHint=false выключает текст, когда пользователь хочет держать
    // промпт своим.
    if (!refModsSkipped && body.refModHint !== false && resolvedMods.hint) {
      body.prompt = appendRefModHint(body.prompt, resolvedMods.hint)
      console.log(`[refmod] подсказка в промпте: ${resolvedMods.hint.slice(0, 120)}`)
    }

    // (правки 1273/1274) Пресеты-добавки («Изображения» и «Генерация»):
    // выбранные фрагменты доклеиваются к промпту НАПРЯМУЮ, без ассистента.
    // Делается там же, где и суффикс «стоп-кадра» — ПОСЛЕ capture promptForMeta
    // и подсказок: в сайдкар, историю и поле ввода фрагменты не попадают,
    // «Повторить»/«Править» не наращивают их с каждым прогоном (выбор держится
    // в сторе вкладки). Порядок доклейки: ракурс → движение → стиль → грейд →
    // плёнка (правило сообщества: кинематографические слова ближе к концу
    // промпта). Неизвестные id и 'none' пропускаются молча. В extend пресетов
    // нет: там промпты у каждого клипа свои.
    if (body.promptPresets && body.mode !== 'extend') {
      const frags = resolvePresetFragments(body.promptPresets, body.promptPresetsCustom, body.promptPresetsOverrides)
      if (frags.length > 0) {
        body.prompt = `${body.prompt.trimEnd()}\n\n${frags.map((f) => f.fragment).join('\n')}`
        console.log(`[presets] добавлено фрагментов: ${frags.length} (${frags.map((f) => `${f.category}:${f.id}`).join(', ')})`)
      }
    }

    // (правка 1208) «Изображения»: в конец промпта, который реально уходит в
    // воркфлоу, всегда дописывается «стоп-кадр». Делается ПОСЛЕ capture
    // promptForMeta (и после триггеров/подсказки ассетов): в сайдкар
    // .meta.json, историю промптов и поле ввода суффикс не попадает, поэтому
    // «Повторить»/«Править» не наращивают его с каждым прогоном.
    if (body.photoMode === true) {
      const base = body.prompt.trimEnd()
      if (!base.endsWith(PHOTO_PROMPT_SUFFIX)) {
        body.prompt = `${base}\n\n${PHOTO_PROMPT_SUFFIX}`
      }
    }

    // Diffusion model: inject from config if set (правка 45).
    // (правка 89) Файл мог быть удалён с диска после выбора — проверяем
    // существование, иначе шаблон падает на UNETLoader с отсутствующим файлом.
    // (правка 1282) Проверка вынесена в resolveConfiguredDiffusionModel(): те же
    // графы строят Refine, «Частями», тайловый апскейл, ControlNet и Face
    // Refine, и раньше они имя с диска не сверяли — на machines без выбранного
    // чекпоинта прогон вставал на «Недопустимое значение для
    // <UNETLoader.unet_name>». Плюс теперь отбраковываются обрывы докачки
    // (файл меньше 64 МБ).
    body.diffusionModel = resolveConfiguredDiffusionModel()

    // (правка 1088) Bounded attention для карт <12 ГБ: QKV-буфер pass 2 на
    // 1080p (3–6 ГБ) не оставляет места под остальные активации. Узел режет
    // Q/K/V и out_proj по токенам, математика не меняется.
    // (правка 1089) Порог — по фактической VRAM; поверх — настройка
    // «Bounded Attention» (auto/on/off) и MINIMAX_BOUNDED_ATTN=1/0 для замеров.
    // (правка 1092) В auto узел ставится и на больших картах, если канва
    // ≥ 1.5 Мп: токенов (а значит и QKV-буфера) там больше, чем на 1080p.
    // (правка 1095) Плюс авто считает длину последовательности: на 480p/коротких
    // кликах поблочный attention дороже, чем экономит (память закрывают
    // head_chunks и чанки FFN), поэтому он не ставится.
    // (правка 1164) Объём VRAM нужен ДО расчёта канвы: потолок «Свободного
    // разрешения» зависит от карты (4 Мп по умолчанию, 8.3 Мп = 4K на картах от
    // 16 ГБ, см. resolution-tiers). Зажимаем body.finalResolution именно здесь,
    // чтобы одно значение видели и оценка токенов ниже, и воркфлоу-шаблон (он
    // читает p.finalResolution), и сайдкар.
    const vramGb = await gpuVramTotalGb()
    const freeCapMp = freeMaxMpForVram(vramGb)
    if (body.targetDimensions === undefined && Number(body.finalResolution) > freeCapMp) {
      console.warn(
        `[generate] свободное разрешение ${body.finalResolution} Мп ограничено до ${freeCapMp} Мп: ` +
        `на карте ${vramGb?.toFixed(1) ?? '?'} ГБ VRAM большая канва не помещается`,
      )
      body.finalResolution = freeCapMp
    }
    const genCanvasMP = body.targetDimensions
      ? (body.targetDimensions.width * body.targetDimensions.height) / 1e6
      : Math.min(freeCapMp, Math.max(0, Number(body.finalResolution) || 0))
    const genCanvas = body.targetDimensions
      ? { w: Number(body.targetDimensions.width), h: Number(body.targetDimensions.height) }
      : (() => {
          const d = finalDimsFromMegapixels(String(body.aspectRatio ?? '16:9 (Widescreen)'), genCanvasMP)
          return { w: d.genW, h: d.genH }
        })()
    // (правка 1096) В «Продлении» body.duration — не длина клипа: последовательность
    // задаёт самый длинный клип цепочки (plus голова перекрытия). Для авто-правила
    // bounded attention считаем её честно, иначе 150-секундный клип выглядел бы как
    // 5-секундный и узел не поставился бы на том прогоне, где он нужен.
    const genDurSec = (() => {
      const d = Number(body.duration) || 5
      if (body.mode !== 'extend') return d
      const clips: Array<{ duration?: number }> = Array.isArray(body.extendClips) ? body.extendClips : []
      const maxClip = clips.reduce((m, c) => Math.max(m, Number(c?.duration) || 0), 0)
      return Math.max(d, maxClip)
    })()
    const genSeqTokens = h3TransientGB(genCanvas.w, genCanvas.h, framesForDuration(genDurSec)).seq
    // (правка 1115) Veda Sparse Attention требует ядро >= 0.38: на откатном
    // 0.33 узел импортируется, но в рантайме не работает. Настройку на старом
    // ядре не показываем, а если она осталась включённой — тихо выключаем.
    if (body.vedaAttention === true && !coreSupportsVeda(cfg.comfyCore)) {
      console.warn('[generate] Veda Sparse Attention недоступна на ядре ' + (cfg.comfyCore || '?') + ' — выключена')
      body.vedaAttention = false
    }
    // (правка 1282) Тот же класс отказа, что и с именем UNet из config.ini: узел
    // VedaSparseAttention ссылается на предиктор по имени, и если файла
    // models/veda/minimax_h3_t2va_veda_8nfe_600step_preview_fp8.safetensors на
    // диске нет, ComfyUI отклоняет ВЕСЬ граф на валидации. Выключаем режим.
    if (body.vedaAttention === true && !vedaPredictorAvailable()) {
      console.warn('[generate] Veda: предиктор в models/veda не найден на диске — режим выключен')
      body.vedaAttention = false
    }
    // (правка 1164) vramGb считаем выше, до расчёта канвы.
    // (правка 1312) Профиль дробления DiT решается по бюджету задачи, а не по
    // объёму карты: bounded attention + 16 групп голов + 8 чанков FFN стоят
    // дорогих лишних прогонов, и на 480p/коротких клипах они не окупаются.
    const autotuneSeq = genSeqTokens + (refModsSkipped ? 0 : resolvedMods.tokens)
    const loraPatchCount = loraEntries.length + ((body.refinerLoraStrength ?? 0) > 0 ? 1 : 0)
    // (правка 1313) явный отказ от дробления — тогда обвязка модели не ставится
    // вообще, а окна не предлагаются; прогноз в логе остаётся честным
    const noSplit = body.h3Splitting === 'off'
    const autotune = autotuneH3Chunks({
      seqTokens: autotuneSeq,
      vramGb,
      reserveGb: cfg.reserveGb,
      headroomGb: cfg.vramHeadroom,
      loraPatches: loraPatchCount,
      headChunks: body.lowVramHeadChunks,
      ffChunks: body.chunkFFChunks,
      tokenChunk: body.boundedTokenChunk,
      noSplitting: noSplit,
    })
    console.log(formatH3Autotune(autotune, autotuneSeq))
    for (const note of autotune.notes) console.log(`[vram-autotune] ${note}`)
    // явный выбор пользователя в настройках всегда главнее авто-профиля:
    // вместо подмены полей передаём шаблону и плану один флаг «задача влезает»
    body.vramFitsFull = autotune.profile !== 'safe'
    body.h3Splitting = noSplit ? 'off' : 'auto'
    body.boundedAttention = noSplit ? false : resolveBoundedAttention(
      normalizeBoundedAttentionMode(body.boundedAttentionMode),
      vramGb,
      {
        vedaAttention: body.vedaAttention === true,
        genMP: genCanvasMP,
        seqTokens: autotuneSeq,
        fitsWithoutBounded: autotune.profile !== 'safe',
      },
    )
    // (правка 1095) VRAM нужна и шаблону: по ней подбирается token_chunk
    // bounded attention (на больших картах крупнее кусок = меньше прогонов
    // qkv_proj = быстрее при той же математике).
    body.vramTotalGb = vramGb
    // (правка 1133) Живое превью — общая настройка из config.ini ([ui] live_preview).
    // false: шаблон не ставит узлы превью, сэмплеры берут модель напрямую.
    // (правка 1181) В «Изображениях» превью тоже работает: '46:19c' берёт
    // min(кадры клипа, бюджет), то есть 5 кадров вместо 8 — узел не просит
    // больше, чем есть.
    body.previewEnabled = cfg.livePreview

    // (правка 1131) VRAM-план: прогноз пика pass 2 и, если клип не влезает,
    // авто-временные окна. Раньше длинный/крупный клип просто уходил в OOM
    // через несколько минут; окна режут пик пропорционально длине окна.
    // Не для «Продления» (там свои клипы и сэмплеры), не для «Зациклено»
    // (своя обёртка латента) и не для «Кадров» (keyframe-условия привязаны к
    // номерам кадров — окна их не проверяли).
    const allowAutoWindow = body.mode !== 'extend' && body.mode !== 'flf'
      && body.loop !== true && body.autoContextWindows !== false
      && body.photoMode !== true // (правка 1186) клип картинки (22 кадра) окнами не режется
      && !noSplit // (правка 1313) «не дробить ничего» отменяет и окна
    // (правка 1171) Считаем, сколько LoRA реально сядет в граф: пользовательские
    // (уже отфильтрованные «призраков»/битых) + refiner, если сила > 0. Патч
    // поверх int8-весов стоит резидентной VRAM, и без этого план недооценён.
    // (правка 1312) то же число считает авто-профиль выше — считаем один раз.
    const vramPlan = planH3Vram({
      width: genCanvas.w,
      height: genCanvas.h,
      seconds: genDurSec,
      vramGb,
      reserveGb: cfg.reserveGb,
      headroomGb: cfg.vramHeadroom,
      bounded: body.boundedAttention === true,
      fitsFull: body.vramFitsFull === true,
      noSplitting: noSplit, // (правка 1313)
      headChunks: body.lowVramHeadChunks,
      tokenChunk: body.boundedTokenChunk,
      ffChunks: body.chunkFFChunks,
      autoWindow: allowAutoWindow,
      loraPatches: loraPatchCount,
      // (правка 1175) Токены ассетов: RefMod едет по родной ref-цепочке, т.е.
      // его токены живут в последовательности каждого блока DiT.
      refTokens: refModsSkipped ? 0 : resolvedMods.tokens,
    })
    // (правка 1419) Pass 1 без временных окон: окна (46:70) режут общую цепочку
    // модели и вешаются на оба прохода. Но Pass 1 идёт по НИЗКОЙ канве
    // (computePass1Canvas) и обычно сам влезает в бюджет — тогда он получает
    // отдельную ветку цепочки мимо 46:70, а окна остаются только у Pass 2.
    // Прогноз считаем теми же размерами кусков, что реально пойдут в общую
    // цепочку графа (boundedTokenChunk/autoChunkFFChunks по финальной канве и
    // длине окна), и по кадрам полной длины. Если Pass 1 сам не влезает
    // (длинный клип/большая low-res канва) — окна у обоих проходов, как раньше.
    // Для draft Pass 2 нет, ветка не разделяется (шаблон тоже смотрит !draft).
    let pass1Vram: { width: number; height: number; peakGb: number; fits: boolean } | null = null
    body.pass1NoWindow = false
    if (vramPlan.window) {
      body.contextWindow = {
        length: vramPlan.window.length,
        overlap: vramPlan.window.overlap,
      }
      if (body.pipeline !== 'draft') {
        const pass1Aspect = body.targetDimensions
          ? `${body.targetDimensions.width}:${body.targetDimensions.height}`
          : String(body.aspectRatio || '16:9 (Widescreen)')
        const pass1FinalRes = body.finalResolution ?? 0.7
        const pass1LowResMP = clampLowResMP(body.lowResMP ?? 0.2, pass1FinalRes)
        // внутри ветки pipeline !== 'draft', поэтому singleCanvas только у flf
        const pass1SingleCanvas = body.mode === 'flf'
        const pass1FinalDims = resolveGenerationFinalDims({
          targetDimensions: body.targetDimensions,
          aspect: pass1Aspect,
          finalResMP: pass1FinalRes,
          singleCanvas: pass1SingleCanvas,
        })
        const pass1Canvas = computePass1Canvas(
          pass1Aspect,
          pass1FinalDims,
          pass1LowResMP,
          body.targetDimensions,
          pass1SingleCanvas,
          pass1EnforcesFloor(body),
        )
        const pass1Seq = h3TransientGB(pass1Canvas.w, pass1Canvas.h, framesForDuration(Math.max(1, genDurSec))).seq
          + (refModsSkipped ? 0 : resolvedMods.tokens)
        // (правка 1419) Общая цепочка модели у обоих проходов — размеры кусков
        // те же, что выберет шаблон: финальная канва (ceil32) × длина окна.
        const chainTransients = h3TransientGB(pass1FinalDims.genW, pass1FinalDims.genH, vramPlan.window.length)
        const chainTokenChunk = boundedTokenChunk(vramGb, chainTransients.seq, body.boundedTokenChunk)
        const chainFFBase = autoChunkFFChunks(
          chainTransients.ffnGb,
          body.chunkFFChunks,
          vramGb,
          body.vramFitsFull === true ? 1.4 : undefined,
        )
        const chainFFChunks = body.boundedAttention === true ? Math.max(8, chainFFBase) : chainFFBase
        const pass1Peak = estimateH3Peak(
          pass1Seq,
          body.boundedAttention === true,
          chainTokenChunk,
          chainFFChunks,
        )
        const pass1Fits = !vramPlan.overBudget && h3FitsBudget(pass1Peak.peakGb, vramPlan.budgetGb)
        body.pass1NoWindow = pass1Fits
        pass1Vram = { width: pass1Canvas.w, height: pass1Canvas.h, peakGb: pass1Peak.peakGb, fits: pass1Fits }
        vramPlan.notes.push(
          pass1Fits
            ? `Pass 1 без временных окон: канва ${pass1Canvas.w}×${pass1Canvas.h}, прогноз ` +
              `${pass1Peak.peakGb.toFixed(1)} ГБ из ${vramPlan.budgetGb.toFixed(1)} ГБ — влезает, окна остаются только у Pass 2`
            : `Pass 1 остаётся с временными окнами: канва ${pass1Canvas.w}×${pass1Canvas.h}, прогноз ` +
              `${pass1Peak.peakGb.toFixed(1)} ГБ из ${vramPlan.budgetGb.toFixed(1)} ГБ — не влезает`,
        )
      }
    }
    console.log(formatH3VramPlan(vramPlan))

    /* (правка 1318) 2D-апскейлер включается в настройках, но его чекпоинт
       опциональный (364 МБ, скачивается вручную). Без весов узел падал бы в
       середине прогона ошибкой ComfyUI, поэтому если файла нет — возвращаемся
       на 3D: он есть в любой установленной студии. Правим ДО submitVideo и ДО
       recordPendingMeta, чтобы сайдкар писал честно — 3d. */
    if (body.latentUpscalerBackend === '2d' && !modelExists('upscaler2d')) {
      console.warn('[upscaler] 2D выбран в настройках, но чекпоинт «Latent Upscaler 2D» не найден — апскейлим 3D')
      body.latentUpscalerBackend = '3d'
    }

    /* (правка 1318) Ускорение видео-референсов CodecOPSD. По умолчанию
       ВЫКЛЮЧЕНО, и включённая настройка сама по себе граф не меняет: узлы
       подменяются только если пакет нод зарегистрирован в запущенном ComfyUI,
       файл LoRA на месте и у задачи есть видео-референс. Причина отказа
       пишется в лог — иначе «галочка стоит, а ускорения нет» неотличимо от
       штатного режима. */
    const codec = await codecRefsVerdict(refVideosForSubmit?.length ?? 0)
    body.codecRefs = codec.use
    /* (правка 1322) Ручки ускорения берутся из Настроек программы. SageAttention
       включается только если пакет реально есть в Python бэкенда: иначе нода
       автора упадёт в середине прогона, а пользователь не сможет это починить. */
    const tune = { ...cfg.codecRefsTuning }
    if (tune.sage && !codecRefsSageAvailable()) {
      console.warn('[codec-refs] SageAttention включён в настройках, но пакета sageattention в бэкенде нет — считаем на обычном внимании')
      tune.sage = false
    }
    body.codecRefsTuning = tune
    console.log(`[codec-refs] ${codec.use ? 'прореживание видео-референсов' : 'штатный граф'} — ${codec.why}`
      + (codec.use ? ` (режим ${tune.mode}, рефы ${tune.size}, VLM ${tune.vlmPrec}, LoRA ×${tune.strength}${tune.sage ? ', SageAttention' : ''})` : '')
      + (codec.warn ? ` — ${codec.warn}` : ''))
    if (codec.use && (body.lowVramAttention === true || body.boundedAttention === true)) {
      // Их LoRA меняет forward самих блоков DiT и зовёт attention напрямую,
      // поэтому наши object_patches на attn.forward могут не сработать. Честно
      // предупреждаем: план VRAM в этом случае недооценён.
      console.warn('[codec-refs] включено ускорение референсов: узлы LowVRAM/bounded attention могут не применяться — пик VRAM выше расчётного')
    }

    // VRAM arbitration: LLM должен ПОЛНОСТЬЮ покинуть VRAM до загрузки MiniMax.
    // Mutex держится и на submit — окно для гонки с чатом исключено.
    // (правка 493) refVideosForSubmit — с подменёнными путями сжатых копий.
    const run = await runGeneration(() => submitVideo({ ...body, refVideos: refVideosForSubmit }))
    if (!run.ok) {
      // (правка 587) Отказ ПОСЛЕ загрузки референсов (409/503 из-под mutex —
      // LLM-чат начался между quick-чеком и здесь) оставлял файлы-сироты в
      // input/ ComfyUI. Удаляем best-effort; только для 409/503: при 500
      // submit мог частично встать в очередь, и удаление сломало бы джоб.
      if (uploadedThisRequest.length && (run.status === 409 || run.status === 503)) {
        try {
          await fetch(`${COMFY_URL}/upload/delete`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ delete: uploadedThisRequest }),
            // (правка 954) best-effort-очистка не должна подвешивать ответ:
            // если ComfyUI занят/завис, роут ждал этот fetch бесконечно.
            signal: AbortSignal.timeout(5_000),
          }).catch(() => {})
        } catch { /* best-effort */ }
      }
      return NextResponse.json({ error: run.error }, { status: run.status })
    }
    const result = run.result
    // Set active prompt so KJ preview events can be mapped
    if (result.prompt_id) {
      setActivePrompt(result.prompt_id)
      // Server-side metadata: persist the job params NOW so the sidecar can
      // be written on completion even if the browser tab is closed.
      // (правка 89) промпт без триггерных слов — см. комментарий выше;
      // (правка 483) extend-клипы в мету — тоже чистые (без триггеров)
      recordPendingMeta(result.prompt_id, {
        ...body,
        prompt: promptForMeta,
        ...(extendClipsForMeta ? { extendClips: extendClipsForMeta } : {}),
      }, {
        // (правка 1206) цена ассетов и факт, что их сняло откатное ядро, —
        // поля только для меты, в воркфлоу они не уходят
        appliedRefModTokens: refModsSkipped ? 0 : resolvedMods.tokens,
        refmodsSkipped: refModsSkipped,
      })
      // (правка 331) Журнал inflight: фронт прислал clientToken в теле POST —
      // после перезагрузки страницы во время этого запроса он найдёт здесь
      // prompt_id через GET /api/comfy/inflight и re-attach'ит поллинг.
      const clientToken = (body as { clientToken?: unknown }).clientToken
      if (typeof clientToken === 'string' && clientToken.length > 0 && clientToken.length <= 100) {
        recordInflight(clientToken, result.prompt_id)
      }
    }
    return NextResponse.json({
      ...result,
      staged_transfers: transfers,
      // (правка 1131) Короткая сводка плана — клиент пишет её в консоль, чтобы
      // решение по окнам/пику было видно без чтения серверного лога.
      vramPlan: {
        frames: vramPlan.frames,
        peakGb: Number(vramPlan.peakGb.toFixed(2)),
        budgetGb: Number(vramPlan.budgetGb.toFixed(2)),
        loraPatchGb: Number(vramPlan.loraPatchGb.toFixed(2)),
        window: vramPlan.window,
        overBudget: vramPlan.overBudget,
        // (правка 1419) Pass 1 мимо окон (если влезает сам) + его прогноз.
        pass1NoWindow: body.pass1NoWindow === true,
        ...(pass1Vram ? {
          pass1: {
            width: pass1Vram.width,
            height: pass1Vram.height,
            peakGb: Number(pass1Vram.peakGb.toFixed(2)),
            noWindow: pass1Vram.fits,
          },
        } : {}),
        notes: vramPlan.notes,
      },
      // (правка 1161) Честный ответ «легла ли refiner-LoRA в Pass 2»: 0 — нет
      // (драфт, сила 0 или файла нет на диске). Клиент кладёт это значение в
      // genParamsMap, и оно уходит в сайдкар: метаданные показывают лору только
      // тогда, когда она реально была в графе.
      applied_refiner_detail: body.refinerLoraStrength ?? 0,
      // (правка 1175) сколько ассетов реально села в граф и сколько токенов они
      // стоят; skipped = ядро без пака RefMod (откатное 0.33) — UI честно
      // предупреждает, что ассеты в этом прогоне не участвовали.
      applied_refmods: refModsSkipped ? [] : resolvedMods.mods,
      refmods_skipped: refModsSkipped,
      refmods_tokens: refModsSkipped ? 0 : resolvedMods.tokens,
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    // (правка 1337) 413 от ComfyUI (потолок загрузки, старые ядра — 10 МиБ):
    // человеческий текст вместо строки aiohttp.
    return NextResponse.json(
      { error: /\(413\)/.test(msg) ? st("Файл слишком большой для ComfyUI") : msg },
      { status: 500 },
    )
  }
}
