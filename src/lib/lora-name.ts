/**
 * (правка 1317) Имя LoRA: что можно хранить в loras.json и передавать в
 * ComfyUI. Импорт-фри нарочно — модуль исполняет офлайн-тест
 * `scripts/lora-name-test.mjs`.
 *
 * Класс бага, из-за которого это понадобилось (жалоба юзера): «ошибка загрузки
 * лоры в настройках, если она лежит в подпапке. Приложение её видит, но не
 * подключает».
 *
 * LoRA в подпапке — штатная раскладка ComfyUI: `lora_name` в ноде принимает
 * относительный путь (`styles/my_lora.safetensors`), и ComfyUI сам ходит по
 * подпапкам. Студия же в PUT требовала плоское имя
 * (`path.basename(name) !== name` — защита от «../../…/Local State» из
 * правки 928), поэтому включение лоры из подпапки возвращало 400
 * «Invalid LoRA name»: список её показывает, а тумблер не работает.
 *
 * Правильная граница безопасности — не «нет слэшей», а «остаёмся внутри папки
 * LoRA (или заявленной внешней папки)». Проверку «не вышли за корень» делает
 * resolveLoraFile/isInsideDir в loras-config.ts; здесь — синтаксис имени.
 */

/** Расширения, которые ComfyUI считает LoRA (ср. EXTRA_CATEGORIES.loras). */
export const LORA_EXTS = ['.safetensors', '.ckpt', '.pt']

/** Имя годится для ноды LoraLoaderModelOnly? */
export function isLoraFileName(name: string): boolean {
  const lower = name.toLowerCase()
  return LORA_EXTS.some((ext) => lower.endsWith(ext))
}

/**
 * Привести имя LoRA к каноническому относительному пути или вернуть null,
 * если оно недопустимо. Канон: `/`-разделители, без ведущего слэша, без
 * «.»/«..», без букв диска, без управляющих символов и запрещённых в Windows
 * знаков, последний сегмент — файл с расширением LoRA.
 *
 * Именно такое имя затем уходит в `lora_name`, в `loras.json` и в сравнение со
 * списком файлов — расхождений между этими тремя местам быть не должно.
 */
export function normalizeLoraName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  // Windows-разделитель приводим к ComfyUI-слэшу; буква диска и «://» — отказ.
  const slashed = trimmed.replace(/\\/g, '/')
  if (/^[A-Za-z]:/.test(slashed) || slashed.startsWith('/')) return null
  const segments = slashed.split('/')
  const out: string[] = []
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return null
    // eslint-disable-next-line no-control-regex
    if (/[<>:"|?*\x00-\x1f]/.test(seg)) return null
    out.push(seg)
  }
  if (out.length === 0) return null
  const file = out[out.length - 1]
  if (!isLoraFileName(file)) return null
  return out.join('/')
}

/**
 * Имя для показа человеку: подпапку оставляем (иначе две лоры с одинаковым
 * базовым именем неразличимы), но путь не должен ломать вёрстку карточки.
 */
export function loraDisplayName(name: string, maxLen = 46): string {
  const base = name.replace(/\.(safetensors|ckpt|pt)$/i, '')
  return base.length > maxLen ? base.slice(0, maxLen - 1) + '…' : base
}
