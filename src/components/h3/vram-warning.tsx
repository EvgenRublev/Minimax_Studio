'use client'

import { create } from 'zustand'
import { TriangleAlert, Play } from 'lucide-react'
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import { t } from '@/lib/i18n'
import type { GenerationPlan, H3Suggestion } from '@/lib/comfy/h3-generation-plan'

type Choice = 'cancel' | 'original' | H3Suggestion
type Warning = {
  vramPlan: GenerationPlan
  suggestions: H3Suggestion[]
  photo: boolean
  extend: boolean
  seconds: number
  prompt: string
}
type Pending = Warning & { resolve: (choice: Choice) => void }
const useWarnings = create<{ items: Pending[] }>(() => ({ items: [] }))

// Несколько кликов с доски могут прийти одновременно. Пока идёт выбор,
// ни один запрос не держит FIFO-ход и не сохраняется при перезагрузке.
export function askVramWarning(warning: Warning) {
  return new Promise<Choice>(resolve => {
    useWarnings.setState(s => ({ items: [...s.items, { ...warning, resolve }] }))
  })
}

export function VramWarning() {
  const job = useWarnings(s => s.items[0])
  if (!job) return null
  const { vramPlan: plan, suggestions, photo, extend, seconds } = job
  function choose(choice: Choice) {
    if (useWarnings.getState().items[0] !== job) return
    useWarnings.setState(s => ({ items: s.items.slice(1) }))
    job.resolve(choice)
  }
  function label(size: { width: number; height: number }, duration: number) {
    const time = extend ? t('до {{p1}} с на клип', { p1: duration }) : t('{{p1}} с', { p1: +duration.toFixed(2) })
    return `${size.width} × ${size.height}${photo ? '' : ' · ' + time}`
  }
  return (
    <Dialog open onOpenChange={open => { if (!open) choose('cancel') }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto text-foreground" onOpenAutoFocus={event => {
        event.preventDefault()
        document.getElementById('vram-cancel')?.focus()
      }}>
        <DialogTitle className="flex items-center gap-2 pr-6">
          <TriangleAlert className="size-5 shrink-0 text-amber-600 dark:text-amber-400" />
          {t('Может не хватить видеопамяти')}
        </DialogTitle>
        <div className="min-w-0 space-y-1">
          <p className="truncate text-xs text-muted-foreground">{job.prompt}</p>
          <p className="text-sm font-medium tabular-nums">{label(plan, seconds)}</p>
          <DialogDescription className="text-sm leading-relaxed">
            {t('Прогноз для прохода {{p1}}: {{p2}} ГиБ при безопасном бюджете {{p3}} ГиБ. Генерация может прерваться.', {
              p1: plan.limitingPass, p2: plan.peakGb.toFixed(2), p3: plan.safeGb.toFixed(2),
            })}
          </DialogDescription>
          {plan.vramGb === null && <p className="text-xs">{t('Объём видеопамяти неизвестен. Расчёт для 8 ГБ.')}</p>}
          {plan.unknownRefs > 0 && <p className="text-xs">{t('Для части референсов использованы примерные размеры.')}</p>}
          {plan.codecRefs && <p className="text-xs">{t('Оценка не учитывает возможную экономию от прореживания CodecOPSD.')}</p>}
        </div>
        {suggestions.length ? (
          <section className="space-y-2">
            <h3 className="text-xs font-medium">{t('Запустить с другими параметрами только в этот раз')}</h3>
            {suggestions.map(s => (
              <button type="button" key={`${s.width}/${s.height}/${s.seconds}`} onClick={() => choose(s)}
                className="flex w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-border bg-[var(--surface-2)] px-3 py-2.5 text-left text-sm tabular-nums hover:border-mode focus-visible:ring-2 focus-visible:ring-mode">
                <Play className="size-3.5 shrink-0 text-mode" />
                <span>{label(s, s.seconds)}</span>
                <span className="ml-auto text-xs text-muted-foreground">
                  {s.window && `${t('С окнами')} · `}{t('{{p1}} ГиБ', { p1: s.peakGb.toFixed(2) })}
                </span>
              </button>
            ))}
          </section>
        ) : (
          <p className="text-sm">{t('Подходящих вариантов с этими настройками нет. Попробуйте сократить референсы или отключить лишние LoRA.')}</p>
        )}
        <div className="flex flex-wrap justify-end gap-2 border-t border-border pt-3 text-xs font-medium">
          <button type="button" id="vram-cancel" className="rounded-lg border border-border px-3 py-2 hover:bg-accent focus-visible:ring-2 focus-visible:ring-mode" onClick={() => choose('cancel')}>{t('Отмена')}</button>
          <button type="button" className="rounded-lg px-3 py-2 text-amber-700 hover:bg-amber-500/10 focus-visible:ring-2 focus-visible:ring-mode dark:text-amber-400" onClick={() => choose('original')}>{t('Всё равно запустить')}</button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
