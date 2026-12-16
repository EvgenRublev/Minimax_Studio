import { NextRequest, NextResponse } from 'next/server'
import { promises as fs } from 'fs'
import { existsSync } from 'fs'
import path from 'path'
import { submitWorkflowJson } from '@/lib/comfy/minimax-h3-client'
import { setActivePrompt } from '@/lib/comfy/progress-tracker'
import { getAppConfig } from '@/lib/app-config'
import { sanitizeFolderPath } from '@/lib/gallery-folders' // (правка 495)
import { runGeneration, assertGenerationAllowed } from '@/lib/vram-arbiter'
import { buildTileUpscaleWorkflow, computeTileGeometry, DEFAULT_TILE_UPSCALE_PROMPT } from '@/lib/comfy/tile-upscale-template'
import { gpuVramTotalGb, resolveBoundedAttention, normalizeBoundedAttentionMode } from '@/lib/comfy/gpu-vram' // (правка 1089)
import { h3TransientGB } from '@/lib/comfy/minimax-h3-template' // (правка 1312)
import { autotuneH3Chunks, formatH3Autotune } from '@/lib/comfy/h3-attention-autotune' // (правка 1312)
import { recordPendingMetaRaw } from '@/lib/pending-meta'
import { readPromptChain, readMetaImageRefs, resolveSourceLatent } from '@/lib/refine-meta'
import { probeVideoFile } from '@/lib/video-probe'
import { getVideoFormatSettings } from '@/lib/video-format-server' // (правка 386)
import { enabledCustomLoras, loraTriggerSuffix } from '@/lib/loras-config'
import { REFINER_LORA_NAME, clampRefinerStrength } from '@/lib/comfy/refiner-lora' // (правка 1158)
import { resolveConfiguredDiffusionModel, modelExists } from '@/lib/model-downloader' // (правка 1158)
import { st } from '@/lib/i18n/server'
import { resolveSeed } from '@/lib/comfy/seed'

/**
 * POST /api/comfy/tile-upscale — tiled latent upscale (MMH3UltimateUpscale).
 *
 * Body:
 *   sourceFilename  — имя файла в папке output ComfyUI (или inputSource)
 *   sourceSubfolder — подпапка output
 *   prompt?         — caption (default: enhance-промпт)
 *   seed?           — (-1/undefined = random)
 *   tileSize?       — размер тайла, px (multiple of 32). Default 768.
 *                     Количество тайлов считается автоматически (specific_size).
 *   overlap?        — пространственное перекрытие, px. Default 128.
 *   fade?           — ширина фейда, px. Default 64.
 *   chunkFrames?    — длина временного куска, кадры (multiple of 17). Default 136.
 *   temporalOverlap?— временное перекрытие, кадры. Default 17.
 *   anchorStrength?— 0–1. Default 0.999.
 *   inputSource?    — имя файла уже в ComfyUI input/ (файл с диска).
 *
 * Pipeline: копия output → input (или реюз), ffprobe, сборка workflow
 * (buildTileUpscaleWorkflow) и отправка через общий VRAM-арбитр.
 */
export const dynamic = 'force-dynamic'

