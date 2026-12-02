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
 * Базовая диффузионная модель студии: FastH3 VSA DataFree (4-шаговая
 * дистиллированная, int8 convrot), ~22.9 ГБ — Kijai/MiniMax-H3-experimental.
 *
 * (правка 1170) Вернули её вместо мерджа Singularity × 10Eros-Max (PRISM):
 * на реальных прогонах мердж оказался хуже в части сценариев. Встроенных лор
 * в студии нет (правка 1162) — шаги по умолчанию 6/3.
 */
export const DEFAULT_DIFFUSION_MODEL =
  'minimax_h3_fastvideo_vsa_datafree_1300step_4step_int8_convrot.safetensors'

/**
 * Альтернативная базовая модель: мердж Singularity × 10Eros-Max (PRISM),
 * int8-квант, ~20.3 ГБ (репозиторий OliviaRossi/Minimax-h3_Singularity-x-10Eros-Max_PRISM).
 *
 * (правка 1170) Была базовой в 7.3.3 (правка 1162), теперь — факультатив:
 * есть в реестре и в селекторе, но `optional: true`, поэтому «Скачать всё»
 * и жёлтый баннер её не требуют. Уже скачанный файл никуда не девается.
 */
export const ALT_DIFFUSION_MODEL = 'Minimax-h3_Singularity_x_10Eros-Max_PRISM_int8.safetensors'
