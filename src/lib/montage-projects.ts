/**
 * (правка 1458) Файловые проекты «Монтажа».
 *
 * Каждый проект — отдельный JSON-файл в data/montage/<название>.json. Внутри
 * лежит документ монтажа без служебной обёртки: его можно открыть любым
 * редактором, поправить shots/layers/audios и сохранить. Индекс
 * data/montage/index.json хранит список, активный проект и ревизии.
 *
 * Важно: данные хранятся «как есть» (как прежний data/state/montage.json), а не
 * проходят normalizeMontageDoc при записи. Иначе упрощённые документы из
 * MCP-тестов файлов теряли бы клипы без key/url. UI и MCP по-прежнему
 * нормализуют снимок при чтении через одну модель.
 *
 * Внешняя правка файла обнаруживается по hash содержимого: при первом чтении
 * изменённого файла ревизия увеличивается, индекс обновляется, и UI/MCP получают
 * новый снимок. Атомарная запись и очередь по проектам исключают гонки.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { normalizeMontageDoc } from './montage-model'
import type {
  MontageProjectAction,
  MontageProjectInfo,
  MontageProjectsMetaResponse,
  MontageProjectsResponse,
} from './montage-projects-shared'

const MAX_PROJECT_BYTES = 4 * 1024 * 1024
const INDEX_FILE = 'index.json'
const DEFAULT_PROJECT_NAME = 'Основной проект'

export interface MontageProjectSnapshot {
  rev: number
  updatedAt: number
  data: unknown
}

export type MontageProjectWriteResult =
  | { ok: true; snapshot: MontageProjectSnapshot }
  | { ok: false; reason: 'conflict'; snapshot: MontageProjectSnapshot | null }
  | { ok: false; reason: 'too_large' }

interface ProjectEntry {
  id: string
  name: string
  file: string
  rev: number
  createdAt: number
  updatedAt: number
  hash: string
}

interface ProjectsIndex {
  version: 1
  activeId: string | null
  projects: ProjectEntry[]
}

export class MontageProjectError extends Error {
  status: number

  constructor(message: string, status = 400) {
    super(message)
    this.name = 'MontageProjectError'
    this.status = status
  }
}

function projectsDir(): string {
  return path.join(process.cwd(), 'data', 'montage')
}

function indexPath(): string {
  return path.join(projectsDir(), INDEX_FILE)
}

function projectPath(file: string): string {
  return path.join(projectsDir(), file)
}

function legacyPath(): string {
  return path.join(process.cwd(), 'data', 'state', 'montage.json')
}

function writeAtomic(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 6)}.tmp`
  fs.writeFileSync(tmp, content, 'utf-8')
  try {
    fs.renameSync(tmp, file)
  } catch (e) {
    // Windows: антивирус/индексатор могут на миг держать целевой файл
    try {
      fs.copyFileSync(tmp, file)
      fs.rmSync(tmp, { force: true })
    } catch {
      fs.rmSync(tmp, { force: true })
      throw e
    }
  }
}

function persistIndex(index: ProjectsIndex): void {
  writeAtomic(indexPath(), `${JSON.stringify(index, null, 2)}\n`)
}

function hashData(data: unknown): string {
  const json = JSON.stringify(data)
  if (json === undefined) throw new MontageProjectError('Некорректные данные проекта')
  return createHash('sha256').update(json).digest('hex')
}

function prepareProjectJson(data: unknown): { pretty: string; compact: string; hash: string } | null {
  let compact: string | undefined
  let pretty: string | undefined
  try {
    compact = JSON.stringify(data)
    pretty = JSON.stringify(data, null, 2)
  } catch {
    return null
  }
  if (compact === undefined || pretty === undefined) return null
  return { pretty: `${pretty}\n`, compact: `${compact}\n`, hash: hashData(data) }
}

/** Записать проект красиво; при почти 4 МБ fallback — компактный JSON. */
function writeProjectFile(file: string, data: unknown): string {
  const prepared = prepareProjectJson(data)
  if (!prepared) throw new MontageProjectError('Некорректные данные проекта')
  let text = prepared.pretty
  if (Buffer.byteLength(text, 'utf-8') > MAX_PROJECT_BYTES) text = prepared.compact
  if (Buffer.byteLength(text, 'utf-8') > MAX_PROJECT_BYTES) {
    throw new MontageProjectError('Файл проекта слишком большой (лимит 4 МБ)', 413)
  }
  writeAtomic(projectPath(file), text)
  return prepared.hash
}

