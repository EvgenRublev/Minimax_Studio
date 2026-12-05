/**
 * (правка 1175) Разбор выбранных ассетов (RefMod) из тела запроса.
 *
 * Делает то, за что иначе платишь HTTP 400 внутри ComfyUI:
 *  • оставляет только реально существующие файлы из `models/refmods`
 *    (нода-загрузчик валидирует имя по своему списку и роняет ВЕСЬ промпт);
 *  • режет по лимиту слотов загрузчика (8) и по диапазонам силы/копий;
 *  • считает суммарные токены — их VRAM-план обязан увидеть, потому что
 *    референс живёт в упакованной последовательности каждого блока DiT.
 */
import { clampAssetCopies, listRefMods } from './refmod-config'
import { REFMOD_MAX_PER_RUN, estimateRefModTokens, refModPromptHint, type RefModSelection } from './comfy/refmod-graph'

export interface ResolvedRefMods {
  /** Что реально пойдёт в граф. */
  mods: RefModSelection[]
  /** Суммарные токены (с учётом копий) — для VRAM-плана. */
  tokens: number
  /** Имена, которых нет на диске (для честного сообщения в UI). */
  unknown: string[]
  /**
   * (правка 1176) Подсказка из описаний ассетов в формате пакового prompt_hint
   * («identity: …; background: …»). Пустая строка — дописывать нечего.
   */
  hint: string
}

export function resolveRefMods(raw: unknown): ResolvedRefMods {
  if (raw == null) return { mods: [], tokens: 0, unknown: [], hint: '' }
  if (!Array.isArray(raw)) return { mods: [], tokens: 0, unknown: [], hint: '' }

  const byId = new Map(listRefMods().map((a) => [a.id, a]))
  const mods: RefModSelection[] = []
  const unknown: string[] = []
  for (const item of raw) {
    const id = typeof item === 'string' ? item : (item as { id?: unknown } | null)?.id
    if (typeof id !== 'string' || !id) continue
    if (!byId.has(id)) {
      if (!unknown.includes(id)) unknown.push(id)
      continue
    }
    // (правка 1175) Стройка «создаётся» и файл без читаемого заголовка: для
    // ComfyUI такой имени не существует (загрузчик перечисляет папку сам), и
    // промпт упал бы целиком. Считаем это отсутствующим ассетом.
    const asset = byId.get(id)!
    if (asset.building || !asset.ok) {
      if (!unknown.includes(id)) unknown.push(id)
      continue
    }
    const strength = item && typeof item === 'object' ? Number((item as { strength?: unknown }).strength) : 1
    const s = Number.isFinite(strength) ? Math.max(0, Math.min(1, strength)) : 1
    if (s <= 0) continue
    if (mods.length >= REFMOD_MAX_PER_RUN) break
    // (правка 1176) Число повторов берём ИЗ САМОГО АССЕТА (наш индекс), а не из
    // выбора в панели референсов: повтор — свойство ассета («его надо держать
    // крепко»), а не конкретного прогона, и лишняя ручка в списке референсов
    // только перегружает UI.
    mods.push({ id, strength: s, copies: clampAssetCopies(asset.copies) })
  }

  const tokens = estimateRefModTokens(mods.map((m) => ({
    tokens: byId.get(m.id)?.tokens || 0,
    copies: m.copies,
  })))

  // (правка 1176) Подсказка собирается из тех же ассетов, что реально пойдут в
  // граф: пропущенные (сила 0, нет на диске, сверх лимита слотов) в текст не
  // попадают, иначе промпт обещал бы референс, которого в прогоне нет.
  const hint = refModPromptHint(mods.map((m) => {
    const a = byId.get(m.id)
    return { conceptType: a?.conceptType, description: a?.description }
  }))

  return { mods, tokens, unknown, hint }
}
