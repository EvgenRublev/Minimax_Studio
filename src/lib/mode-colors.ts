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
export const MODE_COLOR = {
  // (редизайн MINIMAL, правка UI-M4) Все режимы — один спокойный
  // сине-сиреневый акцент: интерфейс остаётся почти монохромным, но
  // активные элементы читаются и не сливаются с фоном.
  generate: '#8B9CF7',
  extend: '#8B9CF7',
  refine: '#8B9CF7',
  controlnet: '#8B9CF7',
  'tile-upscale': '#8B9CF7',
  fps: '#8B9CF7',
  'face-refine': '#8B9CF7',
  upscale: '#8B9CF7',
  assets: '#8B9CF7',
  library: '#8B9CF7',
  photo: '#8B9CF7',
  gallery: '#8B9CF7',
  montage: '#8B9CF7',
  board: '#8B9CF7',
  learn: '#8B9CF7',
} as const

export type ModeColorKey = keyof typeof MODE_COLOR