function makeProjectId(): string {
  return `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`
}

function sanitizeName(raw: string): string {
  const clean = raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return (clean || 'Проект').slice(0, 80)
}

function fileBase(name: string): string {
  let base = name
    .replace(/[<>:"/\\|?*]/g, ' ')
    .replace(/\.json$/i, '')
    .replace(/[. ]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!base || base.toLowerCase() === 'index') base = 'project'
  return base.slice(0, 80)
}

function uniqueProjectName(entries: ProjectEntry[], desired: string): string {
  const used = new Set(entries.map((e) => e.name.toLowerCase()))
  if (!used.has(desired.toLowerCase())) return desired
  let n = 2
  while (used.has(`${desired} ${n}`.toLowerCase())) n += 1
  return `${desired} ${n}`
}

function uniqueFileName(entries: ProjectEntry[], name: string, ignoreFile?: string): string {
  const base = fileBase(name)
  const ignore = ignoreFile?.toLowerCase()
  let n = 1
  for (;;) {
    const candidate = `${base}${n === 1 ? '' : ` (${n})`}.json`
    const lower = candidate.toLowerCase()
    const used = entries.some((e) => e.file.toLowerCase() === lower && e.file !== ignoreFile)
    const onDisk = fs.existsSync(projectPath(candidate)) && lower !== ignore
    if (lower !== INDEX_FILE && !used && !onDisk) return candidate
    n += 1
  }
}

function validEntry(raw: unknown): raw is ProjectEntry {
  if (!raw || typeof raw !== 'object') return false
  const e = raw as Record<string, unknown>
  return (
    typeof e.id === 'string' && !!e.id &&
    typeof e.name === 'string' && !!e.name &&
    typeof e.file === 'string' && e.file.endsWith('.json') && e.file !== INDEX_FILE &&
    !e.file.includes('/') && !e.file.includes('\\') && e.file !== '.' && e.file !== '..' &&
    typeof e.rev === 'number' && Number.isFinite(e.rev) && e.rev >= 1 &&
    typeof e.createdAt === 'number' && Number.isFinite(e.createdAt) && e.createdAt >= 0 &&
    typeof e.updatedAt === 'number' && Number.isFinite(e.updatedAt) && e.updatedAt >= 0 &&
    typeof e.hash === 'string'
  )
}

function parseIndex(raw: unknown): ProjectsIndex | null {
  if (!raw || typeof raw !== 'object') return null
  const x = raw as Record<string, unknown>
  if (x.version !== 1 || !Array.isArray(x.projects)) return null
  const projects = x.projects.filter(validEntry).map((e) => ({ ...e }))
  if (projects.length !== x.projects.length) return null
  const activeId = typeof x.activeId === 'string' ? x.activeId : null
  return { version: 1, activeId, projects }
}

interface RawProjectFile {
  data: unknown
  hash: string
  mtimeMs: number
}

/** Прочитать проект как сырой JSON. Битый/нечитаемый файл даёт null. */
function readProjectFile(file: string): RawProjectFile | null {
  try {
    const abs = projectPath(file)
    const data = JSON.parse(fs.readFileSync(abs, 'utf-8')) as unknown
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null
    const stat = fs.statSync(abs)
    return { data, hash: hashData(data), mtimeMs: Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : Date.now() }
  } catch {
    return null
  }
}

function readLegacySnapshot(): MontageProjectSnapshot | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(legacyPath(), 'utf-8')) as Record<string, unknown> | null
    if (!parsed || typeof parsed.rev !== 'number' || !Number.isFinite(parsed.rev) || parsed.rev < 1) return null
    if (!parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) return null
    const updatedAt = typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0
    return { rev: Math.floor(parsed.rev), updatedAt, data: parsed.data }
  } catch {
    return null
  }
}

