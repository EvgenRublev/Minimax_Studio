'use client'

/**
 * (правка 987) Верхняя панель на всё окно и на все вкладки.
 * Слева — бренд, по центру — сводка текущей генерации, справа — очередь.
 * Раньше бренд жил в сайдбаре, а очередь плавала поверх контента.
 *
 * (правка 1242) Центр панели заняли ПОДВКЛАДКИ раздела «Видео» — восемь
 * видеоредакторов свёрнуты в один раздел сайдбара и переключаются сверху.
 * Сводка генерации с полосой прогресса переежала в AppBottomBar (низ окна):
 * она нужна и на «Галерее», и на «Доске», а место в центре теперь дорогое.
 */
import { useEffect, useState } from 'react'
import { useGenProgress } from '@/lib/gen-progress-store'
import { useGenQueue, TYPE_LABEL } from '@/lib/gen-queue-store'
import { VideoSubTabs, PhotoSubTabs, type VideoSubType, type PhotoSubType } from '@/components/h3/sidebar'
import { QueueIndicator } from '@/components/queue-indicator'
// (правка 1199) полоса прогресса генерации — общий индикатор каркаса
import { Meter } from '@/components/h3/kit/view'
import { useTranslation } from 'react-i18next'

function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const m = Math.floor(s / 60)
  const h = Math.floor(m / 60)
  return h > 0
    ? `${h}:${String(m % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
    : `${m}:${String(s % 60).padStart(2, '0')}`
}

function GenerationInfo() {
  const { t } = useTranslation()
  // (правка 998) Сводка берётся из ОБЩЕЙ очереди, а не только из видео-стора:
  // Refine/Tile/FPS/Face/Upscale не пишут в useGenProgress, поэтому панель
  // раньше была пустой при их генерации.
  const items = useGenQueue((s) => s.items)
  const current =
    items.find((i) => i.status === 'running') ??
    items.find((i) => i.status === 'submitting') ??
    items.find((i) => i.status === 'queued')
  const v = useGenProgress((s) => s.video)
  const [, tick] = useState(0)

  // (правка 1103) Текущий узел ComfyUI, номер шага и этап — для ЛЮБОЙ задачи,
  // а не только для «Генерации». Раньше детали брались из useGenProgress
  // (туда пишет лишь видео-поток), поэтому в Refine/Tile/ControlNet/Face/FPS
  // панель показывала одну строку статуса без стадии и без ноды.
  const promptId = current?.promptId ?? null
  const running = current?.status === 'running'
  const [live, setLive] = useState<{
    percent: number | null
    title: string | null
    step: number | null
    total: number | null
    stage: number | null
    totalStages: number | null
    nodeMs: number | null
    contextWindow: { index: number; total: number; start: number; end: number; frames: number } | null
  } | null>(null)

  useEffect(() => {
    if (!running || !promptId) {
      setLive(null)
      return
    }
    let cancelled = false
    const poll = async () => {
      try {
        const res = await fetch(`/api/comfy/progress?prompt_id=${encodeURIComponent(promptId)}`, { cache: 'no-store' })
        if (!res.ok) return
        const d = (await res.json()) as {
          progress?: { percent?: number } | null
          title?: string | null
          step?: number | null
          total?: number | null
          stage?: number | null
          totalStages?: number | null
          nodeMs?: number | null
          contextWindow?: { index: number; total: number; start: number; end: number; frames: number } | null
        }
        if (cancelled) return
        setLive({
          percent: typeof d.progress?.percent === 'number' ? d.progress.percent : null,
          title: typeof d.title === 'string' && d.title ? d.title : null,
          step: typeof d.step === 'number' ? d.step : null,
          total: typeof d.total === 'number' ? d.total : null,
          stage: typeof d.stage === 'number' ? d.stage : null,
          totalStages: typeof d.totalStages === 'number' ? d.totalStages : null,
          nodeMs: typeof d.nodeMs === 'number' ? d.nodeMs : null,
          contextWindow: d.contextWindow ?? null,
        })
      } catch { /* сеть/таймаут — панель просто без деталей */ }
    }
    void poll()
    const timer = setInterval(poll, 1500)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [running, promptId])

  useEffect(() => {
    const started = current?.startedAt ?? current?.createdAt
    if (!started || !current) return
    const timer = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(timer)
  }, [current?.startedAt, current?.createdAt, current])

  if (!current) {
    /* (правка 1247) Панель прогресса больше НЕ прячется, когда задачи нет:
       строка остаётся на месте, и окно не прыгает на ~50 px в момент старта
       и окончания прогона. В простое — спокойная подпись и пустой трек тем же
       каркасом, что и рабочий вариант (та же высота). */
    return (
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 text-xs font-medium text-muted-foreground/70">{t('Генерации нет')}</span>
          <span className="min-w-0 truncate text-[11px] text-muted-foreground/60">
            {t('Полоса оживает, когда запускаешь видео, картинку, Refine, апскейл или любую другую задачу.')}
          </span>
        </div>
        <Meter className="mt-1.5" pct={0} state="idle" label={t('Прогресс генерации')} />
      </div>
    )
  }
  const pct = current.progressMax > 0
    ? Math.min(100, Math.round((current.progressValue / current.progressMax) * 100))
    : (live?.percent ?? 0)
  const hasPct = current.progressMax > 0 || live?.percent != null
  const statusLabel =
    current.status === 'submitting' ? t('Отправка…')
      : current.status === 'queued' ? t('В очереди')
        : t('Генерация…')
  const startedAt = current.startedAt ?? current.createdAt
  const videoDetail = current.type === 'video' && v.promptId === current.promptId
  // Нода/стадия: для видео — из его стора (обновляется видео-потоком),
  // для остальных вкладок — из опроса /api/comfy/progress выше.
  const nodeTitle = live?.title ?? (videoDetail ? v.executingTitle : null)
  const detail = nodeTitle || (videoDetail ? v.statusMessage : current.message)
  const step = live?.step ?? (videoDetail ? v.nodeStep : null)
  const total = live?.total ?? (videoDetail ? v.nodeTotal : null)
  const stage = live?.stage ?? null
  const totalStages = live?.totalStages ?? null
  const nodeMs = live?.nodeMs ?? (videoDetail ? v.nodeElapsedMs : null)
  const cw = live?.contextWindow ?? null

  return (
    <div className="min-w-0 flex-1">
      <div className="flex min-w-0 items-center gap-2">
        <span className="shrink-0 text-xs font-medium text-mode">
          {t(TYPE_LABEL[current.type])} · {statusLabel}
        </span>
        {hasPct && (
          <span className="shrink-0 text-[11px] font-mono tabular-nums text-mode">{pct}%</span>
        )}
        {startedAt > 0 && (
          <span className="shrink-0 text-[10px] font-mono tabular-nums text-muted-foreground/70">
            {formatElapsed(Date.now() - startedAt)}
          </span>
        )}
        {detail && (
          <span className="min-w-0 truncate text-[11px] text-muted-foreground">
            {t(detail)}
          </span>
        )}
        {cw && (
          <span className="shrink-0 text-[10px] font-mono tabular-nums text-mode/90">
            {t('Окно')} {cw.index}{cw.total > 0 ? `/${cw.total}` : ''}: {t('кадры')} {cw.start}–{cw.end}{cw.frames > 0 ? ` ${t('из')} ${cw.frames}` : ''}
          </span>
        )}
        {step != null && total != null && total > 0 && (
          <span className="shrink-0 text-[10px] font-mono tabular-nums text-muted-foreground/70">
            {t('шаг')} {step}/{total}
          </span>
        )}
        {step == null && stage != null && totalStages != null && totalStages > 0 && (
          <span className="shrink-0 text-[10px] font-mono tabular-nums text-muted-foreground/70">
            {t('этап')} {stage}/{totalStages}
          </span>
        )}
        {nodeMs != null && nodeMs > 2000 && (
          <span className="shrink-0 text-[10px] font-mono tabular-nums text-muted-foreground/50">
            {Math.round(nodeMs / 1000)}{t('с')}
          </span>
        )}
      </div>
      {/* (правка 1199) Полоса — общий индикатор каркаса, а не своя 4-пиксельная
          плашка: после перевода палитры на токены заливка стала полупрозрачной,
          и прогресс генерации в верхней панели перестал быть виден. 6 px,
          сплошная заливка акцентом темы, трек чуть темнее фона панели. */}
      <Meter
        className="mt-1.5"
        pct={pct}
        state="busy"
        label={t('Прогресс генерации')}
        title={`${pct}%`}
      />
    </div>
  )
}

export function AppTopBar({
  activeTab,
  videoSub,
  onVideoSub,
  photoSub,
  onPhotoSub,
}: {
  activeTab?: string
  videoSub?: VideoSubType
  onVideoSub?: (sub: VideoSubType) => void
  /** (правка 1278) подвкладки «Изображений»: Генерация / Refine */
  photoSub?: PhotoSubType
  onPhotoSub?: (sub: PhotoSubType) => void
}) {
  // для QueueIndicator важен «эффективный» режим: ассистент-панель резервирует
  // отступ на generate/extend/controlnet/photo — теперь это и подвкладки «Видео»
  const effectiveTab = activeTab === 'video' && videoSub ? videoSub : activeTab
  return (
    <header className="relative z-40 flex h-14 w-full shrink-0 items-center border-b border-border bg-[var(--surface-1)]">
      {/* Слева — бренд, ширина совпадает с сайдбаром */}
      <div className="flex h-full w-[240px] shrink-0 items-center gap-2.5 border-r border-border px-4">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg gradient-creative shadow-lg ">
          <span className="text-sm font-bold tracking-tight text-white">H3</span>
        </div>
        <div className="flex min-w-0 flex-col">
          <span className="truncate text-sm font-semibold leading-tight text-foreground">
            MiniMax H3 <span className="gradient-creative-text font-bold">Studio 7</span>
          </span>
          <span className="truncate text-[10px] text-muted-foreground">by Evgen Rublev</span>
        </div>
      </div>

      {/* Центр — (правка 1242) подвкладки раздела «Видео»; раньше здесь жил
          прогресс генерации, он уехал в AppBottomBar. На остальных разделах
          центр пуст: у них своих подвкладок нет.
          (правка 1246) полоса ЦЕНТРУЕТСЯ в свободном месте: раньше она
          прижималась к блоку бренда и справа оставалась пустая дыра */}
      <div className="flex min-w-0 flex-1 items-center justify-center">
        {activeTab === 'video' && videoSub && onVideoSub ? (
          <VideoSubTabs active={videoSub} onChange={onVideoSub} />
        ) : activeTab === 'photo' && photoSub && onPhotoSub ? (
          <PhotoSubTabs active={photoSub} onChange={onPhotoSub} />
        ) : null}
      </div>

      {/* Справа — очередь задач */}
      <div className="flex h-full shrink-0 items-center border-l border-border px-3">
        <QueueIndicator activeTab={effectiveTab} embedded />
      </div>
    </header>
  )
}

/**
 * (правка 1242) Нижняя панель: сводка текущей генерации с полосой прогресса —
 * то, что раньше занимало центр верхней панели.
 * (правка 1247) Она ПОСТОЯННАЯ: не появляется и не исчезает, а живёт внизу
 * всегда, показывая в простое пустой трек. Прыжки высоты окна при старте и
 * finish прогона раздражали больше, чем пустая полоса.
 */
export function AppBottomBar() {
  return (
    /* (правка 1245) снизу — отступ 16 px, а не 8: полоса прогресса упиралась
       в нижнюю кромку окна и визуально сливалась с панелью задач Windows.
       (правка 1247) панель стоит ВНУТРИ main, то есть начинается правее
       сайдбара и тянется до правого края окна — под левыми вкладками её нет */
    <footer className="relative z-40 flex w-full shrink-0 items-center border-t border-border bg-[var(--surface-1)] px-4 pt-2.5 pb-4">
      <GenerationInfo />
    </footer>
  )
}
