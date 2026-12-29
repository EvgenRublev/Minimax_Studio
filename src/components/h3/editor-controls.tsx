import { useEffect, useRef, useState } from 'react'
import { ChevronDownIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'

export function EditorMenu({ label, children }: { label: string; children: React.ReactNode }) {
  const ref = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    const close = (e: Event) => {
      if (ref.current && !ref.current.contains(e.target as Node)) ref.current.open = false
    }
    document.addEventListener('pointerdown', close)
    document.addEventListener('focusin', close)
    return () => {
      document.removeEventListener('pointerdown', close)
      document.removeEventListener('focusin', close)
    }
  }, [])
  return <details ref={ref} onKeyDown={e => {
    if (e.key === 'Escape') { e.currentTarget.open = false; e.currentTarget.querySelector('summary')?.focus() }
  }}>
    <summary>{label}<ChevronDownIcon size={13}/></summary>
    <div className="pe-menu" onClick={e => {
      if ((e.target as Element).closest('button') && ref.current) ref.current.open = false
    }}>{children}</div>
  </details>
}

export function Dial({ label, min, max, value, change, reset, unit = '' }: {
  label: string; min: number; max: number; value: number; change: (v: number) => void; reset: number; unit?: string
}) {
  const { t } = useTranslation()
  const [draft, setDraft] = useState<string | null>(null)
  return <div className="pe-dial" onDoubleClick={e => {
    if ((e.target as HTMLInputElement).type !== 'number') { setDraft(null); change(reset) }
  }}>
    <span title={t('Двойной щелчок — сброс')}>{label}</span>
    <input aria-label={label} type="range" min={min} max={max} value={value} onChange={e => change(+e.target.value)} />
    <input aria-label={`${label} ${unit}`} type="number" min={min} max={max} value={draft ?? value}
      onChange={e => setDraft(e.target.value)} onKeyDown={e => {
        if (e.key === 'Enter') e.currentTarget.blur()
        if (e.key === 'Escape') setDraft(null)
      }} onBlur={() => {
        if (draft?.trim() && Number.isFinite(+draft)) change(Math.min(max, Math.max(min, Math.round(+draft))))
        setDraft(null)
      }}/><small>{unit}</small>
  </div>
}

export function cropBounds(start: {x:number; y:number}, x:number, y:number, ratio:number) {
  let w = Math.abs(x - start.x), h = Math.abs(y - start.y)
  if (ratio) { w = Math.min(w, h * ratio); h = w / ratio }
  return { x: start.x - (x < start.x ? w : 0), y: start.y - (y < start.y ? h : 0), w, h }
}

export const neutralTone = { shadows: 0, highlights: 0, temperature: 0 }
export function toneImage(ctx: CanvasRenderingContext2D, tone: typeof neutralTone) {
  if (!tone.shadows && !tone.highlights && !tone.temperature) return
  // Process strips to avoid a second full-sized ImageData on large documents.
  const {width, height} = ctx.canvas
  for (let y = 0; y < height; y += 128) {
    const strip = ctx.getImageData(0, y, width, Math.min(128, height - y))
    const p = strip.data
    for (let i = 0; i < p.length; i += 4) {
      const l = (.2126 * p[i] + .7152 * p[i+1] + .0722 * p[i+2]) / 255
      const delta = .64 * (tone.shadows * (1-l)**2 + tone.highlights * l**2)
      p[i] += delta + tone.temperature * .4
      p[i+1] += delta
      p[i+2] += delta - tone.temperature * .4
    }
    ctx.putImageData(strip, 0, y)
  }
}

export function paintHistogram(source: HTMLCanvasElement, dest: HTMLCanvasElement | null) {
  if (!dest) return
  const ctx = dest.getContext('2d')!
  const { width, height } = dest
  ctx.clearRect(0,0,width,height)
  ctx.drawImage(source,0,0,width,height)
  const p = ctx.getImageData(0,0,width,height).data
  const bins = new Uint32Array(128)
  for (let i=0; i<p.length; i+=4) if (p[i+3]) bins[Math.floor((p[i]*.2126+p[i+1]*.7152+p[i+2]*.0722)/2)]++
  const peak = Math.log1p(Math.max(1,...bins))
  ctx.clearRect(0,0,width,height)
  ctx.fillStyle = getComputedStyle(dest).color
  bins.forEach((v,i) => ctx.fillRect(i*2,height,2,-height*Math.log1p(v)/peak))
}
