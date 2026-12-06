/**
 * (правка 1206) Как ассеты (RefMod) попадают в сайдкар .meta.json.
 *
 * До этой правки `applied_refmods` писал только Refine. Сайдкары «Генерации» и
 * «Изображений» про ассеты молчали, хотя читатели у них те же: «Править»
 * (photo-view) и «Повторить» (restore-from-meta) восстанавливают внешность
 * оригинала именно по `applied_refmods`. Поле расходящееся у двух писателей —
 * серверного и клиентского — значит «кто записал последним» решает, есть ли в
 * метаданных ассеты. Поэтому поля собирает ОДНА функция, которую зовут оба.
 *
 * Модуль чистый (без fs и без импортов) — его исполняет регресс-тест
 * `scripts/check-comfy-sync.mjs`.
 */

/** Одна строка «какой ассет и с какой силой лег в прогон». */
export interface MetaRefModRow {
  /** id ассета = относительный путь в models/refmods без расширения */
  id: string
  /** 0..1 */
  strength: number
  /** (правка 1176) сколько копий токенов референса подмешано */
  copies?: number
}

export interface MetaAppliedRefMods {
  applied_refmods?: MetaRefModRow[]
  applied_refmods_tokens?: number
  /** ядро без RefMod-пака (откатное 0.33): ассеты просили, но в граф не сели */
  refmods_skipped?: boolean
}

/**
 * Готовые поля для сайдкара. Пустой/битый список → НИКАКИХ полей: отсутствие
 * `applied_refmods` читается корректно (прогон шёл без ассетов), а пустой
 * массив заставил бы «Повторить» снять выбор с пользователя.
 */
export function metaAppliedRefMods(
  refMods: unknown,
  tokens?: unknown,
  skipped?: unknown,
): MetaAppliedRefMods {
  const rows = Array.isArray(refMods)
    ? refMods
      .filter((m): m is Record<string, unknown> => !!m && typeof m === 'object')
      .map((m) => ({
        id: String(m.id ?? '').trim(),
        strength: Number.isFinite(Number(m.strength)) ? Number(m.strength) : 1,
        ...(Number.isFinite(Number(m.copies)) && Number(m.copies) > 0
          ? { copies: Number(m.copies) }
          : {}),
      }))
      .filter((m) => m.id)
    : []

  const out: MetaAppliedRefMods = {}
  if (rows.length > 0) {
    out.applied_refmods = rows
    if (Number.isFinite(Number(tokens)) && Number(tokens) > 0) {
      out.applied_refmods_tokens = Number(tokens)
    }
  }
  if (skipped === true) out.refmods_skipped = true
  return out
}
