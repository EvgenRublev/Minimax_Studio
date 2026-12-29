/**
 * trim-frames (правка 1434) — кадровая арифметика точной обрезки видео.
 *
 * Пользователь выбирает не «секунды с плавающей запятой», а номера кадров:
 * startFrame включается в результат, endFrame — исключительная граница
 * (тот же смысл у ffmpeg trim=end_frame). Всё, что показывают поля «Первый
 * кадр» / «Последний кадр», считается от этих чисел, поэтому маркер не
 * может уехать после отпускания.
 *
 * Модуль чистый (без fs/сервера) — его импортируют и диалог, и trim-роут,
 * и офлайн-тест scripts/trim-frames-test.mjs.
 */

export interface TrimFramePlan {
  /** Первый включённый кадр исходника. */
  startFrame: number
  /** Граница после последнего включённого кадра (не входит в результат). */
  endFrame: number
  /** Число кадров результата: endFrame − startFrame. */
  frames: number
  fps: number
  startSec: number
  endSec: number
}

/** Проверить/посчитать точный кадровый план. null — диапазон некорректен. */
export function exactTrimPlan(startFrame: number, endFrame: number, fps: number): TrimFramePlan | null {
  if (!Number.isInteger(startFrame) || !Number.isInteger(endFrame)) return null
  if (!(Number.isFinite(fps) && fps > 0)) return null
  if (startFrame < 0 || endFrame <= startFrame) return null
  return {
    startFrame,
    endFrame,
    frames: endFrame - startFrame,
    fps,
    startSec: startFrame / fps,
    endSec: endFrame / fps,
  }
}

/** Первый кадр: 0 ≤ startFrame ≤ endFrame−1. Округление — к ближайшему кадру. */
export function clampTrimStartFrame(frame: number, endFrame: number, totalFrames: number): number {
  const hi = Math.max(0, Math.min(Math.round(endFrame) - 1, Math.round(totalFrames) - 1))
  const n = Number.isFinite(frame) ? Math.round(frame) : 0
  return Math.max(0, Math.min(n, hi))
}

/** Граница конца (исключительная): startFrame+1 ≤ endFrame ≤ totalFrames. */
export function clampTrimEndFrame(frame: number, startFrame: number, totalFrames: number): number {
  const lo = Math.round(startFrame) + 1
  const n = Number.isFinite(frame) ? Math.round(frame) : lo
  return Math.max(lo, Math.min(n, Math.round(totalFrames)))
}

/**
 * Фильтры ffmpeg для точного реза [startFrame, endFrame):
 *  • видео выбирается по номерам кадров, а не по округлённым секундам;
 *  • звук режется по тем же границам во времени и начинается с нуля.
 */
export function exactTrimFilters(plan: Pick<TrimFramePlan, 'startFrame' | 'endFrame' | 'startSec' | 'endSec'>): {
  vf: string
  af: string
} {
  return {
    vf: `trim=start_frame=${plan.startFrame}:end_frame=${plan.endFrame},setpts=PTS-STARTPTS`,
    af: `atrim=start=${plan.startSec.toFixed(6)}:end=${plan.endSec.toFixed(6)},asetpts=PTS-STARTPTS`,
  }
}
