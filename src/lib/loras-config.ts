/**
 * Custom LoRA management (правка 44).
 *
 * Stores settings for LoRAs in a JSON file in the project root.
 * Пользовательские LoRA по умолчанию ВЫКЛЮЧЕНЫ (правка 1162): встроенной
 * турбо-лоры в студии больше нет — базовая модель самодостаточна.
 *
 * File: loras.json
 * Schema: [{ name: string, strength: number, enabled: boolean, trigger?: string }]
 */
import fs from 'fs'
import path from 'path'
import { getAppConfig } from './app-config'
import { listExternalModels } from './extra-model-paths'
import { REFINER_LORA_NAME } from './comfy/refiner-lora'
import { isRetiredLoraName } from './comfy/model-defaults' // (правка 1162)

/**
 * (правка 1153) Refiner-LoRA Open-Regenerate 2K не участвует в обычном списке
 * LoRA: ей управляет ползунок «Детализация» (Refine и Pass 2 генерации).
 * Запись в loras.json могла бы включить её в Tile/Extend/Face, где её быть
 * не должно, поэтому такие записи вычищаем.
 */
export function isRefinerLoraName(name: string): boolean {
  return name === REFINER_LORA_NAME
}

export interface LoraEntry {
  /** Filename in ComfyUI models/loras/ (e.g. "my_lora.safetensors") */
  name: string
  /** Strength (0.0 – 2.0). */
  strength: number
  /** Whether this LoRA is included in generation. */
  enabled: boolean
  /** Trigger words — appended to the prompt when this LoRA is enabled. */
  trigger?: string
}

/**
 * (правка 1162) Встроенной турбо-лоры в студии больше нет: базовая модель —
 * мердж Singularity × 10Eros-Max, ему turbo-лора не нужна. Имя файла живёт в
 * RETIRED_LORA_FILES (comfy/model-defaults.ts): он может остаться в
 * models/loras у старых установок, но не показывается в панели, не включается
 * сам и не попадает в воркфлоу.
 */

function lorasFile(): string {
  return path.join(process.cwd(), 'data', 'loras.json')
}

export function loadLoras(): LoraEntry[] {
  let entries: LoraEntry[] = []
  try {
    const raw = fs.readFileSync(lorasFile(), 'utf-8')
    const arr = JSON.parse(raw)
    if (Array.isArray(arr)) {
      entries = arr.filter(
        (e) =>
          e &&
          typeof e.name === 'string' &&
          !isRefinerLoraName(e.name) &&
          // (правка 1162) записи retired-лор вычищаем и из старого loras.json:
          // иначе «Повторить» из старого сайдкара вернул бы турбо-лору в граф.
          !isRetiredLoraName(e.name),
      )
    }
  } catch {
    entries = []
  }
  // (правка 1162) Синтетическая включённая запись турбо-лоры убрана — раньше,
  // если файла нет в loras.json, но есть на диске, мы добавляли enabled=true.
  return entries
}

export function saveLoras(entries: LoraEntry[]): void {
  fs.writeFileSync(lorasFile(), JSON.stringify(entries, null, 2), 'utf-8')
}

/**
 * (правка 130) Сброс настроек LoRA к заводским:
 * сила по умолчанию (1.0), триггеры очищены. Файл loras.json сохраняется
 * с «чистым» состоянием.
 *
 * (правка 1162) После заводского сброса не включена ни одна лора: раньше
 * включали встроенную турбо-лору, теперь её нет. Retired-лоры в список не
 * попадают вообще.
 */
export function resetLorasToDefaults(): LoraEntry[] {
  const files = listLoraFiles()
  const defaults: LoraEntry[] = files
    .filter((n) => !isRefinerLoraName(n) && !isRetiredLoraName(n))
    .map((name) => ({
      name,
      strength: 1.0,
      enabled: false,
      trigger: '',
    }))
  saveLoras(defaults)
  return defaults
}

/** Path to the ComfyUI models/loras/ directory. */
export function lorasDir(): string {
  const cfg = getAppConfig()
  return path.join(cfg.comfyCore, 'models', 'loras')
}

/** List all .safetensors files in the LoRAs folder.
 *  (правка 1162) турбо-лора выведена из студии: её файл отфильтрован здесь,
 *  поэтому панель LoRA её не показывает, в generate/extend/refine она не
 *  попадает, а лежит на диске она или удалена — на студию не влияет. */
export function listLoraFiles(): string[] {
  const dir = lorasDir()
  try {
    const local = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.safetensors')) // (правка 82) убран дубль условия
    // (правка 257) Внешние папки (Настройки → Свои папки моделей): лоры
    // из коллекций вне студии — имена как их видит ComfyUI (yaml).
    const external = listExternalModels('loras')
      .filter((n) => n.toLowerCase().endsWith('.safetensors'))
      .filter((n) => !local.includes(n))
    return [...local, ...external].filter((n) => !isRetiredLoraName(n)).sort()
  } catch {
    return []
  }
}

/** Предел шапки safetensors: у LoRA это десятки/сотни КБ, 64 МБ — с запасом. */
const MAX_SAFETENSORS_HEADER = 64 * 1024 * 1024

