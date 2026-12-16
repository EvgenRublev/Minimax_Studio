'use client'

/**
 * Shared controls for the video generation view.
 * Components read/write the shared `video` slice of the gen-store,
 * so the parameters survive tab switches and page reloads.
 */

import * as React from 'react'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Slider } from '@/components/ui/slider'
import { DicesIcon } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useGenStore } from '@/lib/gen-store'
import type { ModelOptions } from '@/hooks/use-model-options'
import { uploadInputFile } from '@/lib/upload'
import { finalDimsFromMegapixels, framesForDuration } from '@/lib/comfy/minimax-h3-template'
import { H3_RESOLUTION_PRESETS } from '@/lib/comfy/resolution-tiers' // (правка 1164)
import { useTranslation } from 'react-i18next' // (правка 955)
import { HintIcon } from '@/components/h3/settings-ui' // (правка 969)

/* ──────────────── Shared helpers ──────────────── */

export { uploadInputFile }

/** Snap a frame count onto the model's alignment grid (min + k*step). */
export function alignFrames(value: number, min: number, max: number, step: number): number {
  const s = step > 0 ? step : 1
  const snapped = min + Math.round((value - min) / s) * s
  return Math.max(min, Math.min(max, snapped))
}

/**
 * Fallback resolution presets for H3 while model-options is loading.
 * (правка 124) Значения = ТОЧНЫЕ номинальные (финальные) размеры видео:
 * короткая сторона = «p», длинная = короткая × (A:B) до чётного.
 * Генерация идёт чуть крупнее (кратное 32), в конце — кроп ровно до
 * номинала (16:9 1080p → 1920×1080). Не путать с gen-размером!
 * (правка 1164) Таблица больше не дублируется — берётся из общего справочника
 * `resolution-tiers.ts`, того же, что читает /api/comfy/model-options. Поэтому
 * тиры 1440p/2160p есть и здесь: пока опции грузятся, список не «усыхает».
 */
export const FALLBACK_H3_PRESETS: Record<string, Record<string, string>> = { ...H3_RESOLUTION_PRESETS }

/** Derive (quality, aspect) from a nominal resolution string like "1280x720". (правка 124) */
export function parseResolution(res: string, presets: Record<string, Record<string, string>>): { quality: string; aspect: string } {
  for (const [quality, aspects] of Object.entries(presets)) {
    for (const [aspect, value] of Object.entries(aspects)) {
      if (value === res) return { quality, aspect }
    }
  }
  return { quality: '720p', aspect: '16:9' }
}

/** Resolve a resolution string from quality + aspect using presets. */
export function resolveResolution(quality: string, aspect: string, presets: Record<string, Record<string, string>>): string {
  const aspects = presets[quality]
  if (aspects) {
    if (aspects[aspect]) return aspects[aspect]
    if (aspects['auto']) return aspects['auto']
  }
  return '1280x720'
}

/**
 * (правка 1202) Пропорция канвы этого разрешения: w/h. Тот же выбор чисел, что
 * считает форма живой карточки превью в «Изображениях»: пресет — WxH из строки
 * разрешения, свободный режим — MP × аспект через finalDimsFromMegapixels.
 *
 * Вынесено сюда, чтобы ОДНА функция считала пропорцию и в момент клика
 * (снимок в очередь), и при отрисовке сетки. Иначе карточка превью следит за
 * текущим выбором в панели и меняет геометрию прямо посреди прогона.
 */
export function previewAspectFromResolution(
  resolution: string,
  freeResolution: boolean,
  finalResolution: number | undefined,
  presets: Record<string, Record<string, string>>,
): number {
  const dims = resolution.match(/(\d+)\s*x\s*(\d+)/i)
  if (!freeResolution) {
    const w = dims ? Number(dims[1]) : 0
    const h = dims ? Number(dims[2]) : 0
    return w > 0 && h > 0 ? w / h : 16 / 9
  }
  const { aspect } = parseResolution(resolution, presets)
  const mp = finalResolution && finalResolution > 0 ? finalResolution : 0.7
  const d = finalDimsFromMegapixels(aspect, mp)
  return d.genW > 0 && d.genH > 0 ? d.genW / d.genH : 16 / 9
}

