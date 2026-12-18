/**
 * (правка 1069) Единый источник цветов режимов.
 *
 * Раньше цвета жили в двух независимых копиях: `navItems` в сайдбаре и
 * `TYPE_ACCENT` в gen-queue-store. Копии разъехались — в очереди задач
 * ControlNet был темнее, Tile Upscale — янтарный вместо розового, Face Refine
 * — розовый вместо жёлтого, DLSS — фиолетовый вместо розового, Refine — на
 * оттенок светлее. Теперь сайдбар, очередь и мок-сайдбар в «Обучении» берут
 * цвет из одного места, и рассинхрон невозможен по построению.
 *
 * Ключи совпадают с `TabType` сайдбара (кроме music/sound — это типы задач
 * очереди, у них своих вкладок нет).
 */
// (правка 1412) Смена темы обновляет также цвета в inline-стилях вкладок.
export const MODE_ACCENT = 'var(--mode-accent, #8B9CF7)'
export const MODE_COLOR = {
  generate: MODE_ACCENT,
  extend: MODE_ACCENT,
  refine: MODE_ACCENT,
  controlnet: MODE_ACCENT,
  'tile-upscale': MODE_ACCENT,
  fps: MODE_ACCENT,
  'face-refine': MODE_ACCENT,
  upscale: MODE_ACCENT,
  assets: MODE_ACCENT,
  library: MODE_ACCENT,
  photo: MODE_ACCENT,
  gallery: MODE_ACCENT,
  montage: MODE_ACCENT,
  board: MODE_ACCENT,
  learn: MODE_ACCENT,
} as const

export type ModeColorKey = keyof typeof MODE_COLOR
