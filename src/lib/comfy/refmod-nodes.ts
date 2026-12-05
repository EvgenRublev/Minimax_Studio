/**
 * (правка 1175) Есть ли в текущем ядре ComfyUI ноды вендорного RefMod-пака.
 *
 * Проверка обязательна перед любой вставкой в граф: на откатном ядре 0.33 пак
 * может не импортироваться (он на `comfy_api.latest` и v3-схемах), и тогда
 * промпт с `class_type: 'MiniMaxH3RefModApply'` ComfyUI отклонит с HTTP 400
 * unknown_node_type — ровно тот класс поломки, что был с MiniMaxStudioLoop
 * (правка 866). Значит при отсутствии нод граф строим без ассетов, а интерфейс
 * честно говорит, что режим недоступен.
 *
 * Кэш короткий (как у face-detectors): поднявшийся бэкенд подхватывается сам.
 */
import { COMFY_URL } from './minimax-h3-client'

export const REFMOD_NODE_CLASSES = [
  'MiniMaxH3RefModExtract',
  'MiniMaxH3RefModsLoader',
  'MiniMaxH3RefModApply',
] as const

const OK_TTL_MS = 60_000
const FAIL_TTL_MS = 10_000

let cache: { at: number; available: boolean } | null = null

/** Все нужные ноды пака объявлены в /object_info? */
export async function refmodNodesAvailable(): Promise<boolean> {
  if (cache) {
    const ttl = cache.available ? OK_TTL_MS : FAIL_TTL_MS
    if (Date.now() - cache.at < ttl) return cache.available
  }
  let available = false
  try {
    // Один запрос полного /object_info дешевле трёх точечных при проверке трёх
    // классов, но он огромный; просим только нужные ноды по очереди.
    const checks = await Promise.all(
      REFMOD_NODE_CLASSES.map(async (cls) => {
        const res = await fetch(`${COMFY_URL}/object_info/${cls}`, { signal: AbortSignal.timeout(4000) })
        if (!res.ok) return false
        const info = (await res.json().catch(() => null)) as Record<string, unknown> | null
        return Boolean(info && info[cls])
      }),
    )
    available = checks.every(Boolean)
  } catch {
    available = false
  }
  cache = { at: Date.now(), available }
  return available
}

/** Только для тестов: сбрасывает кэш, чтобы подмена ядра не требовала рестарта. */
export function resetRefmodNodesCache(): void {
  cache = null
}
