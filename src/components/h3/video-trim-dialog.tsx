'use client'

/**
 * VideoTrimDialog — мини-видеоредактор для обрезки видео.
 *
 * Показывает видео, таймлайн с двумя маркерами (начало / конец),
 * кнопку проигрывания и «Обрезать и сохранить».
 * После обрезки — новый файл в галерее с бейджем «Edited».
 *
 * (правка 1434) Пользователь выбирает НОМЕРА КАДРОВ, а не «секунды, которые
 * потом снапнутся»: startFrame включается, endFrame — исключительная граница.
 * Все подписи, маркеры и запрос на сервер считаются от этих двух чисел.
 * Раньше после отпускания маркера диалог спрашивал план и переставлял конец
 * на сетку латента (17k+5, до ±9 кадров) — ползунок «убегал» с выбранного кадра.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from '@/lib/toast'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  ScissorsIcon,
  PlayIcon,
  PauseIcon,
  CheckIcon,
  Loader2Icon,
  MinusIcon,
  PlusIcon,
} from 'lucide-react'
import { useGalleryRefresh } from '@/lib/gallery-refresh-store' // (правка 474)
import type { VideoGalleryFile } from './video-gallery-grid'
import { useTranslation } from 'react-i18next' // (правка 955)
import { clampTrimEndFrame, clampTrimStartFrame } from '@/lib/trim-frames'

interface VideoTrimDialogProps {
  file: VideoGalleryFile | null
  open: boolean
  onOpenChange: (open: boolean) => void
  onDone?: () => void // refresh gallery
}

/** Время с точностью до миллисекунды: по кадру видно, где именно граница. */
function fmt(sec: number): string {
  if (!isFinite(sec) || sec < 0) return '0:00.000'
  const totalMs = Math.round(sec * 1000)
  const m = Math.floor(totalMs / 60_000)
  const s = Math.floor((totalMs % 60_000) / 1000)
  const ms = totalMs % 1000
  return `${m}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`
}

/**
 * Число-кадр с черновиком: пока поле в фокусе, можно стереть и набрать новое,
 * не прыгая в 0. Значение коммитится по Enter/уходу и зажимается в [min, max].
 */
function FrameInput({
  value,
  min,
  max,
  label,
  onChange,
  disabled,
}: {
  value: number
  min: number
  max: number
  label: string
  onChange: (value: number) => void
  disabled?: boolean
}) {
  const [draft, setDraft] = useState(String(value))
  useEffect(() => { setDraft(String(value)) }, [value])

  const commit = () => {
    const n = Number(draft.replace(',', '.'))
    if (!Number.isFinite(n)) {
      setDraft(String(value))
      return
    }
    const v = Math.max(min, Math.min(max, Math.round(n)))
    setDraft(String(v))
    if (v !== value) onChange(v)
  }

  return (
    <Input
      type="number"
      inputMode="numeric"
      min={min}
      max={max}
      step={1}
      value={draft}
      disabled={disabled}
      aria-label={label}
      title={label}
      className="h-7 w-[4.75rem] px-1.5 py-0 text-center font-mono text-[11px]"
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          e.currentTarget.blur()
        }
      }}
    />
  )
}

