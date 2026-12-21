'use client'

/**
 * VideoTrimDialog — мини-видеоредактор для обрезки видео.
 *
 * Показывает видео, таймлайн с двумя маркерами (начало / конец),
 * кнопку проигрывания и «Обрезать и сохранить».
 * После обрезки — новый файл в галерее с бейджем «Edited».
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
import { ScissorsIcon, PlayIcon, PauseIcon, CheckIcon, Loader2Icon } from 'lucide-react'
import { useGalleryRefresh } from '@/lib/gallery-refresh-store' // (правка 474)
import type { VideoGalleryFile } from './video-gallery-grid'
import { useTranslation } from 'react-i18next' // (правка 955)

interface VideoTrimDialogProps {
  file: VideoGalleryFile | null
  open: boolean
  onOpenChange: (open: boolean) => void
  onDone?: () => void // refresh gallery
}

function fmt(sec: number): string {
  if (!isFinite(sec) || sec < 0) return '0:00'
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  const ms = Math.round((sec % 1) * 10)
  return `${m}:${String(s).padStart(2, '0')}.${ms}`
}

export function VideoTrimDialog({ file, open, onOpenChange, onDone }: VideoTrimDialogProps) {
  const { t: tt } = useTranslation() // (правка 955)

  const videoRef = useRef<HTMLVideoElement>(null)
  const [duration, setDuration] = useState(0)
  const [current, setCurrent] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [trimStart, setTrimStart] = useState(0)
  const [trimEnd, setTrimEnd] = useState(0)
  const [saving, setSaving] = useState(false)
  const [dragging, setDragging] = useState<'start' | 'end' | null>(null)
  const timelineRef = useRef<HTMLDivElement>(null)
  /** (правка 1424) фактические границы/кадры после снапа латента */
  const [trimPlan, setTrimPlan] = useState<{ start: number; end: number; frames: number } | null>(null)

  // Reset when file changes or dialog opens
  useEffect(() => {
    if (open && file) {
      setTrimStart(0)
      setTrimEnd(0) // will be set on metadata load
      setCurrent(0)
      setPlaying(false)
      setTrimPlan(null)
    }
  }, [open, file])

  const handleLoadedMetadata = useCallback(() => {
    const v = videoRef.current
    if (v && v.duration > 0) {
      setDuration(v.duration)
      setTrimEnd(v.duration)
    }
  }, [])

  const handleTimeUpdate = useCallback(() => {
    const v = videoRef.current
    if (v) setCurrent(v.currentTime)
  }, [])

  const togglePlay = useCallback(() => {
    const v = videoRef.current
    if (!v) return
    if (v.paused) {
      // If at or past trimEnd, jump to trimStart
      if (v.currentTime >= trimEnd - 0.05) v.currentTime = trimStart
      v.play().catch(() => {})
      setPlaying(true)
    } else {
      v.pause()
      setPlaying(false)
    }
  }, [trimStart, trimEnd])

  // Pause when reaching trimEnd during preview
  useEffect(() => {
    if (playing && current >= trimEnd - 0.05) {
      videoRef.current?.pause()
      setPlaying(false)
    }
  }, [current, playing, trimEnd])

  const handleSeek = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    const el = timelineRef.current
    const v = videoRef.current
    if (!el || !v || duration === 0) return
    const rect = el.getBoundingClientRect()
    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
    v.currentTime = pct * duration
    setCurrent(pct * duration)
  }, [duration])

  // (правка 474) Кадр под маркером во время перетаскивания: видео встаёт
  // на позицию маркера и на паузу — видно, что именно попадёт в обрезок.
  const seekPreview = useCallback((t: number) => {
    const v = videoRef.current
    if (!v) return
    if (!v.paused) v.pause()
    setPlaying(false)
    v.currentTime = t
    setCurrent(t)
  }, [])

  const handleTrimDrag = useCallback((e: React.MouseEvent) => {
    if (!dragging) return
    const el = timelineRef.current
    if (!el || duration === 0) return
    setTrimPlan(null)
    const rect = el.getBoundingClientRect()
    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
    const t = pct * duration
    if (dragging === 'start') {
      const nt = Math.min(t, trimEnd - 0.2)
      setTrimStart(nt)
      seekPreview(nt) // (правка 474)
    } else {
      const nt = Math.max(t, trimStart + 0.2)
      setTrimEnd(nt)
      // (правка 1424) граница end исключительная: кадр ровно на ней уже не
      // попадёт в файл. На 1 мс левее — последний включённый кадр (как V1).
      seekPreview(Math.max(trimStart, nt - 0.001))
    }
  }, [dragging, duration, trimStart, trimEnd, seekPreview])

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

  // (правка 1424) После отпускания маркера спрашиваем сервер, какие границы
  // реально будут в файле. При наличии .latent trim снапается на сетку
  // 17k+5 — до 9 кадров в любую сторону. Раньше диалог показывал запрошенный
  // конец, а в сохранённом файле кадров было больше/меньше. Теперь маркеры и
  // превью переставляются на фактические границы, и рядом видно число кадров.
  useEffect(() => {
    if (!open || !file || dragging) return
    if (!(duration > 0) || !(trimEnd - trimStart >= 0.2)) return
    let cancelled = false
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const res = await fetch('/api/comfy/trim', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              filename: file.filename,
              subfolder: file.subfolder,
              start: trimStart,
              end: trimEnd,
              plan: true,
            }),
          })
          const data = await res.json().catch(() => ({}))
          if (cancelled || !res.ok || data?.plan !== true) return
          const ps = Number(data.start)
          const pe = Number(data.end)
          const fr = Number(data.frames)
          if (!Number.isFinite(ps) || !Number.isFinite(pe)) return
          const frames = Number.isFinite(fr) && fr > 0 ? Math.round(fr) : null
          if (Math.abs(ps - trimStart) > 0.0005 || Math.abs(pe - trimEnd) > 0.0005) {
            setTrimStart(ps)
            setTrimEnd(pe)
            seekPreview(Math.max(ps, pe - 0.001))
          }
          setTrimPlan(frames ? { start: ps, end: pe, frames } : null)
        } catch { /* сеть не критична: обрезка пойдёт как раньше */ }
      })()
    }, 160)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [open, file, dragging, trimStart, trimEnd, duration, seekPreview])

  const handleSave = useCallback(async () => {
    if (!file || saving) return
    if (trimStart >= trimEnd - 0.1) {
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
          // (правка 1424) не округляем до сотых: иначе уже снапнутая граница
          // могла сместиться и план пересчитался бы не туда.
          start: Math.round(trimStart * 1000) / 1000,
          end: Math.round(trimEnd * 1000) / 1000,
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Ошибка обрезки')
      toast.success(tt("Обрезано: {{p1}} → {{p2}} ({{p3}} с)", { p1: fmt(trimStart), p2: fmt(trimEnd), p3: data.duration })
        /* (правка 1300) честная пометка: латент сохранён → Refine обрезки будет
           lossless; snapped — границы подвинули к сетке 17 кадров. */
        + (data.latent_preserved ? tt(' · сырой латент сохранён') : '')
        + (data.snapped ? tt(' · границы выровнены по сетке латента') : ''))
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
  }, [file, saving, trimStart, trimEnd, onOpenChange, onDone])

  // Percentages for the timeline
  const startPct = duration > 0 ? (trimStart / duration) * 100 : 0
  const endPct = duration > 0 ? (trimEnd / duration) * 100 : 100
  const currentPct = duration > 0 ? (current / duration) * 100 : 0
  const selectedDuration = Math.max(0, trimEnd - trimStart)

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
          </DialogDescription>
        </DialogHeader>

        {/* Video player */}
        <div className="relative rounded-lg overflow-hidden bg-black aspect-video">
          <video
            ref={videoRef}
            src={file.url}
            className="w-full h-full object-contain"
            onLoadedMetadata={handleLoadedMetadata}
            onTimeUpdate={handleTimeUpdate}
            onEnded={() => setPlaying(false)}
            playsInline
          />
        </div>

        {/* Timeline with trim handles */}
        <div className="mt-3 space-y-1">
          <div
            ref={timelineRef}
            className="relative h-8 rounded-md bg-[var(--surface-3)] cursor-pointer select-none"
            onClick={handleSeek}
          >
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
          </div>

          {/* Time labels */}
          <div className="flex justify-between text-[10px] text-muted-foreground font-mono">
            <span>0:00</span>
            <span className="text-mode">{fmt(trimStart)} → {fmt(trimEnd)}</span>
            <span>{fmt(duration)}</span>
          </div>
          {trimPlan && (
            <div className="text-[10px] text-muted-foreground">
              {tt("В файл попадёт:")}{' '}
              <span className="font-mono text-foreground">
                {trimPlan.start.toFixed(3)} → {trimPlan.end.toFixed(3)} {tt("с")}
              </span>
              {' · '}{trimPlan.frames} {tt("кадров")}
            </div>
          )}
        </div>

        {/* Controls */}
        <div className="flex items-center gap-2 mt-2">
          <Button
            variant="outline"
            size="sm"
            onClick={togglePlay}
            className="h-8 px-3 gap-1.5 text-xs"
          >
            {playing ? <PauseIcon className="w-3.5 h-3.5" /> : <PlayIcon className="w-3.5 h-3.5" />}
            {playing ? tt("Пауза") : tt("Превью")}
          </Button>

          <div className="flex-1" />

          <span className="text-[10px] text-muted-foreground">
            {tt("Фрагмент:")}{' '} <span className="text-foreground font-medium">{selectedDuration.toFixed(1)} {' '}{tt("с")}</span>
          </span>

          <Button
            size="sm"
            onClick={() => void handleSave()}
            disabled={saving || duration === 0 || selectedDuration < 0.2}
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
