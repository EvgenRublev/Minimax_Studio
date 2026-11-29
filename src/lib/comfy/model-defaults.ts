/**
 * (правка 1162) Имена файлов моделей по умолчанию — ОДИН источник правды.
 *
 * Раньше имя базовой диффузионной модели было продублировано в семи местах
 * (реестр `models-config.ts`, роут `/api/comfy/diffusion-models`, шаблоны
 * воркфлоу `minimax-h3` ×2, `refine` ×2, `tile-upscale`, `face-refine`).
 * Смена базовой модели при этом требовала править все семь, а пропуск одного
 * места молча ронял ComfyUI на UNETLoader с отсутствующим файлом.
 *
 * Модуль без импортов: его тянут и клиентские компоненты, и серверные роуты,
 * и шаблоны воркфлоу, и офлайн-проверки.
 */

/**
 * Базовая диффузионная модель студии: мердж Singularity × 10Eros-Max (PRISM),
 * int8-квант, ~20.3 ГБ (репозиторий OliviaRossi/Minimax-h3_Singularity-x-10Eros-Max_PRISM).
 *
 * (правка 1162) Заменила `minimax_h3_fastvideo_vsa_datafree_1300step_4step_int8_convrot`
 * (22.9 ГБ) + турбо-лору: модель самодостаточна, отдельная turbo-лора ей не
 * нужна, поэтому она убрана из студии целиком.
 */
export const DEFAULT_DIFFUSION_MODEL = 'Minimax-h3_Singularity_x_10Eros-Max_PRISM_int8.safetensors'

/**
 * LoRA, выведенные из студии. Файл может лежать в `models/loras` (старые
 * установки), но он НЕ показывается в панели LoRA, НЕ включается автоматически
 * и НЕ попадает в воркфлоу — иначе «Повторить» из старого сайдкара снова
 * подставил бы её в граф.
 *
 * (правка 1162) minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors —
 * турбо-лора базовой 4-шаговой модели; с новой базовой моделью не применяется.
 */
export const RETIRED_LORA_FILES: readonly string[] = [
  'minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors',
]

export function isRetiredLoraName(name: string): boolean {
  return RETIRED_LORA_FILES.includes(name.trim())
}
