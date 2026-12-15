'use client'

/**
 * Stylized replicas of the real UI pieces used by the Learn tab.
 * They are static (no logic), reuse the app's theme classes, and wrap
 * focus areas with <Hl> — a pulsing cyan ring with a numbered marker
 * that matches the numbered callouts in the explanation panel.
 */
import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { MODE_COLOR } from '@/lib/mode-colors' // (правка 1069) те же цвета, что у сайдбара и очереди
import { useTranslation } from 'react-i18next' // (правка 955)

/* ──────────────────── Highlight wrapper ──────────────────── */

export function Hl({ n, children, className }: { n: number; children: ReactNode; className?: string }) {
  return (
    <div className={cn('relative', className)}>
      <div className="pointer-events-none absolute -inset-[3px] rounded-[10px] border-2 border-mode z-20 animate-pulse shadow-[0_0_18px_rgba(34,211,238,0.35)]" />
      <span className="absolute -top-2 -left-2 z-30 w-5 h-5 rounded-full bg-mode text-white text-xs font-bold flex items-center justify-center shadow-lg shadow-none pointer-events-none">
        {n}
      </span>
      {children}
    </div>
  )
}

/* ──────────────────── Small building blocks ──────────────────── */

export function MockLabel({ children }: { children: ReactNode }) {
  return <p className="text-[10px] font-medium text-muted-foreground uppercase tracking-wide">{children}</p>
}

export function MockSelect({ value }: { value: string }) {
  return (
    <div className="h-9 rounded-md bg-[var(--surface-2)] border border-border flex items-center justify-between px-3 text-sm text-foreground/90">
      <span>{value}</span>
      <span className="text-muted-foreground text-[10px]">▼</span>
    </div>
  )
}

export function MockToggle({ on, label }: { on: boolean; label: string }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span
        className={cn(
          'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full',
          on ? 'bg-success' : 'bg-[var(--surface-3)] border border-border',
        )}
      >
        <span className={cn('inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform', on ? 'translate-x-[18px]' : 'translate-x-[3px]')} />
      </span>
    </div>
  )
}

export function MockSlider({ value, max = 100 }: { value: number; max?: number }) {
  return (
    <div className="relative h-1.5 rounded-full bg-[var(--surface-3)] w-full">
      <div className="absolute inset-y-0 left-0 rounded-full bg-[var(--primary)]" style={{ width: `${(value / max) * 100}%` }} />
      <div
        className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3 h-3 rounded-full bg-white border-2 border-mode shadow"
        style={{ left: `${(value / max) * 100}%` }}
      />
    </div>
  )
}

export function MockBar({ pct, className }: { pct: number; className?: string }) {
  return (
    <div className={cn('h-2 bg-[var(--surface-2)] rounded-full overflow-hidden', className)}>
      <div className="h-full bg-[var(--primary)] rounded-full" style={{ width: `${pct}%` }} />
    </div>
  )
}

/* ──────────────────── Sidebar replica ──────────────────── */

/**
 * (правка 1310) Раньше мок рисовал прежний плоский сайдбар из 13 пунктов, а
 * по правке 1242 разделов семь: восемь видеорежимов — подвкладки раздела
 * «Видео» в верхней панели окна, плюс появилась «Доска». Моки тура обязаны
 * показывать то, что человек видит на экране, иначе картинка противоречит
 * тексту шага («Восемь разделов»).
 */
