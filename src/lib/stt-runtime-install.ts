/**
 * (правка 1378) Установка/починка STT-рантайма (transcribe.cpp) из студии.
 *
 * ЗАЧЕМ: установщик скачивает рантайм на шаге 8 (install.ps1), но если шаг не
 * прошёл или файлы удалили, панель «Голосовой ввод» раньше могла только
 * посоветовать скопировать папку stt/ с другой машины. Теперь у неё есть
 * кнопка: студия сама качает официальный Windows-архив transcribe.cpp по
 * запиненной версии, сверяет sha256, распаковывает и кладёт DLL в stt/
 * (кроме ggml-vulkan.dll — студия просит CPU-бэкенд). Пользовательские
 * модели в stt/models не трогаются.
 *
 * Модуль намеренно не импортирует app-config и прочие модули с алиасами:
 * цель — гонять его офлайн-тестом (`scripts/stt-runtime-test.mjs`) на
 * синтетическом архиве через локальный HTTP-сервер. sttDir передаёт роут.
 *
 * ПИНЫ ДОЛЖНЫ СОВПАДАТЬ с install/install.ps1 (шаг 8): версия, имя архива,
 * sha256 и базовый URL. Это проверяет офлайн-тест; при обновлении версии
 * transcribe.cpp меняйте оба места одновременно.
 */
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  type Dirent,
} from 'node:fs'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const execFileAsync = promisify(execFile)

export const STT_RUNTIME_VERSION = '0.1.3'
export const STT_RUNTIME_ASSET = 'transcribe-native-0.1.3-windows-x86_64-cpu-vulkan.tar.gz'
export const STT_RUNTIME_URL =
  `https://github.com/handy-computer/transcribe.cpp/releases/download/v${STT_RUNTIME_VERSION}/${STT_RUNTIME_ASSET}`
export const STT_RUNTIME_SHA256 = '9f536cb0fb839bd305e6d92fb214fd417c7718a416a6c7646a9911fbd56fdad5'

export type SttRuntimeInstallStep = 'idle' | 'download' | 'verify' | 'extract' | 'install' | 'done' | 'error'

export type SttRuntimeInstallErrorCode = 'network' | 'http' | 'size' | 'checksum' | 'extract' | 'fs'

export interface SttRuntimeInstallState {
  running: boolean
  step: SttRuntimeInstallStep
  percent: number
  downloaded: number
  total: number
  version: string
  errorCode?: SttRuntimeInstallErrorCode
  /** Техническая причина для лога/подсказки; UI показывает её по errorCode. */
  error?: string
  startedAt?: number
  finishedAt?: number
}

export interface SttRuntimeInstallOptions {
  url?: string
  sha256?: string
  version?: string
  asset?: string
  tarExe?: string
}

function initialState(): SttRuntimeInstallState {
  return {
    running: false,
    step: 'idle',
    percent: 0,
    downloaded: 0,
    total: 0,
    version: STT_RUNTIME_VERSION,
  }
}

let state: SttRuntimeInstallState = initialState()

/** Снимок состояния для GET-роута (UI опрашивает его раз в 1,5 с). */
export function sttRuntimeInstallState(): SttRuntimeInstallState {
  return { ...state }
}

/** Рантайм на месте? transcribe.dll кладётся последним — это финальный маркер. */
export function sttRuntimeInstalled(sttDir: string): boolean {
  return existsSync(join(sttDir, 'transcribe.dll'))
}

/**
 * Запустить установку в фоне. Повторный вызов во время работы — busy;
 * если рантайм уже есть — alreadyInstalled (ничего не скачиваем).
 */
export function startSttRuntimeInstall(sttDir: string): {
  ok: boolean
  busy?: boolean
  alreadyInstalled?: boolean
} {
  if (state.running) return { ok: false, busy: true }
  if (sttRuntimeInstalled(sttDir)) return { ok: true, alreadyInstalled: true }
  state = {
    running: true,
    step: 'download',
    percent: 0,
    downloaded: 0,
    total: 0,
    version: STT_RUNTIME_VERSION,
    startedAt: Date.now(),
  }
  const current = state
  // perform сам ловит ошибки и переводит состояние в error; .catch — страховка
  // от unhandled rejection, если ошибка случится до внутреннего try.
  void performSttRuntimeInstall(sttDir, current).catch((err) => {
    current.running = false
    current.step = 'error'
    current.errorCode = 'fs'
    current.error = err instanceof Error ? err.message : String(err)
    current.finishedAt = Date.now()
  })
  return { ok: true }
}

