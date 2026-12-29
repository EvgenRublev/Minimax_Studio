'use client'

import { memo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'
import { ChevronDownIcon, EyeIcon, EyeOffIcon, PlusIcon, RotateCcwIcon, Trash2Icon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import {
  type MontageCurvePts as Points, type MontageCurves as Curves, type MontageFx as Fx,
  hasMontageFx, hasMontageFxSettings, isMontageCurveActive, normalizeMontageCurve,
} from '@/lib/montage-model'
import {
  CURVE_PRESETS, MAX_CURVE_POINTS, curveBounds, curveEvaluator, curveHandles,
  curvePath, insertCurvePoint, moveCurvePoint,
} from '@/lib/montage-curves'

type Channel = keyof Curves
type Effect = keyof NonNullable<Fx['bypassed']>
type Update = (patch: Partial<Fx> | ((previous: Fx) => Fx)) => void
type Props = {
  clipKey: string
  name: string
  track: number
  fx?: Fx
  active: boolean
  remember: () => void
  update: Update
  reset: () => void
}

const CHANNELS = ['master', 'r', 'g', 'b'] as const
const LEVEL = 255
const level = (v: number) => Math.round(v * LEVEL)
const pointStyle = ([x, y]: number[]) => ({ left: `${x * 100}%`, top: `${(1 - y) * 100}%` })

function NumberField({ label, min, max, value, onCommit, unit = '' }: {
  label: string; min: number; max: number; value: number; onCommit: (n: number) => void; unit?: string
}) {
  const [text, setText] = useState<string | null>(null)
  return <span className="mt-fx-number">
    <input type="number" aria-label={label} min={min} max={max} step={1} value={text ?? value}
      disabled={min === max} onFocus={e => e.currentTarget.select()} onChange={e => setText(e.target.value)}
      onKeyDown={e => {
        if (e.key === 'Escape') { e.stopPropagation(); setText(null); e.currentTarget.select() }
        if (e.key === 'Enter') {
          e.preventDefault()
          const row = e.currentTarget.closest('.mt-curve, .mt-fx-row')
          const next = row?.querySelector<HTMLElement>('.mt-curve-plot, input[type=range]')
          if (next) next.focus({preventScroll:true})
          else e.currentTarget.blur()
        }
      }}
      onBlur={() => {
        if (text?.trim() && Number.isFinite(+text)) {
          const next = Math.min(max, Math.max(min, Math.round(+text)))
          if (next !== value) onCommit(next)
        }
        setText(null)
      }} />
    {unit && <span>{unit}</span>}
  </span>
}

function IconButton({ title, children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & {title: string}) {
  return <button type="button" className="mt-icon" title={title} aria-label={title} {...props}>{children}</button>
}

function Section({ title, tools, children, expanded = false }: {
  title: string; tools: ReactNode; children: ReactNode; expanded?: boolean
}) {
  const [open, setOpen] = useState(expanded)
  return <section className="mt-fx-group">
    <div className="mt-fx-heading">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}><ChevronDownIcon size={15}/>{title}</button>
      {tools}
    </div>
    <div hidden={!open}>{children}</div>
  </section>
}

const CurveLine = memo(function CurveLine({ channel, points, active }: {
  channel: Channel; points?: Points; active: boolean
}) {
  if (!active && !isMontageCurveActive(points)) return null
  return <path data-channel={channel} d={curvePath(points)} vectorEffect="non-scaling-stroke" fill="none"
    stroke="var(--curve-ink)" strokeWidth={active ? 2 : 1.4} opacity={active ? 1 : .55} />
})

type Drag = { id: number; index: number; pts: Points; x: number; y: number; logged: boolean }

// У близких точек перекрываются области захвата. Обе кнопки мыши выбирают ближайший центр.
function closestPoint(pts: Points, box: DOMRect, x: number, y: number, radius: number) {
  let index = -1
  pts.forEach(([px, py], i) => {
    const distance = Math.hypot(x - box.left - px * box.width, y - box.top - (1 - py) * box.height)
    if (distance < radius) { radius = distance; index = i }
  })
  return index
}

function CurveEditor({ curves, remember, update }: Pick<Props, 'remember' | 'update'> & { curves?: Curves }) {
  const { t } = useTranslation()
  const [channel, setChannel] = useState<Channel>('master')
  const [selection, setSelection] = useState({ index: -1, count: 0 })
  const plot = useRef<HTMLDivElement>(null)
  const drag = useRef<Drag | null>(null)
  const pts = curveHandles(curves?.[channel])
  // После отмены или вставки кривой прежний индекс может указывать на другую точку.
  const index = selection.count === pts.length ? selection.index : -1
  const select = (index: number, count = pts.length) => setSelection({ index, count })
  const point = pts[index]
  const edge = index === 0 || index === pts.length - 1
  const [lo, hi] = point ? curveBounds(pts, index) : [0, 1]
  const names = {master: 'RGB', r: t('Красный'), g: t('Зелёный'), b: t('Синий')}
  const limit = pts.length >= MAX_CURVE_POINTS

  function showGraph() {
    const el = plot.current
    const panel = el?.closest('.mt-fx')
    const tools = el?.closest('.mt-curve')?.querySelector('.mt-curve-tools')
    if (!el || !panel || !tools) return
    const hidden = tools.getBoundingClientRect().bottom + 24 - el.getBoundingClientRect().top
    if (hidden > 1) panel.scrollTop -= hidden
  }
  function write(next: Points, log = true) {
    const normalized = normalizeMontageCurve(next)
    if (log) remember()
    update(cur => {
      const result = { ...cur.curves }
      if (normalized.length) result[channel] = normalized
      else delete result[channel]
      return { ...cur, curves: CHANNELS.some(ch => result[ch]?.length) ? result : undefined }
    })
  }
  function move(base: Points, i: number, x: number, y: number, gesture?: Drag) {
    const next = moveCurvePoint(base, i, x, y)
    if (next[i][0] === pts[i]?.[0] && next[i][1] === pts[i]?.[1]) return
    write(next, !gesture?.logged)
    if (gesture) gesture.logged = true
  }
  function remove(i: number) {
    if (i <= 0 || i >= pts.length - 1 || drag.current) return
    plot.current?.focus({ preventScroll: true })
    select(-1)
    write(pts.filter((_, j) => i !== j))
  }
  function addMidpoint() {
    let gap = 0, x = .5
    for (let i = 1; i < pts.length; i++) {
      const width = pts[i][0] - pts[i - 1][0]
      if (width > gap) { gap = width; x = pts[i - 1][0] + gap / 2 }
    }
    const result = insertCurvePoint(pts, x, curveEvaluator(pts)(x))
    if (result.pts !== pts) write(result.pts)
    select(result.index, result.pts.length)
    showGraph()
    plot.current?.focus({ preventScroll: true })
  }
  function start(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0 || drag.current || !e.isPrimary) return
    e.preventDefault()
    const el = e.currentTarget
    el.focus({ preventScroll: true })
    const box = el.getBoundingClientRect()
    const x = (e.clientX - box.left) / box.width, y = 1 - (e.clientY - box.top) / box.height
    let i = closestPoint(pts, box, e.clientX, e.clientY, e.pointerType === 'touch' ? 18 : 12)
    let base = pts
    if (i === -1) {
      const onLine = curveEvaluator(pts)(x)
      const result = insertCurvePoint(pts, x, Math.abs(y - onLine) * box.height < 4 ? onLine : y)
      if (result.index < 0) return
      i = result.index
      base = result.pts
      if (base !== pts) write(base)
    }
    select(i, base.length)
    el.setPointerCapture(e.pointerId)
    drag.current = { id: e.pointerId, index: i, pts: base, x: e.clientX, y: e.clientY, logged: base !== pts }
  }
  function onMove(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current
    if (!d || e.pointerId !== d.id) return
    const box = e.currentTarget.getBoundingClientRect()
    const [x, y] = d.pts[d.index]
    move(d.pts, d.index, x + (e.clientX - d.x) / box.width, y - (e.clientY - d.y) / box.height, d)
  }
  function finish(e: PointerEvent<HTMLDivElement>) {
    if (drag.current?.id === e.pointerId) drag.current = null
  }
  function keyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === 'Escape') { select(-1); return }
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Backspace', 'Delete'].includes(e.key)) return
    e.preventDefault()
    e.stopPropagation()
    if (!point || drag.current) return
    if (e.key === 'Delete' || e.key === 'Backspace') { if (!e.repeat) remove(index); return }
    const step = e.shiftKey ? 10 : 1
    const dx = e.key === 'ArrowRight' ? step : e.key === 'ArrowLeft' ? -step : 0
    const dy = e.key === 'ArrowUp' ? step : e.key === 'ArrowDown' ? -step : 0
    move(pts, index, dx ? (level(point[0]) + dx) / LEVEL : point[0], dy ? (level(point[1]) + dy) / LEVEL : point[1])
  }
  return <div className="mt-curve" data-channel={channel}>
    <div className="mt-curve-tools">
      <div className="mt-channels" role="group" aria-label={t('Канал кривой')}>
        {CHANNELS.map(ch => <button type="button" key={ch} data-channel={ch} aria-pressed={channel === ch}
          title={names[ch]} aria-label={names[ch]} data-edited={isMontageCurveActive(curves?.[ch])}
          onClick={() => { setChannel(ch); select(-1); showGraph() }}>
          {ch === 'master' ? 'RGB' : ch.toUpperCase()}
        </button>)}
      </div>
      <button type="button" className="mt-reset-channel" title={t('Сбросить выбранный канал кривой')}
        disabled={!normalizeMontageCurve(curves?.[channel]).length} onClick={() => { select(-1); write([]) }}>
        {t('Сброс канала')}
      </button>
    </div>
    <div className="mt-curve-frame">
      <div className="mt-curve-plot" ref={plot} tabIndex={-1} role="group" aria-label={t('Кривые цвета')}
        aria-description={t('Стрелки — шаг 1, Shift со стрелками — шаг 10. Delete — удалить точку.')}
        onPointerDown={start} onPointerMove={onMove} onPointerUp={finish} onPointerCancel={finish}
        onLostPointerCapture={finish} onKeyDown={keyDown} onContextMenu={e => {
          e.preventDefault(); e.stopPropagation()
          remove(closestPoint(pts, e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY, 12))
        }}>
        <svg viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true">
          <path d="M0 1000 L1000 0" stroke="currentColor" strokeDasharray="4 4" vectorEffect="non-scaling-stroke"/>
          {CHANNELS.filter(ch => ch !== channel).map(ch => <CurveLine key={ch} channel={ch} points={curves?.[ch]} active={false}/>)}
          <CurveLine channel={channel} points={curves?.[channel]} active/>
        </svg>
        {point && <span className="mt-curve-guides" style={{ width:`${point[0]*100}%`,height:`${point[1]*100}%` }}/>}
        {pts.map((p, i) => <button key={i} type="button" data-curve-handle={i} style={pointStyle(p)}
          aria-pressed={index === i} onFocus={() => { select(i); showGraph() }} onClick={e => { if (e.detail === 0) select(i) }}
          aria-label={t('Точка {{n}}: вход {{x}}, выход {{y}}', {n: i + 1, x: level(p[0]), y: level(p[1])})}/>)}
      </div>
    </div>
    <div className="mt-point-row">
      {point ? <>
        <label>{t('Вход')}<NumberField label={t('Вход')} min={level(lo)} max={level(hi)} value={level(point[0])}
          onCommit={x => move(pts, index, x / LEVEL, point[1])}/></label>
        <label>{t('Выход')}<NumberField label={t('Выход')} min={0} max={LEVEL} value={level(point[1])}
          onCommit={y => move(pts, index, point[0], y / LEVEL)}/></label>
      </> : <span>{limit ? t('Достигнут лимит точек') : t('Нажмите для добавления, тяните для правки')}</span>}
      <IconButton title={limit ? t('Достигнут лимит точек') : t('Добавить точку в середине самого широкого участка')}
        aria-label={t('Добавить точку')} disabled={limit} onClick={addMidpoint}><PlusIcon/></IconButton>
      <IconButton title={t('Удалить точку (Delete или правая кнопка мыши)')} aria-label={t('Удалить точку')}
        disabled={!point || edge} onClick={() => remove(index)}><Trash2Icon/></IconButton>
    </div>
    <div className="mt-curve-presets">
      {CURVE_PRESETS.map(([name, preset]) => <button type="button" key={name} onClick={() => {
        remember(); update({ curves: preset }); setChannel('master'); select(-1); showGraph()
      }} title={t('Заменить кривые всех каналов')}>{t(name)}</button>)}
    </div>
  </div>
}