export function VideoTrimDialog({ file, open, onOpenChange, onDone }: VideoTrimDialogProps) {
  const { t: tt } = useTranslation() // (правка 955)

  const videoRef = useRef<HTMLVideoElement>(null)
  const [current, setCurrent] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [saving, setSaving] = useState(false)
  const [dragging, setDragging] = useState<'start' | 'end' | null>(null)
  const timelineRef = useRef<HTMLDivElement>(null)

  /**
   * (правка 1434) Паспорт ролика от ffprobe: fps и фактическое число кадров.
   * Пока он не пришёл, таймлайн пуст — выбирать «примерные» секунды нельзя.
   */
  const [meta, setMeta] = useState<{ fps: number; totalFrames: number } | null>(null)
  const [metaLoading, setMetaLoading] = useState(false)
  const [metaError, setMetaError] = useState('')
  const [reloadKey, setReloadKey] = useState(0)

  /** [startFrame, endFrame): первый кадр включается, endFrame уже не входит. */
  const [startFrame, setStartFrame] = useState(0)
  const [endFrame, setEndFrame] = useState(0)

  // Reset when file changes or dialog opens
  useEffect(() => {
    if (open && file) {
      setCurrent(0)
      setPlaying(false)
      setDragging(null)
      setMeta(null)
      setMetaError('')
      setStartFrame(0)
      setEndFrame(0)
    }
  }, [open, file])

  /**
   * (правка 1434) Где-то один раз на открытие берём у сервера реальные fps и
   * число кадров. Ответ планировщика больше НЕ двигает маркеры: startFrame и
   * endFrame остаются ровно теми, что выбрал пользователь.
   */
  useEffect(() => {
    if (!open || !file) return
    let cancelled = false
    setMetaLoading(true)
    setMetaError('')
    void (async () => {
      try {
        const res = await fetch('/api/comfy/trim', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            filename: file.filename,
            subfolder: file.subfolder,
            plan: true,
          }),
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok || data?.plan !== true) {
          throw new Error(typeof data?.error === 'string' && data.error ? data.error : 'trim-plan')
        }
        const fps = Number(data.fps)
        const totalFrames = Number(data.totalFrames)
        if (!(Number.isFinite(fps) && fps > 0)
          || !(Number.isInteger(totalFrames) && totalFrames > 0)) {
          throw new Error('bad-frame-info')
        }
        if (cancelled) return
        setMeta({ fps, totalFrames })
        setStartFrame(0)
        setEndFrame(totalFrames)
      } catch (err: unknown) {
        if (!cancelled) setMetaError(err instanceof Error ? err.message : String(err))
      } finally {
        if (!cancelled) setMetaLoading(false)
      }
    })()
    return () => { cancelled = true }
  }, [open, file, reloadKey])

  const fps = meta?.fps ?? 0
  const totalFrames = meta?.totalFrames ?? 0
  const trimStart = fps > 0 ? startFrame / fps : 0
  const trimEnd = fps > 0 ? endFrame / fps : 0
  const duration = fps > 0 ? totalFrames / fps : 0
  const selectedFrames = Math.max(0, endFrame - startFrame)
  const selectedDuration = Math.max(0, trimEnd - trimStart)

  const handleTimeUpdate = useCallback(() => {
    const v = videoRef.current
    if (v) setCurrent(v.currentTime)
  }, [])

  /**
   * Показать конкретный кадр. Ставим время на середину кадра, а не на его
   * границу: так браузер не промахивается на кадр из-за округления.
   */
  const seekFrame = useCallback((frame: number, pause = true) => {
    const v = videoRef.current
    if (!v || !meta) return
    if (pause) {
      if (!v.paused) v.pause()
      setPlaying(false)
    }
    const n = Math.max(0, Math.min(meta.totalFrames - 1, Math.round(frame)))
    const t = (n + 0.5) / meta.fps
    try { v.currentTime = t } catch { /* ещё не готово — timeupdate догонит */ }
    setCurrent(t)
  }, [meta])

  const togglePlay = useCallback(() => {
    const v = videoRef.current
    if (!v || !meta) return
    if (v.paused) {
      // If outside the selected range, start from its first frame.
      if (v.currentTime < trimStart || v.currentTime >= trimEnd - 0.5 / fps) {
        v.currentTime = (startFrame + 0.5) / fps
      }
      v.play().catch(() => {})
      setPlaying(true)
    } else {
      v.pause()
      setPlaying(false)
    }
  }, [meta, trimStart, trimEnd, fps, startFrame])

  // Pause when reaching trimEnd during preview (endFrame is exclusive).
  useEffect(() => {
    if (playing && meta && current >= trimEnd - 0.5 / fps) {
      videoRef.current?.pause()
      setPlaying(false)
    }
  }, [current, playing, meta, trimEnd, fps])

  const handleSeek = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    const el = timelineRef.current
    const v = videoRef.current
    if (!el || !v || !meta) return
    const rect = el.getBoundingClientRect()
    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
    const frame = Math.max(0, Math.min(meta.totalFrames - 1, Math.floor(pct * meta.totalFrames)))
    // Клик по таймлайну — только перемотка; воспроизведение не сбиваем.
    seekFrame(frame, v.paused)
  }, [meta, seekFrame])

  const handleTrimDrag = useCallback((e: React.MouseEvent) => {
    if (!dragging || !meta) return
    const el = timelineRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
    // Граница маркера — номер кадра: округляем к ближайшей, а не к секундам.
    const frame = Math.round(pct * meta.totalFrames)
    if (dragging === 'start') {
      const nf = clampTrimStartFrame(frame, endFrame, meta.totalFrames)
      setStartFrame(nf)
      seekFrame(nf)
    } else {
      const nf = clampTrimEndFrame(frame, startFrame, meta.totalFrames)
      setEndFrame(nf)
      seekFrame(nf - 1) // последний ВКЛЮЧЁННЫЙ кадр, а не первый исключённый
    }
  }, [dragging, meta, startFrame, endFrame, seekFrame])

  useEffect(() => {
    if (!dragging) return
    const onMove = (e: MouseEvent) => handleTrimDrag(e as unknown as React.MouseEvent)
    const onUp = () => setDragging(null)
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [dragging, handleTrimDrag])

  const applyStartFrame = useCallback((value: number) => {
    if (!meta) return
    const nf = clampTrimStartFrame(value, endFrame, meta.totalFrames)
    setStartFrame(nf)
    seekFrame(nf)
  }, [meta, endFrame, seekFrame])

  /** value — исключительная граница endFrame; превью — её последний включённый кадр. */
  const applyEndFrame = useCallback((value: number) => {
    if (!meta) return
    const nf = clampTrimEndFrame(value, startFrame, meta.totalFrames)
    setEndFrame(nf)
    seekFrame(nf - 1)
  }, [meta, startFrame, seekFrame])

  const handleSave = useCallback(async () => {
    if (!file || !meta || saving) return
    if (endFrame - startFrame < 1) {
      toast.error(tt("Диапазон слишком короткий"))
      return
    }
    setSaving(true)
    try {
      const res = await fetch('/api/comfy/trim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filename: file.filename,
          subfolder: file.subfolder,
          // (правка 1434) Только кадры. Сервер режет ровно [startFrame, endFrame).
          startFrame,
          endFrame,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || 'Ошибка обрезки')
      toast.success(tt("Обрезано: {{p1}} → {{p2}} ({{p3}} с)", { p1: fmt(trimStart), p2: fmt(trimEnd), p3: data.duration })
        + ` · ${Number(data.frames) || selectedFrames} ${tt("кадров")}`)
      // (правка 474) Глобальный сигнал обновления: onDone → load() без
      // include_hot не видел свежий файл — files-роут пропускает «горячие»
      // файлы младше 4 секунд. bump запускает во всех галереях серию
      // отложенных загрузок + fast-track с include_hot — обрезанный файл
      // появляется сразу, без ручного обновления.
      useGalleryRefresh.getState().bump()
      onOpenChange(false)
      onDone?.()
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : tt("Ошибка"))
    } finally {
      setSaving(false)
    }
  }, [file, meta, saving, startFrame, endFrame, trimStart, trimEnd, selectedFrames, onOpenChange, onDone, tt])

  // Percentages for the timeline
  const startPct = totalFrames > 0 ? (startFrame / totalFrames) * 100 : 0
  const endPct = totalFrames > 0 ? (endFrame / totalFrames) * 100 : 100
  const currentPct = duration > 0 ? (current / duration) * 100 : 0
  const currentFrame = meta
    ? Math.max(0, Math.min(meta.totalFrames - 1, Math.floor(current * meta.fps + 1e-6)))
    : 0

  if (!file) return null

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* (правка 1424) окно обрезки было 520px — превью ~290px по высоте,
          невозможно разглядеть кадр на границе. Даём видео до 1100px. */}
      <DialogContent className="sm:max-w-[min(1100px,94vw)] max-h-[94vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-sm">
            <ScissorsIcon className="w-4 h-4 text-mode" />
            {' '}{tt("Обрезка видео")}
          </DialogTitle>
          <DialogDescription className="text-xs">
            {tt("Перетащите маркеры на таймлайне, чтобы выбрать диапазон. Кнопка ▶ проигрывает только выбранный фрагмент.")}
            {' '}
            {tt("Границы — точно по выбранным кадрам: тяните маркеры, вводите номер или шагайте по одному кадру.")}
          </DialogDescription>
        </DialogHeader>

        {/* Video player */}
        <div className="relative rounded-lg overflow-hidden bg-black aspect-video">
          <video
            ref={videoRef}
            src={file.url}
            className="w-full h-full object-contain"
            onTimeUpdate={handleTimeUpdate}
            onEnded={() => setPlaying(false)}
            playsInline
          />
          {meta && (
            <div className="pointer-events-none absolute left-2 top-2 rounded bg-black/65 px-1.5 py-0.5 font-mono text-[10px] text-white/90">
              {tt("Кадр")} {currentFrame} / {meta.totalFrames - 1}
            </div>
          )}
        </div>

        {/* Timeline with trim handles */}
        <div className="mt-3 space-y-1">
          <div
            ref={timelineRef}
            className="relative h-8 rounded-md bg-[var(--surface-3)] cursor-pointer select-none"
            onClick={handleSeek}
          >
            {meta && (
              <>
                {/* Selected range highlight */}
                <div
                  className="absolute top-0 h-full rounded-md bg-mode/20 border-x-2 border-mode/60"
                  style={{ left: `${startPct}%`, width: `${Math.max(0, endPct - startPct)}%` }}
                />
                {/* Playhead */}
                <div
                  className="absolute top-0 h-full w-0.5 bg-white/80 pointer-events-none"
                  style={{ left: `${currentPct}%` }}
                />
                {/* Start handle */}
                <div
                  className="absolute top-0 h-full w-3 -ml-1.5 cursor-ew-resize z-10 flex items-center justify-center"
                  style={{ left: `${startPct}%` }}
                  onMouseDown={(e) => { e.stopPropagation(); e.preventDefault(); setDragging('start') }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="w-2.5 h-5 rounded-sm bg-mode border border-white/70 shadow" />
                </div>
                {/* End handle */}
                <div
                  className="absolute top-0 h-full w-3 -ml-1.5 cursor-ew-resize z-10 flex items-center justify-center"
                  style={{ left: `${endPct}%` }}
                  onMouseDown={(e) => { e.stopPropagation(); e.preventDefault(); setDragging('end') }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="w-2.5 h-5 rounded-sm bg-mode border border-white/70 shadow" />
                </div>
              </>
            )}
          </div>

          {/* Time labels */}
          <div className="flex justify-between text-[10px] text-muted-foreground font-mono">
            <span>0:00</span>
            <span className="text-mode">{fmt(trimStart)} → {fmt(trimEnd)}</span>
            <span>{fmt(duration)}</span>
          </div>

          {metaLoading && (
            <div className="text-[10px] text-muted-foreground">{tt("Загружаю кадры…")}</div>
          )}
          {metaError && (
            <div className="flex items-center gap-2 text-[11px] text-destructive">
              <span>{tt("Не удалось определить кадры видео")}: {metaError}</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-6 px-2 text-[10px]"
                onClick={() => setReloadKey((k) => k + 1)}
              >
                {tt("Повторить")}
              </Button>
            </div>
          )}

          {meta && (
            <>
              {/* (правка 1434) Точный выбор по номерам кадров: поле + шаг ±1. */}
              <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 pt-1 text-[11px]">
                <div className="flex items-center gap-1">
                  <span className="text-muted-foreground">{tt("Первый кадр")}</span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 w-7 p-0"
                    title={tt("Шаг границы на кадр назад")}
                    aria-label={tt("Шаг границы на кадр назад")}
                    disabled={startFrame <= 0}
                    onClick={() => applyStartFrame(startFrame - 1)}
                  >
                    <MinusIcon className="w-3 h-3" />
                  </Button>
                  <FrameInput
                    value={startFrame}
                    min={0}
                    max={Math.max(0, endFrame - 1)}
                    label={tt("Первый кадр")}
                    onChange={applyStartFrame}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 w-7 p-0"
                    title={tt("Шаг границы на кадр вперёд")}
                    aria-label={tt("Шаг границы на кадр вперёд")}
                    disabled={startFrame >= endFrame - 1}
                    onClick={() => applyStartFrame(startFrame + 1)}
                  >
                    <PlusIcon className="w-3 h-3" />
                  </Button>
                </div>

                <div className="flex items-center gap-1">
                  <span className="text-muted-foreground">{tt("Последний кадр")}</span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 w-7 p-0"
                    title={tt("Шаг границы на кадр назад")}
                    aria-label={tt("Шаг границы на кадр назад")}
                    disabled={endFrame - 1 <= startFrame}
                    onClick={() => applyEndFrame(endFrame - 1)}
                  >
                    <MinusIcon className="w-3 h-3" />
                  </Button>
                  <FrameInput
                    value={Math.max(0, endFrame - 1)}
                    min={startFrame}
                    max={Math.max(0, totalFrames - 1)}
                    label={tt("Последний кадр")}
                    onChange={(last) => applyEndFrame(last + 1)}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 w-7 p-0"
                    title={tt("Шаг границы на кадр вперёд")}
                    aria-label={tt("Шаг границы на кадр вперёд")}
                    disabled={endFrame >= totalFrames}
                    onClick={() => applyEndFrame(endFrame + 1)}
                  >
                    <PlusIcon className="w-3 h-3" />
                  </Button>
                </div>
              </div>

              <div className="text-[10px] text-muted-foreground">
                {tt("В файл попадёт:")}{' '}
                <span className="font-mono text-foreground">
                  {tt("кадры")} {startFrame}–{endFrame - 1} · {selectedFrames} {tt("кадров")}
                </span>
                {' · '}
                <span className="font-mono text-foreground">
                  {fmt(trimStart)} → {fmt(trimEnd)}
                </span>
                {' · '}{fps.toFixed(3).replace(/0+$/, '').replace(/\.$/, '')} {tt("кадр/с")}
              </div>
            </>
          )}
        </div>

        {/* Controls */}
        <div className="flex items-center gap-2 mt-2">
          <Button
            variant="outline"
            size="sm"
            onClick={togglePlay}
            disabled={!meta}
            className="h-8 px-3 gap-1.5 text-xs"
          >
            {playing ? <PauseIcon className="w-3.5 h-3.5" /> : <PlayIcon className="w-3.5 h-3.5" />}
            {playing ? tt("Пауза") : tt("Превью")}
          </Button>

          <div className="flex-1" />

          <span className="text-[10px] text-muted-foreground">
            {tt("Фрагмент:")}{' '} <span className="text-foreground font-medium">{selectedDuration.toFixed(3)} {' '}{tt("с")}</span>
          </span>

          <Button
            size="sm"
            onClick={() => void handleSave()}
            disabled={saving || !meta || selectedFrames < 1}
            className="h-8 px-4 gap-1.5 bg-[var(--primary)] hover:brightness-95 text-primary-foreground border-0 text-xs font-medium"
          >
            {saving ? (
              <Loader2Icon className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <CheckIcon className="w-3.5 h-3.5" />
            )}
            {saving ? tt("Сохранение…") : tt("Обрезать и сохранить")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
