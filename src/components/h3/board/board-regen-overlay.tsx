'use client'
/**
 * (правка 1236) Оверлей перегенерации на медиа-карточке Доски.
 *
 * Пока «свой» прогон (элемент общей очереди с нашим clientToken) жив, карточка
 * показывает НЕ старый кадр, а текущий прогон: спиннер/процент/живой кадр с
 * того же `/api/comfy/preview`, что использует живая карточка в галерее. Так
 * пользователь видит прогресс прямо там, где нажал кнопку.
 */
import { useEffect, useState } from 'react'
import { Loader2Icon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useGenQueue } from '@/lib/gen-queue-store'

export function BoardRegenOverlay({
  token,
  onNatural,
}: {
  token: string
  /**
   * (правка 1241) когда кадр прогона раскодирован — карточка подгоняется под
   * ЕГО настоящую пропорцию тем же механизмом, что у обычного кадра
   * (applyNatural из правки 1223). Иначе карточка остаётся в пропорции старого
   * файла, а `object-fit: contain` рисует по бокам пустые поля.
   */
  onNatural?: (w: number, h: number) => void
}) {
  const { t: tt } = useTranslation()
  const q = useGenQueue((s) => s.items.find((i) => i.clientToken === token))
  const promptId = q?.promptId ?? null

  const [preview, setPreview] = useState<{ url: string; mime: string; step: number; total: number } | null>(null)
  useEffect(() => {
    setPreview(null)
    if (!promptId) return
    let cancelled = false
    const poll = async () => {
      try {
        const res = await fetch(`/api/comfy/preview?prompt_id=${encodeURIComponent(promptId)}&_t=${Date.now()}`)
        if (!res.ok) return
        const data = await res.json() as {
          preview?: { image?: string; mime?: string; step?: number; total?: number }
        }
        const img = data.preview?.image
        if (!cancelled && img) {
          setPreview({
            url: img,
            mime: typeof data.preview?.mime === 'string' ? data.preview.mime : 'image/webp',
            step: typeof data.preview?.step === 'number' ? data.preview.step : 0,
            total: typeof data.preview?.total === 'number' ? data.preview.total : 0,
          })
        }
      } catch { /* превью ещё не готово */ }
    }
    void poll()
    const timer = setInterval(() => void poll(), 1200)
    return () => { cancelled = true; clearInterval(timer) }
  }, [promptId])

  if (!q) {
    // элемент очереди ещё не появился (или уже удалён до финала) — ждём молча
    return (
      <div className="board-card__regen">
        {/* (правка 1248) размеры оверлея — в CSS и через --regen-k карточки */}
        <Loader2Icon className="board-card__regen-spin" />
      </div>
    )
  }

  const pct = q.progressMax > 0 ? Math.min(100, Math.round((q.progressValue / q.progressMax) * 100)) : 0
  const isVideo = preview?.mime.startsWith('video/')

  return (
    <div className="board-card__regen">
      {preview ? (
        isVideo ? (
          <video
            src={preview.url}
            autoPlay
            loop
            muted
            playsInline
            className="board-card__regen-media"
            onLoadedMetadata={(e) => {
              const v = e.currentTarget
              if (v.videoWidth > 0 && v.videoHeight > 0) onNatural?.(v.videoWidth, v.videoHeight)
            }}
          />
        ) : (
          <img
            src={preview.url}
            alt={tt('Превью генерации')}
            className="board-card__regen-media"
            draggable={false}
            onLoad={(e) => {
              const el = e.currentTarget
              if (el.naturalWidth > 0 && el.naturalHeight > 0) onNatural?.(el.naturalWidth, el.naturalHeight)
            }}
          />
        )
      ) : (
        <div className="board-card__regen-wait">
          {/* (правка 1238) колёсико процесса было 28 px — на большой карточке
              оно терялось. (правка 1248) размер колёсика, статуса и полосы
              теперь считается от размера карточки (--regen-k) */}
          <Loader2Icon className="board-card__regen-spin" />
          <span className="board-card__regen-status">
            {q.status === 'submitting' ? tt('Отправка…') : q.status === 'queued' ? tt('В очереди') : tt('Генерация…')}
          </span>
        </div>
      )}

      <div className="board-card__regen-badge">
        <Loader2Icon className="board-card__regen-badge-spin" />
        {tt('Перегенерация')}
      </div>
      <div className="board-card__regen-foot">
        <span>{preview && preview.total > 0 ? tt('шаг {{p1}}/{{p2}}', { p1: preview.step, p2: preview.total }) : '…'}</span>
        <span>{pct}%</span>
      </div>
      <div className="board-card__regen-bar" style={{ width: `${pct}%` }} />
    </div>
  )
}
