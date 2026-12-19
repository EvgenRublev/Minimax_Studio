import { NextResponse } from 'next/server'
import { statSync, readdirSync } from 'fs'
import { join, resolve, basename } from 'path'
import { getAppConfig, setConfigValue } from '@/lib/app-config'
// (правка 1322) нормализация ручек ускорения референсов перед записью в config.ini
import { normalizeCodecRefsTuning } from '@/lib/comfy/codec-refs'
import { isPhotoQuality, isRefinePhotoQuality } from '@/lib/comfy/photo-quality'
import { llmStatus, stopLlm } from '@/lib/llm-runner'
import { sttStatus, stopStt } from '@/lib/stt-runner'
import { writeExtraModelPathsYaml, EXTRA_CATEGORIES } from '@/lib/extra-model-paths'
import { st as stT } from '@/lib/i18n/server'

/** (правка 262) Папка существует как каталог (для UI-индикатора и валидации). */
function isExistingDir(p: string): boolean {
  try { return statSync(p).isDirectory() } catch { return false }
}

/**
 * (правка 928) comfy_dir исполняется как ядро: старт ComfyUI и stt-runner
 * спавнят `<comfy_dir>\python_embeded\python.exe`, а галереи пишут/удаляют в
 * `<comfy_dir>\output|input`. Раньше валидировалось только «существующая
 * папка», поэтому POST {"comfy_dir":"C:\\Users\\PC\\SomeApp"} перенаправлял
 * спавн питона и roots галерей на чужой каталог. Треваем структуру ComfyUI:
 * main.py в корне (плоская раскладка, правка 905) или в ComfyUI\ (старая).
 */
function looksLikeComfyRoot(p: string): boolean {
  const has = (sub: string) => {
    try { return statSync(join(p, sub)).isFile() } catch { return false }
  }
  return has('main.py') || has(join('ComfyUI', 'main.py'))
}

/**
 * (правка 308) Резолвинг «своя LLM»: значением может быть ФАЙЛ .gguf
 * (возвращаем как есть) или ПАПКА — тогда берём первый подходящий файл
 * внутри неё (дальше по коду всегда ожидается файл: llm_server.py открывает
 * путь через open('rb')). Для mmproj ищем файл с 'mmproj' в имени
 * (или расширением .mmproj); для модели — .gguf БЕЗ 'mmproj' в имени.
 * Возвращает { path } при успехе или { error } с текстом для 400.
 *
 * (релиз) Три правки:
 *  1. ПРОВЕРЯЕМ РАСШИРЕНИЕ файла. Раньше принимался ЛЮБОЙ файл — в том числе
 *     README.md или картинка: конфиг принимал значение, а ошибка всплывала
 *     уже при запуске LLM, невнятным текстом от llama.cpp.
 *  2. Ищем В ПОДПАПКАХ (2 уровня). Студия сама раскладывает LLM-модели в
 *     подпапки (llm/qwen3.5-9b/…), и папка, выбранная пользователем, почти
 *     всегда содержит модель не в корне, а во вложенной.
 *  3. Результат — АБСОЛЮТНЫЙ путь (resolve). Относительный путь из
 *     config.ini разрешался от CWD процесса и тихо ломался при переносе
 *     папки или запуске не из корня проекта.
 */
