'use client'
/**
 * (правка 1236) Мост «Перегенерации» с Доски.
 *
 * Монтируется ОДИН раз в page.tsx и живёт всё время работы приложения:
 *  • слушает событие `h3:board-regen` (его шлёт кнопка на карточке доски) —
 *    читает сайдкар файла, превращает его в параметры generate() (маппер в
 *    src/lib/board-regen.ts) и ставит задачу в общую очередь генерации с
 *    НОВЫМ сидом, не трогая форму вкладки «Генерация» и не уводя пользователя
 *    с доски;
 *  • следит за очередью: когда «его» задача дошла до done — подменяет медиа
 *    карточки на новый файл (та же позиция и размер), при error/cancel —
 *    снимает отметку, карточка возвращается к старому кадру.
 *
 * Почему именно глобальный мост, а не хук внутри BoardView: useVideoGen при
 * unmount гасит свои поллеры статусов (useEffect(() => clearAllTimers)), и
 * прогон, запущенный с доски, «осиротел» бы при переключении вкладки. Мост не
 * размонтируется — поллинг и запись сайдкара живут, пока живёт приложение.
 *
 * Привязка карточки к задаче — по clientToken: элемент очереди появляется
 * после проверки памяти, а ход в шлюзе задача может ждать несколько минут;
 * токен переживает и перезагрузку страницы (оба стора персистны).
 */
import { useEffect } from 'react'
import { toast } from '@/lib/toast'
import { useTranslation } from 'react-i18next'
import { commitItems,rememberDraft } from '@/lib/board-workspace'
import { useVideoGen } from '@/hooks/use-video-gen'
import { useGenQueue, type QueueItem } from '@/lib/gen-queue-store'
import { useGenStore } from '@/lib/gen-store'
import { useBoardStore, type BoardItem, type BoardMediaItem } from '@/lib/board-store'
import { mapSidecarToRegenParams, pickRegenOutput, type SidecarMeta } from '@/lib/board-regen'
import { normalizeMetaMods } from '@/lib/refmod-selection-store'
import { FALLBACK_H3_PRESETS, collectResolutionValues } from '../video-shared'
import type { VideoGenerateParams } from '@/lib/comfy/video-config'

/** Номиналы пресетов — та же логика, что PRESET_RESOLUTIONS в restore-from-meta */
const PRESET_RESOLUTIONS = new Set<string>(collectResolutionValues(FALLBACK_H3_PRESETS))

function isMedia(it: BoardItem): it is BoardMediaItem {
  return it.type === 'image' || it.type === 'video'
}

function newToken(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `regen_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`
}

/** Элемент очереди, запущенный перегенерацией с доски (по нашему токену). */
function findQueueItemByToken(token: string): QueueItem | undefined {
  return useGenQueue.getState().items.find((i) => i.clientToken === token)
}

/**
 * Жив ли файл в ComfyUI input/ — тот же HEAD-тракт, что inputFileExists в
 * restore-from-meta.ts (правка 1206): отбрасываем только точный 404, 502 или
 * сетевая ошибка ≠ «файла нет».
 */
async function inputAlive(filename: string): Promise<boolean> {
  try {
    const res = await fetch(`/api/comfy/file?type=input&filename=${encodeURIComponent(filename)}`, {
      method: 'HEAD',
      signal: AbortSignal.timeout(5000),
    })
    return res.status !== 404
  } catch {
    return true
  }
}

