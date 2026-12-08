/**
 * (правка 1265) Предикаты хоткея «Ctrl+C — копия в буфер обмена».
 *
 * Модуль БЕЗ импортов: его тянут и React-компоненты просмотрщиков, и офлайн
 * проверка `scripts/check-comfy-sync.mjs`, которая исполняет эти функции на
 * реальных объектах `KeyboardEvent`-подобных стабах. Именно здесь живёт ловушка
 * с русской раскладкой (физически та же клавиша даёт другой `e.key`) и с
 * ползунком громкости (фокус остаётся на `input[type=range]`, и запрет для
 * «текстовых» целей молча убивал бы хоткей).
 */

/** Ctrl+C / ⌘+C. Отдельная функция, а не ветка в `switch (e.key)`: с
 *  модификатором `e.key` остаётся буквенным и его легко спутать с одиночной
 *  клавишей плеера (`c` ни на что не назначена, а вот `s`/`m`/`f` — назначены). */
export function isCopyHotkey(e: {
  ctrlKey?: boolean
  metaKey?: boolean
  key?: string
}): boolean {
  return (e.ctrlKey === true || e.metaKey === true)
    && (e.key === 'c' || e.key === 'C' || e.key === 'с' || e.key === 'С')
}

/** Под курсором поле для ввода текста? Там Ctrl+C обязан остаться копированием
 *  ТЕКСТА, а не картинки. Ползунок, чекбокс и кнопки — НЕ текстовые цели: после
 *  клика по ним фокус остаётся на `input`, и запрет убивал бы хоткей. */
export function isTextEntryTarget(target: unknown): boolean {
  const el = target as (HTMLInputElement & HTMLElement) | null
  if (!el || typeof el.tagName !== 'string') return false
  if (el.isContentEditable === true || el.tagName === 'TEXTAREA') return true
  if (el.tagName !== 'INPUT') return false
  const type = typeof el.type === 'string' && el.type ? el.type : 'text'
  return !/^(range|checkbox|radio|button|submit|image|color|file)$/.test(type)
}