function resolveGgufPath(input: string, kind: 'model' | 'mmproj'): { path: string } | { error: string } {
  const isModel = kind === 'model'
  const label = isModel ? 'Файл модели' : 'mmproj-файл'
  let st
  try { st = statSync(input) } catch {
    return { error: stT("{{p1}} не найден: {{p2}}", { p1: label, p2: input }) }
  }

  if (st.isFile()) {
    const lower = input.toLowerCase()
    const isGguf = lower.endsWith('.gguf') || lower.endsWith('.mmproj')
    if (!isGguf) {
      return { error: stT("{{p1}} должен быть файлом .gguf (указано: {{p2}})", { p1: label, p2: basename(input) }) }
    }
    // Для модели: mmproj-файл — не модель. Для mmproj: расширение .gguf
    // подходит (реальные проекторы называются mmproj-F16.gguf и т.п.).
    if (isModel && lower.includes('mmproj')) {
      return { error: stT("Это mmproj-файл (проектор зрения), а не модель — укажите .gguf модели") }
    }
    return { path: resolve(input) }
  }

  if (!st.isDirectory()) {
    return { error: stT("Путь не является файлом или папкой: {{p1}}", { p1: input }) }
  }

  // Собираем кандидатов: сначала корень папки, затем подпапки (2 уровня).
  // Сортировка по полному пути — выбор детерминирован.
  const candidates: string[] = []
  const collect = (dir: string, depth: number) => {
    if (depth > 2) return
    let entries: string[]
    try { entries = readdirSync(dir) } catch { return }
    for (const name of entries) {
      const full = join(dir, name)
      let isDir = false
      try { isDir = statSync(full).isDirectory() } catch { /* ignore */ }
      if (isDir) collect(full, depth + 1)
      else candidates.push(full)
    }
  }
  collect(input, 0)
  candidates.sort()

  const ggufs = candidates.filter(
    (f) => f.toLowerCase().endsWith('.gguf') || f.toLowerCase().endsWith('.mmproj'),
  )
  const match = isModel
    ? ggufs.find((f) => f.toLowerCase().endsWith('.gguf') && !f.toLowerCase().includes('mmproj'))
    : (ggufs.find((f) => f.toLowerCase().includes('mmproj')) ??
       ggufs.find((f) => f.toLowerCase().endsWith('.mmproj')))

  if (!match) {
    return {
      error: isModel
        ? stT("В папке нет .gguf-модели: {{p1}}", { p1: input })
        : stT("В папке нет mmproj-файла: {{p1}}", { p1: input }),
    }
  }
  return { path: resolve(match) }
}

/**
 * GET /api/config — runtime app settings (config.ini).
 * POST /api/config — update settings: { reserve_gb?, dynamic_vram?, llm_device?, comfy_dir? }.
 *
 * comfy_dir is the root of the portable backend install (the folder with
 * python_embeded/ and the ComfyUI core — flat layout: <comfy_dir>/main.py;
 * legacy layout: <comfy_dir>/ComfyUI/main.py). comfy_core in the response
 * is the resolved core directory. Changing comfy_dir re-points every file
 * route immediately — no restart needed.
 *
 * llm_device ('auto'|'gpu'|'cpu') re-modes the LLM assistant: the running
 * instance (if any) is stopped so the next chat message reloads it with
 * the new device.
 */