class InstallError extends Error {
  code: SttRuntimeInstallErrorCode
  constructor(message: string, code: SttRuntimeInstallErrorCode) {
    super(message)
    this.code = code
  }
}

function isFsError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code
  return typeof code === 'string' &&
    /^(EACCES|EPERM|ENOSPC|ENOENT|EROFS|EMFILE|EBUSY|EEXIST|ENOTDIR|EISDIR)$/.test(code)
}

/** tar.exe из System32 (Windows 10 1803+), иначе — из PATH. */
function resolveTarExe(override?: string): string {
  if (override) return override
  if (process.platform === 'win32') {
    const root = process.env.SystemRoot || 'C:\\Windows'
    const exe = join(root, 'System32', 'tar.exe')
    if (existsSync(exe)) return exe
  }
  return 'tar'
}

/** Каталог внутри распакованного архива, где лежит transcribe.dll. */
function findRuntimeSource(root: string): string | null {
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }]
  while (queue.length > 0) {
    const cur = queue.shift()!
    if (existsSync(join(cur.dir, 'transcribe.dll'))) return cur.dir
    if (cur.depth >= 3) continue
    let entries: Dirent[] = []
    try {
      entries = readdirSync(cur.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      if (e.isDirectory()) queue.push({ dir: join(cur.dir, e.name), depth: cur.depth + 1 })
    }
  }
  return null
}

/** Слить каталог в существующий (как Copy-Item -Recurse -Force в установщике). */
function copyDirMerge(src: string, dest: string): void {
  mkdirSync(dest, { recursive: true })
  for (const e of readdirSync(src, { withFileTypes: true })) {
    const from = join(src, e.name)
    const to = join(dest, e.name)
    if (e.isDirectory()) copyDirMerge(from, to)
    else if (e.isFile()) copyFileSync(from, to)
  }
}

/**
 * Выполнить установку в переданное состояние. Возвращает true при успехе.
 * Возвращает false и пишет errorCode/error в state при любой ошибке; временный
 * каталог `.runtime-install` удаляется в finally. Экспортируется для теста:
 * startSttRuntimeInstall вызывает именно эту функцию с реальными пинами.
 */
