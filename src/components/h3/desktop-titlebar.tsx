'use client'

/**
 * DesktopTitleBar — тонкая шапка окна вместо нативного заголовка Windows
 * (правка 562; кнопки — правка 563). Работает ТОЛЬКО внутри Electron-окна:
 *   • electron/main.js ставит titleBarStyle:'hidden' — нативных кнопок нет;
 *   • свои HTML-кнопки управляют окном через preload-IPC (window.h3desktop):
 *     без фоновой плашки, в теме приложения, с hover-подсветкой;
 *   • на заставке (/splash) — ТОЛЬКО маленькая кнопка закрытия; в самом
 *     приложении — все три (свернуть/развернуть/закрыть);
 *   • вся полоса — область перетаскивания окна (-webkit-app-region: drag,
 *     класс .h3-titlebar в globals.css), двойной клик = максимизация;
 *   • в обычном браузере (фолбэк start.bat без Electron) не рендерится.
 *
 * Фон шапки — константа #1c1c20: единый «хром» окна во всех темах;
 * контент ниже живёт своей темой.
 */
import { useEffect, useState } from 'react'
import { usePathname } from 'next/navigation'
import { MinusIcon, SquareIcon, XIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next' // (правка 955)
import '@/lib/i18n' // (правка 1432) шапка рендерится первой: инстанс i18n должен быть готов до useTranslation()

const isElectron = () =>
  typeof navigator !== 'undefined' && /electron/i.test(navigator.userAgent)

/** Кнопка окна: без фона, тонкий глиф, мягкая hover-подсветка. */
function CaptionButton({
  onClick,
  title,
  children,
  danger,
}: {
  onClick: () => void
  title: string
  children: React.ReactNode
  danger?: boolean
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className={
        'h3-no-drag h-full w-11 flex items-center justify-center text-muted-foreground transition-colors ' +
        (danger
          ? 'hover:bg-destructive/80 hover:text-white'
          : 'hover:bg-white/5 hover:text-foreground')
      }
    >
      {children}
    </button>
  )
}

export function DesktopTitleBar() {
  const { t } = useTranslation() // (правка 955)

  // SSR/гидратация: userAgent на сервере не Electron → рендерим после mount.
  const [show, setShow] = useState(false)
  useEffect(() => setShow(isElectron()), [])
  const pathname = usePathname()
  if (!show) return null

  const api = (window as Window & typeof globalThis & {
    h3desktop?: { minimize: () => void; maximizeToggle: () => void; close: () => void }
  }).h3desktop
  if (!api) return null

  // (правка 563) Заставка ждёт бэкенд — только закрытие, маленькое.
  const isSplash = pathname === '/splash'

  return (
    <header
      className="h3-titlebar h-8 shrink-0 flex items-center gap-2 pl-3 bg-background border-b border-border select-none"
      style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
      onDoubleClick={() => api.maximizeToggle()}
    >
      <img src="/logo.svg" alt="" width={14} height={14} className="shrink-0 opacity-70" draggable={false} />
      <span className="text-[10px] font-medium uppercase tracking-[0.16em] text-muted-foreground select-none">
        MiniMax H3 Studio 7
      </span>
      <span className="flex-1" />

      {isSplash ? (
        /* Заставка: только маленький крестик. */
        <button
          type="button"
          onClick={() => api.close()}
          title={t("Закрыть")}
          className="h3-no-drag h-7 w-8 mr-1 flex items-center justify-center rounded-md text-muted-foreground hover:bg-destructive/80 hover:text-white transition-colors"
        >
          <XIcon className="w-3.5 h-3.5" />
        </button>
      ) : (
        /* Приложение: свернуть / развернуть / закрыть. */
        <div className="h-full flex items-stretch">
          <CaptionButton onClick={() => api.minimize()} title={t("Свернуть")}>
            <MinusIcon className="w-3.5 h-3.5" />
          </CaptionButton>
          <CaptionButton onClick={() => api.maximizeToggle()} title={t("Развернуть / восстановить")}>
            <SquareIcon className="w-3 h-3" />
          </CaptionButton>
          <CaptionButton onClick={() => api.close()} title={t("Закрыть")} danger>
            <XIcon className="w-4 h-4" />
          </CaptionButton>
        </div>
      )}
    </header>
  )
}
