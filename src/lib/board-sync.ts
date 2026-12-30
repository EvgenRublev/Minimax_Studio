'use client'

/**
 * Синхронизация «Доски» с серверным документом (data/state/board.json).
 *
 * Стор доски глобальный (zustand + persist h3-board), поэтому синк запускается
 * один раз на приложение и живёт, даже когда вкладка «Доска» не открыта:
 * карточка, отправленная из галереи, сразу доезжает до сервера, а агент MCP
 * видит её без открытия вкладки. Схема та же, что у монтажа:
 *  • старт: серверный снимок применяется к стору (или сервер сеется локальным);
 *  • локальные правки: дебаунс 500 мс, PUT с baseRev, 409 → применить снимок;
 *  • опрос meta раз в 2 с → GET снимка → применение без эха;
 *  • pagehide: keepalive-PUT несохранённого хвоста.
 */
import { useBoardStore } from './board-store'
import { boardDocFromPartial, boardDocJson, normalizeBoardDoc, type BoardDoc } from './board-doc'
import { fetchStateMeta, fetchStateSnapshot, putStateDoc } from './state-sync-client'

const PUSH_DEBOUNCE_MS = 500
const POLL_MS = 2000

let started = false

function docFromStore(): BoardDoc {
  const s = useBoardStore.getState()
  return boardDocFromPartial({
    projectId:s.projectId,projectName:s.projectName,
    storySettings:s.storySettings,
    items: s.items,
    maxZ: s.maxZ,
    viewport: s.viewport,
    showGrid: s.showGrid,
    shapeTone: s.shapeTone,
    lineWidth: s.lineWidth,
    railOpen: s.railOpen,
    railWidth: s.railWidth,
    railSort: s.railSort,
    railFolder: s.railFolder,
    selected: s.selected,
  })
}

function applyDoc(doc: BoardDoc): void {
  const s=useBoardStore.getState()
  const projectId=doc.projectId||'main'
  const previous={projectId:s.projectId,projectName:s.projectName,items:s.items,maxZ:s.maxZ,viewport:s.viewport,modified:Date.now(),storySettings:s.storySettings}
  useBoardStore.setState({
    remoteEpoch:s.remoteEpoch+1,projectId,projectName:doc.projectName||'',storySettings:doc.storySettings,
    projects:projectId===s.projectId?s.projects:[previous,...s.projects.filter(p=>p.projectId!==projectId)],
    items: doc.items,
    maxZ: doc.maxZ,
    viewport: doc.viewport,
    targetViewport: doc.viewport,
    showGrid: doc.showGrid,
    shapeTone: doc.shapeTone,
    lineWidth: doc.lineWidth,
    railOpen: doc.railOpen,
    railWidth: doc.railWidth,
    railSort: doc.railSort,
    railFolder: doc.railFolder,
    selected: doc.selected,
  })
}

