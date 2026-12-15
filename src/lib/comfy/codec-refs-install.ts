/**
 * (правка 1319) Автоустановка всего, что нужно для ускорения видео-референсов
 * CodecOPSD — одной кнопкой в Настройках.
 *
 * Принцип новичка (см. AGENTS.md): пользователь НЕ лезет под капот. Ему не
 * нужно ничего копировать, распаковывать, запускать pip или править конфиги.
 * Студия сама:
 *   1) скачивает пакет нод с репозитория автора по запиненному коммиту,
 *   2) ставит в Python бэкенда колесо читателя кодека (сверка sha256),
 *   3) ставит зафиксированную `imageio-ffmpeg`,
 *   4) качает веса штатным загрузчиком моделей,
 *   5) включает настройку и просит разрешить перезапуск ComfyUI (без него ноды
 *      не зарегистрируются).
 *
 * Почему код качается, а не лежит в репозитории студии: лицензия пакета требует
 * отдельного разрешения авторов на использование в продукте. Здесь скачивание
 * делает сама программа по явному согласию пользователя, и согласие, и пин
 * версии видны в коде.
 *
 * Всё идемпотентно: повторный нажим доустанавливает только недостающее.
 */
import { spawn } from 'child_process'
import { createHash } from 'crypto'
import fs from 'fs'
import path from 'path'
import { getAppConfig, setConfigValue } from '../app-config'
import { tmpDir } from '../tmp-dir' // (правка 1375) Temp за обёрткой — см. модуль
import { getAllModelsStatus, modelExists, startDownload } from '../model-downloader'
import {
  CODEC_REFS_IMAGEIO_DIST,
  CODEC_REFS_IMAGEIO_MODULE,
  CODEC_REFS_IMAGEIO_PIN,
  CODEC_REFS_IMAGEIO_VERSION,
  CODEC_REFS_INSTALL_MARKER,
  CODEC_REFS_MODEL_ID,
  CODEC_REFS_PACK_COMMIT,
  CODEC_REFS_PACK_REPO,
  CODEC_REFS_PACK_SUBDIR,
  CODEC_REFS_PACK,
  CODEC_REFS_READER_PACKAGE,
  CODEC_REFS_READER_WHEEL_BYTES,
  CODEC_REFS_READER_WHEEL_SHA256,
  CODEC_REFS_READER_WHEEL_URL,
  codecRefsNeededSteps,
  imageioIsGood,
} from './codec-refs'
import {
  codecRefsImageioReady,
  codecRefsLoraReady,
  codecRefsMissingNodes,
  codecRefsReaderReady,
  resetCodecRefsCache,
} from './codec-refs-state'

/* ─── состояние задачи (его показывает панель Настроек) ─── */

export type CodecRefsInstallStep =
  | 'idle' | 'pack' | 'reader' | 'imageio' | 'weights' | 'restart' | 'done' | 'error'

export interface CodecRefsInstallState {
  running: boolean
  step: CodecRefsInstallStep
  percent: number
  /** Строка для человека: что происходит прямо сейчас. */
  message: string
  /** Машинный код ошибки — UI переводит сам. */
  errorCode?: 'network' | 'checksum' | 'pip' | 'python' | 'weights' | 'fs' | 'busy' | 'locked'
  /** Хвост журнала (для тоста/подсказки, не для отладки под капотом). */
  log: string[]
  startedAt?: number
  finishedAt?: number
  /** Ставится true, когда установлены ноды, но ComfyUI их ещё не видит. */
  needsRestart?: boolean
}

let state: CodecRefsInstallState = { running: false, step: 'idle', percent: 0, message: '', log: [] }

export function codecRefsInstallState(): CodecRefsInstallState {
  return { ...state, log: [...state.log] }
}

function pushLog(line: string): void {
  state.log.push(line)
  if (state.log.length > 40) state.log.splice(0, state.log.length - 40)
  console.log(`[codec-refs-install] ${line}`)
}

class InstallError extends Error {
  code: CodecRefsInstallState['errorCode']
  constructor(message: string, code: CodecRefsInstallState['errorCode']) {
    super(message)
    this.code = code
  }
}