/** Extract resolution presets from model-options (with H3 fallback). */
export function buildPresets(
  options: ModelOptions | null,
  isH3: boolean,
): Record<string, Record<string, string>> {
  const raw = options?.resolution_presets as Record<string, unknown> | null
  if (raw && Object.keys(raw).length > 0) {
    // Sort tiers by numeric quality first ("480p" → 480) so the list always
    // reads ascending; backend order breaks ties for non-numeric names.
    const order = (options?.resolution_preset_order as string[] | null) ?? []
    const qualityNum = (g: string) => Number.parseInt(g, 10) || 0
    const orderIdx = (g: string) => {
      const i = order.indexOf(g)
      return i === -1 ? 99 : i
    }
    const groups = Object.keys(raw).sort((a, b) => qualityNum(a) - qualityNum(b) || orderIdx(a) - orderIdx(b))
    const out: Record<string, Record<string, string>> = {}
    for (const g of groups) {
      const entry = raw[g]
      // { label, values: { aspect: resolution } } shape
      if (entry && typeof entry === 'object' && 'values' in (entry as Record<string, unknown>)) {
        out[g] = { ...((entry as { values: Record<string, string> }).values) }
      } else if (entry && typeof entry === 'object') {
        // Flat fallback: { aspect: resolution }
        out[g] = { ...(entry as Record<string, string>) }
      }
    }
    if (Object.keys(out).length > 0) return out
  }
  if (!isH3) return {}
  return JSON.parse(JSON.stringify(FALLBACK_H3_PRESETS)) as Record<string, Record<string, string>>
}

/** Flat list of all resolution values inside presets. */
export function collectResolutionValues(presets: Record<string, Record<string, string>>): string[] {
  const values: string[] = []
  for (const aspects of Object.values(presets)) values.push(...Object.values(aspects))
  return values
}

/* ──────────────── DurationSlider ──────────────── */

interface DurationSliderProps {
  min: number
  max: number
  step: number
  fps: number
  /** Extra hint appended under the slider (e.g. alignment rule). */
  hint?: string
  disabled?: boolean
}