type Parameter = 'temp' | 'hue' | 'bright' | 'contrast' | 'sat' | 'dispersion' | 'dispersionMask' | 'grain'
type Adjustment = {key: Parameter; label: string; min: number; max: number; base: number; scale?: number; unit?: string; hint?: string}
const TONE: Adjustment[] = [
  {key:'temp', label:'Температура', min:-100, max:100, base:0, hint:'Цветовая температура: влево — холоднее (синий), вправо — теплее (янтарный)'},
  {key:'hue', label:'Оттенок', min:-180, max:180, base:0, unit:'°', hint:'Сдвиг цветового тона по кругу (HUE)'},
  {key:'bright', label:'Яркость', min:-50, max:50, base:0, scale:100, unit:'%'},
  {key:'contrast', label:'Контраст', min:-50, max:50, base:0, scale:100, unit:'%'},
  {key:'sat', label:'Насыщенность', min:0, max:200, base:100, scale:100, unit:'%'},
]
const OPTICS: Adjustment[] = [
  {key:'dispersion', label:'Дисперсия', min:0, max:20, base:0, unit:'px', hint:'Линзовая дисперсия как в DaVinci Resolve: центр кадра остаётся резким, а к краям и углам расходится спектр RGB'},
  {key:'dispersionMask', label:'Маска центра', min:0, max:90, base:35, unit:'%', hint:'Радиус чистой зоны в центре кадра: 0% — дисперсия максимальной силы по всему кадру, 90% — эффект сильно приглушён и остаётся у самых краёв. Считается одинаково в превью и в финальном рендере'},
  {key:'grain', label:'Зерно', min:0, max:100, base:0, unit:'%', hint:'Живое анимированное зерно 35mm: в файле накладывается на кадр ПОСЛЕ подгонки под размер секвенции и только по яркости — как в превью'},
]

