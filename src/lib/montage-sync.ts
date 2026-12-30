'use client'

/**
 * Синхронизация «Монтажа» с файловыми проектами (правка 1458).
 *
 * Канон — data/montage/<проект>.json + data/montage/index.json. UI, MCP и
 * внешний редактор видят один документ; /api/state?doc=montage остаётся
 * совместимым входом для активного проекта.
 *
 * Схема:
 *  • старт: GET /api/montage/projects; пустой серверный проект засевается
 *    текущим localStorage, как раньше;
 *  • локальные правки: PUT сразу после каждого рендера, записи сериализуются;
 *    пока идёт PUT, самый свежий хвост отправляется без дебаунса;
 *  • опрос meta раз в 800 мс: внешняя правка файла дала новую rev → GET полного
 *    снимка → применение без эха обратно;
 *  • действия с проектами сначала flush() сохраняют текущий документ.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  hasMontageContent,
  montageJson,
  normalizeMontageDoc,
  type MontageDoc,
} from './montage-model'
import { putStateDoc } from './state-sync-client'
import { fetchMontageProjects, postMontageProjectAction } from './montage-projects-client'
import type {
  MontageProjectAction,
  MontageProjectInfo,
  MontageProjectsResponse,
} from './montage-projects-shared'

const POLL_MS = 800
const RETRY_MS = 1500

export type MontageSaveStatus = 'saved' | 'saving' | 'error'

export interface MontageProjectActions {
  selectProject: (id: string) => Promise<void>
  createProject: (name?: string, data?: unknown) => Promise<void>
  renameProject: (id: string, name: string) => Promise<void>
  duplicateProject: (id: string) => Promise<void>
  deleteProject: (id: string) => Promise<void>
}

export interface MontageProjectsSync extends MontageProjectActions {
  projects: MontageProjectInfo[]
  activeId: string | null
  saveStatus: MontageSaveStatus
}

interface SyncCtl {
  activeId: string | null
  rev: number | null
  serverJson: string | null
  inited: boolean
  initializing: boolean
  busy: boolean
  inFlight: Promise<boolean> | null
  retryTimer: ReturnType<typeof setTimeout> | null
  disposed: boolean
}

function projectsSignature(projects: MontageProjectInfo[]): string {
  return projects.map((p) => `${p.id}\u0000${p.name}\u0000${p.file}`).join('\n')
}

export function useMontageServerSync(
  payload: unknown,
  applyRemote: (doc: MontageDoc) => void,
): MontageProjectsSync {
  const applyRef = useRef(applyRemote)
  applyRef.current = applyRemote

  const normalized = normalizeMontageDoc(payload)
  const json = montageJson(normalized)
  const curRef = useRef({ doc: normalized, json })
  curRef.current = { doc: normalized, json }

  const ctlRef = useRef<SyncCtl | null>(null)
  const pushRef = useRef<(() => Promise<boolean>) | null>(null)
  const actionsRef = useRef<MontageProjectActions | null>(null)
  const lastProjectsSig = useRef('')
  const [projects, setProjects] = useState<MontageProjectInfo[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [saveStatus, setSaveStatus] = useState<MontageSaveStatus>('saved')

  useEffect(() => {
    const ctl: SyncCtl = {
      activeId: null,
      rev: null,
      serverJson: null,
      inited: false,
      initializing: false,
      busy: false,
      inFlight: null,
      retryTimer: null,
      disposed: false,
    }
    ctlRef.current = ctl

    const setSave = (status: MontageSaveStatus) => {
      if (!ctl.disposed) setSaveStatus(status)
    }
    const setActive = (id: string | null) => {
      if (!ctl.disposed) setActiveId((prev) => (prev === id ? prev : id))
    }
    const updateProjects = (list: MontageProjectInfo[]) => {
      const sig = projectsSignature(list)
      if (sig === lastProjectsSig.current || ctl.disposed) return
      lastProjectsSig.current = sig
      setProjects(list)
    }

    /** Применить полный ответ проекта/действия без эха обратно в PUT. */
    function applyFull(res: MontageProjectsResponse, apply: boolean): void {
      updateProjects(res.projects)
      setActive(res.activeId)
      if (res.active) {
        const doc = normalizeMontageDoc(res.active.data)
        const serverJson = montageJson(doc)
        ctl.activeId = res.activeId
        ctl.rev = res.active.rev
        ctl.serverJson = serverJson
        ctl.inited = true
        if (apply && serverJson !== curRef.current.json) applyRef.current(doc)
      } else {
        ctl.activeId = null
        ctl.rev = null
        ctl.serverJson = null
        ctl.inited = true
      }
      setSave('saved')
    }

    function scheduleRetry(): void {
      if (ctl.disposed || ctl.retryTimer) return
      ctl.retryTimer = setTimeout(() => {
        ctl.retryTimer = null
        if (ctl.disposed) return
        if (!ctl.inited) void init()
        else void push()
      }, RETRY_MS)
    }

    /**
     * Немедленная запись текущего документа. Возвращает false на конфликт/сеть;
     * эффект [json] вызывает push без await, а flush() использует результат.
     */
    async function push(): Promise<boolean> {
      if (ctl.disposed || !ctl.inited || ctl.busy) return false
      const cur = curRef.current

      // Нет активного проекта — первый локальный снимок создаёт файл проекта.
      if (!ctl.activeId) {
        ctl.busy = true
        setSave('saving')
        let failed = false
        const inner = (async (): Promise<boolean> => {
          try {
            const res = await postMontageProjectAction({
              action: 'create',
              name: 'Основной проект',
              data: cur.doc,
            })
            if (ctl.disposed) return false
            applyFull(res, false)
            return true
          } catch {
            failed = true
            setSave('error')
            return false
          }
        })()
        ctl.inFlight = inner
        try {
          return await inner
        } finally {
          ctl.busy = false
          ctl.inFlight = null
          if (!ctl.disposed) {
            if (failed) scheduleRetry()
            else if (curRef.current.json !== ctl.serverJson) void push()
          }
        }
      }

      if (cur.json === ctl.serverJson) {
        setSave('saved')
        return true
      }

      ctl.busy = true
      setSave('saving')
      let failed = false
      let appliedRemote = false
      const inner = (async (): Promise<boolean> => {
        try {
          const res = await putStateDoc('montage', cur.doc, ctl.rev ?? 0)
          if (ctl.disposed) return false
          if (res.ok) {
            ctl.rev = res.snapshot.rev
            const serverJson = montageJson(normalizeMontageDoc(res.snapshot.data))
            ctl.serverJson = serverJson
            setSave(curRef.current.json === serverJson ? 'saved' : 'saving')
            return true
          }
          if (res.conflict) {
            if (res.snapshot) {
              // Внешняя правка победила: применяем снимок и не шлём локальное эхо.
              const doc = normalizeMontageDoc(res.snapshot.data)
              const serverJson = montageJson(doc)
              ctl.rev = res.snapshot.rev
              ctl.serverJson = serverJson
              appliedRemote = true
              if (serverJson !== curRef.current.json) applyRef.current(doc)
              setSave('saved')
            } else {
              failed = true
              ctl.inited = false
              setSave('error')
            }
            return false
          }
          failed = true
          setSave('error')
          return false
        } catch {
          failed = true
          setSave('error')
          return false
        }
      })()
      ctl.inFlight = inner
      try {
        return await inner
      } finally {
        ctl.busy = false
        ctl.inFlight = null
        if (!ctl.disposed) {
          if (failed) scheduleRetry()
          else if (!appliedRemote && curRef.current.json !== ctl.serverJson) void push()
        }
      }
    }
    pushRef.current = push

    async function init(): Promise<void> {
      if (ctl.disposed || ctl.initializing || ctl.busy) return
      ctl.initializing = true
      try {
        const res = await fetchMontageProjects(false)
        if (ctl.disposed) return
        updateProjects(res.projects)
        setActive(res.activeId)

        if (res.activeId && res.active) {
          const doc = normalizeMontageDoc(res.active.data)
          const serverJson = montageJson(doc)
          ctl.activeId = res.activeId
          ctl.rev = res.active.rev
          ctl.serverJson = serverJson
          ctl.inited = true
          if (!hasMontageContent(doc) && hasMontageContent(curRef.current.doc)) {
            // Серверный проект пуст, а localStorage содержит таймлайн — засеваем файл.
            setSave('saving')
            const ok = await push()
            if (!ok && !ctl.disposed) setSave('error')
          } else {
            setSave('saved')
            if (serverJson !== curRef.current.json) applyRef.current(doc)
          }
          return
        }

        if (!res.activeId) {
          // Первое открытие на чистой установке: создаём файл из localStorage/по умолчанию.
          const initial = hasMontageContent(curRef.current.doc) ? curRef.current.doc : normalizeMontageDoc(null)
          setSave('saving')
          const created = await postMontageProjectAction({
            action: 'create',
            name: 'Основной проект',
            data: initial,
          })
          if (ctl.disposed) return
          applyFull(created, false)
          if (curRef.current.json !== ctl.serverJson) await push()
          return
        }

        // activeId есть, но файл бит и последнего хорошего снимка в памяти нет.
        ctl.activeId = res.activeId
        ctl.rev = null
        ctl.serverJson = null
        ctl.inited = false
        setSave('error')
      } catch {
        if (!ctl.disposed) setSave('error')
      } finally {
        ctl.initializing = false
      }
    }

    async function poll(): Promise<void> {
      if (ctl.disposed) return
      if (!ctl.inited) {
        if (!ctl.initializing && !ctl.busy) void init()
        return
      }
      // Пока есть несохранённые локальные правки или идёт PUT, опрос не трогает UI.
      if (ctl.busy || curRef.current.json !== ctl.serverJson) return
      try {
        const meta = await fetchMontageProjects(true)
        if (ctl.disposed) return
        updateProjects(meta.projects)
        const activeRev = meta.active?.rev ?? null
        if (meta.activeId === ctl.activeId && activeRev === ctl.rev) return

        const full = await fetchMontageProjects(false)
        if (ctl.disposed) return
        updateProjects(full.projects)
        setActive(full.activeId)
        if (full.activeId && full.active) {
          const doc = normalizeMontageDoc(full.active.data)
          const serverJson = montageJson(doc)
          ctl.activeId = full.activeId
          ctl.rev = full.active.rev
          ctl.serverJson = serverJson
          ctl.inited = true
          if (serverJson !== curRef.current.json) applyRef.current(doc)
          setSave('saved')
        } else {
          ctl.activeId = null
          ctl.rev = null
          ctl.serverJson = null
          ctl.inited = true
          setSave('saved')
        }
      } catch {
        if (!ctl.disposed && !ctl.inited) setSave('error')
      }
    }

    /** Сохранить текущий проект перед сменой/дублированием/удалением. */
    async function flush(): Promise<void> {
      if (!ctl.inited) throw new Error('Сервер монтажа ещё не готов')
      for (let attempt = 0; attempt < 6; attempt += 1) {
        if (ctl.busy && ctl.inFlight) await ctl.inFlight
        if (ctl.disposed) throw new Error('Вкладка монтажа закрыта')
        if (curRef.current.json === ctl.serverJson) return
        const ok = await push()
        if (!ok) throw new Error('Не удалось сохранить изменения проекта')
      }
      throw new Error('Не удалось сохранить изменения проекта')
    }

    async function runAction(action: MontageProjectAction): Promise<void> {
      if (!ctl.inited) throw new Error('Сервер монтажа ещё не готов')
      if (action.action === 'create') {
        // После удаления последнего проекта старый экран ещё виден; «Создать»
        // не должен сначала автоматически засевать его в новый файл.
        if (ctl.activeId) await flush()
      } else {
        if (!ctl.activeId) throw new Error('Активный проект не выбран')
        await flush()
      }
      let res: MontageProjectsResponse
      try {
        res = await postMontageProjectAction(action)
      } catch (e) {
        setSave('error')
        throw e
      }
      if (!ctl.disposed) applyFull(res, true)
    }

    actionsRef.current = {
      selectProject: (id) => runAction({ action: 'select', id }),
      createProject: (name, data) => runAction({ action: 'create', name, data }),
      renameProject: (id, name) => runAction({ action: 'rename', id, name }),
      duplicateProject: (id) => runAction({ action: 'duplicate', id }),
      deleteProject: (id) => runAction({ action: 'delete', id }),
    }

    const flushPage = () => {
      if (!ctl.inited || ctl.busy) return
      const cur = curRef.current
      if (cur.json === ctl.serverJson) return
      try {
        const body = JSON.stringify({ doc: 'montage', data: cur.doc, baseRev: ctl.rev ?? 0 })
        if (body.length > 55_000) return
        void fetch('/api/state', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body,
          keepalive: true,
        }).catch(() => {})
      } catch { /* ignore */ }
    }

    void init()
    const iv = setInterval(() => { void poll() }, POLL_MS)
    window.addEventListener('pagehide', flushPage)
    return () => {
      ctl.disposed = true
      clearInterval(iv)
      if (ctl.retryTimer) clearTimeout(ctl.retryTimer)
      window.removeEventListener('pagehide', flushPage)
      ctlRef.current = null
      pushRef.current = null
      actionsRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // right after each action/render: no 500 ms debounce
  useEffect(() => {
    const ctl = ctlRef.current
    const push = pushRef.current
    if (!ctl || !ctl.inited || !push) return
    if (json === ctl.serverJson) return
    void push()
  }, [json])

  const missing = () => Promise.reject(new Error('Сервер монтажа недоступен'))
  const selectProject = useCallback((id: string) => actionsRef.current?.selectProject(id) ?? missing(), [])
  const createProject = useCallback(
    (name?: string, data?: unknown) => actionsRef.current?.createProject(name, data) ?? missing(),
    [],
  )
  const renameProject = useCallback(
    (id: string, name: string) => actionsRef.current?.renameProject(id, name) ?? missing(),
    [],
  )
  const duplicateProject = useCallback(
    (id: string) => actionsRef.current?.duplicateProject(id) ?? missing(),
    [],
  )
  const deleteProject = useCallback(
    (id: string) => actionsRef.current?.deleteProject(id) ?? missing(),
    [],
  )

  return { projects, activeId, saveStatus, selectProject, createProject, renameProject, duplicateProject, deleteProject }
}