/* ─── мелкие помощники сети и процессов ─── */

async function fetchBuffer(url: string, timeoutMs = 120_000): Promise<Buffer> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' })
  if (!res.ok) throw new InstallError(`${url}: HTTP ${res.status}`, 'network')
  return Buffer.from(await res.arrayBuffer())
}

async function fetchJson(url: string): Promise<Record<string, unknown>> {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000), redirect: 'follow' })
  if (!res.ok) throw new InstallError(`${url}: HTTP ${res.status}`, 'network')
  return (await res.json()) as Record<string, unknown>
}

/** Запуск команды с сбором вывода (pip/python). */
function run(cmd: string, args: string[], timeoutMs: number): Promise<{ code: number; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true })
    let out = ''
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* уже мёртв */ }
      reject(new InstallError(`команда не завершилась за ${Math.round(timeoutMs / 1000)} с: ${path.basename(cmd)}`, 'python'))
    }, timeoutMs)
    child.stdout?.on('data', (b) => { out += String(b) })
    child.stderr?.on('data', (b) => { out += String(b) })
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(new InstallError(`не удалось запустить ${path.basename(cmd)}: ${e.message}`, 'python'))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? -1, out: out.slice(-4000) })
    })
  })
}

/* Состояние окружения спрашивает и панель Настроек (опрос прогресса раз в
   1.5 с), а каждый вопрос — это запуск Python. Держим короткий кэш и сбрасываем
   его сразу после установки пакета. Одна команда отвечает и за импортируемость,
   и за версию: проверять только импорт нельзя — в окружении ComfyUI уже лежит
   imageio-ffmpeg 0.6.0 (найдено на тестовом ПК), он импортируется, но не тот. */
export interface CodecRefsEnvProbe { importable: boolean; version: string | null }

let envCache: { at: number; probe: CodecRefsEnvProbe } | null = null

async function imageioProbe(): Promise<CodecRefsEnvProbe> {
  const code = `import importlib.metadata as m, ${CODEC_REFS_IMAGEIO_MODULE}; `
    + `print(m.version(${JSON.stringify(CODEC_REFS_IMAGEIO_DIST)}))`
  try {
    const r = await run(getAppConfig().pythonExe, ['-c', code], 60_000)
    if (r.code !== 0) return { importable: false, version: null }
    const v = (r.out.trim().split(/\r?\n/).pop() || '').trim()
    return { importable: true, version: v || null }
  } catch {
    return { importable: false, version: null }
  }
}

/** cached: панель Настроек опрашивает прогресс часто, а каждый вопрос — запуск Python. */
async function imageioProbeCached(): Promise<CodecRefsEnvProbe> {
  if (envCache && Date.now() - envCache.at < 60_000) return envCache.probe
  const probe = await imageioProbe()
  envCache = { at: Date.now(), probe }
  return probe
}

function resetEnvCache(): void {
  envCache = null
}

/* ─── шаг 1: пакет нод ─── */

/** Что берём из репозитория: код пакета и его лицензия. Бинарные ассеты
 *  примеров (видео/картинки) не нужны — это гигабайты трафика впустую. */
const PACK_SKIP_EXT = /\.(jpg|jpeg|png|mp4|gif|webp)$/i

function packTargetDir(): string {
  return path.join(getAppConfig().comfyCore, 'custom_nodes', CODEC_REFS_PACK)
}

function markerMatches(dir: string): boolean {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, CODEC_REFS_INSTALL_MARKER), 'utf-8')) as { commit?: string }
    return m.commit === CODEC_REFS_PACK_COMMIT
  } catch {
    return false
  }
}

