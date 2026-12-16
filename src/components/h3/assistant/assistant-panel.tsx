'use client'

/**
 * AssistantPanel — правая боковая панель ассистента (правка 442).
 *
 * Монтируется на вкладках «Генерация» и «Продление» (режим чатов жёстко
 * привязан к вкладке через проп panelMode у AssistantView). Ширина
 * тянется за левую границу (persist), кнопка в шапке чата сворачивает
 * панель в узкий рейл с вертикальной подписью.
 *
 * В свёрнутом состоянии AssistantView НЕ монтируется: его эффекты
 * (poll /api/llm/status) не работают зря, а стрим и черновик ввода живут
 * вне React (assistant-stream.ts / assistant-draft-store) и переживают
 * сворачивание. «Улучшить промпт» разворачивает панель через стор
 * до монтирования — pendingImprove подхватывается эффектом view.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { ChevronLeftIcon } from 'lucide-react'
import { useAssistantPanel, ASSISTANT_PANEL_DEFAULT } from '@/lib/assistant-panel-store'
import { AssistantView } from './assistant-view'
import type { AssistantChatMode } from '@/lib/assistant-chats-store'
import { useTranslation } from 'react-i18next' // (правка 955)

export function AssistantPanel({ mode }: { mode: AssistantChatMode }) {
  const { t } = useTranslation() // (правка 955)

  const width = useAssistantPanel((s) => s.width)
  const collapsed = useAssistantPanel((s) => s.collapsed)
  const setWidth = useAssistantPanel((s) => s.setWidth)
  const setCollapsed = useAssistantPanel((s) => s.setCollapsed)

  // Persist-стор (width/collapsed) отличается между SSR и первым клиентским
  // рендером — до монтирования рисуем нейтральную заглушку дефолтной ширины.
  const [mounted, setMounted] = useState(false)
  useEffect(() => setMounted(true), [])

  /** Resize за левую границу: ширина = innerWidth − clientX (панель у правого края).
   *
   * (правка 1260) Но только при масштабе UI 100 %. Масштаб интерфейса (правка 579)
   * — это CSS-zoom на documentElement, поэтому clientX и innerWidth живут в
   * экранных пикселях, а значение `width` — в layout-пикселях. На типовых 80 %
   * «innerWidth − clientX» даёт 0.8× ширины, и кламп сразу возвращает минимум:
   * живой замер показал, как панель при первом же движении мыши прыгает с 556 px
   * до 300 (минимума). Теперь ширина считается ПРИБАВОЙ к текущей, а перемещение
   * мыши делится на множитель зума (отношение экрана к layout-размеру). */
  const panelRef = useRef<HTMLDivElement>(null)
  const onResizeStart = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault()
      const host = panelRef.current
      if (!host) return
      const cssW = parseFloat(getComputedStyle(host).width) || 0
      const rectW = host.getBoundingClientRect().width
      const factor = cssW > 0 && rectW > 0 ? rectW / cssW : 1
      const startX = e.clientX
      const onMove = (ev: MouseEvent) =>
        setWidth(cssW + (startX - ev.clientX) / factor)
      const onUp = () => {
        window.removeEventListener('mousemove', onMove)
        window.removeEventListener('mouseup', onUp)
        document.body.style.userSelect = ''
        document.body.style.cursor = ''
      }
      document.body.style.userSelect = 'none'
      document.body.style.cursor = 'col-resize'
      window.addEventListener('mousemove', onMove)
      window.addEventListener('mouseup', onUp)
    },
    [setWidth],
  )

  if (!mounted) {
    return (
      <div
        className="shrink-0 my-3 mr-2 ml-2 rounded-xl border border-border bg-[var(--surface-1)]"
        style={{ width: ASSISTANT_PANEL_DEFAULT }}
      />
    )
  }

  if (collapsed) {
    return (
      <div className="w-[46px] shrink-0 border-l border-border bg-[var(--surface-0)] flex flex-col items-center pt-3 gap-3">
        <button
          type="button"
          onClick={() => setCollapsed(false)}
          title={t("Развернуть ассистента")}
          className="grid h-7 w-7 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-[var(--surface-2)] hover:text-[var(--mode,var(--primary))]"
        >
          <ChevronLeftIcon className="w-4 h-4" />
        </button>
        <span
          className="text-[10px] tracking-[0.12em] uppercase select-none"
          style={{
            writingMode: 'vertical-rl',
            color: 'color-mix(in srgb, var(--muted-foreground) 65%, transparent)',
          }}
        >
          {t("Ассистент")}
        </span>
      </div>
    )
  }

  return (
    <div
      ref={panelRef}
      className="relative shrink-0 my-3 mr-2 ml-2 rounded-xl border border-border bg-[var(--surface-1)] flex flex-col min-h-0 overflow-hidden"
      style={{ width }}
    >
      {/* Resize-ручка: полоса у левой границы, подсвечивается при hover/drag */}
      <div
        onMouseDown={onResizeStart}
        title={t("Тяните, чтобы изменить ширину панели")}
        className="absolute -left-1 top-0 bottom-0 w-2 cursor-col-resize z-20 group"
      >
        <div className="absolute left-[3px] top-0 bottom-0 w-[2px] rounded-full bg-transparent group-hover:bg-warning/50 group-active:bg-warning/70 transition-colors" />
      </div>
      <AssistantView panelMode={mode} onCollapse={() => setCollapsed(true)} />
    </div>
  )
}