/**
 * (правка 1046) Проверить .safetensors по шапке, НЕ читая тензоры: заголовок
 * парсится, тензоры объявлены, данных в файле хватает. ComfyUI проверяет ровно
 * это при загрузке LoRA и на ошибке обрывает ВЕСЬ промпт английским трейсбеком
 * («The safetensors file is corrupt or invalid») уже после загрузки моделей.
 * Битый/недокачанный файл ловим здесь — до постановки джоба.
 */
export function checkSafetensorsFile(fullPath: string): { ok: boolean; reason?: string } {
  let fd: number | null = null
  try {
    const size = fs.statSync(fullPath).size
    if (size < 8) return { ok: false, reason: 'файл пуст' }
    fd = fs.openSync(fullPath, 'r')
    const lenBuf = Buffer.alloc(8)
    if (fs.readSync(fd, lenBuf, 0, 8, 0) < 8) return { ok: false, reason: 'обрезан заголовок' }
    const headerLen = Number(lenBuf.readBigUInt64LE(0))
    if (!Number.isFinite(headerLen) || headerLen <= 0 || headerLen > MAX_SAFETENSORS_HEADER || 8 + headerLen > size) {
      return { ok: false, reason: 'повреждён заголовок safetensors' }
    }
    const headBuf = Buffer.alloc(headerLen)
    if (fs.readSync(fd, headBuf, 0, headerLen, 8) < headerLen) {
      return { ok: false, reason: 'повреждён заголовок safetensors' }
    }
    let header: unknown
    try {
      header = JSON.parse(headBuf.toString('utf-8'))
    } catch {
      return { ok: false, reason: 'не safetensors: заголовок не JSON' }
    }
    if (!header || typeof header !== 'object' || Array.isArray(header)) {
      return { ok: false, reason: 'повреждён заголовок safetensors' }
    }
    let tensors = 0
    let dataEnd = 0
    for (const [key, value] of Object.entries(header as Record<string, unknown>)) {
      if (key === '__metadata__') continue
      const offsets = (value as { data_offsets?: unknown } | null)?.data_offsets
      if (
        !Array.isArray(offsets) || offsets.length !== 2 ||
        !Number.isFinite(offsets[0]) || !Number.isFinite(offsets[1]) ||
        offsets[0] < 0 || offsets[1] < offsets[0]
      ) {
        return { ok: false, reason: 'повреждённая шапка тензоров' }
      }
      tensors++
      dataEnd = Math.max(dataEnd, offsets[1])
    }
    if (tensors === 0) return { ok: false, reason: 'в файле нет тензоров' }
    if (8 + headerLen + dataEnd > size) return { ok: false, reason: 'файл обрезан — веса не помещаются' }
    return { ok: true }
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) }
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd) } catch { /* уже закрыт */ }
    }
  }
}

/** Путь к файлу LoRA: локальная папка студии, затем внешние папки (правка 257). */
function resolveLoraFile(name: string): string | null {
  const rel = name.split('/').join(path.sep)
  const localRoot = path.resolve(lorasDir())
  const local = path.resolve(localRoot, rel)
  if (isInsideDir(localRoot, local) && fs.existsSync(local)) return local
  for (const entry of getAppConfig().modelExtraPaths) {
    if (entry.category !== 'loras') continue
    const root = path.resolve(entry.path)
    const full = path.resolve(root, rel)
    if (isInsideDir(root, full) && fs.existsSync(full)) return full
  }
  return null
}

/** win32 — без учёта регистра (как в latent-file.ts). */
function isInsideDir(root: string, full: string): boolean {
  const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p)
  return norm(full).startsWith(norm(root) + path.sep)
}

/** (правка 1046) Проверка LoRA по имени из loras.json: файл есть, шапка цела. */
export function checkLoraFile(name: string): { ok: boolean; reason?: string } {
  const full = resolveLoraFile(name)
  if (!full) return { ok: false, reason: 'файл не найден' }
  return checkSafetensorsFile(full)
}

/** (правка 1046) Убрать повреждённые LoRA из набора для воркфлоу: ComfyUI не
 *  умеет «пропустить» битую лору — падает загрузкой и обрывает весь промпт. */
export function filterBrokenLoras<T extends { name: string }>(entries: T[]): T[] {
  return entries.filter((e) => {
    const check = checkLoraFile(e.name)
    if (!check.ok) console.warn(`[loras] «${e.name}» пропущена: ${check.reason}`)
    return check.ok
  })
}

/**
 * (правка 483) Включённые LoRA для роутов refine / tile-upscale / controlnet.
 * (правка 1162) generate-роут собирает список сам; исключения для турбо-лоры
 * больше нет — её нет в студии. Фильтры: запись включена и файл реально есть
 * на диске (иначе ComfyUI упал бы на загрузке несуществующей лоры — «призрак»,
 * правка 89).
 */
export function enabledCustomLoras(): Array<{ name: string; strength: number; trigger?: string }> {
  const files = new Set(listLoraFiles())
  // (правка 1046) Битая LoRA не доезжает до ComfyUI — генерация не падает.
  return filterBrokenLoras(loadLoras().filter((e) => e.enabled && files.has(e.name)))
    .map((e) => ({ name: e.name, strength: e.strength, trigger: e.trigger }))
}

/** (правка 483) Триггерные слова включённых LoRA одной строкой ('' = нет). */
export function loraTriggerSuffix(
  entries: Array<{ trigger?: string }>,
): string {
  return entries
    .map((e) => e.trigger?.trim())
    .filter((t): t is string => !!t)
    .join(', ')
}