async function installPack(): Promise<void> {
  const target = packTargetDir()
  if (fs.existsSync(target) && markerMatches(target)) {
    pushLog(`пакет ${CODEC_REFS_PACK} уже на месте (пин ${CODEC_REFS_PACK_COMMIT.slice(0, 8)})`)
    return
  }

  const tree = await fetchJson(
    `https://api.github.com/repos/${CODEC_REFS_PACK_REPO}/git/trees/${CODEC_REFS_PACK_COMMIT}?recursive=1`,
  )
  const entries = (Array.isArray(tree.tree) ? tree.tree : []) as Array<{
    type?: string; path?: string
  }>
  const want = entries
    .filter((e) => e.type === 'blob' && typeof e.path === 'string')
    .filter((e) => (e.path as string).startsWith(`${CODEC_REFS_PACK_SUBDIR}/`) && !PACK_SKIP_EXT.test(e.path as string))
    .filter((e) => !(e.path as string).startsWith(`${CODEC_REFS_PACK_SUBDIR}/assets/`))
  if (want.length < 20) {
    throw new InstallError(`в дереве ${CODEC_REFS_PACK_COMMIT.slice(0, 8)} найдено только ${want.length} файлов пакета`, 'network')
  }

  // Пишем в соседнюю папку и меняем только готовый результат: если сеть
  // оборвётся, установленный пакет останется целым.
  const staging = path.join(path.dirname(target), `.${path.basename(target)}.staging`)
  fs.rmSync(staging, { recursive: true, force: true })
  fs.mkdirSync(staging, { recursive: true })

  const rawBase = `https://raw.githubusercontent.com/${CODEC_REFS_PACK_REPO}/${CODEC_REFS_PACK_COMMIT}`
  let done = 0
  for (const e of want) {
    const rel = (e.path as string).slice(CODEC_REFS_PACK_SUBDIR.length + 1)
    if (!rel) continue
    const buf = await fetchBuffer(`${rawBase}/${e.path}`)
    const dest = path.join(staging, rel)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.writeFileSync(dest, buf)
    done++
    if (done % 8 === 0 || done === want.length) {
      state.percent = 60 + Math.min(15, Math.round((done / want.length) * 15))
      pushLog(`файлов пакета: ${done}/${want.length}`)
    }
  }

  // Лицензия требует, чтобы текст лицензии ехал вместе с копией кода.
  const license = await fetchBuffer(`https://raw.githubusercontent.com/${CODEC_REFS_PACK_REPO}/${CODEC_REFS_PACK_COMMIT}/LICENSE`)
  fs.writeFileSync(path.join(staging, 'LICENSE.txt'), license)

  for (const must of ['__init__.py', 'nodes.py', 'patch.py', 'codecopsd_glue.py']) {
    if (!fs.existsSync(path.join(staging, must))) {
      throw new InstallError(`в пакете не нашёл ${must} — установка прервана, ничего не изменено`, 'fs')
    }
  }
  fs.writeFileSync(
    path.join(staging, CODEC_REFS_INSTALL_MARKER),
    JSON.stringify({ commit: CODEC_REFS_PACK_COMMIT, at: new Date().toISOString(), files: done }, null, 2),
    'utf-8',
  )

  if (fs.existsSync(target)) {
    // Старая версия наша (маркер) или пользовательская — в обоих случаях
    // снимаем её в .old, а не удаляем: файлы могут быть заняты запущенным
    // ComfyUI, и удаление упадёт посреди установки.
    const backup = `${target}.old`
    fs.rmSync(backup, { recursive: true, force: true })
    try { fs.renameSync(target, backup) } catch (e) {
      throw new InstallError(`не удалось отодвинуть старую папку пакета: ${e instanceof Error ? e.message : String(e)}`, 'fs')
    }
    pushLog('старая папка пакета отодвинута в ComfyUI-CodecOPSD.old')
  }
  fs.renameSync(staging, target)
  pushLog(`пакет ${CODEC_REFS_PACK} установлен (${done} файлов, пин ${CODEC_REFS_PACK_COMMIT.slice(0, 8)})`)
}

/* ─── шаг 2: колесо читателя кодека ─── */