function AdjustmentRow({ spec, fx = {}, remember, update, eye }: Pick<Props, 'fx' | 'remember' | 'update'> & {
  spec: Adjustment; eye: ReactNode
}) {
  const { t } = useTranslation()
  const {key, min, max, base, scale = 1, unit} = spec
  const label = t(spec.label)
  const value = Math.round((fx[key] ?? base / scale) * scale)
  const slider = useRef<'idle' | 'start' | 'dragging'>('idle')
  function change(next: number) {
    if (next === value) return
    if (slider.current !== 'dragging') remember()
    if (slider.current === 'start') slider.current = 'dragging'
    update({ [key]: next === base ? undefined : next / scale })
  }
  const finish = () => { slider.current = 'idle' }
  return <div className="mt-fx-row" data-param={key} data-muted={!!fx.bypassed?.[key === 'dispersionMask' ? 'dispersion' : key]}>
    {eye}
    <span title={spec.hint ? t(spec.hint) : label}>{label}</span>
    <input type="range" aria-label={label} min={min} max={max} step={1} value={value}
      data-dispersion-mask={key === 'dispersionMask' ? '1' : undefined}
      onPointerDown={e => { if (e.button === 0) { slider.current = 'start'; e.currentTarget.setPointerCapture(e.pointerId) } }}
      onLostPointerCapture={finish} onPointerUp={finish} onPointerCancel={finish} onBlur={finish}
      onChange={e => change(e.currentTarget.valueAsNumber)}/>
    <NumberField label={label} min={min} max={max} value={value} unit={unit} onCommit={change}/>
    <IconButton title={t('Сбросить: {{name}}', { name: label })} disabled={value === base} onClick={() => change(base)}><RotateCcwIcon/></IconButton>
  </div>
}

