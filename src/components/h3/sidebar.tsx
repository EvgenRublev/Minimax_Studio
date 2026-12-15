'use client'

import { useEffect, useRef, useState } from 'react'
import { motion } from 'framer-motion'
import {
  ClapperboardIcon,
  FilmIcon,
  FolderOpenIcon,
  GraduationCapIcon,
  GaugeIcon,
  Grid3x3Icon,
  SettingsIcon,
  TerminalIcon, // (правка 567) кнопка «Консоль»
  ChevronLeftIcon,
  ChevronRightIcon,
  SparklesIcon,
  ScanFaceIcon,
  ScissorsIcon, // (правка 720) вкладка «Монтаж»
  Wand2Icon,
  WaypointsIcon,
  // (правка 1175) иконка вкладки «Ассеты»
  BoxesIcon,
  // (правка 1181) иконка вкладки «Изображения»
  ImageIcon,
  // (правка 1242) иконка группы «Видео» (FilmIcon занят подвкладкой «Продление»)
  VideoIcon,
  // (правка 1221) иконка вкладки «Доска»
  LayersIcon,
  // (правка 1335) иконка подвкладки «Изображения → Редактор»
  PaletteIcon,
  // (правка 1352) иконка вкладки «Кинотека»
  ProjectorIcon,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { MODE_COLOR } from '@/lib/mode-colors'
import { useTranslation } from 'react-i18next' // (правка 955) перевод интерфейса
import { SystemStatsBar } from '@/components/h3/system-stats-bar'
import { ConsoleDialog } from '@/components/h3/console-dialog' // (правка 567)
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip'

// (правка 442) Вкладки «Ассистент» больше нет: ассистент — правая панель
// на вкладках «Генерация» и «Продление».
// (правка 1242) ГРУППИРОВКА: восемь видеоредакторов свёрнуты в один раздел
// «Видео» с ПОДВКЛАДКАМИ сверху (там, где раньше был прогресс генерации —
// он уехал в нижний бар AppBottomBar). Сайдбар теперь короткий:
// Видео · Изображения · Ассеты · Кинотека · Галерея · Монтаж · Доска · Обучение.
export type TabType = 'video' | 'photo' | 'assets' | 'library' | 'gallery' | 'montage' | 'board' | 'learn'
/** Подраздел вкладки «Видео»; ключи — прежние id вкладок, они же id режимов
 *  в MODE_COLOR, чтобы цветовой код правки 1197 не менялся. */
export type VideoSubType = 'generate' | 'extend' | 'refine' | 'upscale' | 'controlnet' | 'tile-upscale' | 'fps' | 'face-refine'
/** (правка 1278) Подраздел вкладки «Изображения»: создание и Refine картинки.
 *  (правка 1335) третья подвкладка — «Редактор» (мини-фотошоп). */
export type PhotoSubType = 'generate' | 'refine' | 'editor'

interface SidebarProps {
  activeTab: TabType
  onTabChange: (tab: TabType) => void
  /** Opens the Settings dialog. Optional — only the sidebar triggers it. */
  onOpenSettings?: () => void
}

// (правка 955) Подписи вкладов строятся при рендере: модульный const зафиксировал бы
// язык на моменте импорта, и переключение языка в настройках не подействовало бы.
const navItems = (t: (key: string) => string) => [
  // (правка 1242) «Видео» — группа всех восьми видеоредакторов; цвет группы —
  // цвет главного режима «Генерация», подвкладки красятся каждый своим.
  { id: 'video' as TabType, label: t('Видео'), icon: VideoIcon, color: MODE_COLOR.generate },
  // (правка 1181) «Изображения» — картинка той же цепочкой, что и «Генерация»
  // (5 кадров, первый сохраняется PNG), поэтому стоит сразу за ней.
  { id: 'photo' as TabType, label: t('Изображения'), icon: ImageIcon, color: MODE_COLOR.photo },
  // (правка 1175) «Ассеты» — библиотека закреплённых референсов (RefMod).
  // Стоит перед «Галереей»: это вход в генерацию, а не результат.
  { id: 'assets' as TabType, label: t('Ассеты'), icon: BoxesIcon, color: MODE_COLOR.assets },
  // (правка 1352) «Кинотека» — локальный справочник кадров фильмов.
  // Рядом с «Ассетами: оба — исходники для генерации, а не результат.
  { id: 'library' as TabType, label: t('Кинотека'), icon: ProjectorIcon, color: MODE_COLOR.library },
  { id: 'gallery' as TabType, label: t('Галерея'), icon: FolderOpenIcon, color: MODE_COLOR.gallery },
  { id: 'montage' as TabType, label: t('Монтаж'), icon: ScissorsIcon, color: MODE_COLOR.montage }, // (правка 720)
  // (правка 1221) «Доска» — рабочее пространство готовых работ; стоит после
  // «Монтажа»: оба про результат, но доска ничего не генерирует.
  { id: 'board' as TabType, label: t('Доска'), icon: LayersIcon, color: MODE_COLOR.board },
  { id: 'learn' as TabType, label: t('Обучение'), icon: GraduationCapIcon, color: MODE_COLOR.learn },
]

/**
 * (правка 1242) Подвкладки раздела «Видео» — порядок по смыслу: создать
 * (Генерация) → дотянуть (Продление, Refine) → улучшить картинку (DLSS,
 * ControlNet, Tile Upscale, FPS) → лица (Face Refine).
 */
export const videoSubItems = (t: (key: string) => string) => [
  { id: 'generate' as VideoSubType, label: t('Генерация'), icon: ClapperboardIcon, color: MODE_COLOR.generate },
  { id: 'extend' as VideoSubType, label: t('Продление'), icon: FilmIcon, color: MODE_COLOR.extend },
  { id: 'refine' as VideoSubType, label: 'Refine', icon: Wand2Icon, color: MODE_COLOR.refine },
  { id: 'upscale' as VideoSubType, label: 'DLSS', icon: SparklesIcon, color: MODE_COLOR.upscale },
  { id: 'controlnet' as VideoSubType, label: 'ControlNet', icon: WaypointsIcon, color: MODE_COLOR.controlnet },
  { id: 'tile-upscale' as VideoSubType, label: 'Tile Upscale', icon: Grid3x3Icon, color: MODE_COLOR['tile-upscale'] },
  { id: 'fps' as VideoSubType, label: 'FPS', icon: GaugeIcon, color: MODE_COLOR.fps },
  { id: 'face-refine' as VideoSubType, label: 'Face Refine', icon: ScanFaceIcon, color: MODE_COLOR['face-refine'] },
]

/**
 * (правка 1242) Полоса подвкладок «Видео» — живёт в верхней панели окна
 * (AppTopBar) вместо уехавшего вниз прогресса. Та же цветовая кодировка,
 * что у сайдбара: активная подвкладка — своим цветом режима.
 * (правка 1244) активная подвкладка помечена пилюлей с тонким контуром цвета
 * режима, а не полоской под текстом: полоска ложилась на надпись и спорила с
 * нижней кромкой шапки.
 */
export function VideoSubTabs({ active, onChange }: { active: VideoSubType; onChange: (sub: VideoSubType) => void }) {
  const { t } = useTranslation()
  return (
    <nav className="flex min-w-0 items-center gap-1 overflow-x-auto px-2" aria-label={t('Раздел «Видео»')}>
      {videoSubItems(t).map((item) => {
        const isActive = active === item.id
        const Icon = item.icon
        return (
          <button
            key={item.id}
            type="button"
            onClick={() => onChange(item.id)}
            aria-current={isActive ? 'page' : undefined}
            className={cn(
              'relative flex shrink-0 items-center gap-2 rounded-[var(--r-ctl)] px-3 py-2 text-sm transition-colors',
              isActive ? 'text-foreground' : 'text-muted-foreground hover:text-foreground hover:bg-[var(--surface-2)]/60',
            )}
            /* (правка 1244) вместо полоски под текстом — тонкий контур цвета
               режима вокруг активной пилюли: он не пересекает надпись и не
               спорит с нижней кромкой шапки, а цветовой код вкладки (1197)
               остаётся читаемым */
            style={isActive ? { boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${item.color} 40%, transparent)` } : undefined}
          >
            {isActive && (
              <motion.span
                layoutId="video-sub-active"
                className="absolute inset-0 -z-[1] rounded-[var(--r-ctl)] bg-[var(--surface-2)]"
                transition={{ duration: 0.2, ease: 'easeInOut' }}
              />
            )}
            <Icon className="w-4 h-4 shrink-0" style={isActive ? { color: item.color } : undefined} />
            <span className="truncate font-medium">{t(item.label)}</span>
          </button>
        )
      })}
    </nav>
  )
}

/**
 * (правка 1278) Подвкладки раздела «Изображения» — как у «Видео»: создать
 * картинку и улучшить уже готовую (Refine фото тем же трактом, что видео).
 * (правка 1335) «Редактор» — мини-фотошоп: слои, кисть, текст, экспорт PNG.
 * Стоит после Refine: результат → доработка → ручной редактор.
 */
export const photoSubItems = (t: (key: string) => string) => [
  { id: 'generate' as PhotoSubType, label: t('Генерация'), icon: ImageIcon, color: MODE_COLOR.photo },
  { id: 'refine' as PhotoSubType, label: 'Refine', icon: Wand2Icon, color: MODE_COLOR.refine },
  { id: 'editor' as PhotoSubType, label: t('Редактор'), icon: PaletteIcon, color: MODE_COLOR.photo },
]

/**
 * (правка 1278) Полоса подвкладок «Изображения» — тот же примитив, что у
 * «Видео» (1242/1244): активная пилюля с контуром цвета режима.
 */
export function PhotoSubTabs({ active, onChange }: { active: PhotoSubType; onChange: (sub: PhotoSubType) => void }) {
  const { t } = useTranslation()
  return (
    <nav className="flex min-w-0 items-center gap-1 overflow-x-auto px-2" aria-label={t('Раздел «Изображения»')}>
      {photoSubItems(t).map((item) => {
        const isActive = active === item.id
        const Icon = item.icon
        return (
          <button
            key={item.id}
            type="button"
            onClick={() => onChange(item.id)}
            aria-current={isActive ? 'page' : undefined}
            className={cn(
              'relative flex shrink-0 items-center gap-2 rounded-[var(--r-ctl)] px-3 py-2 text-sm transition-colors',
              isActive ? 'text-foreground' : 'text-muted-foreground hover:text-foreground hover:bg-[var(--surface-2)]/60',
            )}
            style={isActive ? { boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${item.color} 40%, transparent)` } : undefined}
          >
            {isActive && (
              <motion.span
                layoutId="photo-sub-active"
                className="absolute inset-0 -z-[1] rounded-[var(--r-ctl)] bg-[var(--surface-2)]"
                transition={{ duration: 0.2, ease: 'easeInOut' }}
              />
            )}
            <Icon className="w-4 h-4 shrink-0" style={isActive ? { color: item.color } : undefined} />
            <span className="truncate font-medium">{t(item.label)}</span>
          </button>
        )
      })}
    </nav>
  )
}