async function installReader(): Promise<void> {
  if (codecRefsReaderReady()) {
    pushLog(`пакет ${CODEC_REFS_READER_PACKAGE} уже установлен`)
    return
  }
  const wheel = await fetchBuffer(CODEC_REFS_READER_WHEEL_URL, 180_000)
  if (wheel.length !== CODEC_REFS_READER_WHEEL_BYTES) {
    throw new InstallError(
      `размер колеса читателя ${wheel.length} байт, ожидалось ${CODEC_REFS_READER_WHEEL_BYTES}`,
      'checksum',
    )
  }
  const sha = createHash('sha256').update(wheel).digest('hex')
  if (sha !== CODEC_REFS_READER_WHEEL_SHA256) {
    throw new InstallError(`sha256 колеса читателя не совпал: ${sha}`, 'checksum')
  }
  const tmp = path.join(tmpDir(), path.basename(new URL(CODEC_REFS_READER_WHEEL_URL).pathname))
  fs.writeFileSync(tmp, wheel)
  state.percent = 78
  try {
    const py = getAppConfig().pythonExe
    // --no-deps: у окружения ComfyUI свои пины (comfy-aimdo, torch); тянуть
    // зависимости колеса значило бы пересобрать окружение под ним.
    const r = await run(py, ['-m', 'pip', 'install', '--no-deps', '--disable-pip-version-check', tmp], 300_000)
    if (r.code !== 0) throw new InstallError(`pip install колеса завершился с кодом ${r.code}: ${r.out.slice(-400)}`, 'pip')
  } finally {
    try { fs.unlinkSync(tmp) } catch { /* уже удалено */ }
  }
  if (!codecRefsReaderReady()) throw new InstallError('после установки pip читатель кодека всё равно не найден', 'pip')
  pushLog(`установлен ${CODEC_REFS_READER_PACKAGE} (sha256 сверен)`)
}

/* ─── шаг 3: imageio-ffmpeg ─── */

async function installImageio(): Promise<void> {
  const probe = await imageioProbeCached()
  if (imageioIsGood(probe)) {
    pushLog(`${CODEC_REFS_IMAGEIO_PIN} уже есть в окружении (версия ${probe.version})`)
    return
  }
  if (probe.importable) {
    pushLog(`в окружении ${CODEC_REFS_IMAGEIO_DIST} ${probe.version ?? '?'}, нужен ${CODEC_REFS_IMAGEIO_VERSION} — обновляем`)
  }
  state.percent = 88
  const r = await run(
    getAppConfig().pythonExe,
    ['-m', 'pip', 'install', '--no-deps', '--disable-pip-version-check', CODEC_REFS_IMAGEIO_PIN],
    300_000,
  )
  if (r.code !== 0) {
    // Запущенный ComfyUI может держать файлы старого пакета (его ffmpeg) —
    // тогда замена невозможна до перезапуска, и это надо сказать прямо.
    if (/WinError 5|being used by another process|cannot remove|PermissionError/i.test(r.out)) {
      throw new InstallError(
        `${CODEC_REFS_IMAGEIO_DIST} занят запущенным ComfyUI: ${r.out.slice(-300)}`,
        'locked',
      )
    }
    throw new InstallError(`pip install ${CODEC_REFS_IMAGEIO_PIN}: код ${r.code}: ${r.out.slice(-400)}`, 'pip')
  }
  resetEnvCache()
  const after = await imageioProbeCached()
  if (!imageioIsGood(after)) {
    throw new InstallError(
      `после установки версия ${CODEC_REFS_IMAGEIO_DIST} = ${after.version ?? 'не читается'}, ожидалась ${CODEC_REFS_IMAGEIO_VERSION}`,
      'pip',
    )
  }
  pushLog(`установлен ${CODEC_REFS_IMAGEIO_PIN} (версия ${after.version})`)
}

/* ─── шаг 4: веса (штатный загрузчик студии) ─── */