const LAST_GOOD_KEY = '__h3_montage_projects_last_good_v1'
type LastGood = { data: unknown; hash: string }
type LastGoodGlobal = typeof globalThis & { [LAST_GOOD_KEY]?: Record<string, LastGood> }

function lastGoodMap(): Record<string, LastGood> {
  const g = globalThis as LastGoodGlobal
  if (!g[LAST_GOOD_KEY]) g[LAST_GOOD_KEY] = {}
  return g[LAST_GOOD_KEY]!
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

/**
 * Загрузить индекс. При отсутствии/битом индексе восстанавливаем его из файлов
 * проекта; при первом обращении к старой установке мигрируем
 * data/state/montage.json в «Основной проект». Сам legacy-файл не удаляем.
 */
function loadIndex(): ProjectsIndex {
  let raw: unknown = null
  try {
    raw = JSON.parse(fs.readFileSync(indexPath(), 'utf-8'))
  } catch { /* индекса нет или он битый */ }

  const parsed = parseIndex(raw)
  if (parsed) {
    let dirty = false
    const kept = parsed.projects.filter((e) => fs.existsSync(projectPath(e.file)))
    if (kept.length !== parsed.projects.length) {
      parsed.projects = kept
      dirty = true
    }
    if (kept.length === 0) {
      if (parsed.activeId !== null) {
        parsed.activeId = null
        dirty = true
      }
    } else if (!parsed.activeId || !kept.some((e) => e.id === parsed.activeId)) {
      parsed.activeId = kept[0].id
      dirty = true
    }
    if (dirty) persistIndex(parsed)
    return parsed
  }

  // Индекс утерян/бит: восстанавливаем из уже лежащих файлов.
  let files: string[] = []
  try {
    files = fs.readdirSync(projectsDir()).filter((f) => f.endsWith('.json') && f !== INDEX_FILE).sort()
  } catch { /* папки ещё нет */ }
  const recovered: ProjectEntry[] = []
  for (const file of files) {
    const loaded = readProjectFile(file)
    if (!loaded) continue
    recovered.push({
      id: makeProjectId(),
      name: file.replace(/\.json$/i, ''),
      file,
      rev: 1,
      createdAt: loaded.mtimeMs,
      updatedAt: loaded.mtimeMs,
      hash: loaded.hash,
    })
  }
  if (recovered.length) {
    const index: ProjectsIndex = { version: 1, activeId: recovered[0].id, projects: recovered }
    persistIndex(index)
    return index
  }

  // Первое обращение к старой установке: Legacy-снимок становится проектом.
  const legacy = readLegacySnapshot()
  if (legacy) {
    const name = DEFAULT_PROJECT_NAME
    const file = uniqueFileName([], name)
    const hash = writeProjectFile(file, legacy.data)
    const now = Date.now()
    const updatedAt = legacy.updatedAt > 0 ? legacy.updatedAt : now
    const entry: ProjectEntry = {
      id: makeProjectId(),
      name,
      file,
      rev: legacy.rev,
      createdAt: updatedAt,
      updatedAt,
      hash,
    }
    const index: ProjectsIndex = { version: 1, activeId: entry.id, projects: [entry] }
    try {
      persistIndex(index)
    } catch (e) {
      fs.rmSync(projectPath(file), { force: true })
      throw e
    }
    lastGoodMap()[projectPath(file)] = { data: legacy.data, hash }
    return index
  }

  return { version: 1, activeId: null, projects: [] }
}

/**
 * Прочитать проект и обнаружить внешнюю правку. Если файл стал битым, но ранее
 * уже был успешно прочитан, возвращаем последний хороший снимок — внешний
 * редактор мог успеть записать файл не атомарно.
 */
function readEntrySnapshot(index: ProjectsIndex, entry: ProjectEntry): MontageProjectSnapshot | null {
  const abs = projectPath(entry.file)
  const loaded = readProjectFile(entry.file)
  if (!loaded) {
    const cached = lastGoodMap()[abs]
    return cached
      ? { rev: entry.rev, updatedAt: entry.updatedAt, data: cloneJson(cached.data) }
      : null
  }

  let rev = entry.rev
  let updatedAt = entry.updatedAt
  if (loaded.hash !== entry.hash) {
    // Внешний редактор изменил содержимое файла: это новая ревизия документа.
    rev = entry.rev + 1
    updatedAt = Math.max(Date.now(), entry.updatedAt + 1)
    entry.rev = rev
    entry.updatedAt = updatedAt
    entry.hash = loaded.hash
    persistIndex(index)
  }
  lastGoodMap()[abs] = { data: loaded.data, hash: loaded.hash }
  return { rev, updatedAt, data: loaded.data }
}

function projectInfo(entry: ProjectEntry): MontageProjectInfo {
  return {
    id: entry.id,
    name: entry.name,
    rev: entry.rev,
    updatedAt: entry.updatedAt,
    createdAt: entry.createdAt,
    file: `data/montage/${entry.file}`,
  }
}

export function readMontageState(): MontageProjectSnapshot | null {
  const index = loadIndex()
  const entry = index.projects.find((e) => e.id === index.activeId)
  return entry ? readEntrySnapshot(index, entry) : null
}

export function readMontageStateMeta(): { rev: number; updatedAt: number } | null {
  const snap = readMontageState()
  return snap ? { rev: snap.rev, updatedAt: snap.updatedAt } : null
}

export interface MontageProjectStateEntry {
  id: string
  name: string
  snapshot: MontageProjectSnapshot
}

/** Снимки всех проектов — для обновления ссылок галереи вне активного проекта. */
export function readMontageProjectStates(): MontageProjectStateEntry[] {
  const index = loadIndex()
  const result: MontageProjectStateEntry[] = []
  for (const entry of index.projects) {
    const snapshot = readEntrySnapshot(index, entry)
    if (snapshot) result.push({ id: entry.id, name: entry.name, snapshot })
  }
  return result
}

/** Полный список проектов + снимок активного (или только его метаданные). */
export function montageProjectsResponse(
  metaOnly = false,
): MontageProjectsResponse | MontageProjectsMetaResponse {
  const index = loadIndex()
  const entry = index.projects.find((e) => e.id === index.activeId)
  const snap = entry ? readEntrySnapshot(index, entry) : null
  const projects = index.projects.map(projectInfo)
  if (metaOnly) {
    return {
      ok: true,
      projects,
      activeId: index.activeId,
      active: snap ? { rev: snap.rev, updatedAt: snap.updatedAt } : null,
    }
  }
  return {
    ok: true,
    projects,
    activeId: index.activeId,
    active: snap ? { rev: snap.rev, updatedAt: snap.updatedAt, data: snap.data } : null,
  }
}

const QUEUE_KEY = '__h3_montage_projects_queue_v1'
type QueueGlobal = typeof globalThis & { [QUEUE_KEY]?: Promise<unknown> }

function withProjectLock<T>(task: () => T | Promise<T>): Promise<T> {
  const g = globalThis as QueueGlobal
  const prev = g[QUEUE_KEY] ?? Promise.resolve()
  const next = prev.catch(() => undefined).then(task)
  g[QUEUE_KEY] = next.catch(() => undefined)
  return next
}

function conflict(snapshot: MontageProjectSnapshot | null): MontageProjectWriteResult {
  return { ok: false, reason: 'conflict', snapshot }
}

function writeExistingProject(
  index: ProjectsIndex,
  entry: ProjectEntry,
  data: unknown,
  baseRev?: number,
): MontageProjectWriteResult {
  const current = readEntrySnapshot(index, entry)
  const currentRev = current?.rev ?? entry.rev
  if (typeof baseRev === 'number' && Number.isFinite(baseRev) && Math.floor(baseRev) !== currentRev) {
    return conflict(current)
  }

  let hash: string
  try {
    hash = writeProjectFile(entry.file, data)
  } catch (e) {
    if (e instanceof MontageProjectError && e.status === 413) return { ok: false, reason: 'too_large' }
    throw e
  }
  const rev = currentRev + 1
  const updatedAt = Date.now()
  entry.rev = rev
  entry.updatedAt = updatedAt
  entry.hash = hash
  persistIndex(index)
  lastGoodMap()[projectPath(entry.file)] = { data, hash }
  return { ok: true, snapshot: { rev, updatedAt, data } }
}

/** Запись в конкретный проект без переключения активного. */
export function writeMontageProjectState(
  id: string,
  data: unknown,
  baseRev?: number,
): Promise<MontageProjectWriteResult> {
  return withProjectLock(() => {
    const index = loadIndex()
    return writeExistingProject(index, findEntry(index, id), data, baseRev)
  })
}

/** Запись совместимого документа 'montage' в активный файловый проект. */
export function writeMontageState(data: unknown, baseRev?: number): Promise<MontageProjectWriteResult> {
  return withProjectLock(() => {
    const index = loadIndex()
    const entry = index.projects.find((e) => e.id === index.activeId)

    if (!entry) {
      if (typeof baseRev === 'number' && Number.isFinite(baseRev) && Math.floor(baseRev) !== 0) {
        return conflict(null)
      }
      const name = uniqueProjectName(index.projects, DEFAULT_PROJECT_NAME)
      const file = uniqueFileName(index.projects, name)
      let hash: string
      try {
        hash = writeProjectFile(file, data)
      } catch (e) {
        if (e instanceof MontageProjectError && e.status === 413) return { ok: false, reason: 'too_large' }
        throw e
      }
      const now = Date.now()
      const created: ProjectEntry = {
        id: makeProjectId(),
        name,
        file,
        rev: 1,
        createdAt: now,
        updatedAt: now,
        hash,
      }
      index.projects.push(created)
      index.activeId = created.id
      try {
        persistIndex(index)
      } catch (e) {
        fs.rmSync(projectPath(file), { force: true })
        throw e
      }
      lastGoodMap()[projectPath(file)] = { data, hash }
      return { ok: true, snapshot: { rev: created.rev, updatedAt: now, data } }
    }

    return writeExistingProject(index, entry, data, baseRev)
  })
}

function createProject(index: ProjectsIndex, rawName: unknown, rawData: unknown): ProjectEntry {
  const desired = typeof rawName === 'string' && rawName.trim() ? sanitizeName(rawName) : 'Новый проект'
  const name = uniqueProjectName(index.projects, desired)
  const file = uniqueFileName(index.projects, name)
  const data = rawData == null ? normalizeMontageDoc(null) : rawData
  const hash = writeProjectFile(file, data)
  const now = Date.now()
  const entry: ProjectEntry = {
    id: makeProjectId(),
    name,
    file,
    rev: 1,
    createdAt: now,
    updatedAt: now,
    hash,
  }
  index.projects.push(entry)
  index.activeId = entry.id
  try {
    persistIndex(index)
  } catch (e) {
    fs.rmSync(projectPath(file), { force: true })
    throw e
  }
  lastGoodMap()[projectPath(file)] = { data, hash }
  return entry
}

function findEntry(index: ProjectsIndex, rawId: unknown): ProjectEntry {
  if (typeof rawId !== 'string' || !rawId) throw new MontageProjectError('Не указан проект')
  const entry = index.projects.find((e) => e.id === rawId)
  if (!entry) throw new MontageProjectError('Проект не найден')
  return entry
}

/** Управление файлами проектов: создать, выбрать, переименовать, дублировать, удалить. */
export function runMontageProjectAction(body: unknown): Promise<MontageProjectsResponse> {
  return withProjectLock(() => {
    if (!body || typeof body !== 'object') throw new MontageProjectError('Ожидался JSON')
    const action = body as MontageProjectAction
    const index = loadIndex()

    if (action.action === 'create') {
      createProject(index, action.name, action.data)
    } else if (action.action === 'select') {
      const entry = findEntry(index, action.id)
      index.activeId = entry.id
      persistIndex(index)
    } else if (action.action === 'rename') {
      const entry = findEntry(index, action.id)
      if (typeof action.name !== 'string' || !action.name.trim()) {
        throw new MontageProjectError('Название проекта не может быть пустым')
      }
      // Сначала фиксируем возможную внешнюю правку содержимого файла.
      readEntrySnapshot(index, entry)
      const others = index.projects.filter((e) => e.id !== entry.id)
      const name = uniqueProjectName(others, sanitizeName(action.name))
      let file = entry.file
      if (name !== entry.name) {
        file = uniqueFileName(others, name, entry.file)
        if (file !== entry.file) {
          const oldAbs = projectPath(entry.file)
          const newAbs = projectPath(file)
          let renamed = false
          try {
            fs.renameSync(oldAbs, newAbs)
            renamed = true
          } catch {
            // Case-only rename на Windows может не сработать; оставляем старый файл.
            if (file.toLowerCase() !== entry.file.toLowerCase()) {
              throw new MontageProjectError('Не удалось переименовать файл проекта')
            }
          }
          if (!renamed) file = entry.file
        }
      }
      const oldAbs = projectPath(entry.file)
      entry.name = name
      entry.file = file
      entry.updatedAt = Date.now()
      try {
        persistIndex(index)
      } catch (e) {
        if (file !== entry.file || oldAbs !== projectPath(file)) {
          try { fs.renameSync(projectPath(file), oldAbs) } catch { /* best effort */ }
        }
        throw e
      }
      lastGoodMap()[oldAbs] && delete lastGoodMap()[oldAbs]
    } else if (action.action === 'duplicate') {
      const source = findEntry(index, action.id)
      const snap = readEntrySnapshot(index, source)
      if (!snap) throw new MontageProjectError('Файл проекта не читается')
      const name = uniqueProjectName(index.projects, `${source.name} (копия)`)
      const file = uniqueFileName(index.projects, name)
      const hash = writeProjectFile(file, snap.data)
      const now = Date.now()
      const copy: ProjectEntry = {
        id: makeProjectId(),
        name,
        file,
        rev: 1,
        createdAt: now,
        updatedAt: now,
        hash,
      }
      index.projects.push(copy)
      index.activeId = copy.id
      try {
        persistIndex(index)
      } catch (e) {
        fs.rmSync(projectPath(file), { force: true })
        throw e
      }
      lastGoodMap()[projectPath(file)] = { data: snap.data, hash }
    } else if (action.action === 'delete') {
      const entry = findEntry(index, action.id)
      try {
        fs.rmSync(projectPath(entry.file), { force: true })
      } catch {
        throw new MontageProjectError('Не удалось удалить файл проекта')
      }
      delete lastGoodMap()[projectPath(entry.file)]
      index.projects = index.projects.filter((e) => e.id !== entry.id)
      if (index.activeId === entry.id) index.activeId = index.projects[0]?.id ?? null
      persistIndex(index)
    } else {
      throw new MontageProjectError('Неизвестное действие с проектом')
    }

    return montageProjectsResponse(false) as MontageProjectsResponse
  })
}
