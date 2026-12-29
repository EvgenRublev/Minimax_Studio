'use client'

/**
 * (правка 1221, 1223) Видеоплеер карточки «Доски».
 *
 * Нативный `<video controls>` на доске не годится: системная панель из Chromium
 * не попадает ни в тему студии (четыре темы + цвет вкладки), ни в масштаб UI, и
 * перекрывает нижнюю кромку карточки. Здесь — свой компактный плеер в классах
 * `.board-player*`, где бегунок берёт цвет вкладки (`--mode`), а панель —
 * поверхности темы.
 *
 * Поведение по требованиям пользователя:
 *  • видео на доске играет СРАЗУ, по кругу (`loop`) и БЕЗ звука;
 *  • звук включает сам пользователь — ползунком громкости или кнопкой «мич»;
 *  • паузу ставит сам пользователь — пауза ДЕРЖИТСЯ: перерисовка карточки
 *    (например, когда двигают соседний элемент) её не снимает;
 *  • панели управления НЕ ВИДНО, пока карточка не выбрана кликом (правка 1223):
 *    доска — это холст с работами, а не плеер, и постоянные контролы сверху
 *    съедают кадр.
 *
 * Поверхность видео НЕ помечена `data-nogesture`: жест по ней = перенос карточки,
 * а play/pause — кнопка панели (и двойной клик по кадру).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { PauseIcon, PlayIcon, Volume2Icon, VolumeXIcon } from 'lucide-react'
import { cn } from '@/lib/utils'

function fmtTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00'
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  return `${m}:${String(s).padStart(2, '0')}`
}

export function BoardVideoPlayer({
  src,
  poster,
  selected,
  onNatural,
  onBroken,
}: {
  src: string
  poster?: string
  /** карточка выбрана кликом — только тогда показываем панель (правка 1223) */
  selected: boolean
  onNatural: (w: number, h: number) => void
  onBroken: () => void
}) {
  const { t: tt } = useTranslation()
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const trackRef = useRef<HTMLDivElement | null>(null)
  const scrubRef = useRef(false)

  const [playing, setPlaying] = useState(true)
  // старт всегда без звука: иначе Chromium блокирует автовоспроизведение, и
  // карточка при монтаже стоит мёртвой
  const [muted, setMuted] = useState(true)
  const [volume, setVolume] = useState(1)
  const [time, setTime] = useState(0)
  const [duration, setDuration] = useState(0)

  useEffect(() => {
    const v = videoRef.current
    if (!v) return
    v.muted = true
    v.loop = true
    let resume=true,visible=false
    function update(){
      if(!visible || document.hidden || document.querySelector('.bw-modal')){
        if(!v!.paused){resume=true;v!.pause()}
      }else if(resume){
        resume=false
        void v!.play().catch(()=>setPlaying(false))
      }
    }
    const observer=new IntersectionObserver(([entry])=>{visible=entry.isIntersecting;update()})
    observer.observe(v)
    window.addEventListener('h3:board-screen',update)
    document.addEventListener('visibilitychange',update)
    return () => {
      observer.disconnect()
      window.removeEventListener('h3:board-screen',update)
      document.removeEventListener('visibilitychange',update)
      try {
        v.pause()
      } catch {
        /* уже остановлен */
      }
    }
  }, [])

  // У невидимой панели нет тика React. При выделении читаем текущее
  // время из того же <video>, в том числе после ручной паузы.
  useEffect(() => {
    const video = videoRef.current
    if (!selected || !video) {
      scrubRef.current = false
      return
    }
    const syncTime = () => setTime(video.currentTime)
    syncTime()
    video.addEventListener('timeupdate', syncTime)
    return () => video.removeEventListener('timeupdate', syncTime)
  }, [selected])

  const toggle = useCallback(() => {
    const v = videoRef.current
    if (!v) return
    if (v.paused) {
      const p = v.play()
      if (p && typeof p.catch === 'function') p.catch(() => setPlaying(false))
    } else {
      // состояние `playing` обновит событие `pause` — специально здесь молчим,
      // чтобы пауза не «перескакивала» обратно при перерисовке карточки
      v.pause()
    }
  }, [])

  const seekFromPointer = useCallback((clientX: number) => {
    const el = trackRef.current
    const v = videoRef.current
    if (!el || !v || !(v.duration > 0)) return
    const r = el.getBoundingClientRect()
    if (!(r.width > 0)) return
    const ratio = Math.min(1, Math.max(0, (clientX - r.left) / r.width))
    v.currentTime = ratio * v.duration
    setTime(v.currentTime)
  }, [])

  const onTrackDown = (e: React.PointerEvent) => {
    // жест панели не должен превращаться в перенос карточки
    e.stopPropagation()
    scrubRef.current = true
    seekFromPointer(e.clientX)
  }
  const onTrackMove = (e: React.PointerEvent) => {
    if (scrubRef.current) seekFromPointer(e.clientX)
  }
  const onTrackUp = (e: React.PointerEvent) => {
    e.stopPropagation()
    scrubRef.current = false
  }

  const pct = duration > 0 ? Math.min(100, (time / duration) * 100) : 0
  const level = muted ? 0 : volume

  return (
    <div
      className={cn('board-player', selected && 'board-player--active')}
      onDoubleClick={(e) => {
        e.preventDefault()
        e.stopPropagation()
        toggle()
      }}
    >
      <video
        ref={videoRef}
        className="board-player__media"
        src={src}
        poster={poster}
        loop
        muted
        playsInline
        preload="metadata"
        onLoadedMetadata={(e) => {
          const v = e.currentTarget
          if (v.videoWidth) onNatural(v.videoWidth, v.videoHeight)
          setDuration(v.duration || 0)
        }}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onError={onBroken}
      />

      {selected && <div className="board-player__bar" data-nogesture>
        <button type="button" className="board-player__btn" onClick={toggle} title={playing ? tt('Пауза') : tt('Играть')}>
          {playing ? <PauseIcon className="h-3.5 w-3.5" /> : <PlayIcon className="h-3.5 w-3.5" />}
        </button>

        <div
          className="board-player__track"
          ref={trackRef}
          onPointerDown={onTrackDown}
          onPointerMove={onTrackMove}
          onPointerUp={onTrackUp}
          onPointerCancel={onTrackUp}
          role="progressbar"
          aria-label={tt('Позиция воспроизведения')}
          aria-valuenow={Math.round(time)}
          aria-valuemin={0}
          aria-valuemax={Math.round(duration)}
        >
          <span className="board-player__fill" style={{ width: `${pct}%` }} />
        </div>

        <span className="board-player__time ui-num">
          {fmtTime(time)}
          {duration > 0 ? ` / ${fmtTime(duration)}` : ''}
        </span>

        {/* громкость: кнопка «мич» + ползунок. Ползунок всегда снимает mute,
            чтобы жест был предсказуемым: потянул вправо — звук появился */}
        <div className="board-player__vol">
          <button
            type="button"
            className="board-player__btn"
            title={level > 0 ? tt('Выключить звук') : tt('Включить звук')}
            onClick={() => {
              const v = videoRef.current
              const next = level > 0
              setMuted(next)
              if (v) {
                v.muted = next
                if (!next) {
                  v.volume = volume
                  void v.play?.().catch(() => undefined)
                }
              }
            }}
          >
            {level > 0 ? <Volume2Icon className="h-3.5 w-3.5" /> : <VolumeXIcon className="h-3.5 w-3.5" />}
          </button>
          <input
            className="board-player__range"
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={level}
            aria-label={tt('Громкость')}
            title={tt('Громкость')}
            onPointerDown={(e) => e.stopPropagation()}
            onChange={(e) => {
              const v = videoRef.current
              const next = Number(e.target.value) || 0
              setVolume(next > 0 ? next : volume)
              setMuted(next === 0)
              if (v) {
                v.volume = next
                v.muted = next === 0
                if (next > 0) void v.play?.().catch(() => undefined)
              }
            }}
          />
        </div>
      </div>}
    </div>
  )
}
