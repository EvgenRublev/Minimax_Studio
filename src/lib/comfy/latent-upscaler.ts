/**
 * (правка 1262) Узел латентного апскейлера MiniMax H3 — общий для всех графов.
 *
 * Студия всегда пользовалась 3D-версией (`MinimaxH3LatentUpscaler3D`). Автор
 * ноды 10.11.2026 довёл до паритета 2D-версию (`MinimaxH3LatentUpscalerNode2D`)
 * и выложил под неё отдельный чекпоинт `minimax_h3_latent_upscaler_2d_conv_v1`:
 * по замерам автора на 36 масштабах 2D уменьшает ошибку латента относительно
 * trilinear на 84.7 % против 61.1 % у 3D, а ниже ×1.5 — примерно на 80 % против
 * 28 %; весит вдвое меньше (364 МБ против 691 МБ) и умеет 6 ступеней резкости.
 *
 * Выбор бэкенда — ТОЛЬКО настройка программы (вкладка «Оптимизация»), на
 * вкладках генерации переключателя нет. Сюда же вынесена и резкость 1–6.
 *
 * (правка 1263) Заводской выбор изменён на 2D: по замерам автора он точнее на
 * большинстве масштабов, которые реально даёт студия (стретч pass 1 ограничен
 * ×1.5 — правка 1209, а именно ниже ×1.5 разрыв самый большой: ~80 % против
 * 28 % по MSE), вдвое легче по весам и по VRAM и имеет ручку резкости. 3D
 * остался как опция: он чуть точнее на круглых ×2…×4 и по временной
 * согласованности, и на нём собраны прежние работы — «Повторить» и
 * перегенерация с Доски всегда восстанавливают бэкенд из сайдкара, поэтому
 * старые работы повторяются тем же 3D, молча не переключаясь на 2D.
 *
 * Почему это отдельный модуль, а не строки в шаблонах: узлы в трёх графах
 * (генерация pass1→pass2, продление, Refine — шесть мест) обязаны быть
 * ОДИНАКОВЫМИ. Расхождение в именах входов — это `HTTP 400 ... IndexError`
 * от ComfyUI, поэтому форма входов задана здесь один раз, а модуль чистый
 * (без `@/`-импортов) и его исполняет гейт `scripts/check-comfy-sync.mjs`.
 *
 * Про имена входов (важно при обновлении ноды):
 *  • `mode` и `temporal_chunking` — DynamicCombo: в запросе это имя опции плюс
 *    РАСПАКОВАННЫЕ входы опции, ИМЕНОВАННЫЕ С ПРЕФИКСОМ РОДИТЕЛЯ:
 *    `mode.width`, `mode.height`, `temporal_chunking.chunk_frames`. Голым
 *    `chunk_frames` отправлять нельзя: ядро разворачивает DynamicCombo через
 *    `parse_class_inputs`/`finalize_prefix` (comfy_api/latest/_io.py) и на
 *    голым имя отвечает HTTP 400 required_input_missing;
 *  • у 3D-узла время-чанкинг — булевы `enable_temporal_chunking` (и устаревшее
 *    `enable_chunking`, которое новые версии игнорируют: отправляем оба имени,
 *    чтобы воркфлоу жил с любой версией ноды);
 *  • у 2D-узла — `temporal_chunking: 'chunked' | 'single pass'`, опций у
 *    'single pass' нет, поэтому `temporal_chunking.chunk_frames` при нём не
 *    отправляем;
 *  • лишний вход ComfyUI не ломает, недостающий — ломает.
 */

export type LatentUpscalerBackend = '3d' | '2d'

/** Имена файлов ЧЕКПОИНТОВ в ComfyUI/models/latent_upscale_models — те, что
 *  раскладывает студия (см. src/lib/models-config.ts): с HF они скачиваются как
 *  `*_conv_v1_fp16`, а на диске лежат без `_conv`, как привыкли шаблоны. */
export const UPSCALER_3D_MODEL = 'minimax_h3_latent_upscaler_3d_fp16.safetensors'
export const UPSCALER_2D_MODEL = 'minimax_h3_latent_upscaler_2d_fp16.safetensors'

/** Имена моделей на Hugging Face (LBH-123-AI/Minimax_h3_latent_Upscaler). */
export const UPSCALER_3D_HF = 'minimax_h3_latent_upscaler_3d_conv_v1_fp16.safetensors'
export const UPSCALER_2D_HF = 'minimax_h3_latent_upscaler_2d_conv_v1_fp16.safetensors'

export const UPSCALER_3D_NODE = 'MinimaxH3LatentUpscaler3D'
export const UPSCALER_2D_NODE = 'MinimaxH3LatentUpscalerNode2D'

/** Ступени резкости 2D-узла (у 3D такой ручки нет вовсе).
 *  1 = максимально близко к эталону (самый мягкий, минимальный MSE) — заводская и
 *  рекомендованная автором; 6 = самая резкая, дальше всех от эталона. */