export function DurationSlider({ min, max, fps, hint, disabled }: DurationSliderProps) {
  const { t } = useTranslation() // (правка 955)

  const videoLength = useGenStore((s) => s.video.videoLength)
  const setVideoLength = useGenStore((s) => s.setVideoLength)
  // Guard against undefined/NaN from stale localStorage
  const safeLength = typeof videoLength === 'number' && !isNaN(videoLength) ? videoLength : min
  // (правка 1025) Ползунок по-прежнему ограничен max модели, но ручной ввод —
  // нет: длиннее 29 с можно задать только числом. Поэтому здесь только
  // нижняя граница; верхняя проверяется отдельно в commitLength.
  const currentFrames = Math.max(safeLength, min)

  /**
   * (правка 894) UI длительности — В ЦЕЛЫХ СЕКУНДАХ. В сторе по-прежнему
   * лежат кадры на валидной сетке модели (17n+5) — их ждёт шаблон ComfyUI,
   * — но ползунок и ручной ввод работают в секундах с шагом 1 с. Секунда
   * переводится в ближайшее валидное число кадров (framesForDuration),
   * поэтому «5 с» в интерфейсе = честные ~5.0–5.2 с в генерации.
   */
  const framesForSec = React.useCallback(
    (sec: number) => Math.max(min, framesForDuration(sec, fps)),
    [fps, min],
  )
  /** допустимый диапазон ЦЕЛЫХ секунд для ПОЛЗУНКА: от первой валидной до последней */
  const secMin = Math.ceil(min / fps)
  const secMax = Math.max(secMin, Math.floor(max / fps))
  /** текущее значение в целых секундах: сначала ищем секунду, которая даёт
   *  ровно эти кадры (иначе 1 с → 39 кадров показывались бы как 2 с),
   *  и только потом — ближайшую секунду к сохранённым кадрам. */
  const curSec = React.useMemo(() => {
    // (правка 1025) Ручной ввод может дать длительность больше max модели.
    // Для неё ползунок показывает крайнее правое положение, а число в поле —
    // фактическую длительность. Ищем именно ту целую секунду, которая дала
    // эти кадры: иначе 30 с превращались бы в 31 с из-за snap 17n+5.
    if (currentFrames > max) {
      const approx = Math.max(secMin, Math.round(currentFrames / fps))
      for (let sec = Math.max(secMin, approx - 2); sec <= approx + 2; sec++) {
        if (framesForSec(sec) === currentFrames) return sec
      }
      return approx
    }
    for (let sec = secMin; sec <= secMax; sec++) {
      if (framesForSec(sec) === currentFrames) return sec
    }
    return Math.max(secMin, Math.min(secMax, Math.round(currentFrames / fps)))
  }, [currentFrames, max, secMin, secMax, framesForSec, fps])

  // (правка 107) Ручной ввод. (правка 1025) Ползунок ограничен max, а ручной
  // ввод — нет: сверх 29 с длительность задаётся только числом.
  const [draft, setDraft] = React.useState<string | null>(null)
  const commitLength = () => {
    if (draft === null) return
    const n = Number.parseFloat(draft.replace(',', '.'))
    setDraft(null)
    if (!Number.isFinite(n)) return // некорректно — откат к текущему
    const sec = Math.max(secMin, Math.round(n))
    const v = framesForSec(sec)
    if (v !== safeLength) setVideoLength(v)
  }

  return (
    <div className="space-y-1.5">
      <Label className="text-xs text-muted-foreground flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5">
          {t("Длительность")}
          <HintIcon text={`${fps} ${t("кадр/с · ползунок")}: ${secMin}–${secMax} ${t("с, шаг 1 с")}; ${t("ручной ввод — от")} ${secMin} ${t("с без верхнего предела")}${hint ? ` · ${hint}` : ''}`} />
        </span>
        <span className="flex items-center gap-1.5">
          <input
            type="text"
            inputMode="numeric"
            aria-label={t("Длительность: ручной ввод в секундах (от {{p1}} с, без верхнего предела)", { p1: secMin })}
            title={t("Секунды: от {{p1}} с без верхнего предела · внутри — ближайшие валидные кадры ({{p2}}+, 17n+5, {{p3}} fps). Ползунок — только до {{p4}} с.", { p1: secMin, p2: min, p3: fps, p4: secMax })}
            value={draft ?? String(curSec)}
            onChange={(e) => setDraft(e.target.value)}
            onFocus={(e) => {
              setDraft(null)
              requestAnimationFrame(() => e.target.select())
            }}
            onBlur={commitLength}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                commitLength()
              } else if (e.key === 'Escape') {
                setDraft(null)
                ;(e.target as HTMLInputElement).blur()
              }
            }}
            disabled={disabled}
            className={cn(
              'h-6 w-16 rounded-md border border-border bg-[var(--surface-2)] px-1.5 text-right font-mono text-xs tabular-nums text-foreground/80',
              'focus:border-mode/60 focus:outline-none focus:ring-1 focus:ring-mode/40',
              disabled && 'opacity-40 pointer-events-none',
            )}
          />
          {/* (правка 894) Бейдж — целые секунды; реальные кадры в подсказке. */}
          <Badge
            variant="secondary"
            className="text-xs"
            title={t("Фактически: {{p1}} с · {{p2}} кадров", { p1: (currentFrames / fps).toFixed(2), p2: currentFrames })}
          >
            {curSec} {' '}{t("с")}
          </Badge>
        </span>
      </Label>
      {/* (правка UI-M2) Тот же тонкий Radix-слайдер, что и у остальных
          параметров, вместо толстого системного range. */}
      <Slider
        value={[Math.min(curSec, secMax)]}
        min={secMin}
        max={secMax}
        step={1}
        onValueChange={([v]) => setVideoLength(framesForSec(v))}
        disabled={disabled}
        title={t("Ползунок: до {{p1}} с. Дольше — введите число в поле слева.", { p1: secMax })}
        className="py-1"
      />
    </div>
  )
}

/* ──────────────── SeedBlock ──────────────────── */

export function SeedBlock({ disabled }: { disabled?: boolean }) {
  const { t } = useTranslation() // (правка 955)

  const seed = useGenStore((s) => s.video.seed)
  const setSeed = useGenStore((s) => s.setVideoSeed)

  return (
    <div className="space-y-2">
      <Label className="text-xs text-muted-foreground flex items-center justify-between">
        <span>Seed</span>
        <button
          onClick={() => setSeed(-1)}
          className="p-1 rounded hover:bg-[var(--surface-3)] transition-colors"
          title={t("Случайный seed (-1)")}
        >
          <DicesIcon className="w-4 h-4 text-muted-foreground" />
        </button>
      </Label>
      <Input
        type="number"
        value={seed}
        onChange={(e) => {
          // Промежуточные значения («-», «1e-») дают NaN — поле «залипало»
          // на NaN: рендерилось как строка «NaN» и переставало парситься.
          // Некорректное вводимое значение трактуем как случайный seed.
          // Кламп [0, 2^31): выход за диапазон переполнял INT ComfyUI
          // (noise_seed) и давал непрозрачную ошибку отправки.
          const n = e.target.valueAsNumber
          const MAX_SEED = 2 ** 31 - 1
          if (!Number.isFinite(n)) { setSeed(-1); return }
          setSeed(n < 0 ? -1 : Math.min(Math.trunc(n), MAX_SEED))
        }}
        disabled={disabled}
        className={cn('h-9 bg-[var(--surface-2)] border-border text-sm font-mono')}
      />
    </div>
  )
}