export async function GET() {
  try {
    const config = getAppConfig()
    return NextResponse.json({
      reserve_gb: config.reserveGb,
      dynamic_vram: config.dynamicVram,
      vram_headroom: config.vramHeadroom, // (правка 490)
      fast_disk: config.fastDisk, // (правка 1029)
      llm_device: config.llmDevice,
      llm_context_size: config.llmContextSize,
      llm_max_output_tokens: config.llmMaxOutputTokens,
      comfy_dir: config.comfyRoot,
      // (правка 905) каталог ядра ComfyUI внутри comfy_dir
      comfy_core: config.comfyCore,
      diffusion_model: config.diffusionModel,
      llm_model: config.llmModel,
      // (правка 136 / Bonsai) папка портативной сборки Bonsai 2 27B
      llm_bonsai_dir: config.llmBonsaiDir,
      // (правка 257) своя LLM (.gguf + mmproj) и внешние папки моделей
      llm_custom_model: config.llmCustomModel,
      llm_custom_mmproj: config.llmCustomMmproj,
      model_extra_paths: config.modelExtraPaths.map((e) => ({ ...e, exists: isExistingDir(e.path) })),
      // (правка 53) видение видео ассистентом — по умолчанию false
      llm_video_vision: config.llmVideoVision,
      // (правка 109) квантизация KV-кэша LLM — по умолчанию off (fp16)
      llm_kv_cache: config.llmKvCache,
      // (правка 135b) тонкая настройка сэмплинга LLM
      llm_sampling_override: config.llmSamplingOverride,
      llm_temperature: config.llmTemperature,
      llm_top_p: config.llmTopP,
      llm_top_k: config.llmTopK,
      llm_min_p: config.llmMinP,
      llm_presence_penalty: config.llmPresencePenalty,
      llm_frequency_penalty: config.llmFrequencyPenalty,
      llm_repeat_penalty: config.llmRepeatPenalty,
      sound_on: config.soundOn,
      // (правка 1133) живое превью шагов во всех режимах
      live_preview: config.livePreview,
      photo_quality: config.photoQuality,
      photo_refine_quality: config.photoRefineQuality,
      // (правка 1318) ускорение видео-референсов CodecOPSD — по умолчанию выкл
      codec_refs: config.codecRefs,
      // (правка 1322) ручки ускорения: что сейчас реально применяется
      codec_refs_mode: config.codecRefsTuning.mode,
      codec_refs_drop: config.codecRefsTuning.drop,
      codec_refs_vlm_drop: config.codecRefsTuning.vlmDrop,
      codec_refs_size: config.codecRefsTuning.size,
      codec_refs_vlm_prec: config.codecRefsTuning.vlmPrec,
      codec_refs_strength: config.codecRefsTuning.strength,
      codec_refs_sage: config.codecRefsTuning.sage,
      // (правка 65) голосовой ввод — whisper STT (CPU)
      stt_enabled: config.sttEnabled,
      stt_dir: config.sttDir,
      stt_model: config.sttModel,
      stt_language: config.sttLanguage,
      stt_threads: config.sttThreads,
      // (правка 386) формат сохранения видео ([video] в config.ini)
      video_codec: config.videoCodec,
      video_crf: config.videoCrf,
      video_nvenc_bitrate: config.videoNvencBitrate,
    })
  } catch {
    // (правка 119) дефолты: контекст 25K, KV-кэш Q4
    // (правка 135b) сэмплинг — override выкл, значения модель-осознанные
    // (правка 316) llm_bonsai_dir/llm_custom_*/model_extra_paths — дефолты,
    // чтобы контракт GET при ошибке совпадал с обычным ответом.
    // (правка 1131) reserve 1 / headroom 0 — единый дефолт под 8–12 ГБ
    // (см. app-config.ts). Headroom складывается с reserve в DynamicVRAM.
    return NextResponse.json({ reserve_gb: 2, dynamic_vram: true, vram_headroom: 1, fast_disk: false, llm_device: 'auto', llm_context_size: 25600, llm_max_output_tokens: 4096, comfy_dir: '', diffusion_model: '', llm_model: '', llm_bonsai_dir: '', llm_custom_model: '', llm_custom_mmproj: '', model_extra_paths: [], llm_video_vision: false, llm_kv_cache: 'q4_0', llm_sampling_override: false, llm_temperature: 0.7, llm_top_p: 0.95, llm_top_k: 40, llm_min_p: 0.05, llm_presence_penalty: 0.0, llm_frequency_penalty: 0.0, llm_repeat_penalty: 1.0, sound_on: true, live_preview: true, codec_refs: false, codec_refs_mode: 'default', codec_refs_drop: 66, codec_refs_vlm_drop: true, codec_refs_size: 'adjusted', codec_refs_vlm_prec: 'bf16', codec_refs_strength: 1, codec_refs_sage: false, stt_enabled: true, stt_dir: '', stt_model: '', stt_language: 'ru', stt_threads: 0, video_codec: 'h264', video_crf: 12, video_nvenc_bitrate: 16 })
  }
}