export function BoardRegenBridge() {
  const { t: tt } = useTranslation()
  const { generate } = useVideoGen()

  /* ── запуск: событие от кнопки карточки ── */
  useEffect(() => {
    const onStart = async (e: Event) => {
      const detail = (e as CustomEvent<{ itemId?: string; animate?: SidecarMeta }>).detail
      const itemId = detail?.itemId
      if (!itemId) return
      const bs = useBoardStore.getState()
      const item = bs.items[itemId]
      if (!item || !isMedia(item) || (!detail.animate && item.media.source !== 'output') || item.regen) return

      const media = item.media
      const path = `${media.subfolder ? media.subfolder + '/' : ''}${media.filename}`
      let meta: SidecarMeta
      if(detail.animate) meta=detail.animate
      else try {
        const res = await fetch(`/api/comfy/meta?path=${encodeURIComponent(path)}`)
        if (!res.ok) {
          toast.error(tt('Перегенерация невозможна'), {
            description: tt('У файла «{{p1}}» нет метаданных генерации — студия не снимала его.', { p1: media.filename }),
          })
          return
        }
        meta = await res.json()
      } catch {
        toast.error(tt('Перегенерация невозможна'), { description: tt('Сервер не ответил.') })
        return
      }

      const { video } = useGenStore.getState()
      const mapped = mapSidecarToRegenParams(meta, {
        autoContextWindows: video.autoContextWindows === true && video.h3Splitting !== 'off',
        promptOverride:detail.animate?undefined:item.prompt,
        presetResolutions: PRESET_RESOLUTIONS,
        mods: normalizeMetaMods(meta.applied_refmods),
        cardAspect: item.height > 0 ? item.width / item.height : undefined,
      })
      if (!mapped.ok) {
        toast.error(tt('Перегенерация невозможна'), {
          description: mapped.reason === 'extend'
            ? tt('Ролики, собранные Продлением, повторяются через «Продлить ещё» — у них своя цепочка клипов.')
            : mapped.reason === 'no-prompt'
              ? tt('В метаданных файла нет промпта — повторить генерацию нельзя.')
              : tt('Повторить можно только исходную генерацию («Референсы», «Текст», «Кадры», «Изображения»); эта работа — результат другой обработки.'),
        })
        return
      }

      // референсы и кадры из input/ недолговечны (папку чистят мимо студии).
      // «Повторить» в галерее умеет деградировать — человек видит форму и
      // чинит состав сам; здесь один клик, поэтому при пропавшем файле
      // отказываем честно: без части референсов это будет ДРУГАЯ генерация.
      const needed: string[] = []
      for (const r of (mapped.params.references as Array<{ path?: string }> | undefined) ?? []) {
        if (r?.path) needed.push(r.path)
      }
      if (mapped.params.mode === 'flf') {
        for (const k of ['firstFrame', 'lastFrame'] as const) {
          const p = mapped.params[k]
          if (typeof p === 'string' && p) needed.push(p)
        }
      }
      if (needed.length > 0) {
        const alive = await Promise.all(needed.map(inputAlive))
        const gone = needed.filter((_, i) => !alive[i])
        if (gone.length > 0) {
          toast.error(tt('Перегенерация невозможна'), {
            description: tt('Исходные файлы удалены из ComfyUI input/: {{p1}}. Без них это будет уже не тот кадр.', { p1: gone.join(', ') }),
          })
          return
        }
      }

      const latest=useBoardStore.getState(),live=latest.items[itemId]
      if(latest.projectId!==bs.projectId || !live || !isMedia(live) || live.regen || live.media!==item.media || (detail.animate&&!live.order))return
      const token = (detail.animate?'animate:':'') + newToken()
      // отметку ставим ДО generate(): пока задача ждёт ход в шлюзе, карточка
      // уже показывает живой прогон, а не старый кадр
      useBoardStore.getState().patchItem(itemId, { regen: { token, startedAt: Date.now() } })
      const queued = await generate({ ...mapped.params, clientToken: token } as VideoGenerateParams)
      if (!queued) {
        // Проверка памяти отменена до появления элемента очереди.
        const state = useBoardStore.getState()
        const current = state.items[itemId]
        if (current && isMedia(current) && current.regen?.token === token) state.patchItem(itemId, { regen: null })
      }
    }
    window.addEventListener('h3:board-regen', onStart as EventListener)
    return () => window.removeEventListener('h3:board-regen', onStart as EventListener)
  }, [generate, tt])

  /* ── финал: подписка на терминальные переходы нашей задачи в очереди ── */
  useEffect(() => {
    const handleTerminal = (q: QueueItem) => {
      const token = q.clientToken
      if (!token) return
      const bs = useBoardStore.getState()
      const targets = Object.values(bs.items).filter(
        (it): it is BoardMediaItem => isMedia(it) && it.regen?.token === token,
      )
      if (targets.length === 0) return

      if (q.status === 'done' && q.promptId) {
        const promptId = q.promptId
        void fetch(`/api/comfy/status?prompt_id=${encodeURIComponent(promptId)}`)
          .then((r) => (r.ok ? r.json() : null))
          .then((s: { outputs?: unknown } | null) => {
            const animate=token.startsWith('animate:')
            const photo = !animate && targets[0].type === 'image'
            const out = pickRegenOutput(s?.outputs, photo)
            for (const t of targets) {
              const current=useBoardStore.getState().items[t.id]
              if(!current || !isMedia(current) || current.regen?.token!==token)continue
              if (out) {
                const media={filename:out.filename,subfolder:out.subfolder,source:'output' as const,mtime:Date.now()/1000}
                if(animate){
                  commitItems([{...current,regen:null,order:undefined},
                    {type:'video',id:newToken(),z:useBoardStore.getState().maxZ+1,createdAt:Date.now(),media,
                      x:current.x,y:current.y+current.height+64,width:current.width,height:current.height,
                      label:current.label,order:current.order,duration:current.duration,action:current.action,camera:current.camera,prompt:current.prompt}])
                  continue
                }
                useBoardStore.getState().patchItem(t.id, {
                  // карточка остаётся на своём месте и в своём размере:
                  // меняется только ссылка на файл
                  media,takes:[...rememberDraft(current),media],
                  regen: null,
                })
              } else {
                useBoardStore.getState().patchItem(t.id, { regen: null })
              }
            }
            if (out) toast.success(tt('Перегенерация завершена'), { description: out.filename })
            else toast.warning(tt('Перегенерация завершена, но файл результата не найден'), {
              description: tt('Работа появилась в галерее — перетащите её на доску.'),
            })
          })
          .catch(() => {
            const state=useBoardStore.getState()
            if(state.projectId!==bs.projectId)return
            for (const t of targets) {
              const current=state.items[t.id]
              if(current && isMedia(current) && current.regen?.token===token)state.patchItem(t.id, { regen: null })
            }
          })
        return
      }
      if (q.status === 'error') {
        for (const t of targets) useBoardStore.getState().patchItem(t.id, { regen: null })
        toast.error(tt('Перегенерация не удалась'), { description: q.error || undefined })
        return
      }
      // cancelled: пользователь отменил сам — снимаем тихо
      for (const t of targets) useBoardStore.getState().patchItem(t.id, { regen: null })
    }

    const unsub = useGenQueue.subscribe((s, prev) => {
      for (const it of s.items) {
        if (it.status !== 'done' && it.status !== 'error' && it.status !== 'cancelled') continue
        const was = prev.items.find((p) => p.id === it.id)
        if (was && was.status === it.status) continue
        handleTerminal(it)
      }
    })
    return unsub
  }, [tt])

  /* ── зачистка осиротевших отметок (задача исчезла из очереди, пока мы спали) ──
     (правка 1238) WAIT hydration: zustand persist восстанавливает оба стора
     асинхронно. Если прогнать зачистку сразу после mount, очередь ещё пустая,
     любая отметка с перегенерацией считалась бы осиротевшей и снималась — на
     деле же перезагрузка посреди прогона должна ПРОДОЛЖАТЬ показ прогона
     (элемент очереди персистится вместе с clientToken). */
  useEffect(() => {
    const run = () => {
      const bs = useBoardStore.getState()
      for (const it of Object.values(bs.items)) {
        if (!isMedia(it) || !it.regen) continue
        if (!findQueueItemByToken(it.regen.token)) {
          // ни живой, ни терминальной задачи в очереди больше нет — карточка
          // возвращается к своему кадру
          bs.patchItem(it.id, { regen: null })
        }
      }
    }
    const ready = () => useBoardStore.persist.hasHydrated() && useGenQueue.persist.hasHydrated()
    if (ready()) {
      run()
      return
    }
    const offs: Array<() => void> = []
    for (const st of [useBoardStore, useGenQueue] as const) {
      offs.push(st.persist.onFinishHydration(() => {
        if (ready()) { offs.forEach((f) => f()); run() }
      }))
    }
    return () => offs.forEach((f) => f())
  }, [])

  return null
}