export function initBoardSync(): () => void {
  if (started || typeof window === 'undefined') return () => {}
  started = true

  let disposed = false
  let rev: number | null = null
  let serverJson: string | null = null
  let inited = false
  let busy = false
  let applying = false
  let timer: ReturnType<typeof setTimeout> | null = null

  const current = () => {
    const doc = docFromStore()
    return { doc, json: boardDocJson(doc) }
  }

  const schedule = (ms: number) => {
    if (disposed) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      void push()
    }, ms)
  }

  async function push(): Promise<void> {
    if (disposed || busy || !inited) return
    const cur = current()
    if (cur.json === serverJson) return
    busy = true
    try {
      const res = await putStateDoc<unknown>('board', cur.doc, rev ?? 0)
      if (disposed) return
      if (res.ok) {
        rev = res.snapshot.rev
        serverJson = boardDocJson(normalizeBoardDoc(res.snapshot.data))
        const now = current()
        if (now.json !== serverJson) schedule(PUSH_DEBOUNCE_MS)
      } else if (res.conflict) {
        if (res.snapshot) {
          rev = res.snapshot.rev
          const sd = normalizeBoardDoc(res.snapshot.data)
          const sj = boardDocJson(sd)
          serverJson = sj
          if (sj !== current().json) {
            applying = true
            try { applyDoc(sd) } finally { applying = false }
          }
        } else {
          rev = 0
          schedule(1500)
        }
      } else {
        schedule(2000)
      }
    } catch {
      if (!disposed) schedule(2000)
    } finally {
      busy = false
    }
  }

  async function init(): Promise<void> {
    try {
      const snap = await fetchStateSnapshot<unknown>('board')
      if (disposed) return
      if (snap) {
        const sd = normalizeBoardDoc(snap.data)
        rev = snap.rev
        inited = true
        const sj = boardDocJson(sd)
        if (sd.projectId===current().doc.projectId && Object.keys(sd.items).length === 0 && Object.keys(current().doc.items).length > 0) {
          // на сервере пусто, а локально есть карточки — сеем сервер
          serverJson = sj
          await push()
          return
        }
        serverJson = sj
        if (sj !== current().json) {
          applying = true
          try { applyDoc(sd) } finally { applying = false }
        }
        return
      }
      rev = 0
      inited = true
      await push()
    } catch {
      if (disposed) return
      inited = true
      rev = 0
    }
  }

  async function poll(): Promise<void> {
    if (disposed || !inited || busy || timer) return
    try {
      const meta = await fetchStateMeta('board')
      if (disposed || !meta) return
      if (rev !== null && meta.rev === rev) return
      if (busy || timer) return
      const snap = await fetchStateSnapshot<unknown>('board')
      if (disposed || busy || timer || !snap) return
      rev = snap.rev
      const sd = normalizeBoardDoc(snap.data)
      const sj = boardDocJson(sd)
      serverJson = sj
      if (sj !== current().json) {
        applying = true
        try { applyDoc(sd) } finally { applying = false }
      }
    } catch { /* следующий тик */ }
  }

  const flush = () => {
    if (!inited) return
    const cur = current()
    if (cur.json === serverJson) return
    try {
      const body = JSON.stringify({ doc: 'board', data: cur.doc, baseRev: rev ?? 0 })
      if (body.length > 55_000) return
      void fetch('/api/state', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body,
        keepalive: true,
      }).catch(() => {})
    } catch { /* ignore */ }
  }

  // Подписка на стор: сравнение по ссылкам, чтобы не сериализовать документ на
  // каждом кадре плавного зума, когда ничего из сохраняемого не поменялось.
  let prev = useBoardStore.getState()
  const unsub = useBoardStore.subscribe((state) => {
    if (applying || disposed) {
      prev = state
      return
    }
    const changed =
      state.projectId !== prev.projectId || state.projectName !== prev.projectName ||
      state.items !== prev.items ||
      state.maxZ !== prev.maxZ ||
      state.viewport !== prev.viewport ||
      state.showGrid !== prev.showGrid ||
      state.shapeTone !== prev.shapeTone ||
      state.lineWidth !== prev.lineWidth ||
      state.railOpen !== prev.railOpen ||
      state.railWidth !== prev.railWidth ||
      state.railSort !== prev.railSort ||
      state.railFolder !== prev.railFolder ||
      state.selected !== prev.selected
    prev = state
    if (!changed || !inited) return
    // push() сравнит JSON после паузы. Нормализация здесь обходила все
    // карточки, дубли и стрелки на каждом кадре зума и переноса.
    schedule(PUSH_DEBOUNCE_MS)
  })

  void init()
  const iv = setInterval(() => { void poll() }, POLL_MS)
  window.addEventListener('pagehide', flush)

  return () => {
    disposed = true
    started = false
    clearInterval(iv)
    if (timer) clearTimeout(timer)
    unsub()
    window.removeEventListener('pagehide', flush)
  }
}
