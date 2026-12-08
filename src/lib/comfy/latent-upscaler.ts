/**
 * (правка 1262) Узел латентного апскейлера MiniMax H3 — общий для всех графов.
 *
 * Студия всегда пользовалась 3D-версией (`MinimaxH3LatentUpscaler3D`). Автор
 * ноды 10.11.2026 довёл до паритета 2D-версию (`MinimaxH3LatentUpscalerNode2D`)
 * и выложил под неё отдельный чекпоинт `minimax_h3_latent_upscaler_2d_conv_v1`:
 * по замерам автора на 36 масштабах 2D уменьшает ошибку латента относительно
 * trilinear на 84.7 % против 61.1 % у 3D, а ниже ×1.5 — примерно на 80 % против
 * 28 %; весит вдвое меньше (364 МБ против 691 МБ) и умеет 6 ступеней резкости.
 * 3D остаётся по умолчанию: он чуть точнее на круглых ×2…×4, и все прежние
 * работы студии собраны именно на нём.
 *
 * Выбор бэкенда — ТОЛЬКО настройка программы (вкладка «Оптимизация»), на
 * вкладках генерации переключателя нет. Сюда же вынесена и резкость 1–6.
 *
 * Почему это отдельный модуль, а не строки в шаблонах: узлы в трёх графах
 * (генерация pass1→pass2, продление, Refine — шесть мест) обязаны быть
 * ОДИНАКОВЫМИ. Расхождение в именах входов — это `HTTP 400 ... IndexError`
 * от ComfyUI, поэтому форма входов задана здесь один раз, а модуль чистый
 * (без `@/`-импортов) и его исполняет гейт `scripts/check-comfy-sync.mjs`.
 *
 * Про имена входов (важно при обновлении ноды):
 *  • `mode` и `temporal_chunking` — DynamicCombo: в запросе это имя опции плюс
 *    РАСПАКОВАННЫЕ входы опции (`mode.width`, `mode.height`, `chunk_frames`);
 *  • у 3D-узла время-чанкинг — булевы `enable_temporal_chunking` (и устаревшее
 *    `enable_chunking`, которое новые версии игнорируют: отправляем оба имени,
 *    чтобы воркфлоу жил с любой версией ноды);
 *  • у 2D-узла — `temporal_chunking: 'chunked' | 'single pass'`, опций у
 *    'single pass' нет, поэтому `chunk_frames` при нём не отправляем;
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
        temporal_chunking: 'chunked',
        chunk_frames: UPSCALER_2D_CHUNK_FRAMES,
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
