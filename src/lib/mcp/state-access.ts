/**
 * Доступ MCP-инструментов к серверному хранилищу документов (правка 1430).
 *
 * UI и агент пишут в один `data/state/<doc>.json` (см. state-store.ts), поэтому
 * инструмент обязан работать по той же схеме ревизий:
 *  • прочитать снимок и нормализовать его той же функцией, что и UI;
 *  • применить чистую мутацию;
 *  • записать с baseRev, а при 409-подобном конфликте перечитать и повторить.
 * Так правка агента не затирает параллельное изменение пользователя и наоборот.
 */
import { readState, writeState, type StateDoc, type StateSnapshot } from '../state-store'

export interface LoadedState<T> {
  revision: number
  updated_at: number | null
  data: T
}

/** Прочитать документ; отсутствующий файл — пустой документ той же модели. */
export function loadState<T>(doc: StateDoc, normalize: (raw: unknown) => T): LoadedState<T> {
  const snap = readState(doc)
  return {
    revision: snap?.rev ?? 0,
    updated_at: typeof snap?.updatedAt === 'number' && snap.updatedAt > 0 ? snap.updatedAt : null,
    data: normalize(snap?.data ?? null),
  }
}

const CONFLICT_RETRIES = 5

export interface MutatedState<T, R> {
  data: T
  result: R
  revision: number
  snapshot: StateSnapshot
}

/**
 * Прочитать → изменить → записать с оптимистичной ревизией.
 * `mutate` бросает понятную ошибку — тогда запись не происходит вовсе.
 */
export async function mutateState<T, R>(
  doc: StateDoc,
  normalize: (raw: unknown) => T,
  mutate: (current: T) => { data: T; result: R },
): Promise<MutatedState<T, R>> {
  let sawConflict = false
  for (let attempt = 0; attempt <= CONFLICT_RETRIES; attempt += 1) {
    const snap = readState(doc)
    const current = normalize(snap?.data ?? null)
    const changed = mutate(current)
    const outcome = await writeState(doc, changed.data, snap?.rev ?? 0)
    if (outcome.ok) {
      return {
        data: changed.data,
        result: changed.result,
        revision: outcome.snapshot.rev,
        snapshot: outcome.snapshot,
      }
    }
    if (outcome.reason === 'too_large') {
      throw new Error(`Документ «${doc}» стал слишком большим (лимит 4 МБ)`)
    }
    sawConflict = true
  }
  throw new Error(
    sawConflict
      ? `Документ «${doc}» несколько раз менялся во время правки — повторите вызов`
      : `Не удалось записать документ «${doc}»`,
  )
}