export function MockSidebar({ active = 'generate' }: { active?: 'generate' | 'photo' | 'assets' | 'library' | 'upscale' | 'gallery' | 'montage' | 'board' | 'learn' }) {
  const { t: tt } = useTranslation() // (правка 955)

  const item = (label: string, color: string, isActive: boolean) => (
    <div
      className={cn(
        'relative flex items-center gap-2.5 rounded-lg px-2.5 py-2',
        isActive ? 'bg-[var(--surface-3)]' : '',
      )}
    >
      {isActive && <div className="absolute left-0 top-1/2 -translate-y-1/2 w-[3px] h-4 rounded-r-full" style={{ backgroundColor: color }} />}
      <div className="w-3.5 h-3.5 rounded-md shrink-0" style={{ backgroundColor: color }} />
      <span className={cn('text-xs truncate', isActive ? 'text-foreground font-medium' : 'text-muted-foreground')}>{tt(label)}</span>
    </div>
  )
  /** Цвета восьми подвкладок «Видео» — той же кодировки, что и разделы. */
  const videoSubs = [
    MODE_COLOR.generate, MODE_COLOR.extend, MODE_COLOR.refine, MODE_COLOR.upscale,
    MODE_COLOR.controlnet, MODE_COLOR['tile-upscale'], MODE_COLOR.fps, MODE_COLOR['face-refine'],
  ]
  const videoActive = active === 'generate' || active === 'upscale'
  return (
    <div className="w-[150px] shrink-0 rounded-lg border border-border bg-[var(--surface-1)] flex flex-col overflow-hidden">
      <div className="flex items-center gap-2 px-3 h-10 border-b border-border shrink-0">
        <div className="w-5 h-5 rounded gradient-creative flex items-center justify-center">
          <span className="text-[10px] font-bold text-white">H3</span>
        </div>
        <span className="text-[10px] font-semibold text-foreground truncate">MiniMax H3 Studio 7</span>
      </div>
      <div className="flex-1 px-1.5 py-2 space-y-1">
        {item('Видео', MODE_COLOR.generate, videoActive)}
        {/* подвкладки раздела: в реальной программе они вверху окна, здесь —
            только чтобы было видно, что внутри «Видео» восемь режимов */}
        <div className="flex flex-wrap gap-1 pl-[26px] pb-1">
          {videoSubs.map((c, i) => (
            <span key={i} className="w-2 h-2 rounded-sm" style={{ backgroundColor: c }} />
          ))}
        </div>
        {item('Изображения', MODE_COLOR.photo, active === 'photo')}
        {item('Ассеты', MODE_COLOR.assets, active === 'assets')}
        {item('Кинотека', MODE_COLOR.library, active === 'library')}
        {item('Галерея', MODE_COLOR.gallery, active === 'gallery')}
        {item('Монтаж', MODE_COLOR.montage, active === 'montage')}
        {item('Доска', MODE_COLOR.board, active === 'board')}
        {item('Обучение', MODE_COLOR.learn, active === 'learn')}
      </div>
      <div className="px-2.5 py-2 border-t border-border space-y-1.5">
        <div className="flex items-center gap-1.5">
          <span className="w-1.5 h-1.5 rounded-full bg-success" />
          <span className="text-[10px] text-muted-foreground">{tt("ComfyUI подключен")}</span>
        </div>
        <div className="text-[10px] text-muted-foreground">{tt("⚙ Настройки")}</div>
      </div>
    </div>
  )
}

/* ──────────────────── Generate screen pieces ──────────────────── */

export function MockRefDropzone() {
  const { t: tt } = useTranslation() // (правка 955)

  return (
    <div className="border-2 border-dashed border-border rounded-lg py-4 text-center">
      <p className="text-xs text-muted-foreground">
        {tt("Перетащите,")}{' '} <span className="text-mode underline">{tt("выберите")}</span> {' '}{tt("или вставьте по")}{' '} <span className="font-mono text-mode">Ctrl+V</span>
      </p>
      <p className="text-[10px] text-muted-foreground/60 mt-0.5">{tt("картинки, видео и аудио — до 15 шт. · необязательно")}</p>
    </div>
  )
}

export function MockRefCard() {
  const { t: tt } = useTranslation() // (правка 955)

  return (
    <div className="flex items-center gap-2 rounded-lg border border-border bg-[var(--surface-2)] p-2">
      <div className="w-9 h-9 rounded bg-kind-image/20 border border-kind-image/30 flex items-center justify-center shrink-0">
        <span className="text-[10px] text-kind-image font-bold">IMG</span>
      </div>
      <div className="min-w-0 flex-1">
        <p className="text-[10px] text-foreground truncate font-mono">photo_girl.png</p>
        <p className="text-[10px] text-muted-foreground">{tt("персонаж / объект")}</p>
      </div>
    </div>
  )
}

export function MockPrompt({ withMention }: { withMention?: boolean }) {
  return (
    <div className="rounded-lg border border-border bg-[var(--surface-2)] p-2.5 text-xs text-foreground/90 leading-relaxed min-h-[64px]">
      {withMention ? (
        <>
          A girl with{' '}
          <span className="px-1 py-0.5 rounded bg-kind-image/15 text-kind-image text-[10px]">&lt;Picture 1&gt;</span>{' '}
          walks through the market and says:{' '}
          <span className="px-1 py-0.5 rounded bg-mode/10 text-mode text-[10px] font-mono">&lt;d&gt;Almost there.&lt;/d&gt;</span>
        </>
      ) : (
        'A girl walks through an evening market, neon lights…'
      )}
    </div>
  )
}

export function MockCtaButton({ label }: { label: string }) {
  return (
    <div className="h-10 px-5 rounded-lg bg-[var(--primary)] text-primary-foreground text-xs font-semibold flex items-center justify-center shadow-lg shadow-none whitespace-nowrap">
      {label}
    </div>
  )
}

/* ──────────────────── Queue pill replica ──────────────────── */

