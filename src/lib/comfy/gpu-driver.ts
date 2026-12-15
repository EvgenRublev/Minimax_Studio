/**
 * (правка 1376) Версия видеодрайвера и её пригодность для движка ComfyUI.
 *
 * ЗАЧЕМ: фидбек юзера 7.4.9 — студия висела на заставке «Идёт загрузка
 * ComfyUI…» минутами: видеодрайвер был старый, а torch (2.11.0+cu130 →
 * CUDA 13.x) на нём не стартует. Таблица совместимости NVIDIA: CUDA 13.x →
 * драйвер ≥ 580 (ветка R580). Проба ничего не ставит — только объясняет:
 * заставка, установщик и самодиагностика говорят с юзером числами.
 *
 * Результат кэшируется на 10 минут (как gpu-vram): драйвер за время работы
 * студии не меняется; отрицательный результат кэшируется на 60 с, чтобы
 * машины без nvidia-smi не ждали оба таймаута на каждом опросе.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync } from 'node:fs'

const execFileAsync = promisify(execFile)

/** CUDA 13.x (наш torch) требует драйвер ≥ 580 — таблица совместимости NVIDIA. */
export const CUDA13_MIN_DRIVER_MAJOR = 580

export interface GpuDriverInfo {
  /** nvidia-smi ответил (есть карта NVIDIA и драйвер) */
  present: boolean
  /** версия драйвера строкой («528.33») */
  driver: string | null
  /** мажорная версия драйвера (528) */
  driverMajor: number | null
  /** имя видеокарты */
  gpuName: string | null
  /** минимальная мажорная версия для CUDA 13 */
  minMajor: number
  /** драйвер старее требуемого */
  stale: boolean
  /** причина, если nvidia-smi не ответил */
  error: string | null
}

const TTL_MS = 10 * 60_000
const NULL_TTL_MS = 60_000
let cache: { info: GpuDriverInfo; at: number } | null = null
let nullUntil = 0

/**
 * Кандидаты nvidia-smi: сначала PATH (голое имя — execFile сам его ищет),
 * затем известные locations (правка 791: у лаунчера бывает усечённый PATH,
 * а 32-битный процесс видит SysWOW64, где nvidia-smi нет вовсе).
 */
function smiCandidates(): string[] {
  const list: string[] = ['nvidia-smi']
  if (process.platform === 'win32') {
    const root = process.env.SystemRoot || 'C:\\Windows'
    const pf = process.env['ProgramFiles'] || 'C:\\Program Files'
    const pf86 = process.env['ProgramFiles(x86)']
    list.push(
      `${root}\\System32\\nvidia-smi.exe`,
      `${root}\\Sysnative\\nvidia-smi.exe`,
      `${pf}\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe`,
    )
    if (pf86) list.push(`${pf86}\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe`)
  }
  return list
}

async function probe(): Promise<GpuDriverInfo> {
  for (const exe of smiCandidates()) {
    if (exe !== 'nvidia-smi' && !existsSync(exe)) continue
    try {
      const { stdout } = await execFileAsync(
        exe,
        ['--query-gpu=name,driver_version', '--format=csv,noheader'],
        { timeout: 6000 },
      )
      const line = (stdout.trim().split(/\r?\n/)[0] ?? '').trim()
      const m = line.match(/^(.*?),\s*([0-9]+)\.([0-9]+)/)
      if (m) {
        const major = Number.parseInt(m[2], 10)
        return {
          present: true,
          driver: `${m[2]}.${m[3]}`,
          driverMajor: major,
          gpuName: m[1].trim(),
          minMajor: CUDA13_MIN_DRIVER_MAJOR,
          stale: major < CUDA13_MIN_DRIVER_MAJOR,
          error: null,
        }
      }
      return {
        present: true,
        driver: null,
        driverMajor: null,
        gpuName: line || null,
        minMajor: CUDA13_MIN_DRIVER_MAJOR,
        stale: false,
        error: 'nvidia-smi ответил, но строка не читается',
      }
    } catch {
      /* этот кандидат не отвечает — пробуем следующий */
    }
  }
  return {
    present: false,
    driver: null,
    driverMajor: null,
    gpuName: null,
    minMajor: CUDA13_MIN_DRIVER_MAJOR,
    stale: false,
    error: 'nvidia-smi не найден или не ответил',
  }
}

/**
 * Версия видеодрайвера (кэшируется). present=false — nvidia-smi не ответил:
 * карты NVIDIA нет, либо утилита недоступна (тогда сообщение всё равно
 * честное: «NVIDIA не найдена»).
 */
export async function getGpuDriverInfo(): Promise<GpuDriverInfo> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.info
  if (Date.now() < nullUntil) {
    return {
      present: false,
      driver: null,
      driverMajor: null,
      gpuName: null,
      minMajor: CUDA13_MIN_DRIVER_MAJOR,
      stale: false,
      error: 'nvidia-smi не найден или не ответил',
    }
  }
  const info = await probe()
  if (info.present) cache = { info, at: Date.now() }
  else nullUntil = Date.now() + NULL_TTL_MS
  return info
}