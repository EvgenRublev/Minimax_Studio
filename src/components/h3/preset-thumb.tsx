import { useId } from 'react'
import type { ThumbSpec } from '@/lib/comfy/preset-thumbs'

/**
 * (правка 1331) Мини-превью пресета: 64×40 SVG из палитры и мотива.
 *
 * Фон — градиент палитры; поверх — маленькая сцена (солнце + силуэт холмов)
 * и наложение категории: мазки кисти (стиль), зерно (плёнка), рамка кадра
 * (ракурс), стрелка движения. У грейдов наложения нет — палитра и есть смысл.
 * Зерно детерминировано (seed от палитры): карточка не «шумит» между рендерами.
 */

const STROKE = 'rgba(255,255,255,0.78)'
const SHADE = 'rgba(15,23,42,0.38)'
const SUBJECT = 'rgba(255,255,255,0.42)'

export function PresetThumb({ spec, className }: { spec: ThumbSpec; className?: string }) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '')
  const gid = `pt${uid}`
  const [c0, c1, c2] = spec.palette
  const showScene = spec.motif === 'scene' || spec.motif === 'brush' || spec.motif === 'grain'
  return (
    <svg
      viewBox="0 0 64 40"
      className={className}
      preserveAspectRatio="xMidYMid slice"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={c0} />
          {c2 ? <stop offset="55%" stopColor={c2} /> : null}
          <stop offset="100%" stopColor={c1} />
        </linearGradient>
      </defs>
      <rect width="64" height="40" fill={`url(#${gid})`} />
      {showScene && (
        <g>
          <circle cx="47" cy="11" r="6" fill="rgba(255,255,255,0.55)" />
          <path d="M0 30 Q14 21 30 27 T64 25 V40 H0 Z" fill={SHADE} />
        </g>
      )}
      {spec.motif === 'brush' && (
        <g stroke={STROKE} fill="none" strokeLinecap="round">
          <path d="M9 31 C22 19 40 27 55 9" strokeWidth="3" />
          <path d="M14 34 C26 26 38 31 50 22" strokeWidth="1.5" opacity="0.7" />
        </g>
      )}
      {spec.motif === 'grain' && <Grain spec={spec} />}
      {spec.motif === 'frame' && <Frame opt={spec.opt} />}
      {spec.motif === 'arrow' && <Arrow opt={spec.opt} />}
      {spec.motif === 'none' && (
        <path d="M20 12 L44 28" stroke={STROKE} strokeWidth="2.5" strokeLinecap="round" />
      )}
    </svg>
  )
}

/** Зерно плёнки: точки из детерминированного LCG по палитре. */
function Grain({ spec }: { spec: ThumbSpec }) {
  let s = 0
  for (const ch of spec.palette.join('')) s = (s * 31 + ch.charCodeAt(0)) >>> 0
  const dots: Array<{ x: number; y: number }> = []
  for (let i = 0; i < 26; i++) {
    s = (s * 1103515245 + 12345) >>> 0
    const x = (s % 600) / 10 + 2
    s = (s * 1103515245 + 12345) >>> 0
    const y = (s % 380) / 10 + 1
    dots.push({ x, y })
  }
  return (
    <g fill="rgba(255,255,255,0.5)">
      {dots.map((d, i) => (
        <circle key={i} cx={d.x} cy={d.y} r="0.7" />
      ))}
    </g>
  )
}

/** Рамка кадра: крупность/точка съёмки — как кадрирован кадр. */
function Frame({ opt }: { opt?: string }) {
  const stroke = { fill: 'none', stroke: STROKE, strokeWidth: 1.6 }
  switch (opt) {
    case 'close':
      return (
        <g>
          <circle cx="32" cy="18" r="9" fill={SUBJECT} />
          <rect x="7" y="4" width="50" height="32" rx="3" {...stroke} />
        </g>
      )
    case 'macro':
      return (
        <g>
          <circle cx="32" cy="20" r="12" fill={SUBJECT} />
          <circle cx="32" cy="20" r="17" fill="none" stroke={STROKE} strokeWidth="1.2" strokeDasharray="3 3" opacity="0.6" />
        </g>
      )
    case 'medium':
      return (
        <g>
          <circle cx="32" cy="17" r="6" fill={SUBJECT} />
          <rect x="11" y="5" width="42" height="30" rx="3" {...stroke} />
        </g>
      )
    case 'wide':
      return (
        <g>
          <circle cx="22" cy="25" r="3.5" fill={SUBJECT} />
          <rect x="4" y="3" width="56" height="34" rx="3" {...stroke} />
        </g>
      )
    case 'low':
      return (
        <g>
          <circle cx="32" cy="15" r="6" fill={SUBJECT} />
          <path d="M24 33 L32 27 L40 33" fill="none" stroke={STROKE} strokeWidth="1.8" strokeLinecap="round" />
        </g>
      )
    case 'high':
      return (
        <g>
          <circle cx="32" cy="25" r="6" fill={SUBJECT} />
          <path d="M24 7 L32 13 L40 7" fill="none" stroke={STROKE} strokeWidth="1.8" strokeLinecap="round" />
        </g>
      )
    case 'tilt':
      return (
        <g transform="rotate(9 32 20)">
          <circle cx="32" cy="17" r="6" fill={SUBJECT} />
          <rect x="11" y="5" width="42" height="30" rx="3" {...stroke} />
        </g>
      )
    case 'pov':
      return (
        <g>
          <circle cx="32" cy="20" r="5" fill={SUBJECT} />
          <rect x="7" y="4" width="50" height="32" rx="3" {...stroke} />
        </g>
      )
    case 'shoulder':
      return (
        <g>
          <circle cx="42" cy="14" r="5" fill={SUBJECT} />
          <path d="M12 40 Q14 26 30 24" fill="none" stroke={STROKE} strokeWidth="2.4" strokeLinecap="round" />
        </g>
      )
    case 'portrait':
      return (
        <g>
          <circle cx="32" cy="15" r="6" fill={SUBJECT} />
          <path d="M20 38 Q22 26 32 25 Q42 26 44 38 Z" fill={SUBJECT} />
          <circle cx="32" cy="20" r="14" fill="none" stroke={STROKE} strokeWidth="1.2" opacity="0.55" />
        </g>
      )
    case 'lens':
      return (
        <g>
          <circle cx="32" cy="20" r="11" fill="none" stroke={STROKE} strokeWidth="1.6" />
          <circle cx="32" cy="20" r="4" fill={SUBJECT} />
        </g>
      )
    default:
      return (
        <g>
          <circle cx="32" cy="17" r="6" fill={SUBJECT} />
          <rect x="11" y="5" width="42" height="30" rx="3" {...stroke} />
        </g>
      )
  }
}