export async function performSttRuntimeInstall(
  sttDir: string,
  state: SttRuntimeInstallState,
  options: SttRuntimeInstallOptions = {},
): Promise<boolean> {
  const url = options.url || STT_RUNTIME_URL
  const expectedSha = (options.sha256 || STT_RUNTIME_SHA256).toLowerCase()
  const version = options.version || STT_RUNTIME_VERSION
  const asset = options.asset || STT_RUNTIME_ASSET
  const tmpRoot = join(sttDir, '.runtime-install')
  const archivePath = join(tmpRoot, asset)
  const extractDir = join(tmpRoot, 'extract')

  try {
    state.running = true
    state.step = 'download'
    state.percent = 0
    state.downloaded = 0
    state.total = 0
    state.version = version
    delete state.errorCode
    delete state.error
    delete state.finishedAt
    if (!state.startedAt) state.startedAt = Date.now()

    rmSync(tmpRoot, { recursive: true, force: true })
    mkdirSync(sttDir, { recursive: true })
    mkdirSync(tmpRoot, { recursive: true })

    let res: Response
    try {
      res = await fetch(url, {
        redirect: 'follow',
        headers: {
          'User-Agent': 'MiniMaxH3Studio/1.0',
          // Без gzip/br: нам нужны ровно байты архива, чтобы сошлись sha256 и
          // Content-Length (иначе сервер может отдать сжатый поток).
          'Accept-Encoding': 'identity',
        },
      })
    } catch (err) {
      throw new InstallError(
        `нет доступа к сайту автора: ${err instanceof Error ? err.message : String(err)}`,
        'network',
      )
    }
    if (!res.ok) {
      try { void res.body?.cancel() } catch { /* тело уже закрыто */ }
      throw new InstallError(`сайт автора ответил HTTP ${res.status}`, 'http')
    }
    if (!res.body) throw new InstallError('ответ сайта без тела', 'network')

    const contentLength = parseInt(res.headers.get('content-length') || '', 10)
    const total = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : 0
    state.total = total
    state.percent = total > 0 ? 1 : 0

    const hash = createHash('sha256')
    let received = 0
    try {
      const meter = new Transform({
        transform(chunk, _encoding, callback) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          hash.update(buf)
          received += buf.length
          state.downloaded = received
          if (total > 0) state.percent = Math.min(85, Math.floor((received / total) * 85))
          callback(null, buf)
        },
      })
      await pipeline(
        Readable.fromWeb(res.body as unknown as Parameters<typeof Readable.fromWeb>[0]),
        meter,
        createWriteStream(archivePath, { flags: 'w' }),
      )
    } catch (err) {
      throw new InstallError(
        `скачивание не удалось: ${err instanceof Error ? err.message : String(err)}`,
        isFsError(err) ? 'fs' : 'network',
      )
    }

    state.step = 'verify'
    state.percent = 86
    if (total > 0 && received < total) {
      throw new InstallError(`скачано ${received} из ${total} байт — файл неполный`, 'size')
    }
    const actualSha = hash.digest('hex')
    if (actualSha !== expectedSha) {
      throw new InstallError(`sha256 не совпал: ${actualSha}`, 'checksum')
    }

    state.step = 'extract'
    state.percent = 90
    mkdirSync(extractDir, { recursive: true })
    try {
      await execFileAsync(resolveTarExe(options.tarExe), ['-xzf', archivePath, '-C', extractDir], {
        windowsHide: true,
        timeout: 10 * 60_000,
        maxBuffer: 4 * 1024 * 1024,
      })
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      throw new InstallError(`не удалось распаковать архив: ${detail}`, 'extract')
    }
    const source = findRuntimeSource(extractDir)
    if (!source) throw new InstallError('в архиве нет transcribe.dll', 'extract')

    state.step = 'install'
    state.percent = 96
    try {
      mkdirSync(join(sttDir, 'models'), { recursive: true })
      const files = readdirSync(source, { withFileTypes: true }).filter((e) => e.isFile())
      const dlls = files.filter((e) => /\.dll$/i.test(e.name))
      const transcribe = dlls.find((e) => e.name.toLowerCase() === 'transcribe.dll')
      if (!transcribe) throw new InstallError('в архиве нет transcribe.dll', 'extract')
      // Сначала всё, кроме главного DLL: его появление — финальный маркер
      // «рантайм установлен». ggml-vulkan.dll не нужен (студия просит CPU).
      for (const e of dlls) {
        const lower = e.name.toLowerCase()
        if (lower === 'transcribe.dll' || lower === 'ggml-vulkan.dll') continue
        copyFileSync(join(source, e.name), join(sttDir, e.name))
      }
      const contract = join(source, 'contract.json')
      if (existsSync(contract)) copyFileSync(contract, join(sttDir, 'contract.json'))
      const licenses = join(source, 'licenses')
      if (existsSync(licenses) && statSync(licenses).isDirectory()) {
        copyDirMerge(licenses, join(sttDir, 'licenses'))
      }
      copyFileSync(join(source, transcribe.name), join(sttDir, transcribe.name))
      if (!existsSync(join(sttDir, 'transcribe.dll'))) {
        throw new InstallError('transcribe.dll не появился после установки', 'fs')
      }
    } catch (err) {
      if (err instanceof InstallError) throw err
      throw new InstallError(
        `не удалось записать файлы в stt: ${err instanceof Error ? err.message : String(err)}`,
        'fs',
      )
    }

    state.running = false
    state.step = 'done'
    state.percent = 100
    state.finishedAt = Date.now()
    return true
  } catch (err) {
    state.running = false
    state.step = 'error'
    state.errorCode = err instanceof InstallError ? err.code : 'fs'
    state.error = err instanceof Error ? err.message : String(err)
    state.finishedAt = Date.now()
    console.warn('[stt-runtime-install] failed:', state.error)
    return false
  } finally {
    // Архив и распаковка — в stt/.runtime-install; при ошибке не оставляем мусор.
    try { rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* уберёт следующая попытка */ }
  }
}