export const SHARPNESS_MIN = 1
export const SHARPNESS_MAX = 6
export const SHARPNESS_DEFAULT = 1

/** Кадров на чанк 2D-узла. Заводское значение ноды; реальная длина прохода =
 *  это значение + 48 кадров временного контекста. */
export const UPSCALER_2D_CHUNK_FRAMES = 32

/** (правка 1263) Заводской бэкенд апскейлера — 2D. Его получает новый персист
 *  и старый (в миграции stора), потому что до появления этой опции выбор был
 *  зашит в шаблоны и всегда был 3D. */
export const DEFAULT_BACKEND: LatentUpscalerBackend = '2d'

/** Значение для НЕизвестного/отсутствующего входа (старый клиент, кривой
 *  персист, ручной вызов API без поля). Здесь сознательно 3D, а не
 *  DEFAULT_BACKEND: чекпоинт 3D лежит в любой установленной студии, 2D —
 *  скачивается отдельно, поэтому безопасный ответ при неизвестности — прежний
 *  путь, а не падение/тихий откат на 3D уже в середине прогона. Реальный
 *  выбор пользователя приходит из стора настроек всегда. */
export function normalizeLatentUpscalerBackend(v: unknown): LatentUpscalerBackend {
  return v === '2d' ? '2d' : '3d'
}

/** Короткая подпись бэкенда для заголовков узлов в ComfyUI. */
export function latentUpscalerLabel(backend: unknown): string {
  return normalizeLatentUpscalerBackend(backend) === '2d' ? '2D' : '3D'
}

export function clampSharpness(v: unknown): number {
  const n = Number(v)
  if (!Number.isFinite(n)) return SHARPNESS_DEFAULT
  return Math.min(SHARPNESS_MAX, Math.max(SHARPNESS_MIN, Math.round(n)))
}

export interface UpscalerNodeSpec {
  inputs: Record<string, unknown>
  class_type: string
}

/**
 * Узел апскейлера «до целевых пиксельных размеров». `width`/`height` — пиксели
 * финальной канвы (не латентные единицы: единицы LatentUpscale нужны только
 * ветке «просто растянуть», там считается h3LatentUpscaleArgs).
 */
export function latentUpscalerNode(o: {
  backend: unknown
  sharpness?: unknown
  latent: unknown
  width: number
  height: number
  align?: number
  device?: string
  precision?: string
}): UpscalerNodeSpec {
  const backend = normalizeLatentUpscalerBackend(o.backend)
  const align = o.align ?? 32
  const device = o.device ?? 'cuda'
  const precision = o.precision ?? 'fp16'
  if (backend === '2d') {
    return {
      inputs: {
        model_name: UPSCALER_2D_MODEL,
        mode: 'target dimensions',
        'mode.width': o.width,
        'mode.height': o.height,
        // резкость имеет смысл только у 2d_conv_v1: у него канал ступени
        // обучен; старые веса без канала просто игнорируют вход
        sharpness: clampSharpness(o.sharpness),
        align,
        // Динамические входы ядро разворачивает ПЛОСКИМИ именами с префиксом
        // родителя (comfy_api/latest/_io.py: parse_class_inputs + finalize_prefix),
        // поэтому «чанковые» опции обязаны идти как `temporal_chunking.chunk_frames`,
        // а не голым `chunk_frames`. Голым именем ComfyUI отвечает
        // HTTP 400 required_input_missing («chunk_frames») — ровно то, что
        // поймал живой прогон правки 1262 на целевой сборке.
        temporal_chunking: 'chunked',
        'temporal_chunking.chunk_frames': UPSCALER_2D_CHUNK_FRAMES,
        force_unload: true,
        device,
        precision,
        latent: o.latent,
      },
      class_type: UPSCALER_2D_NODE,
    }
  }
  return {
    inputs: {
      model_name: UPSCALER_3D_MODEL,
      mode: 'target dimensions',
      'mode.width': o.width,
      'mode.height': o.height,
      align,
      // enable_chunking — вход старых версий ноды; новые (pinned f34cadb)
      // переименовали его в enable_temporal_chunking и добавили обязательный
      // force_unload. ComfyUI игнорирует лишние входы, поэтому отправляем оба
      // имени — воркфлоу работает с любой версией ноды.
      enable_chunking: true,
      enable_temporal_chunking: true,
      force_unload: true,
      device,
      precision,
      latent: o.latent,
    },
    class_type: UPSCALER_3D_NODE,
  }
}

/** Подпись узла для `_meta.title` — чтобы в ComfyUI было видно, чем апскейлим. */
export function latentUpscalerTitle(backend: unknown, width: number, height: number): string {
  return `Latent Upscaler (${latentUpscalerLabel(backend)}) → ${width}×${height}`
}