export function MockQueuePill({ expanded }: { expanded?: boolean }) {
  const { t: tt } = useTranslation() // (правка 955)

  return (
    <div className="flex flex-col items-end gap-1.5">
      <div className="flex items-center gap-2 pl-3 pr-2 py-2 rounded-xl border bg-[var(--surface-1)]/90 shadow-lg shadow-black/30" style={{ borderColor: '#06b6d440' }}>
        <span className="relative w-2 h-2">
          <span className="absolute inset-0 rounded-full bg-mode animate-ping opacity-60" />
          <span className="relative w-2 h-2 rounded-full bg-mode" />
        </span>
        <div className="flex flex-col items-start">
          <span className="text-[10px] font-medium text-foreground leading-tight">{tt("Видео: Генерация…")}</span>
          <span className="text-[10px] text-muted-foreground font-mono leading-tight">42%</span>
        </div>
        <span className="min-w-[18px] h-4 px-1 rounded-md bg-mode text-white text-[10px] font-bold flex items-center justify-center">2</span>
      </div>
      {expanded && (
        <div className="w-[210px] rounded-xl border bg-[var(--surface-1)]/95 border-border shadow-xl overflow-hidden">
          <p className="px-2.5 py-1.5 border-b border-border text-[10px] font-semibold text-foreground">{tt("Очередь генераций")}</p>
          <div className="p-1.5 space-y-1">
            <div className="flex items-center gap-1.5 p-1.5 rounded-lg bg-[var(--surface-3)]">
              <span className="w-3 h-3 rounded-full border-2 border-mode border-t-transparent animate-spin" />
              <span className="text-[10px] text-foreground truncate flex-1">{tt("Девушка идёт по рынку…")}</span>
              <span className="text-[10px] text-muted-foreground">✕</span>
            </div>
            <div className="flex items-center gap-1.5 p-1.5 rounded-lg bg-[var(--surface-2)]/60">
              <span className="text-[10px] text-muted-foreground">🕐</span>
              <span className="text-[10px] text-foreground truncate flex-1">{tt("Закат над городом…")}</span>
              <span className="text-[10px] text-muted-foreground">✕</span>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

/* ──────────────────── Gallery replicas ──────────────────── */

export function MockGalleryTile({ hovered, index, upscaled }: { hovered?: boolean; index: number; upscaled?: boolean }) {
  const { t: tt } = useTranslation() // (правка 955)

  return (
    <div className="relative aspect-video rounded-lg overflow-hidden border border-border bg-[var(--surface-2)] group">
      <div className="absolute inset-0 bg-[var(--surface-3)]" />
      {upscaled && (
        <span className="absolute top-1 left-1 inline-flex items-center gap-0.5 rounded bg-black/60 px-1 py-0.5 text-[10px] font-semibold text-mode border border-mode/40">✦ DLSS 5</span>
      )}
      {hovered && (
        /* (правка 719) В реальной галерее при наведении появляется НЕ панель
           иконок, а одна кнопка «⋮» в правом верхнем углу — по ней открывается
           выпадающее меню действий. */
        <button
          type="button"
          className="absolute top-1 right-1 z-10 w-5 h-5 rounded bg-black/60 border border-border/60 text-[11px] text-white/80 flex items-center justify-center"
        >
          ⋮
        </button>
      )}
      <div className="absolute bottom-0 left-0 right-0 bg-gradient-to-t from-black/80 to-transparent px-1.5 py-1 flex items-center justify-between">
        <span className="text-[10px] text-white/70 font-mono">{String(index).padStart(3, '0')}</span>
        <span className="text-[10px] text-mode/80">{tt("1 мин 12 сек")}</span>
      </div>
    </div>
  )
}

export function MockLightbox() {
  return (
    <div className="relative rounded-xl overflow-hidden bg-black flex flex-col">
      <div className="flex items-center justify-between px-3 py-2 bg-gradient-to-b from-black/70 to-transparent">
        <span className="text-[10px] text-white/90 font-medium truncate">Minimax_Studio_00012-audio.mp4</span>
        <span className="text-[10px] text-white/40 font-mono">1/5</span>
      </div>
      <div className="h-32 flex items-center justify-center relative">
        <div className="w-40 h-[88px] rounded bg-[var(--surface-3)] border border-mode/20" />
        <span className="absolute w-10 h-10 rounded-full bg-black/40 flex items-center justify-center text-white/80 text-sm">▶</span>
      </div>
      <div className="px-3 pb-2 space-y-1.5 bg-gradient-to-t from-[var(--surface-1)] to-transparent">
        <MockBar pct={58} className="h-1" />
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-white/80 text-[10px]">
            <span>⏸</span>
            <span>🔊</span>
            <span className="font-mono text-white/60">0:03 / 0:05</span>
          </div>
          <div className="flex items-center gap-1 text-white/70 text-[10px]">
            <span>‹</span>
            <span>›</span>
          </div>
        </div>
      </div>
    </div>
  )
}

export function MockMetaDialog() {
  const { t: tt } = useTranslation() // (правка 1066) подписи ячеек приходят параметрами
  const cell = (l: string, v: string) => (
    <div className="space-y-0.5">
      <p className="text-[10px] font-medium text-muted-foreground uppercase">{tt(l)}</p>
      <p className="text-[10px] text-foreground/90">{tt(v)}</p>
    </div>
  )
  return (
    <div className="rounded-xl border border-border bg-[var(--surface-3)] shadow-2xl overflow-hidden w-full max-w-[320px]">
      <div className="flex items-center gap-2 px-3 py-2 border-b border-border">
        <span className="text-mode text-[10px]">ⓘ</span>
        <span className="text-[10px] font-medium text-foreground truncate">…00012-audio.mp4</span>
      </div>
      <div className="p-3 space-y-2">
        <div className="rounded-md bg-[var(--surface-2)] border border-border p-2 text-[10px] text-foreground/90 font-mono max-h-12 overflow-hidden">
          A girl with &lt;Picture 1&gt; walks through the market and says: &lt;d&gt;Almost there.&lt;/d&gt;
        </div>
        <div className="grid grid-cols-2 gap-x-3 gap-y-2">
          {cell('Seed', '1234567')}
          {cell('Разрешение', '960×544')}
          {cell('Шаги (pass1+2)', '2 + 3')}
          {cell('Время генерации', '1 мин 12 сек')}
          {cell('Дата', '12.05.2026')}
        </div>
      </div>
    </div>
  )
}

/* ──────────────────── Stats replicas ──────────────────── */

export function MockStats() {
  const { t: tt } = useTranslation() // (правка 955)

  return (
    <div className="space-y-2 w-full max-w-[220px]">
      <div className="space-y-1">
        <div className="flex justify-between text-[10px] text-muted-foreground">
          <span>VRAM</span>
          <span className="font-mono text-mode">{tt("8.1 / 12 ГБ")}</span>
        </div>
        <MockBar pct={68} />
      </div>
      <div className="flex justify-between text-[10px] text-muted-foreground">
        <span>GPU</span><span className="font-mono">96% · 65°C</span>
      </div>
      <div className="flex justify-between text-[10px] text-muted-foreground">
        <span>RAM</span><span className="font-mono">{tt("14.2 / 32 ГБ")}</span>
      </div>
    </div>
  )
}

/* ──────────────────── First-run: warning banner + model downloads (правка 56) ──────────────────── */

export function MockWarningBanner() {
  const { t: tt } = useTranslation() // (правка 955)

  return (
    <div className="w-full max-w-[360px] flex items-center gap-2.5 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2">
      <span className="w-4 h-4 rounded-md bg-warning/25 text-warning text-[10px] font-bold flex items-center justify-center shrink-0">!</span>
      <p className="text-[10px] text-warning/90 leading-snug flex-1">
        {tt("Не скачаны модели (Gemma 4 12B Q4_K_M, …). Генерация будет работать некорректно.")}
      </p>
      <span className="px-2.5 py-1 rounded-md border border-warning/40 bg-warning/15 text-warning text-[10px] font-medium whitespace-nowrap shrink-0">{tt("Скачать в настройках")}</span>
    </div>
  )
}

export function MockModelRow({ name, size, state }: { name: string; size: string; state: 'ready' | 'download' | 'missing' | 'error' }) {
  const { t: tt } = useTranslation() // (правка 1066) размеры и пометки («— альтернатива») переводим
  return (
    <div className="flex items-center gap-2 rounded-md border border-border bg-[var(--surface-2)]/70 px-2 py-1.5">
      <span className={cn('w-3.5 h-3.5 rounded-full border flex items-center justify-center text-[10px] shrink-0', state === 'ready' ? 'border-success/60 text-success' : state === 'error' ? 'border-destructive/60 text-destructive' : 'border-border text-muted-foreground')}>
        {state === 'ready' ? '✓' : state === 'error' ? '!' : '○'}
      </span>
      <span className="text-[10px] text-foreground/90 truncate flex-1">{tt(name)}</span>
      <span className="text-[10px] text-muted-foreground font-mono shrink-0">{tt(size)}</span>
      {state === 'download' ? (
        <span className="flex items-center gap-1 shrink-0">
          <span className="w-10 h-1 rounded-full bg-[var(--surface-3)] overflow-hidden">
            <span className="block h-full w-3/5 bg-[var(--primary)]" />
          </span>
          <span className="text-[10px] font-mono text-mode">42%</span>
          <span className="text-[10px] text-muted-foreground">✕</span>
        </span>
      ) : (
        <span className="text-[10px] text-mode shrink-0">⬇</span>
      )}
    </div>
  )
}

export function MockModelsList() {
  const { t: tt } = useTranslation() // (правка 955)

  return (
    <div className="w-[300px] rounded-lg border border-border bg-[var(--surface-1)] p-2.5 space-y-2.5">
      <p className="text-[10px] font-semibold text-foreground">{tt("Minimax H3 (генерация)")}</p>
      <div className="space-y-1">
        <MockModelRow name="Diffusion Model (FastH3 VSA DataFree INT8)" size="22.9 ГБ" state="ready" />
        <MockModelRow name="Text Encoder (Qwen3VL NVFP4)" size="15.7 ГБ" state="download" />
        <MockModelRow name="Video VAE · Audio VAE · Refiner LoRA …" size="4 ГБ" state="missing" />
      </div>
      <p className="text-[10px] font-semibold text-foreground pt-0.5">{tt("LLM ассистент")}</p>
      <div className="space-y-1">
        <MockModelRow name="Gemma 4 12B (Q4_K_M)" size="7.1 ГБ" state="missing" />
        <MockModelRow name="Qwen3.5 9B (Q4_K_M) — альтернатива" size="5.7 ГБ" state="missing" />
        <MockModelRow name="Vision Projector (mmproj)" size="~175 МБ" state="missing" />
      </div>
    </div>
  )
}

/* ──────────────────── Settings replicas (правка 56) ──────────────────── */

function SettingsRow({ label, sub, right }: { label: string; sub?: string; right?: ReactNode }) {
  const { t: tt } = useTranslation() // (правка 1066) подписи приходят из модульных макетов
  return (
    <div className="flex items-center justify-between gap-3 py-1.5 border-b border-border/50 last:border-0">
      <div className="min-w-0">
        <p className="text-[10px] text-foreground/90 truncate">{tt(label)}</p>
        {sub && <p className="text-[10px] text-muted-foreground/80 truncate">{tt(sub)}</p>}
      </div>
      <div className="shrink-0 flex items-center gap-1.5">{right}</div>
    </div>
  )
}

function TogglePill({ on }: { on: boolean }) {
  return (
    <span
      className={cn(
        'relative inline-flex h-4 w-7 shrink-0 items-center rounded-full',
        on ? 'bg-success' : 'bg-[var(--surface-3)] border border-border',
      )}
    >
      <span className={cn('inline-block h-3 w-3 rounded-full bg-white', on ? 'translate-x-[14px]' : 'translate-x-[2px]')} />
    </span>
  )
}

function MockButton({ children }: { children: ReactNode }) {
  return <span className="px-2 py-1 rounded-md border border-mode/40 bg-mode/10 text-mode text-[10px] font-medium whitespace-nowrap">{children}</span>
}

export function MockSettingsGeneral() {
  const { t: tt } = useTranslation() // (правка 955)

  return (
    <div className="w-[300px] rounded-lg border border-border bg-[var(--surface-1)] p-2.5 space-y-1">
      <p className="text-[10px] font-semibold text-foreground mb-1">{tt("Общие")}</p>
      <SettingsRow label={tt("Перенос моделей из старой версии")} sub="выбрать папку со старой сборкой" right={<MockButton>{tt("Выбрать папку")}</MockButton>} />
      <SettingsRow label={tt("Основная модель")} sub="FastH3 VSA DataFree int8" right={<MockButton>{tt("Базовая")}</MockButton>} />
      <SettingsRow label={tt("Кастомные LoRA")} sub="включить/выключить, сила, триггер-слова" right={<MockButton>{tt("＋ Добавить")}</MockButton>} />
    </div>
  )
}

/**
 * (правка 114) «Внешний вид» — отдельная вкладка настроек (правка 111).
 * (правка 1310) сверено с settings-dialog: карточка «Оформление» — тема
 * (Серая / Чёрная / Студия, правка 441), масштаб интерфейса и ЯЗЫК интерфейса
 * (правка 955); дальше — звук завершения.
 */
export function MockSettingsAppearance() {
  const { t: tt } = useTranslation() // (правка 955)

  return (
    <div className="w-[260px] rounded-lg border border-border bg-[var(--surface-1)] p-2.5 space-y-1">
      <p className="text-[10px] font-semibold text-foreground mb-1">{tt("Оформление")}</p>
      <div className="py-1.5 border-b border-border/50">
        <p className="text-[10px] text-foreground/90 mb-1.5">{tt("Тема оформления")}</p>
        <div className="flex gap-1.5">
          <span className="flex-1 px-2 py-1 rounded-md text-[10px] font-medium text-center border border-mode/50 bg-mode/15 text-mode">{tt("Серая")}</span>
          <span className="flex-1 px-2 py-1 rounded-md text-[10px] text-center border border-border text-muted-foreground">{tt("Чёрная")}</span>
          <span className="flex-1 px-2 py-1 rounded-md text-[10px] text-center border border-border text-muted-foreground">{tt("Студия")}</span>
        </div>
      </div>
      <SettingsRow label={tt("Масштаб интерфейса")} sub={tt("панели, кнопки, шрифт")} right={<MockButton>100%</MockButton>} />
      {/* (правка 1310) про переключатель языка в моке не было ни строки */}
      <SettingsRow label={tt("Язык интерфейса")} sub={tt("Русский / English")} right={<MockButton>{tt("Русский")}</MockButton>} />
      <div className="flex items-center justify-between gap-3 py-1.5">
        <div className="min-w-0">
          <p className="text-[10px] text-foreground/90">{tt("Звук при завершении")}</p>
          <p className="text-[10px] text-muted-foreground/80">{tt("короткий сигнал")}</p>
        </div>
        <TogglePill on />
      </div>
    </div>
  )
}

export function MockSettingsLlm() {
  const { t: tt } = useTranslation() // (правка 955)

  return (
    <div className="w-[300px] rounded-lg border border-border bg-[var(--surface-1)] p-2.5 space-y-1">
      <p className="text-[10px] font-semibold text-foreground mb-1">LLM</p>
      <SettingsRow label={tt("Устройство")} sub="авто — GPU/CPU" right={<MockButton>{tt("Авто")}</MockButton>} />
      <SettingsRow label={tt("Контекст")} sub="8K — 100K токенов" right={<MockButton>25K</MockButton>} />
      <SettingsRow label={tt("Видение видео")} sub="по умолчанию включено" right={<TogglePill on />} />
      {/* (правка 114) KV-кэш (правка 109) — раньше этой строки в mock не было */}
      <SettingsRow
        label={tt("Квантизация KV-кэша")}
        sub="экономия памяти чата"
        right={
          <span className="flex items-center gap-1">
            {/* (правка 119) дефолт — q4_0 */}
            <span className="px-1.5 py-0.5 rounded text-[10px] border border-border text-muted-foreground">{tt("Выкл")}</span>
            <span className="px-1.5 py-0.5 rounded text-[10px] border border-border text-muted-foreground">Q8</span>
            <span className="px-1.5 py-0.5 rounded text-[10px] border border-border text-muted-foreground">Q5</span>
            <span className="px-1.5 py-0.5 rounded text-[10px] font-medium border border-mode/50 bg-mode/15 text-mode">Q4</span>
          </span>
        }
      />
      <SettingsRow label={tt("Модель ассистента")} sub="Bonsai 2 27B (по умолчанию) / Gemma / Qwen" right={<MockButton>Bonsai 2 27B</MockButton>} />
    </div>
  )
}

export function MockSettingsDanger() {
  const { t: tt } = useTranslation() // (правка 955)

  const danger = (label: string, sub: string) => (
    <SettingsRow label={label} sub={sub} right={<span className="px-2 py-1 rounded-md border border-destructive/40 bg-destructive/10 text-destructive text-[10px] font-medium whitespace-nowrap">{tt("Действие")}</span>} />
  )
  return (
    <div className="w-[300px] rounded-lg border border-destructive/30 bg-[var(--surface-1)] p-2.5 space-y-1">
      <p className="text-[10px] font-semibold text-destructive mb-1">{tt("Сброс · опасная зона")}</p>
      {danger('Сброс настроек', 'все параметры — к значениям по умолчанию')}
      {danger('Очистить кэш', 'папка input ComfyUI (референсы и временные файлы)')}
      {danger('Удалить контент', 'папка output, чаты ассистента и история промптов')}
      {/* (правка 486) четвёртая кнопка появилась позже — заводской сброс */}
      {danger('Заводской сброс (всё)', 'настройки + кэш + контент одним действием')}
    </div>
  )
}

/** (правка 114) Вкладка «Голос» — голосовой ввод (правки 65/72/74). */
export function MockSettingsVoice() {
  const { t: tt } = useTranslation() // (правка 955)

  return (
    <div className="w-[260px] rounded-lg border border-border bg-[var(--surface-1)] p-2.5 space-y-1">
      <p className="text-[10px] font-semibold text-foreground mb-1">{tt("Голос")}</p>
      <SettingsRow label={tt("Голосовой ввод")} sub="диктовка: промпт, редактор, чат" right={<TogglePill on />} />
      <SettingsRow label={tt("Модель распознавания")} sub="whisper · CPU, не трогает VRAM" right={<MockButton>small</MockButton>} />
      <SettingsRow label={tt("Язык речи")} sub="русский / английский / авто" right={<MockButton>{tt("русский")}</MockButton>} />
      <div className="flex items-center gap-1.5 py-1.5">
        <span className="w-4 h-4 rounded-full bg-destructive/70 border border-destructive/50 flex items-center justify-center shrink-0" />
        <span className="text-[10px] text-muted-foreground flex-1">{tt("живой тест: запись → распознанный текст")}</span>
        <MockButton>{tt("Тест")}</MockButton>
      </div>
    </div>
  )
}

/** (правка 114) Вкладка «Оптимизация» — VRAM ComfyUI + режимы генерации. */
/**
 * (правка 1310) Дефолты сверены с settings-dialog: резерв VRAM — 2 ГБ
 * (правка 1131), запас headroom — 1 ГБ (правка 1141), есть три пресета памяти
 * «Слабые / Средние / Мощные» (правки 1131/1139/1150).
 */
export function MockSettingsOpt() {
  const { t: tt } = useTranslation() // (правка 955)

  return (
    <div className="w-[300px] rounded-lg border border-border bg-[var(--surface-1)] p-2.5 space-y-1">
      <p className="text-[10px] font-semibold text-foreground mb-1">{tt("Оптимизация")}</p>
      <div className="flex gap-1.5 pb-1.5 border-b border-border/50">
        {['Слабые (8–12 ГБ)', 'Средние (16–24 ГБ)', 'Мощные (24+ ГБ)'].map((p, i) => (
          <span
            key={p}
            className={cn(
              'flex-1 px-1.5 py-1 rounded-md text-[10px] text-center border',
              i === 1 ? 'border-mode/50 bg-mode/15 text-mode font-medium' : 'border-border text-muted-foreground',
            )}
          >
            {tt(p)}
          </span>
        ))}
      </div>
      <div className="space-y-1 py-1.5 border-b border-border/50">
        <div className="flex items-center justify-between">
          <span className="text-[10px] text-foreground/90">{tt("Резерв VRAM")}</span>
          <span className="text-[10px] font-mono text-foreground/80">{tt("2 ГБ")}</span>
        </div>
        <MockSlider value={25} max={100} />
        <p className="text-[10px] text-muted-foreground/70">{tt("1–16 ГБ · применяется после перезапуска ComfyUI")}</p>
      </div>
      <div className="flex items-center justify-between gap-3 py-1.5 border-b border-border/50">
        <div className="min-w-0">
          <p className="text-[10px] text-foreground/90">{tt("Запас свободной VRAM")}</p>
          <p className="text-[10px] text-muted-foreground/80">0–8 ГБ · 1</p>
        </div>
        <div className="w-[70px]"><MockSlider value={12} max={100} /></div>
      </div>
      <SettingsRow label="Dynamic VRAM" sub="динамическое управление VRAM" right={<TogglePill on />} />
      <SettingsRow label="Low VRAM Attention" sub="экономия памяти генерации" right={<TogglePill on />} />
      <SettingsRow label="Chunk FeedForward" sub="длинная секвенция — чанками" right={<TogglePill on />} />
      <p className="text-[10px] text-muted-foreground/70 pt-1">{tt("Low VRAM / Chunk FF — сразу на новые генерации, без перезапуска")}</p>
    </div>
  )
}

/** (правка 114) Список LoRAs: (правка 1162) встроенных лор нет — в списке
 *  только пользовательские файлы; часть включена, часть выключена. */
export function MockLoraList() {
  const { t: tt } = useTranslation() // (правка 955)

  return (
    <div className="w-[320px] rounded-lg border border-border bg-[var(--surface-1)] p-2.5 space-y-2">
      <div className="flex items-center justify-between">
        <p className="text-[10px] font-semibold text-foreground">LoRAs</p>
        <MockButton>{tt("＋ Добавить")}</MockButton>
      </div>
      {/* (правка 1162) ни одна лора не включена «заводски» — только вручную. */}
      <div className="rounded-md border border-border bg-[var(--surface-2)]/70 p-2 space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="text-[10px] font-medium text-foreground font-mono truncate">h3_style_boost_v2...safetensors</p>
            <p className="text-[10px] text-muted-foreground">{tt("148 МБ · включена вручную")}</p>
          </div>
          <span className="text-mode text-xs shrink-0">⏻</span>
        </div>
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <span className="text-[10px] text-muted-foreground">{tt("Сила")}</span>
            <MockSlider value={50} max={100} />
            <span className="text-[10px] font-mono text-muted-foreground">1.00</span>
          </div>
        </div>
      </div>
      <div className="rounded-md border border-border bg-[var(--surface-2)]/70 p-2 space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="text-[10px] font-medium text-foreground font-mono truncate">my_style_v2.safetensors</p>
            <p className="text-[10px] text-muted-foreground">{tt("96 МБ · выключена")}</p>
          </div>
          <span className="text-muted-foreground/40 text-xs shrink-0">⏻</span>
        </div>
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <span className="text-[10px] text-muted-foreground">{tt("Сила")}</span>
            <MockSlider value={50} max={100} />
            <span className="text-[10px] font-mono text-muted-foreground">1.00</span>
          </div>
        </div>
      </div>
      {/* Кастомная — включена, со триггерами */}
      <div className="rounded-md border border-border bg-[var(--surface-2)]/70 p-2 space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="text-[10px] font-medium text-foreground font-mono truncate">anime_style.safetensors</p>
            <p className="text-[10px] text-muted-foreground">{tt("214 МБ")}</p>
          </div>
          <span className="text-success text-xs shrink-0">⏻</span>
        </div>
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <span className="text-[10px] text-muted-foreground">{tt("Сила")}</span>
            <MockSlider value={60} max={100} />
            <span className="text-[10px] font-mono text-muted-foreground">0.60</span>
          </div>
          <div>
            <div className="h-5 rounded border border-border bg-[var(--surface-3)] px-1.5 flex items-center text-[10px] text-muted-foreground font-mono">anime style, vivid</div>
            <p className="text-[10px] text-muted-foreground/70">{tt("триггерные слова — добавляются к промпту")}</p>
          </div>
        </div>
      </div>
    </div>
  )
}

/** (правка 114) Вкладка «Upscale» (правки 74/77/78): Neural Rendering + RTX VSR. */
export function MockUpscalePanel() {
  const { t: tt } = useTranslation() // (правка 955)

  return (
    <div className="w-[300px] rounded-lg border border-border bg-[var(--surface-1)] p-2.5 space-y-2">
      <div className="flex items-center justify-between">
        <p className="text-[10px] font-semibold text-foreground">Upscale</p>
        <span className="px-1.5 py-0.5 rounded bg-info/15 text-info text-[10px] border border-info/30 font-medium">NVIDIA RTX</span>
      </div>
      <div className="border-2 border-dashed border-border rounded-lg py-2 text-center">
        <p className="text-[10px] text-muted-foreground">{tt("загрузите видео (MP4 / MOV / MKV…)")}</p>
      </div>
      <div className="flex gap-1">
        <span className="flex-1 px-1.5 py-1 rounded-md text-[10px] border border-mode/50 bg-mode/15 text-mode font-medium text-center">Neural Rendering (DLSS 5)</span>
        <span className="flex-1 px-1.5 py-1 rounded-md text-[10px] border border-border text-muted-foreground text-center">RTX VSR 1×–4×</span>
      </div>
      <div className="space-y-1">
        <MockLabel>{tt("Пресет · шум / тон / структура")}</MockLabel>
        <MockSelect value="Balanced" />
      </div>
      <div className="flex justify-end">
        <span className="px-2.5 py-1.5 rounded-lg bg-[var(--primary)] text-primary-foreground text-[10px] font-semibold">{tt("Запустить обработку (DLSS 5)")}</span>
      </div>
      <p className="text-[10px] text-muted-foreground/70">{tt("результат — в общей «Галерее» с меткой «Upscale» или «DLSS 5»")}</p>
    </div>
  )
}

/** (правка 114) Окно приветствия при запуске (правки 112–113). */
export function MockWelcomeDialog() {
  const { t: tt } = useTranslation() // (правка 955)

  return (
    <div className="w-[300px] rounded-xl border border-border bg-[var(--surface-2)] overflow-hidden shadow-xl">
      <div className="h-1 gradient-creative" />
      <div className="flex items-center gap-2 px-3 py-2.5 border-b border-border">
        <span className="w-6 h-6 rounded-lg gradient-creative flex items-center justify-center text-[10px] text-white shrink-0">✦</span>
        <div className="flex-1 min-w-0">
          <p className="text-[10px] font-semibold text-foreground">{tt("Добро пожаловать в MiniMax H3 Studio 7")}</p>
          <p className="text-[10px] text-muted-foreground">{tt("Генерация видео со звуком — на вашей видеокарте")}</p>
        </div>
        <span className="text-[10px] text-muted-foreground shrink-0">✕</span>
      </div>
      <div className="px-3 py-2.5 space-y-1.5">
        {[
          ['1', 'Скачайте модели', 'Настройки → «Общие» → «Скачать все»'],
          ['2', 'Сгенерируйте первое видео', '«Генерация» → промпт → «Сгенерировать видео»'],
          ['3', 'Смотрите результат', 'Галерея · сделать чётче — «Upscale»'],
        ].map(([n, t, s]) => (
          <div key={n} className="flex items-center gap-2 rounded-lg border border-border bg-[var(--surface-1)] px-2 py-1.5">
            <span className="w-4 h-4 rounded gradient-creative text-white text-[10px] font-bold flex items-center justify-center shrink-0">{n}</span>
            <div className="min-w-0 flex-1">
              <p className="text-[10px] font-medium text-foreground">{tt(t)}</p>
              <p className="text-[10px] text-muted-foreground truncate">{tt(s)}</p>
            </div>
          </div>
        ))}
        <div className="rounded-lg border border-mode/25 bg-mode/10 px-2 py-1.5 flex items-center justify-between">
          <span className="text-[10px] text-mode/90">{tt("Подробный тур — «Обучение»")}</span>
          <span className="text-[10px] text-mode font-medium">{tt("Открыть →")}</span>
        </div>
        <div className="flex items-center gap-1.5 pt-1">
          <span className="w-3 h-3 rounded-sm border border-border bg-[var(--surface-3)] flex items-center justify-center text-[10px] text-mode shrink-0">✓</span>
          <span className="text-[10px] text-muted-foreground">{tt("Больше не показывать это окно")}</span>
        </div>
      </div>
    </div>
  )
}

export function MockSettingsComfyLinks() {
  const { t: tt } = useTranslation() // (правка 955)

  return (
    <div className="w-[300px] rounded-lg border border-border bg-[var(--surface-1)] p-2.5 space-y-1">
      {/* (правка 486) Отдельной вкладки «ComfyUI» больше нет: статус-подключение
          и кнопка «Перепроверить» живут на вкладке «Общие», а датчики
          VRAM/GPU/RAM — полосками в сайдбаре. */}
      <p className="text-[10px] font-semibold text-foreground mb-1">{tt("Общие — статус ComfyUI")}</p>
      <div className="flex items-center gap-1.5 py-1">
        <span className="w-1.5 h-1.5 rounded-full bg-success" />
        <span className="text-[10px] text-muted-foreground">{tt("Подключен · порт 8188")}</span>
        <span className="ml-auto"><MockButton>{tt("Перепроверить")}</MockButton></span>
      </div>
      <p className="text-[10px] text-muted-foreground/70 pb-1 border-b border-border/50">{tt("Датчики VRAM / GPU / RAM — полосками в сайдбаре")}</p>
      <p className="text-[10px] font-semibold text-foreground pt-1 mb-1">{tt("Ссылки")}</p>
      <SettingsRow label="Diffusion Model (VSA int8)" sub="huggingface.co/…/minimax_h3_vsa_int8…" right={<span className="text-[10px] text-mode">⧉</span>} />
      <p className="text-[10px] text-muted-foreground/70 pt-1">{tt("При недоступности huggingface.co используйте зеркало hf-mirror.com")}</p>
    </div>
  )
}