async function installWeights(): Promise<void> {
  if (modelExists(CODEC_REFS_MODEL_ID)) {
    pushLog('веса уже скачаны')
    return
  }
  const started = await startDownload(CODEC_REFS_MODEL_ID)
  if (!started.ok) throw new InstallError(`загрузка весов не началась: ${started.error}`, 'weights')
  const deadline = Date.now() + 40 * 60_000
  let lastLog = 0
  while (Date.now() < deadline) {
    const entry = getAllModelsStatus().find((m) => m.id === CODEC_REFS_MODEL_ID)
    if (entry && entry.status === 'downloading' && entry.totalBytes) {
      const got = entry.bytesReceived ?? 0
      state.percent = 5 + Math.round((got / entry.totalBytes) * 55)
      if (Date.now() - lastLog > 10_000) {
        lastLog = Date.now()
        pushLog(`веса: ${(got / 2 ** 20).toFixed(0)} из ${(entry.totalBytes / 2 ** 20).toFixed(0)} МиБ`)
      }
    }
    if (modelExists(CODEC_REFS_MODEL_ID)) {
      pushLog('веса скачаны')
      return
    }
    if (entry && entry.status !== 'downloading' && entry.status !== 'ready') {
      throw new InstallError(`загрузка весов остановилась: ${entry.status}`, 'weights')
    }
    await new Promise((r) => setTimeout(r, 1500))
  }
  throw new InstallError('загрузка весов не завершилась за 40 минут', 'weights')
}

/* ─── запуск ─── */

/** Что нужно поставить прямо сейчас (для подсказки в UI до нажатия кнопки). */
export async function codecRefsMissingParts() {
  const missingNodes = await codecRefsMissingNodes()
  return codecRefsNeededSteps({
    nodesReady: missingNodes.length === 0,
    readerReady: codecRefsReaderReady(),
    // та же проверка, что и в решении о подмене: «нужно» в UI и реальная
    // готовность не должны расходиться
    imageioReady: codecRefsImageioReady(),
    loraReady: codecRefsLoraReady(),
  })
}

/**
 * Запуск установки. Ничего не делает, если всё уже на месте (только включает
 * настройку). Возвращает ok:false с причиной, если задача уже идёт.
 */
export function startCodecRefsInstall(): { ok: boolean; error?: string; nothingNeeded?: boolean } {
  if (state.running) return { ok: false, error: 'busy' }
  state = { running: true, step: 'weights', percent: 0, message: '', log: [], startedAt: Date.now() }
  void runInstall()
  return { ok: true }
}

async function runInstall(): Promise<void> {
  try {
    const missing = await codecRefsMissingParts()
    if (missing.length === 0) {
      setConfigValue('comfy', 'codec_refs', '1')
      resetCodecRefsCache()
      state = { ...state, running: false, step: 'done', percent: 100, message: 'already', finishedAt: Date.now() }
      pushLog('всё уже установлено — настройка просто включена')
      return
    }
    pushLog(`нужно поставить: ${missing.join(', ')}`)
    // Порядок задаёт план установки (codecRefsNeededSteps): первым самое
    // долгое — веса, чтобы прогресс был заметен сразу.
    if (missing.includes('weights')) { state.step = 'weights'; await installWeights() }
    if (missing.includes('pack')) { state.step = 'pack'; await installPack() }
    if (missing.includes('reader')) { state.step = 'reader'; await installReader() }
    if (missing.includes('imageio')) { state.step = 'imageio'; await installImageio() }

    // Настройку включаем сами: пользователь нажал «установить», значит функция
    // ему нужна. Но граф изменится только когда ComfyUI увидит новые ноды.
    setConfigValue('comfy', 'codec_refs', '1')
    resetCodecRefsCache()
    const needRestart = (await codecRefsMissingNodes()).length > 0
    state = {
      ...state,
      running: false,
      step: needRestart ? 'restart' : 'done',
      percent: 100,
      needsRestart: needRestart,
      finishedAt: Date.now(),
    }
    pushLog(needRestart ? 'готово: нужен перезапуск ComfyUI, чтобы ноды заработали' : 'готово')
  } catch (err) {
    const e = err instanceof InstallError ? err : null
    state = {
      ...state,
      running: false,
      step: 'error',
      errorCode: e?.code ?? 'fs',
      finishedAt: Date.now(),
    }
    pushLog(`ошибка: ${err instanceof Error ? err.message : String(err)}`)
  }
}