export async function POST(request: Request) {

  try {
    const body = await request.json()
    if ((body.photo_quality !== undefined && !isPhotoQuality(body.photo_quality)) ||
        (body.photo_refine_quality !== undefined && !isRefinePhotoQuality(body.photo_refine_quality))) {
      return NextResponse.json({ error: stT('Недопустимый режим качества изображений') }, { status: 400 })
    }

    // (правка 716) ВАЛИДАЦИЯ ДО ЗАПИСЕЙ. Раньше проверки выполнялись по ходу
    // обработки, а записи в config.ini к тому моменту УЖЕ произошли. При
    // ошибке (несуществующая папка ComfyUI/Bonsai, битый .gguf, отсутствующая
    // папка моделей) клиент получал 400, но codec/CRF/VRAM/device/context уже
    // были записаны — расхождение конфига без единой ошибки. Теперь все
    // «могущие ответить 400» поля проверяются ЗАРАНЕЕ, и при любой ошибке
    // НИ ОДНОГО значения не пишется.
    const pre: {
      comfyDir?: string
      bonsaiDir?: string
      sttDir?: string
      customModel?: string
      customMmproj?: string
      extraPaths?: Array<{ path: string; category: string }>
    } = {}

    if (typeof body.comfy_dir === 'string') {
      const v = body.comfy_dir.trim()
      if (v && !isExistingDir(v)) {
        return NextResponse.json(
          { error: stT("Папка ComfyUI не найдена: {{p1}}", { p1: v }) },
          { status: 400 },
        )
      }
      // (правка 928) дополнительно: это должен быть корень ComfyUI (main.py в
      // корне или в ComfyUI\), а не произвольная папка — из comfy_dir строится
      // путь к python.exe для спавна и roots галерей.
      if (v && !looksLikeComfyRoot(v)) {
        return NextResponse.json(
          { error: stT("В указанной папке нет ядра ComfyUI (нет main.py): {{p1}}. Укажите корень ComfyUI или оставьте пустым для папки рядом с программой.", { p1: v }) },
          { status: 400 },
        )
      }
      pre.comfyDir = v
    }

    if (typeof body.llm_bonsai_dir === 'string') {
      const v = body.llm_bonsai_dir.trim()
      if (v && !isExistingDir(v)) {
        return NextResponse.json(
          { error: stT("Папка Bonsai не найдена: {{p1}}", { p1: v }) },
          { status: 400 },
        )
      }
      pre.bonsaiDir = v
    }

    // (релиз) Папка рантайма STT — тот же контракт, что у comfy_dir и
    // llm_bonsai_dir: непустое значение = существующая папка. Раньше путь
    // писался в конфиг как есть, и опечатка всплывала только при старте
    // дикта («STT-сервер не запустился»), уже во время работы.
    if (typeof body.stt_dir === 'string') {
      const v = body.stt_dir.trim()
      if (v && !isExistingDir(v)) {
        return NextResponse.json(
          { error: stT("Папка голосового ввода не найдена: {{p1}}", { p1: v }) },
          { status: 400 },
        )
      }
      pre.sttDir = v
    }

    if (typeof body.llm_custom_model === 'string') {
      const v = body.llm_custom_model.trim()
      if (v) {
        const r = resolveGgufPath(v, 'model')
        if ('error' in r) {
          return NextResponse.json({ error: r.error }, { status: 400 })
        }
        pre.customModel = r.path
      } else {
        pre.customModel = ''
      }
    }

    if (typeof body.llm_custom_mmproj === 'string') {
      const v = body.llm_custom_mmproj.trim()
      if (v) {
        const r = resolveGgufPath(v, 'mmproj')
        if ('error' in r) {
          return NextResponse.json({ error: r.error }, { status: 400 })
        }
        pre.customMmproj = r.path
      } else {
        pre.customMmproj = ''
      }
    }

    if (Array.isArray(body.model_extra_paths)) {
      const validCats = new Set(EXTRA_CATEGORIES.map((c) => c.key))
      const entries = (body.model_extra_paths as unknown[])
        .filter(
          (e): e is { path: string; category: string } =>
            !!e && typeof e === 'object' &&
            typeof (e as { path?: unknown }).path === 'string' &&
            typeof (e as { category?: unknown }).category === 'string' &&
            validCats.has((e as { category?: unknown }).category as string),
        )
        .map((e) => ({ path: e.path.trim(), category: e.category }))
        .filter((e) => e.path.length > 0)
      if (entries.length > 0) {
        const missing = entries.filter((e) => !isExistingDir(e.path))
        if (missing.length > 0) {
          return NextResponse.json(
            { error: stT("Папки не найдены: {{p1}}", { p1: missing.map((e) => e.path).join(', ') }) },
            { status: 400 },
          )
        }
      }
      pre.extraPaths = entries
    }

    // (правка 386) Формат сохранения видео: применяется ко ВСЕМ новым
    // задачам (генерация/рефайн/продление/тайлы/FPS/обрезка/склейки) без
    // перезапуска — шаблоны читают конфиг при сборке воркфлоу.
    if (body.video_codec !== undefined) {
      const codec = ['h264', 'h265', 'nvenc_h264', 'nvenc_h265'].includes(body.video_codec)
        ? body.video_codec
        : 'h264'
      setConfigValue('video', 'codec', codec)
    }
    if (body.video_crf !== undefined) {
      // (правка 556) crf=0 легитимен (0–30, меньше = лучше): parseInt()||12
      // превращал сохранённый 0 в дефолт 12 — дефолт только для не-числа.
      const parsedCrf = parseInt(body.video_crf, 10)
      const crf = Math.max(0, Math.min(30, Number.isFinite(parsedCrf) ? parsedCrf : 12))
      setConfigValue('video', 'crf', String(crf))
    }
    if (body.video_nvenc_bitrate !== undefined) {
      const br = Math.max(4, Math.min(40, parseInt(body.video_nvenc_bitrate, 10) || 16))
      setConfigValue('video', 'nvenc_bitrate', String(br))
    }

    if (body.reserve_gb !== undefined) {
      // (правка 315) Диапазон унифицирован с UI-слайдером: 1–16 ГБ
      // (правка 803) fallback для NaN — 1 ГБ (новый дефолт).
      const reserveGb = Math.max(1, Math.min(16, parseFloat(body.reserve_gb) || 1))
      setConfigValue('vram', 'reserve_gb', String(reserveGb))
    }

    if (body.dynamic_vram !== undefined) {
      // Written to [vram] next to reserve_gb — start_comfy.bat reads both
      // from there (single source of truth; [comfy] was a legacy duplicate).
      setConfigValue('vram', 'dynamic_vram', body.dynamic_vram ? '1' : '0')
    }

    // (правка 490) Доп. запас свободной VRAM для DynamicVRAM
    // (--vram-headroom в start_comfy.bat). 0 = выкл, диапазон 0–8 ГБ.
    if (body.vram_headroom !== undefined) {
      const headroom = Math.max(0, Math.min(8, parseFloat(body.vram_headroom) || 0))
      setConfigValue('vram', 'vram_headroom', String(headroom))
    }

    // (правка 1029) Галочка «принудительный fast-disk». Снятая галочка
    // возвращает auto, а не --disable-fast-disk: на NVMe не ломаем
    // автоопределение. Принудительный 0 остаётся только в config.ini.
    if (body.fast_disk !== undefined) {
      setConfigValue('vram', 'fast_disk', body.fast_disk ? '1' : 'auto')
    }

    if (body.llm_device !== undefined) {
      const dev = ['auto', 'gpu', 'cpu'].includes(body.llm_device) ? body.llm_device : 'auto'
      // Перезапуск ТОЛЬКО при фактическом изменении: диалог всегда шлёт
      // device/ctx/kv_cache, и «Сохранить» без правок убивало загруженную
      // модель с холодной перезагрузкой на следующем сообщении.
      const changed = getAppConfig().llmDevice !== dev
      setConfigValue('llm', 'device', dev)
      // Re-mode the running assistant: stop it so the next chat message
      // reloads the model on the newly selected device.
      if (changed && llmStatus().running) await stopLlm()
    }

    if (body.llm_context_size !== undefined) {
      // (правка 119) максимум контекста — 100K токенов, дефолт — 25K
      const ctx = Math.max(4096, Math.min(102400, parseInt(body.llm_context_size, 10) || 25600))
      const ctxChanged = getAppConfig().llmContextSize !== ctx
      setConfigValue('llm', 'context_size', String(ctx))
      // Context size is baked into the Llama instance — restart to apply.
      if (ctxChanged && llmStatus().running) await stopLlm()
    }

    if (body.llm_max_output_tokens !== undefined) {
      const out = Math.max(256, Math.min(16384, parseInt(body.llm_max_output_tokens, 10) || 4096))
      setConfigValue('llm', 'max_output_tokens', String(out))
      // Applied per-request on the next chat message — no LLM restart needed.
    }

    // (правка 310) comfy_dir: непустое значение должно быть СУЩЕСТВУЮЩЕЙ
    // папкой (раньше писалось вслепую — и все файловые роуты молча ломались);
    // пустая строка = сброс к дефолту (<проект>/ComfyUI), раньше
    // пустая строка отсекалась и сбросить путь было нельзя.
    if (typeof body.comfy_dir === 'string') {
      // (правка 716) Значение уже проверено в пре-валидации (см. начало POST).
      setConfigValue('comfy', 'comfy_dir', pre.comfyDir ?? '')
    }

    if (typeof body.diffusion_model === 'string') {
      setConfigValue('comfy', 'diffusion_model', body.diffusion_model.trim())
    }

    if (typeof body.llm_model === 'string') {
      const modelChanged = getAppConfig().llmModel !== body.llm_model.trim()
      setConfigValue('llm', 'model', body.llm_model.trim())
      // Model file change requires LLM restart to load the new file.
      if (modelChanged && llmStatus().running) await stopLlm()
    }

    // (правка 136 / Bonsai) папка внешней сборки Bonsai: смена пути требует
    // перезапуска ассистента (файлы модели грузятся из этой папки).
    // (правка 310) непустое значение — только существующая папка (400 иначе);
    // пустая строка = сброс к дефолту (<проект>/Bonsai_2_27B).
    if (typeof body.llm_bonsai_dir === 'string') {
      // (правка 716) Проверено в пре-валидации.
      const v = pre.bonsaiDir ?? ''
      const dirChanged = getAppConfig().llmBonsaiDir !== v
      setConfigValue('llm', 'bonsai_dir', v)
      if (dirChanged && llmStatus().running) await stopLlm()
    }

    // (правка 257) Своя LLM: пути к .gguf и mmproj. Пустая строка — валидное
    // значение (возврат к встроенным моделям). Смена — с перезапуском LLM.
    // (правка 262) Непустой путь — проверяем существование ДО записи в конфиг:
    // молчание (yaml без записей / ассистент «модель не найдена») — худший
    // исход, явная ошибка — сразу.
    // (правка 308) Значением может быть файл ИЛИ папка (UI предлагает выбрать
    // папку): папка резолвится в первый подходящий файл внутри неё, и в конфиг
    // сохраняется уже конкретный ФАЙЛ — дальше по коду (llm_server.py:
    // open(model_path,'rb')) всегда ожидается именно файл.
    if (typeof body.llm_custom_model === 'string') {
      // (правка 716) Разрешённый путь уже вычислен и проверен в пре-валидации.
      const resolved = pre.customModel ?? ''
      const changed = getAppConfig().llmCustomModel !== resolved
      setConfigValue('llm', 'custom_model_path', resolved)
      if (changed && llmStatus().running) await stopLlm()
    }
    if (typeof body.llm_custom_mmproj === 'string') {
      // (правка 716) Разрешённый путь уже вычислен и проверен в пре-валидации.
      const resolved = pre.customMmproj ?? ''
      const changed = getAppConfig().llmCustomMmproj !== resolved
      setConfigValue('llm', 'custom_mmproj_path', resolved)
      if (changed && llmStatus().running) await stopLlm()
    }

    // (правка 257) Внешние папки моделей: сохраняем список + перезаписываем
    // ComfyUI/extra_model_paths.yaml (форк читает его при старте сам).
    let extraPathsRestart = false
    if (Array.isArray(body.model_extra_paths)) {
      // (правка 716) Список уже нормализован и проверен в пре-валидации.
      const entries = pre.extraPaths ?? []
      const prev = getAppConfig().modelExtraPaths
      const same =
        prev.length === entries.length &&
        prev.every((p, i) => p.path === entries[i].path && p.category === entries[i].category)
      setConfigValue('models', 'extra_paths', JSON.stringify(entries))
      if (!same) extraPathsRestart = writeExtraModelPathsYaml(entries)
    }

    // (правка 53) Видение видео ассистентом: применяется к каждому запросу
    // чата — перезапуск LLM не нужен.
    if (typeof body.llm_video_vision === 'boolean') {
      setConfigValue('llm', 'video_vision', body.llm_video_vision ? '1' : '0')
    }

    // (правка 109) Квантизация KV-кэша LLM: параметр зашивается в Llama-инстанс
    // (type_k/type_v) при создании контекста — запущенный сервер перезапускаем,
    // новый загрузится с выбранным типом.
    if (typeof body.llm_kv_cache === 'string' && ['off', 'q8_0', 'q5_1', 'q4_0'].includes(body.llm_kv_cache)) {
      const kvChanged = getAppConfig().llmKvCache !== body.llm_kv_cache
      setConfigValue('llm', 'kv_cache', body.llm_kv_cache)
      if (kvChanged && llmStatus().running) await stopLlm()
    }

    // (правка 135b) Тонкая настройка сэмплинга LLM — применяется к каждому
    // запросу (per-request), перезапуск LLM не нужен.
    if (typeof body.llm_sampling_override === 'boolean') {
      setConfigValue('llm', 'sampling_override', body.llm_sampling_override ? '1' : '0')
    }
    if (typeof body.llm_temperature === 'number') {
      setConfigValue('llm', 'temperature', String(Math.max(0, Math.min(2.0, body.llm_temperature))))
    }
    if (typeof body.llm_top_p === 'number') {
      setConfigValue('llm', 'top_p', String(Math.max(0, Math.min(1.0, body.llm_top_p))))
    }
    if (typeof body.llm_top_k === 'number') {
      setConfigValue('llm', 'top_k', String(Math.max(1, Math.min(200, Math.round(body.llm_top_k)))))
    }
    if (typeof body.llm_min_p === 'number') {
      setConfigValue('llm', 'min_p', String(Math.max(0, Math.min(1.0, body.llm_min_p))))
    }
    if (typeof body.llm_presence_penalty === 'number') {
      setConfigValue('llm', 'presence_penalty', String(Math.max(0, Math.min(2.5, body.llm_presence_penalty))))
    }
    if (typeof body.llm_frequency_penalty === 'number') {
      setConfigValue('llm', 'frequency_penalty', String(Math.max(0, Math.min(2.5, body.llm_frequency_penalty))))
    }
    if (typeof body.llm_repeat_penalty === 'number') {
      setConfigValue('llm', 'repeat_penalty', String(Math.max(1.0, Math.min(2.0, body.llm_repeat_penalty))))
    }

    if (typeof body.sound_on === 'boolean') {
      setConfigValue('ui', 'sound_on', body.sound_on ? '1' : '0')
    }

    // (правка 1133) Живое превью во всех режимах: 0 — узлы превью не ставятся
    // в граф (экономия VRAM/времени), 1 — как раньше.
    if (typeof body.live_preview === 'boolean') {
      setConfigValue('ui', 'live_preview', body.live_preview ? '1' : '0')
    }
    if (body.photo_quality !== undefined) setConfigValue('ui', 'photo_quality', body.photo_quality)
    if (body.photo_refine_quality !== undefined) setConfigValue('ui', 'photo_refine_quality', body.photo_refine_quality)

    /* (правка 1318) Ускорение видео-референсов CodecOPSD ([comfy] codec_refs).
       По умолчанию выключено. Запись одна: фактическую готовность (ноды в
       /object_info, файл LoRA) студия проверяет при каждой задаче — включать
       функцию «про запас» безопасно, просто пока нод нет, граф остаётся
       штатным. */
    if (typeof body.codec_refs === 'boolean') {
      setConfigValue('comfy', 'codec_refs', body.codec_refs ? '1' : '0')
    }

    /* (правка 1322) Ручки ускорения референсов. Принимаем любые из набора,
       нормализуем ВСЕ вместе и пишем целиком: partial-запись оставила бы в
       config.ini набор, который никто не проверял, а неподходящее значение в
       Combo-входе ноды стоит отказом всего промпта (HTTP 400). */
    {
      const b = body as Record<string, unknown>
      const tuneKeys = [
        'codec_refs_mode', 'codec_refs_drop', 'codec_refs_vlm_drop', 'codec_refs_size',
        'codec_refs_vlm_prec', 'codec_refs_strength', 'codec_refs_sage',
      ]
      if (tuneKeys.some((k) => b[k] !== undefined)) {
        const cur = getAppConfig().codecRefsTuning
        const next = normalizeCodecRefsTuning({
          ...cur,
          ...(b.codec_refs_mode !== undefined && { mode: String(b.codec_refs_mode) }),
          ...(b.codec_refs_drop !== undefined && { drop: Number(b.codec_refs_drop) }),
          ...(b.codec_refs_vlm_drop !== undefined && { vlmDrop: b.codec_refs_vlm_drop === true || b.codec_refs_vlm_drop === '1' }),
          ...(b.codec_refs_size !== undefined && { size: String(b.codec_refs_size) }),
          ...(b.codec_refs_vlm_prec !== undefined && { vlmPrec: String(b.codec_refs_vlm_prec) }),
          ...(b.codec_refs_strength !== undefined && { strength: Number(b.codec_refs_strength) }),
          ...(b.codec_refs_sage !== undefined && { sage: b.codec_refs_sage === true || b.codec_refs_sage === '1' }),
        })
        setConfigValue('comfy', 'codec_refs_mode', next.mode)
        setConfigValue('comfy', 'codec_refs_drop', String(next.drop))
        setConfigValue('comfy', 'codec_refs_vlm_drop', next.vlmDrop ? '1' : '0')
        setConfigValue('comfy', 'codec_refs_size', next.size)
        setConfigValue('comfy', 'codec_refs_vlm_prec', next.vlmPrec)
        setConfigValue('comfy', 'codec_refs_strength', String(next.strength))
        setConfigValue('comfy', 'codec_refs_sage', next.sage ? '1' : '0')
      }
    }

    // (правка 65) Голосовой ввод (whisper STT). Изменения применяются со
    // следующего диктата: запущенный сервис останавливаем (перезапустится
    // сам при первом же использовании с новыми параметрами).
    let sttChanged = false
    if (typeof body.stt_enabled === 'boolean') {
      setConfigValue('stt', 'enabled', body.stt_enabled ? '1' : '0')
      sttChanged = true
    }
    // Пустая строка — ВАЛИДНОЕ значение (сброс к дефолту <project>/stt):
    // прежний guard `.trim()` молча съедал его, и кастомная папка переживала
    // «Сброс настроек» и заводской сброс вопреки обещанию диалога.
    if (typeof body.stt_dir === 'string') {
      // (релиз) Проверено в пре-валидации (существующая папка).
      setConfigValue('stt', 'dir', (pre.sttDir ?? '').trim())
      sttChanged = true
    }
    if (typeof body.stt_model === 'string') {
      setConfigValue('stt', 'model', body.stt_model.trim())
      sttChanged = true
    }
    if (typeof body.stt_language === 'string' && ['auto', 'ru', 'en'].includes(body.stt_language)) {
      setConfigValue('stt', 'language', body.stt_language)
      sttChanged = true
    }
    if (typeof body.stt_threads === 'number') {
      setConfigValue('stt', 'threads', String(Math.max(0, Math.min(32, Math.round(body.stt_threads)))))
      sttChanged = true
    }
    if (sttChanged && sttStatus().running) {
      await stopStt()
    }

    const config = getAppConfig()
    return NextResponse.json({
      ok: true,
      reserve_gb: config.reserveGb,
      dynamic_vram: config.dynamicVram,
      vram_headroom: config.vramHeadroom, // (правка 490)
      fast_disk: config.fastDisk, // (правка 1029)
      llm_device: config.llmDevice,
      llm_context_size: config.llmContextSize,
      llm_max_output_tokens: config.llmMaxOutputTokens,
      comfy_dir: config.comfyRoot,
      diffusion_model: config.diffusionModel,
      llm_model: config.llmModel,
      llm_custom_model: config.llmCustomModel,
      llm_custom_mmproj: config.llmCustomMmproj,
      model_extra_paths: config.modelExtraPaths,
      // (правка 257) yaml внешних папок изменился — нужен перезапуск start.bat
      restart_required: extraPathsRestart,
      llm_video_vision: config.llmVideoVision,
      llm_kv_cache: config.llmKvCache,
      llm_sampling_override: config.llmSamplingOverride,
      llm_temperature: config.llmTemperature,
      llm_top_p: config.llmTopP,
      llm_top_k: config.llmTopK,
      llm_min_p: config.llmMinP,
      llm_presence_penalty: config.llmPresencePenalty,
      llm_frequency_penalty: config.llmFrequencyPenalty,
      llm_repeat_penalty: config.llmRepeatPenalty,
      sound_on: config.soundOn,
      // (правка 1133) живое превью шагов во всех режимах
      live_preview: config.livePreview,
      photo_quality: config.photoQuality,
      photo_refine_quality: config.photoRefineQuality,
      // (правка 1318) ускорение видео-референсов CodecOPSD
      codec_refs: config.codecRefs,
      // (правка 1322) ручки ускорения после сохранения
      codec_refs_mode: config.codecRefsTuning.mode,
      codec_refs_drop: config.codecRefsTuning.drop,
      codec_refs_vlm_drop: config.codecRefsTuning.vlmDrop,
      codec_refs_size: config.codecRefsTuning.size,
      codec_refs_vlm_prec: config.codecRefsTuning.vlmPrec,
      codec_refs_strength: config.codecRefsTuning.strength,
      codec_refs_sage: config.codecRefsTuning.sage,
      stt_enabled: config.sttEnabled,
      stt_dir: config.sttDir,
      stt_model: config.sttModel,
      stt_language: config.sttLanguage,
      stt_threads: config.sttThreads,
    })
  } catch {
    return NextResponse.json({ error: 'Failed to save config' }, { status: 500 })
  }
}