/* ────────────────────────────────────────────────────────────────
 * ComfyUI connection indicator — polls /api/comfy/health.
 * Green dot = backend is up, red = unreachable.
 * ──────────────────────────────────────────────────────────────── */

function ComfyHealthDot({ collapsed }: { collapsed: boolean }) {
  const { t } = useTranslation() // (правка 955)
  const [state, setState] = useState<'checking' | 'up' | 'down'>('checking')
  /** (правка 54) счётчик СОБСТВЕННЫХ сбоев — для grace-периода. */
  const failCount = useRef(0)

  useEffect(() => {
    let cancelled = false
    const check = async () => {
      let ok = false
      try {
        // (правка 54) 10 s вместо 4 s: во время генерации event-loop ComfyUI
        // занят долгими GPU-шагами и может отвечать медленно — раньше это
        // давало ложный «ComfyUI недоступен» посреди работающей генерации.
        const res = await fetch('/api/comfy/health', { signal: AbortSignal.timeout(10_000) })
        ok = res.ok
      } catch {
        ok = false
      }
      if (cancelled) return
      if (ok) {
        failCount.current = 0
        setState('up')
      } else {
        failCount.current += 1
        // (правка 54) Одно сбойное чтение (ComfyUI просто занят) не красит
        // индикатор — «недоступен» только при 2+ сбоях подряд.
        if (failCount.current >= 2) setState('down')
      }
    }
    void check()
    const timer = setInterval(check, 30_000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [])

  const dot = (
    <span className="relative flex h-2 w-2 shrink-0">
      {state !== 'checking' && (
        <span
          className={cn(
            'absolute inline-flex h-full w-full rounded-full opacity-60',
            state === 'up' ? 'animate-ping bg-success' : 'bg-destructive',
          )}
        />
      )}
      <span
        className={cn(
          'relative inline-flex h-2 w-2 rounded-full',
          state === 'up' ? 'bg-success' : state === 'down' ? 'bg-destructive' : 'bg-muted-foreground',
        )}
      />
    </span>
  )

  if (collapsed) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <div className="flex items-center justify-center py-1.5">{dot}</div>
        </TooltipTrigger>
        <TooltipContent side="right" className="bg-[var(--surface-3)] border-border text-foreground">
          {state === 'up' ? t('ComfyUI подключен') : state === 'down' ? t('ComfyUI недоступен') : t('Проверка…')}
        </TooltipContent>
      </Tooltip>
    )
  }

  return (
    <div className="flex items-center gap-2 px-3 py-1.5 text-xs text-muted-foreground">
      {dot}
      <span>{state === 'up' ? t('ComfyUI подключен') : state === 'down' ? t('ComfyUI недоступен') : t('Проверка…')}</span>
    </div>
  )
}

