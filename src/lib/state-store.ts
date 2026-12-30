/**
 * Ревизионное серверное хранилище документов интерфейса (монтаж, доска).
 *
 * Зачем: состояние «Доски» и «Монтажа» исторически жило только в localStorage
 * браузера/Electron. MCP-агенту из другого процесса туда не достать, а два
 * окна (Electron 127.0.0.1 и браузер localhost) имеют разные localStorage.
 * Поэтому документы дублируются на сервер с номером ревизии: UI и MCP-инструменты
 * пишут через один API и видят изменения друг друга. «Доска» лежит в
 * data/state/board.json, а «Монтаж» с правки 1458 — в файлах data/montage/*.json
 * (montage-projects.ts). Запись атомарная (tmp + rename), изменения одного
 * документа сериализуются очередью, чтобы две одновременные записи не разошлись
 * в номере ревизии.
 */
import fs from 'node:fs'
import path from 'node:path'
import { readMontageState, readMontageStateMeta, writeMontageState } from './montage-projects'

export const STATE_DOCS = ['montage', 'board'] as const
export type StateDoc = (typeof STATE_DOCS)[number]

export interface StateSnapshot {
  rev: number
  updatedAt: number
  data: unknown
}

export interface StateMeta {
  rev: number
  updatedAt: number
}

export type StateWriteResult =
  | { ok: true; snapshot: StateSnapshot }
  | { ok: false; reason: 'conflict'; snapshot: StateSnapshot | null }
  | { ok: false; reason: 'too_large' }

/** Документы интерфейса — не медиатека: снимок доски/монтажа весит десятки-сотни КБ. */
const MAX_STATE_BYTES = 4 * 1024 * 1024

export function isStateDoc(value: unknown): value is StateDoc {
  return typeof value === 'string' && (STATE_DOCS as readonly string[]).includes(value)
}

function stateDir(): string {
  return path.join(process.cwd(), 'data', 'state')
}

function stateFile(doc: StateDoc): string {
  return path.join(stateDir(), `${doc}.json`)
}

function parseSnapshot(raw: string, doc: StateDoc): StateSnapshot | null {
  try {
    const parsed = JSON.parse(raw) as Partial<StateSnapshot> | null
    if (!parsed || typeof parsed !== 'object') return null
    if (typeof parsed.rev !== 'number' || !Number.isFinite(parsed.rev) || parsed.rev < 1) return null
    const updatedAt = typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0
    if (parsed.data === undefined || parsed.data === null) return null
    void doc
    return { rev: Math.floor(parsed.rev), updatedAt, data: parsed.data }
  } catch {
    return null
  }
}

/** Прочитать документ; null — файла нет или он битый. */
export function readState(doc: StateDoc): StateSnapshot | null {
  // «Монтаж» с правки 1458 — файлы проектов data/montage/*.json.
  if (doc === 'montage') return readMontageState()
  try {
    const raw = fs.readFileSync(stateFile(doc), 'utf-8')
    return parseSnapshot(raw, doc)
  } catch {
    return null
  }
}

/** Только номер ревизии и время — дешёвый опрос UI раз в пару секунд. */
export function readStateMeta(doc: StateDoc): StateMeta | null {
  if (doc === 'montage') return readMontageStateMeta()
  const snap = readState(doc)
  return snap ? { rev: snap.rev, updatedAt: snap.updatedAt } : null
}

/* Сериализация записи по документу: цепочка промисов живёт в globalThis,
   чтобы пережить горячую пересборку модулей в dev. */
const QUEUE_KEY = '__h3_state_store_queues_v1'
type QueueGlobal = typeof globalThis & { [QUEUE_KEY]?: Partial<Record<StateDoc, Promise<unknown>>> }

function withDocLock<T>(doc: StateDoc, task: () => Promise<T> | T): Promise<T> {
  const g = globalThis as QueueGlobal
  if (!g[QUEUE_KEY]) g[QUEUE_KEY] = {}
  const queues = g[QUEUE_KEY]!
  const prev = queues[doc] ?? Promise.resolve()
  const next = prev.catch(() => undefined).then(task)
  queues[doc] = next.catch(() => undefined)
  return next
}

function writeAtomic(doc: StateDoc, json: string): void {
  const dir = stateDir()
  fs.mkdirSync(dir, { recursive: true })
  const file = stateFile(doc)
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`
  fs.writeFileSync(tmp, json, 'utf-8')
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

/**
 * Записать документ. Если передан baseRev — оптимистичная проверка ревизии:
 * при расхождении возвращается conflict с текущим снимком (UI покажет
 * «изменено в другом месте» и перечитает). Без baseRev — принудительная запись
 * (MCP-инструменты читают и пишут внутри одного вызова, но тоже передают
 * ревизию, чтобы не затереть параллельную правку пользователя).
 */
export function writeState(doc: StateDoc, data: unknown, baseRev?: number): Promise<StateWriteResult> {
  // Файловые проекты монтажа имеют собственную очередь и обнаружение внешних правок.
  if (doc === 'montage') return writeMontageState(data, baseRev)
  return withDocLock<StateWriteResult>(doc, () => {
    const current = readState(doc)
    if (typeof baseRev === 'number' && Number.isFinite(baseRev)) {
      const curRev = current?.rev ?? 0
      if (Math.floor(baseRev) !== curRev) {
        return { ok: false, reason: 'conflict', snapshot: current }
      }
    }
    const snapshot: StateSnapshot = {
      rev: (current?.rev ?? 0) + 1,
      updatedAt: Date.now(),
      data,
    }
    let json: string
    try {
      json = JSON.stringify(snapshot)
    } catch {
      return { ok: false, reason: 'too_large' }
    }
    if (Buffer.byteLength(json, 'utf-8') > MAX_STATE_BYTES) {
      return { ok: false, reason: 'too_large' }
    }
    try {
      writeAtomic(doc, json)
    } catch {
      return { ok: false, reason: 'too_large' }
    }
    return { ok: true, snapshot }
  })
}
