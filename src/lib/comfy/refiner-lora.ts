/**
 * (правка 1153) Refiner-LoRA Open-Regenerate 2K — общий констант-модуль.
 *
 * Файл лежит в `ComfyUI/models/loras` (обязательная модель реестра,
 * правка 1151), но НЕ включается как обычная LoRA из loras.json: он применяется
 * только там, где нужен: Refine (целиком и «Частями»), Pass 2 двухпроходной
 * генерации и Tile Upscale (правка 1158). Сила — ползунок «Детализация», у
 * каждого режима своё значение (Refine — свой стор, Pass 2 — gen-store,
 * Tile Upscale — свой стор), поэтому настройки режимов не тянут друг друга.
 *
 * Модуль без импортов, чтобы его могли тянуть и клиент, и шаблоны воркфлоу.
 */
export const REFINER_LORA_NAME = 'minimax_h3_open_regenerate_2k_refiner_rank_16_bf16.safetensors'

/** Максимум силы ползунка «Детализация» (200%). */
export const REFINER_LORA_STRENGTH_MAX = 2

/**
 * Сила LoRA по умолчанию. (правка 1170) Дефолт стал 0: с 7.3.3 refiner-LoRA
 * автоматически легла в каждый двухпроходной прогон и в Refine (правки
 * 1153/1158), а это и патч поверх int8-весов, и лишняя резкость на коже/тканях.
 * Теперь по умолчанию узла в графе нет вовсе — режим включается ползунком.
 * (правка 1158) Исключение — Tile Upscale: там заводская сила осталась 0.5,
 * без рефайнера тайловый маршрут даёт заметную мягкость.
 * 0 = эффект выключен (узел в граф не ставится).
 */
export const REFINER_LORA_STRENGTH_DEFAULT = 0

/** (правка 1170) Заводская сила «Детализации» в Tile Upscale — 50%. */
export const REFINER_LORA_STRENGTH_TILE_DEFAULT = 0.5

/** Клампим в 0..2 с шагом 0.01; не число → 0 (эффект выключен). */
export function clampRefinerStrength(raw: unknown): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? raw : 0
  return Math.max(0, Math.min(REFINER_LORA_STRENGTH_MAX, Math.round(n * 100) / 100))
}
