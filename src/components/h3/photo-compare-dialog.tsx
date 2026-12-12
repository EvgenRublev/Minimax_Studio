'use client'

/**
 * (правка 1305) PhotoCompareDialog — полноэкранное сравнение двух КАРТИНОК
 * «до / после» со слайдером-шторкой. Точный визуальный аналог
 * VideoCompareDialog (правка 728), только без плеерной механики: у картинок
 * нет времени, поэтому нет синхронизации, таймлайна и режимов «Видео/Кадр».
 *
 * Открывается из галереи картинок: Ctrl+клик по двум карточкам → «Сравнить»
 * (или Enter). Левая (A, «до») обрезается по позиции шторки, правая (B)
 * видна целиком; шторку тащат мышью/пальцем, ←/→ сдвигают её на 2 %.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowLeftRightIcon, XIcon } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useTranslation } from 'react-i18next'

/** Минимум, который нужен диалогу от файла галереи. */
export interface ComparePhoto {
  url: string
  filename: string
  subfolder: string
}

interface PhotoCompareDialogProps {
  a: ComparePhoto | null
  b: ComparePhoto | null
  onClose: () => void
}

/** Короткое имя для подписи на кадре: без общего префикса и расширения. */
function shortName(name: string): string {
  return name.replace(/^Minimax_Studio_/i, '').replace(/\.(png|jpe?g|webp|bmp|gif)$/i, '')
}

export function PhotoCompareDialog({ a, b, onClose }: PhotoCompareDialogProps) {
  const { t: tt } = useTranslation()

  const wrapRef = useRef<HTMLDivElement>(null)
  const draggingRef = useRef(false)
  const [split, setSplit] = useState(0.5)

  /* ── Открыли новый набор — шторка в центр ── */
  useEffect(() => {
    setSplit(0.5)
  }, [a?.url, b?.url])

  /* ── Блокируем прокрутку страницы, пока открыто ── */
  useEffect(() => {
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = prev }
  }, [])

  /* ── Клавиатура: Esc — закрыть, ←/→ — двигают шторку ── */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault()
        setSplit((s) => Math.max(0, s - (e.shiftKey ? 0.1 : 0.02)))
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        setSplit((s) => Math.min(1, s + (e.shiftKey ? 0.1 : 0.02)))
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  /* ── Перетаскивание шторки ── */
  const setFromClientX = useCallback((clientX: number) => {
    const el = wrapRef.current
    if (!el) return
    const r = el.getBoundingClientRect()
    if (r.width <= 0) return
    setSplit(Math.max(0, Math.min(1, (clientX - r.left) / r.width)))
  }, [])

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    draggingRef.current = true
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* не критично */ }
    setFromClientX(e.clientX)
  }
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (draggingRef.current) setFromClientX(e.clientX)
  }
  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    draggingRef.current = false
    try { e.currentTarget.releasePointerCapture(e.pointerId) } catch { /* уже отпущен */ }
  }

  if (!a || !b) return null

  const percent = Math.round(split * 1000) / 10

  return createPortal(
    <div className="fixed inset-0 z-[400] flex flex-col bg-black/95 backdrop-blur-sm">
      {/* ── Шапка (раскладка как у видео-диалога) ── */}
      <div className="shrink-0 flex items-center gap-3 px-4 py-2.5 border-b border-white/10">
        <ArrowLeftRightIcon className="w-4 h-4 text-mode shrink-0" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-white leading-tight">{tt("Сравнение до / после")}</p>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-0.5 text-[11px] text-white/60">
            <span className="inline-flex items-center gap-1.5 min-w-0">
              <span className="shrink-0 rounded bg-mark-a/20 border border-mark-a/40 px-1 text-[10px] font-bold text-mark-a">A</span>
              <span className="truncate max-w-[42vw]">{a.filename}</span>
            </span>
            <span className="inline-flex items-center gap-1.5 min-w-0">
              <span className="shrink-0 rounded bg-mark-b/20 border border-mark-b/40 px-1 text-[10px] font-bold text-mark-b">B</span>
              <span className="truncate max-w-[42vw]">{b.filename}</span>
            </span>
          </div>
        </div>
        <div className="hidden sm:block text-[10px] text-white/40 tabular-nums shrink-0">
          {percent.toFixed(1)} %
        </div>
        <button
          type="button"
          onClick={onClose}
          className="p-2 rounded-lg text-white/70 hover:text-white hover:bg-white/10 transition-colors"
          title={tt("Закрыть (Esc)")}
        >
          <XIcon className="w-5 h-5" />
        </button>
      </div>

      {/* ── Кадр со шторкой ── */}
      <div
        ref={wrapRef}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        className="relative flex-1 min-h-0 m-2 sm:m-3 rounded-xl overflow-hidden bg-black select-none touch-none cursor-ew-resize"
        title={tt("Потяните шторку, чтобы сравнить")}
      >
        {/* B — «после», целиком под шторкой */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={b.url}
          alt={b.filename}
          draggable={false}
          className="absolute inset-0 w-full h-full object-contain pointer-events-none"
        />
        {/* A — «до», видна только слева от шторки */}
        <div
          className="absolute inset-0"
          style={{ clipPath: `inset(0 ${(1 - split) * 100}% 0 0)` }}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={a.url}
            alt={a.filename}
            draggable={false}
            className="absolute inset-0 w-full h-full object-contain pointer-events-none"
          />
        </div>

        {/* Подписи A/B прямо на кадре */}
        <span className="absolute top-3 left-3 inline-flex items-center gap-1.5 rounded-md bg-black/60 backdrop-blur-sm px-2 py-1 text-[11px] font-semibold text-mark-a border border-mark-a/40 pointer-events-none">
          <span className="text-[10px]">A</span>
          <span className="max-w-[30vw] truncate text-white/80">{shortName(a.filename)}</span>
        </span>
        <span className="absolute top-3 right-3 inline-flex items-center gap-1.5 rounded-md bg-black/60 backdrop-blur-sm px-2 py-1 text-[11px] font-semibold text-mark-b border border-mark-b/40 pointer-events-none">
          <span className="text-[10px]">B</span>
          <span className="max-w-[30vw] truncate text-white/80">{shortName(b.filename)}</span>
        </span>

        {/* Линия + ручка шторки */}
        <div
          className="absolute inset-y-0 w-px bg-white/90 shadow-[0_0_10px_rgba(0,0,0,0.8)] pointer-events-none"
          style={{ left: `${split * 100}%` }}
        />
        <div
          className={cn(
            'absolute top-1/2 -translate-x-1/2 -translate-y-1/2 w-10 h-10 rounded-full bg-white text-black',
            'flex items-center justify-center shadow-2xl pointer-events-none',
          )}
          style={{ left: `${split * 100}%` }}
        >
          <ArrowLeftRightIcon className="w-5 h-5" />
        </div>
      </div>

      {/* ── Подсказка ── */}
      <div className="shrink-0 px-3 sm:px-4 pb-3 pt-1">
        <p className="text-[10px] text-white/40 leading-tight">
          {tt("Тяните шторку мышью · ← и → сдвигают шторку (Shift — крупнее) · Esc — закрыть")}
        </p>
      </div>
    </div>,
    document.body,
  )
}
