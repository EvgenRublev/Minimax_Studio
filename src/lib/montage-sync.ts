'use client'

/**
 * Синхронизация «Монтажа» с серверным документом (data/state/montage.json).
 *
 * Зачем: правки MCP-агента и правки пользователя должны видеть друг друга.
 * Сервер — общий канон для всех окон (Electron 127.0.0.1, браузер localhost) и
 * для агента. Локальная копия в localStorage остаётся для мгновенного старта и
 * офлайна.
 *
 * Схема:
 *  • старт: читаем серверный снимок. Есть — применяем к UI; нет — сеем
 *    текущим локальным таймлайном (baseRev 0);
 *  • локальные правки: дебаунс 500 мс, PUT с baseRev. 409 — сервер ушёл
 *    вперёд (агент/другое окно), применяем его снимок;
 *  • опрос meta раз в 2 с: новая ревизия → GET снимка → применяем, если JSON
 *    отличается от текущего (без эха: применённый JSON запоминается);
 *  • pagehide — keepalive-PUT несохранённого хвоста.
 */
import { useEffect, useRef } from 'react'
import {
  hasMontageContent,
  montageJson,
  normalizeMontageDoc,
  type MontageDoc,
} from './montage-model'
import { fetchStateMeta, fetchStateSnapshot, putStateDoc } from './state-sync-client'

const PUSH_DEBOUNCE_MS = 500
const POLL_MS = 2000

interface SyncCtl {
  rev: number | null
  serverJson: string | null
  inited: boolean
  busy: boolean
  timer: ReturnType<typeof setTimeout> | null
  schedule: (ms: number) => void
}

export function useMontageServerSync(payload: unknown, applyRemote: (doc: MontageDoc) => void): void {
  const applyRef = useRef(applyRemote)
  applyRef.current = applyRemote

  const normalized = normalizeMontageDoc(payload)
  const json = montageJson(normalized)
  const curRef = useRef({ doc: normalized, json })
  curRef.current = { doc: normalized, json }

  const ctlRef = useRef<SyncCtl | null>(null)

  useEffect(() => {
    let disposed = false
    const ctl: SyncCtl = {
      rev: null,
      serverJson: null,
      inited: false,
      busy: false,
      timer: null,
      schedule: (ms: number) => {
        if (disposed) return
        if (ctl.timer) clearTimeout(ctl.timer)
        ctl.timer = setTimeout(() => {
          ctl.timer = null
          void push()
        }, ms)
      },
    }
    ctlRef.current = ctl

    async function push(): Promise<void> {
      if (disposed || ctl.busy || !ctl.inited) return
      const cur = curRef.current
      if (cur.json === ctl.serverJson) return
      ctl.busy = true
      try {
        const res = await putStateDoc<unknown>('montage', cur.doc, ctl.rev ?? 0)
        if (disposed) return
        if (res.ok) {
          ctl.rev = res.snapshot.rev
          ctl.serverJson = montageJson(normalizeMontageDoc(res.snapshot.data))
          // Пока шёл PUT, пользователь мог продолжить править — дошлём хвост
          if (curRef.current.json !== ctl.serverJson) ctl.schedule(PUSH_DEBOUNCE_MS)
        } else if (res.conflict) {
          if (res.snapshot) {
            ctl.rev = res.snapshot.rev
            const sd = normalizeMontageDoc(res.snapshot.data)
            const sj = montageJson(sd)
            ctl.serverJson = sj
            if (sj !== curRef.current.json) applyRef.current(sd)
          } else {
            ctl.rev = 0
            ctl.schedule(1500)
          }
        } else {
          // сеть/сервер недоступны — повторим позже
          ctl.schedule(2000)
        }
      } catch {
        if (!disposed) ctl.schedule(2000)
      } finally {
        ctl.busy = false
      }
    }

    async function init(): Promise<void> {
      try {
        const snap = await fetchStateSnapshot<unknown>('montage')
        if (disposed) return
        if (snap) {
          const sd = normalizeMontageDoc(snap.data)
          ctl.rev = snap.rev
          ctl.inited = true
          if (!hasMontageContent(sd) && hasMontageContent(curRef.current.doc)) {
            // на сервере пусто, а в localStorage есть проект — засеваем сервер
            ctl.serverJson = montageJson(sd)
            await push()
            return
          }
          const sj = montageJson(sd)
          ctl.serverJson = sj
          if (sj !== curRef.current.json) applyRef.current(sd)
          else if (hasMontageContent(sd)) {
            // документ совпал, но freshest-хуки (например, выбранный клип) не важны
          }
          return
        }
        // серверного документа ещё нет — создаём из локального состояния
        ctl.rev = 0
        ctl.inited = true
        await push()
      } catch {
        if (disposed) return
        // сервер недоступен: работаем на localStorage; первая же удачная
        // запись/опрос синхронизирует документ (конфликт вернёт снимок)
        ctl.inited = true
        ctl.rev = 0
      }
    }

    async function poll(): Promise<void> {
      if (disposed || !ctl.inited || ctl.busy || ctl.timer) return
      try {
        const meta = await fetchStateMeta('montage')
        if (disposed || !meta) return
        if (ctl.rev !== null && meta.rev === ctl.rev) return
        if (ctl.busy) return
        const snap = await fetchStateSnapshot<unknown>('montage')
        if (disposed || !snap) return
        ctl.rev = snap.rev
        const sd = normalizeMontageDoc(snap.data)
        const sj = montageJson(sd)
        if (sj !== curRef.current.json) {
          ctl.serverJson = sj
          applyRef.current(sd)
        } else {
          ctl.serverJson = sj
        }
      } catch { /* следующий тик */ }
    }

    const flush = () => {
      if (!ctl.inited) return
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
    window.addEventListener('pagehide', flush)
    return () => {
      disposed = true
      clearInterval(iv)
      if (ctl.timer) clearTimeout(ctl.timer)
      window.removeEventListener('pagehide', flush)
      ctlRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const ctl = ctlRef.current
    if (!ctl || !ctl.inited) return
    if (json === ctl.serverJson) return
    ctl.schedule(PUSH_DEBOUNCE_MS)
  }, [json])
}