export const MontageEffects = memo(function MontageEffects({clipKey, name, track, fx = {}, active, remember, update, reset}: Props) {
  const { t } = useTranslation()
  function eye(key: Effect, label: string) {
    const hidden = !!fx.bypassed?.[key]
    return <IconButton data-fx-bypass={key} aria-pressed={!hidden}
      title={t(hidden ? 'Включить: {{name}}' : 'Выключить: {{name}}', {name: label})}
      onClick={() => {
        remember()
        update(cur => {
          const bypassed = { ...cur.bypassed }
          if (bypassed[key]) delete bypassed[key]
          else bypassed[key] = true
          return { ...cur, bypassed: Object.keys(bypassed).length ? bypassed : undefined }
        })
      }}>{hidden ? <EyeOffIcon/> : <EyeIcon/>}</IconButton>
  }
  function group(label: string, specs: Adjustment[], expanded: boolean) {
    return <Section title={label} expanded={expanded} tools={
      <IconButton title={t('Сбросить: {{name}}', {name:label})} disabled={!specs.some(s => fx[s.key] !== undefined)}
        onClick={() => { remember(); update(Object.fromEntries(specs.map(s => [s.key, undefined]))) }}><RotateCcwIcon/></IconButton>
    }>
      {specs.map(spec => <AdjustmentRow key={`${clipKey}:${spec.key}`} spec={spec} fx={fx} remember={remember} update={update}
        eye={spec.key === 'dispersionMask' ? <span/> : eye(spec.key, t(spec.label))}/>) }
    </Section>
  }
  return <>
    <div className="mt-fx-bar">
      <div title={name}><b>V{track}</b><span>{name}</span></div>
      <div role="group" aria-label={t('До / После')} data-fx-bypass="all">
        {[true, false].map(before => <button type="button" key={String(before)} aria-pressed={!!fx.bypass === before}
          disabled={before && !hasMontageFx(fx)} onClick={() => {
            if (before === !!fx.bypass) return
            remember(); update({bypass: before || undefined})
          }}>{before ? t('До') : t('После')}</button>)}
      </div>
      <IconButton title={t('Сбросить все эффекты клипа')} disabled={!hasMontageFxSettings(fx) && !fx.bypass && !fx.bypassed && fx.dispersionMask === undefined} onClick={reset}><RotateCcwIcon/></IconButton>
      {fx.bypass ? <small>{t('Показан исходник. Нажмите «После», чтобы увидеть правки.')}</small> :
        hasMontageFx(fx) && !active && <small>{t('Все настроенные эффекты выключены')}</small>}
    </div>
    <Section title={t('Кривые цвета')} expanded tools={<>
      {eye('curves', t('Кривые цвета'))}
      <IconButton title={t('Сбросить кривые всех каналов')} disabled={!fx.curves} onClick={() => {remember(); update({curves:undefined})}}><RotateCcwIcon/></IconButton>
    </>}>
      <CurveEditor key={clipKey} curves={fx.curves} remember={remember} update={update}/>
    </Section>
    {group(t('Цвет и тон'), TONE, true)}
    {group(t('Оптика и плёнка'), OPTICS, false)}
  </>
})
