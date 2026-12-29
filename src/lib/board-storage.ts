import { createJSONStorage, type PersistStorage, type StorageValue } from 'zustand/middleware'

/** (1455) Объединяем снимки ДО JSON.stringify: persist вызывает setItem и
 * для транзиентных изменений, включая каждый кадр перемещения. Состояние
 * доски иммутабельно, достаточно хранить ссылки на последний снимок. */
export function createBoardStorage<T extends { projectId: string; projects: unknown[] }>() {
  const json = createJSONStorage<T>(() => window.localStorage)
  let last: T | undefined
  let pending: { key: string; value: StorageValue<T> } | undefined
  let quiet: ReturnType<typeof setTimeout> | undefined
  let limit: ReturnType<typeof setTimeout> | undefined

  function cancel() {
    clearTimeout(quiet)
    clearTimeout(limit)
    quiet = limit = undefined
    pending = undefined
    window.removeEventListener('pagehide', save)
    document.removeEventListener?.('visibilitychange', onVisibility)
  }
  function flush() {
    if (!pending) return
    const { key, value } = pending
    cancel()
    try {
      json!.setItem(key, value)
    } catch (error) {
      last = undefined // следующая правка повторит запись
      throw error
    }
  }
  function save() {
    try { flush() } catch (error) { console.warn('[board] localStorage:', error) }
  }
  function onVisibility() {
    if (document.hidden) save()
  }
  function unchanged(state: T) {
    if (!last) return false
    for (const field in state) if (last[field] !== state[field]) return false
    return true
  }

  const storage: PersistStorage<T> | undefined = json && {
    getItem(key) {
      flush()
      last = undefined
      return json.getItem(key)
    },
    removeItem(key) {
      cancel()
      last = undefined
      return json.removeItem(key)
    },
    setItem(key, value) {
      const state = value.state
      if (unchanged(state)) return
      const immediate = !last || last.projectId !== state.projectId || last.projects !== state.projects
      last = state
      pending = { key, value }
      if (immediate) return flush()
      if (limit === undefined) {
        window.addEventListener('pagehide', save)
        document.addEventListener?.('visibilitychange', onVisibility)
        limit = setTimeout(save, 1000)
      }
      clearTimeout(quiet)
      quiet = setTimeout(save, 160)
    },
  }
  return { storage, flush }
}