export async function POST(req: NextRequest) {

  try {
    const body = await req.json() as {
      sourceFilename?: string
      sourceSubfolder?: string
      outputSubfolder?: string
      prompt?: string
      seed?: number
      tileSize?: number
      overlap?: number
      fade?: number
      chunkFrames?: number
      temporalOverlap?: number
      anchorStrength?: number
      inputSource?: string
      targetResolution?: number
      denoise?: number
      steps?: number
      /** (правка 1272) Tiled Diffusion: per-step смешивание тайлов (швы без
       *  мерцания). Отдельно от spatial split — при ВКЛ spatial split в графе нет. */
      tiledDiffusion?: boolean
      tiledDiffusionMethod?: 'gaussian' | 'uniform'
      /** (правка 1089) «Bounded Attention» из настроек: 'auto' | 'on' | 'off'. */
      boundedAttentionMode?: unknown
      /** (правка 1313) Общий выключатель дробления. */
      h3Splitting?: 'auto' | 'off'
      /** (правка 1095) token_chunk bounded attention (0 = 4096). */
      boundedTokenChunk?: number
      /** (правка 1158) Сила refiner-LoRA «Детализация» (0..2), своя для вкладки. */
      refinerDetail?: number
    }

    if (!body?.sourceFilename && !body?.inputSource) {
      return NextResponse.json({ error: st("sourceFilename (или inputSource) обязателен") }, { status: 400 })
    }
    // (правка 1385) Фактический seed — в граф и сайдкар.
    body.seed = resolveSeed(body.seed)

    const quickBlock = assertGenerationAllowed()
    if (quickBlock) {
      return NextResponse.json({ error: quickBlock }, { status: 409 })
    }

    const cfg = getAppConfig()

    // (правка 1089) Bounded attention — общее авторешение по VRAM + настройка
    // auto/on/off. Veda/Sparse в этом режиме не задействованы.
    // (правка 1132) VRAM нужна и шаблону — от неё бюджет кадров превью.
    const vramGb = await gpuVramTotalGb()
    // (правка 1312) В тайловом тракте последовательность задаёт один тайл
    // (tile_size × chunk_frames), а не весь клип: для типовой плитки 768 и куска
    // 136 кадров поблочный attention нужен далеко не всегда.
    const tuTile = Math.max(128, Number(body.tileSize) || 768)
    const tuFrames = Math.max(5, Number(body.chunkFrames) || 136)
    const tuSeq = h3TransientGB(tuTile, tuTile, tuFrames).seq
    const tuTune = autotuneH3Chunks({
      seqTokens: tuSeq,
      vramGb,
      reserveGb: cfg.reserveGb,
      headroomGb: cfg.vramHeadroom,
      loraPatches: enabledCustomLoras().length,
      noSplitting: body.h3Splitting === 'off', // (правка 1313)
    })
    const boundedAttention = body.h3Splitting === 'off'
      ? false
      : resolveBoundedAttention(
        normalizeBoundedAttentionMode(body.boundedAttentionMode),
        vramGb,
        { seqTokens: tuSeq, fitsWithoutBounded: tuTune.profile !== 'safe' },
      )
    console.log(formatH3Autotune(tuTune, tuSeq))

    // (правка 1135) 3D-апскейлер на GPU — главный пик VRAM в тайловом тракте:
    // его активации растут площадью кадра, а не числом тайлов. На 8–12 ГБ
    // цель 2160p (и 1440p на 8 ГБ) роняет прогон в WDDM-переполнение, поэтому
    // такие цели считаем на CPU: медленнее, но без OOM. 16 ГБ+ — всё на GPU.
    const upscaleTargetPx = Number(body.targetResolution) || 1080
    const upscaleCapPx = vramGb === null ? 1080 : vramGb < 10 ? 1080 : vramGb < 16 ? 1440 : 2160
    const upscaleDevice: 'cuda' | 'cpu' = upscaleTargetPx > upscaleCapPx ? 'cpu' : 'cuda'
    if (upscaleDevice === 'cpu') {
      console.warn(
        `[tile-upscale] цель ${upscaleTargetPx}p при ${vramGb?.toFixed(1) ?? '?'} ГБ VRAM: ` +
        '3D-апскейлер переведён на CPU (GPU-вариант не влезает; быстрее — снизить цель)',
      )
    }

    // (правка 483) LoRA из настроек — как в /api/comfy/generate: модель
    // получает их цепочкой customLoras (правка 1162: только пользовательские),
    // триггерные слова дописываются в conditioning-промпт.
    // В мету промпт пишется БЕЗ триггеров — «Повторить» добавит их заново по актуальному
    // списку, иначе бы они накапливались (правка 89).
    const customLoraEntries = enabledCustomLoras()
    const customLoras = customLoraEntries.length > 0
      ? customLoraEntries.map((e) => ({ name: e.name, strength: e.strength }))
      : undefined
    // (правка 1158) Refiner-LoRA Open-Regenerate 2K — ползунок «Детализация»
    // этой вкладки (своё значение, не из gen-store). Как в Refine/Pass 2:
    // 0 или файла нет на диске → узла в графе нет вовсе (VRAM не тратится).
    // Триггерные слова не добавляем: у refiner-лоры их нет.
    const refinerStrength = clampRefinerStrength(body.refinerDetail)
    const refinerOn = refinerStrength > 0 && modelExists('lora_open_regenerate_2k')
    if (refinerStrength > 0 && !refinerOn) {
      console.warn(
        `[tile-upscale] «Детализация» ${Math.round(refinerStrength * 100)}%: файла ${REFINER_LORA_NAME} нет в models/loras — ` +
        'refiner-LoRA пропущена (прокачать можно на вкладке «Модели»)',
      )
    }
    // Что реально легло в модель — для сайдкара: по нему видно, была ли
    // refiner-LoRA в прогоне и с какой силой.
    const appliedLoras = [
      ...(customLoras ?? []),
      ...(refinerOn ? [{ name: REFINER_LORA_NAME, strength: refinerStrength }] : []),
    ]
    const loraSuffix = loraTriggerSuffix(customLoraEntries)
    // Промпт для генерации: чистый промпт + триггеры; если промпта нет
    // вовсе, а триггеры есть — базой служит дефолтный enhance-промпт.
    const promptWithTriggers = (p: string | undefined): string | undefined => {
      if (!loraSuffix) return p
      const base = (p ?? '').trim() || DEFAULT_TILE_UPSCALE_PROMPT
      return `${base} ${loraSuffix}`
    }

    // ─── Копия output → input ───
    // (правка 495) Вложенные папки: subfolder — многоуровневый относительный
    // путь ('a/b'); сегменты '.'/'..' отбрасываются (правка 317).
    const sub = sanitizeFolderPath(body.sourceSubfolder || '')
    const outSub = sanitizeFolderPath(typeof body.outputSubfolder === 'string' ? body.outputSubfolder : sub)
    // (правка 1048) sourceFilename — только строка (см. fps/route.ts)
    const safeName = path.basename(typeof body.sourceFilename === 'string' ? body.sourceFilename : '')

    // (правка 722) Параметры тайлового апскейла — в сайдкар. Раньше в
    // метаданных не было НИ ОДНОГО из них (ни размера тайла, ни перекрытий,
    // ни denoise/steps): по сайдкару результата нельзя было понять, как он
    // собран. Значения — дефолты из tile-upscale-template.ts.
    const tileCommonMeta = {
      pipeline: 'full',
      tile_size: body.tileSize ?? 768,
      tile_overlap: body.overlap ?? 128,
      tile_fade: body.fade ?? 64,
      chunk_frames: body.chunkFrames ?? 136,
      temporal_overlap: body.temporalOverlap ?? 17,
      anchor_strength: body.anchorStrength ?? 0.999,
      target_resolution: body.targetResolution ?? 1080,
      denoise: body.denoise ?? 0.1,
      // pass1_steps — единый контракт для строки «Шаги» MetaDialog (как у
      // refine/face-refine). Поле steps оставлено: его пишут старые сайдкары.
      pass1_steps: body.steps ?? 2,
      steps: body.steps ?? 2,
      ...(body.tiledDiffusion === true && {
        tiled_diffusion: true,
        tiled_diffusion_method: body.tiledDiffusionMethod ?? 'gaussian',
      }),
      // (правка 1158) lora — как и раньше, список имён; в него теперь попадает и
      // refiner-LoRA, если она реально легла в модель (по сайдкару видно, что
      // прогон был с «Детализацией», и с какой силой).
      // (правка 1163) плюс структурированный `custom_loras` (имя + сила):
      // имена строкой силу не несут, и без этого рефайнер показывался ×1.00.
      ...(appliedLoras.length ? { lora: appliedLoras.map((l) => l.name).join(', '), custom_loras: appliedLoras } : {}),
      ...(refinerOn ? { refiner_detail: refinerStrength } : {}),
    }

    // ─── Файл с диска (inputSource) ───
    if (typeof body.inputSource === 'string' && body.inputSource) {
      const inName = path.basename(body.inputSource)
      const inPath = path.join(cfg.inputDir, inName)
      if (!existsSync(inPath)) {
        return NextResponse.json({ error: st("Файл не найден в input: {{p1}}", { p1: inName }) }, { status: 404 })
      }
      const userPrompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
      let probe: { width: number; height: number; frames: number }
      try {
        probe = await probeVideoFile(inPath)
      } catch (e) {
        return NextResponse.json(
          { error: st("Не удалось прочитать видео: {{p1}}", { p1: e instanceof Error ? e.message : String(e) }) },
          { status: 400 },
        )
      }

      // (правка 479) tile-геометрия для монотонного прогресса
      const tuGeom = computeTileGeometry({
        sourceWidth: probe.width,
        sourceHeight: probe.height,
        targetResolution: body.targetResolution,
        tileSize: body.tileSize,
        overlap: body.overlap,
        chunkFrames: body.chunkFrames,
        temporalOverlap: body.temporalOverlap,
        steps: body.steps,
        sourceFrames: probe.frames,
      })
      // (правка 1134) Без живого превью шаги тайлов считаются по progress-событиям.
      if (tuGeom) tuGeom.previewEnabled = cfg.livePreview
      const run = await runGeneration(() =>
        submitWorkflowJson(
          buildTileUpscaleWorkflow({
            sourceVideo: inName,
            diffusionModel: resolveConfiguredDiffusionModel(), // (правка 1282)
            sourceAudioPath: inPath, // (правка 488) аудио для latent-ветки
            sourceWidth: probe.width,
            sourceHeight: probe.height,
            prompt: promptWithTriggers(userPrompt), // (правка 483) триггеры LoRA
            seed: body.seed,
            tileSize: body.tileSize,
            overlap: body.overlap,
            fade: body.fade,
            chunkFrames: body.chunkFrames,
            temporalOverlap: body.temporalOverlap,
            anchorStrength: body.anchorStrength,
            // (правка 1381) файл с диска тоже уважает выбор папки (правка 997)
            outputSubfolder: outSub,
            targetResolution: body.targetResolution,
            denoise: body.denoise,
            steps: body.steps,
            tiledDiffusion: body.tiledDiffusion,
            tiledDiffusionMethod: body.tiledDiffusionMethod,
            ...(customLoras ? { customLoras } : {}), // (правка 483)
            ...(refinerOn ? { refinerLoraStrength: refinerStrength } : {}), // (правка 1158)
            boundedAttention, // (правка 1089)
            vramTotalGb: vramGb, // (правка 1132)
            previewEnabled: cfg.livePreview, // (правка 1133)
            upscaleDevice, // (правка 1135)
          // (правка 1095) token_chunk из настроек (0 = 4096)
          boundedTokenChunk: body.boundedTokenChunk,
          }),
          [['tu_upscale']],
          tuGeom,
        ),
      )
      if (!run.ok) {
        return NextResponse.json({ error: run.error }, { status: run.status })
      }
      if (run.result.prompt_id) {
        setActivePrompt(run.result.prompt_id)
        recordPendingMetaRaw(run.result.prompt_id, {
          prompt: userPrompt,
          model_type: 'minimax_h3_tileupscale',
          workflow: 'tile-upscale-MMH3UltimateUpscale',
          generation_mode: 'tileupscale',
          source_video: { filename: inName, subfolder: 'input' },
          source: { width: probe.width, height: probe.height, frames: probe.frames },
          seed: body.seed ?? -1,
          prompt_source: 'user',
          input_source: true,
          ...tileCommonMeta, // (правка 722) параметры тайлов + LoRA
        })
      }
      return NextResponse.json({
        ...run.result,
        inputName: inName,
        inputSource: true,
        source: { width: probe.width, height: probe.height, frames: probe.frames },
        tileInfo: tuGeom ?? undefined, // (правка 479)
      })
    }

    // ─── Файл из галереи (output) ───
    const sourcePath = path.join(cfg.outputDir, sub, safeName)
    // (правка 318) Страховка: итоговый путь обязан остаться внутри outputDir.
    const outputRoot = path.resolve(cfg.outputDir)
    if (!path.resolve(sourcePath).startsWith(outputRoot + path.sep)) {
      return NextResponse.json({ error: 'Invalid path' }, { status: 400 })
    }
    if (!existsSync(sourcePath)) {
      return NextResponse.json({ error: st("Файл не найден: {{p1}}", { p1: safeName }) }, { status: 404 })
    }

    await fs.mkdir(cfg.inputDir, { recursive: true })
    let destName = safeName
    let destPath = path.join(cfg.inputDir, destName)
    let n = 1
    while (true) {
      try {
        // (правка 346) COPYFILE_EXCL — атомарно, без unlink-окна;
        // ловим ТОЛЬКО EEXIST, остальные ошибки пробрасываем.
        await fs.copyFile(sourcePath, destPath, fs.constants.COPYFILE_EXCL)
        break
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
        const ext = path.extname(safeName)
        const stem = safeName.slice(0, safeName.length - ext.length)
        // (правка 362) Старый паттерн пропускал _tileup1.
        destName = `${stem}_tileup${n++}${ext}`
        destPath = path.join(cfg.inputDir, destName)
        if (n > 100) return NextResponse.json({ error: 'Too many duplicates' }, { status: 500 })
      }
    }

    let probe: { width: number; height: number; frames: number }
    try {
      probe = await probeVideoFile(destPath)
    } catch (e) {
      await fs.unlink(destPath).catch(() => {})
      return NextResponse.json(
        { error: st("Не удалось прочитать видео: {{p1}}", { p1: e instanceof Error ? e.message : String(e) }) },
        { status: 400 },
      )
    }

    // Промпт: пользовательский > цепочка из меты > дефолт
    // (правка 319) readPromptChain вместо readDraftPrompt: для extend-combined
    // наследуем ВСЮ цепочку «исходник → клипы».
    const userPrompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
    const draftPrompt = userPrompt ? null : readPromptChain(sub, safeName)
    const resolvedPrompt = userPrompt || draftPrompt || undefined
    const promptSource = userPrompt ? 'user' : draftPrompt ? 'draft-meta' : 'default'
    // (правка 319) Image-референсы исходника — в мету результата (как у
    // генерации: [{ type: 'image', path, role }]); пустые не пишем.
    const tuMetaRefs = readMetaImageRefs(sub, safeName)

    // ─── (правка 381) Lossless-ветка: латент исходника из меты ───
    // Геометрия цели считается от КАКНВЫ ЛАТЕНТА (она ≥ mp4 из-за кропа
    // генерации): цель «короткая сторона = targetResolution» должна быть
    // не меньше канвы, иначе внутренний латент-апскейлер получил бы
    // уменьшение (запрещено) → fallback на mp4-путь.
    const tileTarget = Number(body.targetResolution) || 1080
    let sourceLatent: string | undefined
    let latentW = probe.width
    let latentH = probe.height
    // (правка 1138) Канва латента H3 кратна 32 и обычно на 8–16 px больше
    // «номинала» (1088 против 1080). Раньше tileTarget 1080 < 1088 отключал
    // lossless-ветку, и тайловый апскейл 1080p заново кодировал mp4 через VAE
    // (полторы минуты CPU/GPU) — при том что готовый латент лежит рядом.
    // Допускаем разницу до 32 px и поднимаем цель до канвы латента: формат
    // выхода тот же 1080p-класс, апскейлер при этом не нужен вовсе.
    if (tileTarget + 32 >= Math.min(latentW, latentH)) {
      const resolved = resolveSourceLatent(sub, safeName, probe, (reason) =>
        console.warn(`[tile-upscale] lossless-ветка отключена (${safeName}): ${reason}`),
      )
      if (resolved && tileTarget + 32 >= Math.min(resolved.width, resolved.height)) {
        sourceLatent = resolved.file
        latentW = resolved.width
        latentH = resolved.height
        const effTarget = Math.max(tileTarget, Math.min(latentW, latentH))
        if (effTarget !== tileTarget) {
          console.warn(
            `[tile-upscale] цель ${tileTarget}p ниже канвы латента ${latentW}x${latentH}: ` +
            `lossless-ветка, цель поднята до ${effTarget}p (без VAE-перекодирования)`,
          )
          body.targetResolution = effTarget
        }
      }
    }

    // (правка 479) tile-геометрия для монотонного прогресса
    // Размеры: в latent-ветке — канва латента, иначе — пиксели mp4
    const tuSrcW = sourceLatent ? latentW : probe.width
    const tuSrcH = sourceLatent ? latentH : probe.height
    const tuGeom = computeTileGeometry({
      sourceWidth: tuSrcW,
      sourceHeight: tuSrcH,
      targetResolution: body.targetResolution,
      tileSize: body.tileSize,
      overlap: body.overlap,
      chunkFrames: body.chunkFrames,
      temporalOverlap: body.temporalOverlap,
      steps: body.steps,
      sourceFrames: probe.frames,
    })
    // (правка 1134) Без живого превью шаги тайлов считаются по progress-событиям.
    if (tuGeom) tuGeom.previewEnabled = cfg.livePreview
    const run = await runGeneration(() =>
      submitWorkflowJson(
        buildTileUpscaleWorkflow({
          sourceVideo: destName,
          diffusionModel: resolveConfiguredDiffusionModel(), // (правка 1282)
          sourceAudioPath: destPath, // (правка 488) аудио для latent-ветки
          videoFormat: getVideoFormatSettings(), // (правка 386)
          // (правка 381) lossless-ветка: размеры = канва латента, mp4 грузится
          // только первым кадром + аудио; иначе — как раньше (пиксельный путь)
          ...(sourceLatent && { sourceLatent, sourceFrames: probe.frames }),
          sourceWidth: tuSrcW,
          sourceHeight: tuSrcH,
          prompt: promptWithTriggers(resolvedPrompt), // (правка 483) триггеры LoRA
          seed: body.seed,
          tileSize: body.tileSize,
          overlap: body.overlap,
          fade: body.fade,
          chunkFrames: body.chunkFrames,
          temporalOverlap: body.temporalOverlap,
          anchorStrength: body.anchorStrength,
          outputSubfolder: outSub,
          targetResolution: body.targetResolution,
          denoise: body.denoise,
          steps: body.steps,
          tiledDiffusion: body.tiledDiffusion,
          tiledDiffusionMethod: body.tiledDiffusionMethod,
          ...(customLoras ? { customLoras } : {}), // (правка 483)
          ...(refinerOn ? { refinerLoraStrength: refinerStrength } : {}), // (правка 1158)
          boundedAttention, // (правка 1089)
          vramTotalGb: vramGb, // (правка 1132)
          previewEnabled: cfg.livePreview, // (правка 1133)
          upscaleDevice, // (правка 1135)
          // (правка 1095) token_chunk из настроек (0 = 4096)
          boundedTokenChunk: body.boundedTokenChunk,
        }),
        [['tu_upscale']],
        tuGeom, // (правка 479)
      ),
    )
    if (!run.ok) {
      // (правка 344) Откат копии в input/ — иначе осиротевший файл.
      await fs.unlink(destPath).catch(() => {})
      return NextResponse.json({ error: run.error }, { status: run.status })
    }
    if (run.result.prompt_id) {
      setActivePrompt(run.result.prompt_id)
      recordPendingMetaRaw(run.result.prompt_id, {
        prompt: resolvedPrompt ?? '',
        model_type: 'minimax_h3_tileupscale',
        workflow: 'tile-upscale-MMH3UltimateUpscale',
        generation_mode: 'tileupscale',
        source_video: { filename: safeName, subfolder: sub },
        source: { width: probe.width, height: probe.height, frames: probe.frames },
        seed: body.seed ?? -1,
        prompt_source: promptSource,
        ...tileCommonMeta, // (правка 722) параметры тайлов + LoRA
        // (правка 381) lossless-режим: апскейл стартовал с латента генерации
        ...(sourceLatent && { latent_source: sourceLatent }),
        // (правка 319) наследуем референсы исходника
        ...(tuMetaRefs.length > 0 && {
          references: tuMetaRefs.map((r) => ({ type: 'image', path: r.path, role: r.role })),
        }),
      })
    }

    return NextResponse.json({
      ...run.result,
      inputName: destName,
      source: { width: probe.width, height: probe.height, frames: probe.frames },
      promptSource,
      promptUsed: resolvedPrompt ?? '',
      lossless: !!sourceLatent, // (правка 381)
      tileInfo: tuGeom ?? undefined, // (правка 479)
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}