/** Стрелка движения камеры: направление по официальной формуле H3. */
function Arrow({ opt }: { opt?: string }) {
  const st = {
    fill: 'none',
    stroke: STROKE,
    strokeWidth: 2.2,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
  }
  switch (opt) {
    case 'hold':
      return (
        <g>
          <rect x="19" y="9" width="26" height="22" rx="3" fill="none" stroke={STROKE} strokeWidth="1.5" />
          <path d="M32 14 V26 M25 20 H39" {...st} strokeWidth={1.6} />
        </g>
      )
    case 'in':
      return (
        <g>
          <circle cx="32" cy="20" r="3.5" fill={STROKE} />
          <path d="M12 13 L20 20 L12 27" {...st} />
          <path d="M52 13 L44 20 L52 27" {...st} />
        </g>
      )
    case 'out':
      return (
        <g>
          <circle cx="32" cy="20" r="3.5" fill={STROKE} />
          <path d="M20 13 L12 20 L20 27" {...st} />
          <path d="M44 13 L52 20 L44 27" {...st} />
        </g>
      )
    case 'left':
      return (
        <g>
          <path d="M48 20 H18" {...st} />
          <path d="M26 13 L18 20 L26 27" {...st} />
        </g>
      )
    case 'right':
      return (
        <g>
          <path d="M16 20 H46" {...st} />
          <path d="M38 13 L46 20 L38 27" {...st} />
        </g>
      )
    case 'up':
      return (
        <g>
          <path d="M32 34 V10" {...st} />
          <path d="M25 17 L32 10 L39 17" {...st} />
        </g>
      )
    case 'truck':
      return (
        <g>
          <path d="M46 20 H20" {...st} />
          <path d="M28 13 L20 20 L28 27" {...st} />
          <path d="M52 10 V30" fill="none" stroke={STROKE} strokeWidth="1.2" opacity="0.5" />
          <path d="M58 12 V28" fill="none" stroke={STROKE} strokeWidth="1.2" opacity="0.35" />
        </g>
      )
    case 'arc':
      return (
        <g>
          <path d="M13 30 A20 19 0 0 1 51 25" {...st} />
          <path d="M44 19 L52 25 L46 33" {...st} strokeWidth={1.8} />
        </g>
      )
    case 'track':
      return (
        <g>
          <circle cx="45" cy="24" r="4.5" fill={SUBJECT} />
          <path d="M14 22 H34" {...st} />
          <path d="M27 15 L35 22 L27 29" {...st} />
        </g>
      )
    case 'wavy':
      return <path d="M6 20 q6 -7 12 0 t12 0 t12 0 t12 0" {...st} strokeWidth={1.8} />
    case 'fast':
      return (
        <g>
          <path d="M14 12 L26 20 L14 28" {...st} />
          <path d="M30 12 L42 20 L30 28" {...st} />
        </g>
      )
    case 'zoom':
      return (
        <g>
          <circle cx="32" cy="20" r="3.5" fill={STROKE} />
          <circle cx="32" cy="20" r="13" fill="none" stroke={STROKE} strokeWidth="1.2" strokeDasharray="3 3" opacity="0.6" />
          <path d="M10 20 H19 M15 16 L19 20 L15 24" {...st} strokeWidth={1.6} />
          <path d="M54 20 H45 M49 16 L45 20 L49 24" {...st} strokeWidth={1.6} />
        </g>
      )
    case 'focus':
      return (
        <g>
          <circle cx="18" cy="20" r="9" fill="none" stroke={STROKE} strokeWidth="1.4" strokeDasharray="3 3" opacity="0.6" />
          <circle cx="44" cy="20" r="5" fill={SUBJECT} />
        </g>
      )
    default:
      return (
        <g>
          <rect x="19" y="9" width="26" height="22" rx="3" fill="none" stroke={STROKE} strokeWidth="1.5" />
          <path d="M32 14 V26 M25 20 H39" {...st} strokeWidth={1.6} />
        </g>
      )
  }
}