/* ────────────────────────────────────────────────────────────────
 * Sidebar
 * ──────────────────────────────────────────────────────────────── */

export function StudioSidebar({ activeTab, onTabChange, onOpenSettings }: SidebarProps) {
  const { t } = useTranslation() // (правка 955)
  const [collapsed, setCollapsed] = useState(false)
  // (правка 567) панель «Консоль» — весь вывод приложения внутри UI
  const [consoleOpen, setConsoleOpen] = useState(false)

  return (
    <TooltipProvider delayDuration={0}>
      <motion.aside
        initial={false}
        animate={{ width: collapsed ? 68 : 240 }}
        transition={{ duration: 0.2, ease: 'easeInOut' }}
        className="flex flex-col h-full border-r border-border bg-[var(--surface-1)] relative z-20"
      >
        {/* (правка 987) Логотип и название переехали в общий верхний бар
            (AppTopBar) — сайдбар начинается сразу с навигации. */}

        {/* Navigation (правка 1197) — цветовая кодировка вкладок сохранена, но
            работает она спокойнее: у активной вкладки цветная иконка и тонкая
            полоса слева, фон подсветки нейтральный. Подпись больше не
            «въезжает» по opacity при каждом рендере — движение оставлено там,
            где оно отвечает на действие человека (полоса переезжает между
            вкладками). */}
        <nav className="flex-1 py-3 px-2 space-y-1">
          {navItems(t).map((item) => {
            const isActive = activeTab === item.id
            const Icon = item.icon

            const button = (
              <button
                key={item.id}
                onClick={() => onTabChange(item.id)}
                className={cn(
                  'w-full flex items-center gap-3 rounded-[var(--r-panel)] transition-colors duration-150 group relative',
                  collapsed ? 'justify-center px-0 py-2.5' : 'px-3 py-2.5',
                  isActive
                    ? 'bg-[var(--surface-3)] text-foreground'
                    : 'text-muted-foreground hover:text-foreground hover:bg-[var(--surface-2)]'
                )}
              >
                {/* Active indicator */}
                {isActive && (
                  <motion.div
                    layoutId="sidebar-active"
                    className="absolute left-0 top-1/2 -translate-y-1/2 w-[3px] h-5 rounded-r-full"
                    style={{ backgroundColor: item.color }}
                    transition={{ duration: 0.2, ease: 'easeInOut' }}
                  />
                )}
                <Icon
                  className={cn(
                    'w-[18px] h-[18px] shrink-0 transition-colors',
                    isActive ? '' : 'group-hover:text-foreground'
                  )}
                  style={isActive ? { color: item.color } : undefined}
                />
                {!collapsed && <span className="text-sm font-medium truncate">{t(item.label)}</span>}
              </button>
            )

            if (collapsed) {
              return (
                <Tooltip key={item.id}>
                  <TooltipTrigger asChild>{button}</TooltipTrigger>
                  <TooltipContent side="right" className="bg-[var(--surface-3)] border-border text-foreground">
                    {t(item.label)}
                  </TooltipContent>
                </Tooltip>
              )
            }

            return button
          })}
        </nav>

        {/* System stats */}
        <SystemStatsBar collapsed={collapsed} />

        {/* Bottom section */}
        <div className="px-2 py-2 border-t border-border space-y-0.5">
          <ComfyHealthDot collapsed={collapsed} />
          {/* (правка 567) «Консоль» — между индикатором ComfyUI и настройками:
              весь вывод реальной консоли внутри UI + копирование/сохранение. */}
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                onClick={() => setConsoleOpen(true)}
                className={cn(
                  'w-full flex items-center gap-3 rounded-lg text-muted-foreground hover:text-foreground hover:bg-[var(--surface-2)] transition-colors',
                  collapsed ? 'justify-center px-0 py-2.5' : 'px-3 py-2.5'
                )}
              >
                <TerminalIcon className="w-[18px] h-[18px] shrink-0" />
                {!collapsed && <span className="text-sm font-medium">{t('Консоль')}</span>}
              </button>
            </TooltipTrigger>
            {collapsed && (
              <TooltipContent side="right" className="bg-[var(--surface-3)] border-border text-foreground">
                {t('Консоль')}
              </TooltipContent>
            )}
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                onClick={onOpenSettings}
                className={cn(
                  'w-full flex items-center gap-3 rounded-lg text-muted-foreground hover:text-foreground hover:bg-[var(--surface-2)] transition-colors',
                  collapsed ? 'justify-center px-0 py-2.5' : 'px-3 py-2.5'
                )}
              >
                <SettingsIcon className="w-[18px] h-[18px] shrink-0" />
                {!collapsed && <span className="text-sm font-medium">{t('Настройки')}</span>}
              </button>
            </TooltipTrigger>
            {collapsed && (
              <TooltipContent side="right" className="bg-[var(--surface-3)] border-border text-foreground">
                {t('Настройки')}
              </TooltipContent>
            )}
          </Tooltip>
        </div>

        {/* Collapse toggle */}
        <button
          onClick={() => setCollapsed(!collapsed)}
          className="absolute -right-3 top-1/2 -translate-y-1/2 w-6 h-6 rounded-full bg-[var(--surface-3)] border border-border flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-[var(--surface-4)] transition-colors z-30"
        >
          {collapsed ? (
            <ChevronRightIcon className="w-3 h-3" />
          ) : (
            <ChevronLeftIcon className="w-3 h-3" />
          )}
        </button>

        {/* (правка 567) Панель «Консоль» */}
        <ConsoleDialog open={consoleOpen} onOpenChange={setConsoleOpen} />
      </motion.aside>
    </TooltipProvider>
  )
}
