'use client'

/**
 * (правка 1164) Объём видеопамяти на клиенте.
 *
 * Нужен, чтобы интерфейс честно показывал цену выбора разрешения: тиры 1440p и
 * 2160p помечаются «нужно ≥ N ГБ», а ползунок «Свободного разрешения» получает
 * потолок 4 Мп или 8.3 Мп (4K). Пороги берём не отсюда, а из общего
 * справочника `resolution-tiers.ts` — сервер считает те же функции, поэтому
 * подпись в UI и реальная канва прогона не разъезжаются.
 *
 * Ответ кэшируется на уровне модуля (одна попытка на сессию, повторных запросов
 * не делают подписанные вкладки), а на сервере — ещё и 10 минутами в gpu-vram.ts.
 */
import { useEffect, useSyncExternalStore } from 'react'
import { FREE_MAX_MP_BASE } from '@/lib/comfy/resolution-tiers'

export interface GpuTierInfo {
  min_vram_gb: number
  available: boolean
}

export interface GpuVramInfo {
  /** Всего VRAM, ГБ; null — не определилось (AMD/CPU-only/ComfyUI не отвечает). */
  gb: number | null
  /** Потолок «Свободного разрешения» в Мп. */
  freeMaxMp: number
  tiers: Record<string, GpuTierInfo>
}

let cache: GpuVramInfo | null = null
let inflight: Promise<void> | null = null
let failedAt = 0
const subscribers = new Set<() => void>()

function emit() {
  for (const cb of subscribers) cb()
}

function subscribe(cb: () => void) {
  subscribers.add(cb)
  return () => subscribers.delete(cb)
}

/** Один запрос на сессию; при неудаче пробуем не чаще раза в минуту. */
export function loadGpuVram(): Promise<void> {
  if (cache) return Promise.resolve()
  if (inflight) return inflight
  if (failedAt && Date.now() - failedAt < 60_000) return Promise.resolve()
  inflight = fetch('/api/comfy/gpu-vram')
    .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
    .then((data: { gb?: number | null; free_max_mp?: number; tiers?: Record<string, GpuTierInfo> }) => {
      cache = {
        gb: typeof data?.gb === 'number' && data.gb > 0 ? data.gb : null,
        freeMaxMp: Number(data?.free_max_mp) > 0 ? Number(data.free_max_mp) : FREE_MAX_MP_BASE,
        tiers: data?.tiers ?? {},
      }
      emit()
    })
    .catch(() => {
      failedAt = Date.now()
    })
    .finally(() => {
      inflight = null
    })
  return inflight
}

/** Уже известное значение (null, пока не пришло). */
export function getCachedGpuVram(): GpuVramInfo | null {
  return cache
}

/**
 * Потолок «Свободного разрешения» в Мп. Синхронный доступ нужен там, где
 * размеры считаются для метаданных (use-video-gen): там нет права на хук.
 * Пока значение не пришло — базовый потолок 4 Мп (правка 1092): недооценить
 * канву безопаснее, чем пообещать 4K, которого сервер не даст.
 */
export function getFreeResolutionCapMp(): number {
  return cache?.freeMaxMp ?? FREE_MAX_MP_BASE
}

export function useGpuVram(): GpuVramInfo | null {
  const value = useSyncExternalStore(subscribe, () => cache, () => null)
  useEffect(() => {
    void loadGpuVram()
  }, [])
  return value
}
