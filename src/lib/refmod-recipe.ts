/**
 * (правка 1204) Рецепт сборки ассета (RefMod): из каких файлов и какими
 * настройками собран файл.
 *
 * Почему это вообще хранится отдельно: заголовок `.safetensors`, который пишет
 * вендорный пак, содержит только name / kind / concept_type / description / mode
 * и размеры латента. Имён входных файлов там НЕТ, как нет и чисел, которыми
 * файл собирали (pool, шаги уточнения, потолок токенов). Значит «что было при
 * создании» может помнить только наш индекс `data/refmods.json` — и обязан,
 * иначе редактор ассета не покажет состав и не пересоберёт файл тем же способом.
 *
 * Модуль.Specialно без `fs`/`path` и без `app-config`: его импортируют и
 * серверный роут, и клиентский стор, и `scripts/check-comfy-sync.mjs`, который
 * исполняет normalizeAssetRecipe как есть (поведенческая проверка границ).
 */

/**
 * Имя входа как его понимает ComfyUI: только basename, без путей и без
 * «..». Чужое поле запроса не должно читать произвольные файлы диска.
 * (правка 1204) перенесено в этот модуль из refmod-config.ts, чтобы
 * normalizeAssetRecipe был самодостаточным; refmod-config реэкспортирует его,
 * и старые импорты не ломаются.
 */
export function sanitizeInputName(name: unknown): string {
  const s = String(name ?? '').split(/[\\/]/).pop() ?? ''
  if (s === '.' || s === '..') return ''
  return s.replace(/\u0000/g, '').slice(0, 300)
}

/** Потолки входов и границы настроек — ОДНИ для роута, редактора и теста. */
export const REFMOD_INPUT_MAX_IMAGES = 16
export const REFMOD_INPUT_MAX_VIDEOS = 8

/**
 * Границы настроек извлечения. Минимумы/максимумы взяты из схемы ноды
 * `MiniMaxH3RefModExtract` (see custom nodes / вендорный пак): расхождение
 * «UI обещает 2000 шагов, а нода принимает меньше» хуже, чем молчаливый кламп.
 */
export const REFMOD_SETTING_LIMITS = {
  refResolution: { min: 256, max: 2048, dflt: 1024 },
  pool: { min: 2, max: 64, dflt: 16 },
  refineSteps: { min: 0, max: 2000, dflt: 300 },
  latentFrames: { min: 1, max: 128, dflt: 16 },
  maxTokens: { min: 0, max: 200000, dflt: 5120 },
} as const

export interface AssetRecipe {
  /** имена файлов-картинок в ComfyUI input/ */
  images: string[]
  /** имена файлов-видео в ComfyUI input/ */
  videos: string[]
  mode: 'compressed' | 'full'
  refResolution: number
  pool: number
  refineSteps: number
  latentFrames: number
  maxTokens: number
  imageRefs: 'stack' | 'separate'
  merge: boolean
}

/**
 * Привести произвольное тело запроса или старую запись индекса к рецепту.
 * null — если входов нет совсем: собрать ассет из ничего нельзя (и это же
 * признак битой записи индекса).
 */
export function normalizeAssetRecipe(raw: unknown): AssetRecipe | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const images = cleanNames(r.images, REFMOD_INPUT_MAX_IMAGES)
  const videos = cleanNames(r.videos, REFMOD_INPUT_MAX_VIDEOS)
  if (images.length === 0 && videos.length === 0) return null
  return {
    images,
    videos,
    mode: r.mode === 'full' ? 'full' : 'compressed',
    refResolution: cleanNum(r.refResolution, 'refResolution'),
    pool: cleanNum(r.pool, 'pool'),
    refineSteps: cleanNum(r.refineSteps, 'refineSteps'),
    latentFrames: cleanNum(r.latentFrames, 'latentFrames'),
    maxTokens: cleanNum(r.maxTokens, 'maxTokens'),
    imageRefs: r.imageRefs === 'stack' ? 'stack' : 'separate',
    merge: r.merge === true,
  }
}

function cleanNames(value: unknown, max: number): string[] {
  const list = Array.isArray(value) ? value : []
  const out: string[] = []
  for (const item of list) {
    const name = sanitizeInputName(item)
    if (!name) continue
    out.push(name)
    if (out.length >= max) break
  }
  return out
}

function cleanNum(value: unknown, key: keyof typeof REFMOD_SETTING_LIMITS): number {
  const lim = REFMOD_SETTING_LIMITS[key]
  const n = Number(value)
  return Number.isFinite(n) ? Math.max(lim.min, Math.min(lim.max, Math.round(n))) : lim.dflt
}
