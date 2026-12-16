'use client'

/**
 * LearnView — Обучение.
 *
 * Contains four sub-tabs:
 *   • «Быстрый старт» — короткий экскурс для абсолютных новичков (правка 973).
 *   • «Подробный тур» — step-by-step interactive tutorial (mockups + callouts).
 *   • «Промпты»   — PromptGuide: detailed MiniMax H3 prompt-writing guide,
 *                   built-in LLM assistant, structured format, history,
 *                   and hover previews.
 *   • «Сценарии»  — LearnRecipes (правка 485): готовые сценарии работы
 *                   (прямая генерация / ступеньки / драфты) простым языком.
 */
import { useCallback, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import {
  GraduationCapIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  RotateCcwIcon,
  LightbulbIcon,
  WandSparklesIcon,
  RouteIcon,
  RocketIcon,
} from 'lucide-react'
import { cn } from '@/lib/utils'
// (правка 1197) единый каркас вкладок: цветовой код + примитивы
import { MODE_COLOR } from '@/lib/mode-colors'
import { colorVar } from '@/components/h3/kit/mode'
import { ViewHeader } from '@/components/h3/kit/view'
import { Button } from '@/components/ui/button'
import { LEARN_STEPS } from './learn-steps'
import { LearnQuickStart } from './learn-quickstart' // (правка 973)
import { PromptGuide } from './prompt-guide'
import { LearnRecipes } from './learn-recipes'
import { useTranslation } from 'react-i18next' // (правка 955) // (правка 485)

type SubTab = 'quick' | 'basics' | 'prompts' | 'recipes'

const SUB_TABS: Array<{ id: SubTab; label: string; icon: ReactNode }> = [
  // (правка 973) Для новичков — короткий экскурс простыми словами; подробный
  // пошаговый тур с подсказками остаётся отдельной вкладкой.
  { id: 'quick', label: 'Быстрый старт', icon: <RocketIcon className="w-3.5 h-3.5" /> },
  { id: 'basics', label: 'Подробный тур', icon: <GraduationCapIcon className="w-3.5 h-3.5" /> },
  { id: 'prompts', label: 'Промпты', icon: <WandSparklesIcon className="w-3.5 h-3.5" /> },
  // (правка 485) Готовые сценарии работы
  { id: 'recipes', label: 'Сценарии', icon: <RouteIcon className="w-3.5 h-3.5" /> },
]

export function LearnView() {
  const { t: tt } = useTranslation() // (правка 955)

  const [subTab, setSubTab] = useState<SubTab>('quick')

  return (
    <div className="flex-1 flex flex-col min-h-0" style={colorVar(MODE_COLOR.learn)}>
      {/* Header (правка 1197) — общая шапка вкладки вместо градиентной плашки
          с размытыми пятнами: иконка в цветовом коде вкладки, заголовок 15 px,
          одна строка пояснения. */}
      <ViewHeader
        mode="learn"
        icon={GraduationCapIcon}
        title={tt("Обучение")}
        sub={tt("Простой экскурс для новичков: что нажимать и в каком порядке")}
      />
      {/* Подвкладки — компактные кнопки по центру, а не растянутый на всю
          ширину сегмент. Отступ сверху отделяет их от линии под шапкой. */}
      <div
        className="shrink-0 flex flex-wrap items-center justify-center gap-2 px-4 pt-5 pb-4"
        role="tablist"
        aria-label={tt("Разделы обучения")}
      >
        {SUB_TABS.map((s) => {
          const active = subTab === s.id
          return (
            <button
              key={s.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setSubTab(s.id)}
              className={cn(
                'inline-flex h-9 items-center gap-2 rounded-xl border px-4 text-sm transition-colors',
                active
                  ? 'border-mode/55 bg-mode/15 text-foreground font-semibold'
                  : 'border-border bg-[var(--surface-2)] text-muted-foreground hover:bg-[var(--surface-3)] hover:text-foreground',
              )}
            >
              {s.icon}
              <span>{tt(s.label)}</span>
            </button>
          )
        })}
      </div>

      {/* Content — switches between the three sub-tabs */}
      <div className="flex-1 min-h-0 flex flex-col">
        <AnimatePresence mode="wait">
          {subTab === 'quick' ? (
            <motion.div
              key="quick"
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              transition={{ duration: 0.2 }}
              className="select-text flex-1 min-h-0 overflow-y-auto px-6 pt-2 pb-6"
            >
              <LearnQuickStart />
            </motion.div>
          ) : subTab === 'basics' ? (
            <motion.div
              key="basics"
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              transition={{ duration: 0.2 }}
              className="flex-1 min-h-0 flex flex-col"
            >
              <TutorialContent />
            </motion.div>
          ) : subTab === 'prompts' ? (
            <motion.div
              key="prompts"
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              transition={{ duration: 0.2 }}
              className="select-text flex-1 min-h-0 overflow-y-auto px-6 pt-2 pb-6"
            >
              <PromptGuide />
            </motion.div>
          ) : (
            <motion.div
              key="recipes"
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              transition={{ duration: 0.2 }}
              className="select-text flex-1 min-h-0 overflow-y-auto px-6 pt-2 pb-6"
            >
              {/* (правка 485) Готовые сценарии работы */}
              <LearnRecipes />
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  )
}

/**
 * TutorialContent — the original step-by-step beginner walkthrough.
 * Owns its step state, keyboard navigation, progress bar and footer nav.
 */
function TutorialContent() {
  const { t: tt } = useTranslation() // (правка 955)

  const [step, setStep] = useState(0)
  const total = LEARN_STEPS.length
  const current = LEARN_STEPS[step]

  const next = useCallback(() => setStep((s) => Math.min(s + 1, total - 1)), [total])
  const prev = useCallback(() => setStep((s) => Math.max(s - 1, 0)), [])
  const restart = useCallback(() => setStep(0), [])

  // Keyboard navigation: ← →
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'ArrowRight') next()
      else if (e.key === 'ArrowLeft') prev()
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [next, prev])

  return (
    <>
      {/* Step meta + progress bar */}
      <div className="px-6 pt-1 pb-3 shrink-0">
        <div className="flex items-center justify-between gap-4">
          <p className="text-xs text-muted-foreground font-mono">
            {tt("Шаг")}{' '} {step + 1} / {total}
          </p>
          <p className="text-[10px] text-muted-foreground/60">{tt("← → — листать")}</p>
        </div>
        {/* Progress bar */}
        <div className="mt-2 h-1.5 rounded-full bg-[var(--surface-2)] overflow-hidden">
          <motion.div
            className="h-full bg-[var(--primary)] rounded-full"
            animate={{ width: `${((step + 1) / total) * 100}%` }}
            transition={{ duration: 0.3 }}
          />
        </div>
      </div>

      {/* Content */}
      <div className="select-text flex-1 overflow-y-auto px-6 pb-6 min-h-0">
        <AnimatePresence mode="wait">
          <motion.div
            key={current.id}
            initial={{ opacity: 0, x: 24 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -24 }}
            transition={{ duration: 0.2 }}
            className="pt-2 flex flex-col gap-4 min-h-full"
          >
            <h2 className="text-base font-semibold text-foreground shrink-0">{tt(current.title)}</h2>

            {/* Stage + callouts — stretch to fill available height */}
            <div className="grid lg:grid-cols-[1.5fr_1fr] gap-4 items-stretch flex-1 min-h-[280px]">
              {/* Mockup stage (scaled up to use the space) */}
              <div className="rounded-xl border border-border bg-[var(--surface-0)]/60 p-6 flex items-center justify-center overflow-auto">
                <div className="w-full flex items-center justify-center [zoom:1.15] lg:[zoom:1.3]">
                  {current.mock}
                </div>
              </div>

              {/* Callouts */}
              <div className="space-y-2.5 content-start">
                {current.callouts.map((c) => (
                  <div
                    key={c.n}
                    className="flex gap-3 rounded-xl border border-border bg-[var(--surface-2)]/50 p-3"
                  >
                    <span className="w-5 h-5 rounded-full bg-mode text-white text-xs font-bold flex items-center justify-center shrink-0 mt-0.5 shadow-md shadow-none">
                      {c.n}
                    </span>
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-foreground leading-snug">{tt(c.title)}</p>
                      <p className="text-xs text-muted-foreground leading-relaxed mt-1">{tt(c.text)}</p>
                    </div>
                  </div>
                ))}

                {current.tip && (
                  <div className="flex gap-3 rounded-xl border border-warning/25 bg-warning/5 p-3">
                    <LightbulbIcon className="w-4 h-4 text-warning shrink-0 mt-0.5" />
                    <p className="text-xs text-warning/80 leading-relaxed">
                      <span className="font-medium text-warning">{tt("Совет:")} </span>
                      {tt(current.tip)}
                    </p>
                  </div>
                )}
              </div>
            </div>

            {/* Bottom info strip — fills the remaining space with useful bits */}
            <div className="grid sm:grid-cols-3 gap-3 shrink-0">
              {/* What's next */}
              <div className="rounded-xl border border-border bg-[var(--surface-2)]/40 p-3">
                <p className="text-[10px] font-medium text-muted-foreground uppercase tracking-wide mb-1.5">
                  {step < total - 1 ? tt("Дальше") : tt("Финиш")}
                </p>
                {step < total - 1 ? (
                  <p className="text-xs text-foreground/90 leading-relaxed">
                    <span className="font-medium text-mode">{tt("Шаг")}{' '} {step + 2}. </span>
                    {tt(LEARN_STEPS[step + 1].title).replace(/^(?:Шаг|Step)\s*\d+\s*—\s*/, '')} — {tt(LEARN_STEPS[step + 1].short)}
                  </p>
                ) : (
                  <p className="text-xs text-foreground/90 leading-relaxed">
                    {tt("Тур пройден! Переключайтесь на вкладку")}{' '}
                    <span className="font-medium text-mode">{tt("«Генерация»")}</span> {' '}{tt("и сделайте первое видео по чек-листу.")}
                  </p>
                )}
              </div>

              {/* Hotkeys */}
              <div className="rounded-xl border border-border bg-[var(--surface-2)]/40 p-3">
                <p className="text-[10px] font-medium text-muted-foreground uppercase tracking-wide mb-1.5">
                  {tt("Горячие клавиши")}
                </p>
                <div className="space-y-1 text-xs text-foreground/80">
                  <p><kbd className="px-1.5 py-0.5 rounded border border-border bg-[var(--surface-2)] font-mono text-[10px]">Ctrl+Enter</kbd> {' '}{tt("— запуск генерации")}</p>
                  <p><kbd className="px-1.5 py-0.5 rounded border border-border bg-[var(--surface-2)] font-mono text-[10px]">Ctrl+V</kbd> {' '}{tt("— вставить изображение как референс (в чате ассистента — как вложение)")}</p>
                  <p><kbd className="px-1.5 py-0.5 rounded border border-border bg-[var(--surface-2)] font-mono text-[10px]">Space · M · Esc</kbd> {' '}{tt("— плеер")}</p>
                  <p><kbd className="px-1.5 py-0.5 rounded border border-border bg-[var(--surface-2)] font-mono text-[10px]">Esc · Enter</kbd> {' '}{tt("— в галерее: снять выделение / сравнить пару")}</p>
                  <p><kbd className="px-1.5 py-0.5 rounded border border-border bg-[var(--surface-2)] font-mono text-[10px]">← →</kbd> {' '}{tt("— листать шаги обучения")}</p>
                  {/* (правка 1310) клавиши «Монтажа» и «Доски» — их в списке не было */}
                  <p><kbd className="px-1.5 py-0.5 rounded border border-border bg-[var(--surface-2)] font-mono text-[10px]">Space · S · D · Del</kbd> {' '}{tt("— «Монтаж»: играть, резать по плейхеду, дубликат, удалить")}</p>
                  <p><kbd className="px-1.5 py-0.5 rounded border border-border bg-[var(--surface-2)] font-mono text-[10px]">N · T · A · F · G</kbd> {' '}{tt("— «Доска»: заметка, текст, стрелка, вписать вид, точки фона")}</p>
                </div>
              </div>

              {/* Mini glossary */}
              <div className="rounded-xl border border-border bg-[var(--surface-2)]/40 p-3">
                <p className="text-[10px] font-medium text-muted-foreground uppercase tracking-wide mb-1.5">
                  {tt("Словарик")}
                </p>
                <div className="space-y-1 text-xs text-foreground/80 leading-snug">
                  <p><span className="text-foreground font-medium">{tt("Референс")}</span> {' '}{tt("— картинка/видео/аудио-образец.")}</p>
                  <p><span className="text-foreground font-medium">{tt("Промпт")}</span> {' '}{tt("— текстовое описание сцены.")}</p>
                  <p><span className="text-foreground font-medium">Pass 1 / Pass 2</span> {' '}{tt("— черновой и финальный проходы генерации.")}</p>
                  <p><span className="text-foreground font-medium">{tt("Точка сплита")}</span> {' '}{tt("— сколько шагов забирает черновик из общего расписания.")}</p>
                  {/* (правка 1310) два слова, которых в словарике не хватало */}
                  <p><span className="text-foreground font-medium">Ассет (RefMod)</span> {' '}{tt("— закреплённый референс одним файлом: персонаж, локация или предмет.")}</p>
                  <p><span className="text-foreground font-medium">{tt("Доска")}</span> {' '}{tt("— бесконечный холст для готовых работ; ничего не генерирует.")}</p>
                </div>
              </div>
            </div>
          </motion.div>
        </AnimatePresence>
      </div>

      {/* Footer navigation */}
      <div className="shrink-0 border-t border-border px-6 py-3 bg-[var(--surface-0)]/90 backdrop-blur-sm flex items-center justify-between gap-4">
        <Button variant="outline" size="sm" onClick={prev} disabled={step === 0} className="gap-1.5">
          <ChevronLeftIcon className="w-4 h-4" />
          {' '}{tt("Назад")}
        </Button>

        {/* Step dots */}
        <div className="flex items-center gap-1.5 flex-wrap justify-center">
          {LEARN_STEPS.map((s, i) => (
            <button
              key={s.id}
              onClick={() => setStep(i)}
              title={tt(s.title)}
              className={cn(
                'h-1.5 rounded-full transition-all',
                i === step ? 'w-6 bg-[var(--primary)]' : 'w-1.5 bg-[var(--surface-3)] hover:bg-muted-foreground/40',
              )}
            />
          ))}
        </div>

        {step < total - 1 ? (
          <Button
            size="sm"
            onClick={next}
            className="gap-1.5 bg-[var(--primary)] hover:brightness-95 text-primary-foreground border-0 font-semibold"
          >
            {tt("Далее")}{' '}
            <ChevronRightIcon className="w-4 h-4" />
          </Button>
        ) : (
          <Button variant="outline" size="sm" onClick={restart} className="gap-1.5">
            <RotateCcwIcon className="w-4 h-4" />
            {' '}{tt("Пройти ещё раз")}
          </Button>
        )}
      </div>
    </>
  )
}
