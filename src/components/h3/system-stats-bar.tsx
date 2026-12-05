'use client'

import { useEffect, useState } from 'react'
import { AlertTriangleIcon, CpuIcon, MemoryStickIcon, MonitorCogIcon, Trash2Icon } from 'lucide-react'
import { toast } from 'sonner'
import { useTranslation } from 'react-i18next' // (правка 955)
import { cn } from '@/lib/utils'
import { Meter } from '@/components/h3/kit/view' // (правка 1197)

const POLL_INTERVAL = 5000 // 5 seconds

// (правка 787) ComfyUI sometimes keeps its cache in VRAM between tasks ("garbage"),
// so the bar can sit near 100% even when nothing runs — long generations then hang
// a long time before OOM. Warn the user (amber bar + exclamation) so they can
// press "Выгрузить кэш VRAM" or restart before launching a heavy task.
const VRAM_WARN_PCT = 95
const VRAM_WARN_TEXT =
  'Память видеокарты почти заполнена. ComfyUI иногда не освобождает VRAM между ' +
  'задачами — новая генерация может идти очень долго или зависнуть. ' +
  'Нажмите «Выгрузить кэш VRAM» ниже (или перезапустите программу).'

interface StatsData {
  cpu_percent: number
  ram_used_gb: number
  ram_total_gb: number
  vram_used_gb: number
  vram_total_gb: number
  gpu_util_percent: number
  gpu_available: boolean
}

/**
 * Parse WanGP system-stats response.
 * Format: { cpu: { percent }, ram: { percent, used_gb, total_gb }, gpu: { available, percent, vram_used_gb, vram_total_gb } }
 */
function parseStats(data: unknown): StatsData | null {
  if (!data || typeof data !== 'object') return null
  const d = data as Record<string, unknown>

  const cpu = (d.cpu as Record<string, unknown>)?.percent
  const ram = d.ram as Record<string, unknown> | undefined
  const gpu = d.gpu as Record<string, unknown> | undefined

  if (typeof cpu !== 'number' || !ram || typeof ram.used_gb !== 'number' || typeof ram.total_gb !== 'number') return null

  return {
    cpu_percent: cpu,
    ram_used_gb: ram.used_gb,
    ram_total_gb: ram.total_gb,
    vram_used_gb: typeof gpu?.vram_used_gb === 'number' ? gpu.vram_used_gb : 0,
    vram_total_gb: typeof gpu?.vram_total_gb === 'number' ? gpu.vram_total_gb : 0,
    gpu_util_percent: typeof gpu?.utilization_percent === 'number' ? gpu.utilization_percent : 0,
    gpu_available: gpu?.available === true,
  }
}

/**
 * (правка 1197) Полосы индикаторов — из примитива `Meter`: заполнение
 * нейтральное, цвет появляется только у состояния (метрика близка к пределу).
 * Раньше у четырёх метрик было четыре цвета (бирюза / фиолет / зелёный /
 * янтарь), и в сайдбаре они перетягивали внимание на себя, споря с акцентом
 * темы и с цветовым кодом вкладок.
 */
function StatBar({
  value,
  max,
  label,
  titleSuffix,
  warn,
}: {
  value: number
  max: number
  label: string
  titleSuffix?: string
  warn?: boolean
}) {
  const pct = max > 0 ? Math.min(100, (value / max) * 100) : 0
  return (
    <Meter
      pct={pct}
      state={warn ? 'warn' : 'idle'}
      className="flex-1"
      title={`${label}: ${value.toFixed(1)} / ${max.toFixed(1)} GB (${pct.toFixed(0)}%)${titleSuffix ? '\n' + titleSuffix : ''}`}
    />
  )
}

export function SystemStatsBar({ collapsed }: { collapsed: boolean }) {
  const { t } = useTranslation() // (правка 955)

  const [stats, setStats] = useState<StatsData | null>(null)

  useEffect(() => {
    let cancelled = false

    async function poll() {
      try {
        const res = await fetch('/api/comfy/system-stats')
        if (!res.ok) return
        const data = await res.json()
        const parsed = parseStats(data)
        if (!cancelled && parsed) setStats(parsed)
      } catch {
        /* backend not ready yet */
      }
    }

    poll() // initial
    const timer = setInterval(poll, POLL_INTERVAL)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [])

  if (!stats) return null

  // (правка 787) high-VRAM warning state
  const vramPct = stats.vram_total_gb > 0 ? (stats.vram_used_gb / stats.vram_total_gb) * 100 : 0
  const vramWarn = stats.gpu_available && vramPct >= VRAM_WARN_PCT

  if (collapsed) {
    // Collapsed: only bars, no icons or labels (правка 1197 — полосы нейтральные,
    // янтарь только когда VRAM у предела)
    return (
      <div className="px-2 py-1 space-y-0.5 border-t border-border">
        {stats.gpu_available && stats.vram_total_gb > 0 && (
          <Meter
            pct={vramPct}
            state={vramWarn ? 'warn' : 'idle'}
            title={`VRAM: ${vramPct.toFixed(0)}%${vramWarn ? '\n' + VRAM_WARN_TEXT : ''}`}
          />
        )}
        {stats.gpu_available && (
          <Meter pct={stats.gpu_util_percent} title={`GPU: ${stats.gpu_util_percent.toFixed(0)}%`} />
        )}
        {stats.ram_total_gb > 0 && (
          <Meter
            pct={(stats.ram_used_gb / stats.ram_total_gb) * 100}
            title={`RAM: ${((stats.ram_used_gb / stats.ram_total_gb) * 100).toFixed(0)}%`}
          />
        )}
        <Meter pct={stats.cpu_percent} title={`CPU: ${stats.cpu_percent.toFixed(0)}%`} />
      </div>
    )
  }

  return (
    <div className="px-3 py-2 space-y-1.5 border-t border-border">
      {/* GPU VRAM — (правка 787) turns amber with an exclamation when nearly full */}
      {stats.gpu_available && stats.vram_total_gb > 0 && (
        <div className="flex items-center gap-2">
          <MonitorCogIcon className={cn('w-3 h-3 shrink-0', vramWarn ? 'text-[var(--warning)]' : 'text-muted-foreground')} />
          <span className={cn('text-[10px] w-10 shrink-0', vramWarn ? 'text-[var(--warning)]' : 'text-muted-foreground')}>VRAM</span>
          <StatBar
            value={stats.vram_used_gb}
            max={stats.vram_total_gb}
            label="VRAM"
            warn={vramWarn}
            titleSuffix={vramWarn ? VRAM_WARN_TEXT : undefined}
          />
          {vramWarn && (
            <span title={VRAM_WARN_TEXT} className="shrink-0 inline-flex">
              <AlertTriangleIcon className="w-3 h-3 text-[var(--warning)]" />
            </span>
          )}
          <span className={cn('text-[10px] font-mono tabular-nums shrink-0', vramWarn ? 'text-[var(--warning)]' : 'text-muted-foreground')}>
            {vramPct.toFixed(0)}%
          </span>
        </div>
      )}

      {/* GPU Utilization */}
      {stats.gpu_available && (
        <div className="flex items-center gap-2">
          <MonitorCogIcon className="w-3 h-3 text-muted-foreground shrink-0" />
          <span className="text-[10px] text-muted-foreground w-10 shrink-0">GPU</span>
          <Meter pct={stats.gpu_util_percent} className="flex-1" title={`GPU: ${stats.gpu_util_percent.toFixed(0)}%`} />
          <span className="text-[10px] font-mono text-muted-foreground tabular-nums shrink-0">
            {stats.gpu_util_percent.toFixed(0)}%
          </span>
        </div>
      )}

      {/* RAM */}
      {stats.ram_total_gb > 0 && (
        <div className="flex items-center gap-2">
          <MemoryStickIcon className="w-3 h-3 text-muted-foreground shrink-0" />
          <span className="text-[10px] text-muted-foreground w-10 shrink-0">RAM</span>
          <StatBar value={stats.ram_used_gb} max={stats.ram_total_gb} label="RAM" />
          <span className="text-[10px] font-mono text-muted-foreground tabular-nums shrink-0">
            {((stats.ram_used_gb / stats.ram_total_gb) * 100).toFixed(0)}%
          </span>
        </div>
      )}

      {/* CPU */}
      <div className="flex items-center gap-1.5">
        <CpuIcon className="w-3 h-3 text-muted-foreground shrink-0" />
        <span className="text-[10px] text-muted-foreground w-10 shrink-0">CPU</span>
        <Meter pct={stats.cpu_percent} className="flex-1" title={`CPU: ${stats.cpu_percent.toFixed(0)}%`} />
        <span className="text-[10px] font-mono text-muted-foreground tabular-nums shrink-0">
          {stats.cpu_percent.toFixed(0)}%
        </span>
      </div>

      {/* Free VRAM cache button */}
      <div className="flex items-center justify-between pt-1">
        <button
          onClick={async () => {
            try {
              const [comfyRes, llmRes] = await Promise.allSettled([
                fetch('/api/comfy/free', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ weights: 'high' }),
                }).then(r => r.json().then(d => ({ ok: r.ok, ...d }))),
                fetch('/api/llm/stop', { method: 'POST' }).then(r => r.json().then(d => ({ ok: r.ok, ...d }))),
              ])
              const comfyOk = comfyRes.status === 'fulfilled' && comfyRes.value.ok
              const llmOk = llmRes.status === 'fulfilled' && llmRes.value.ok
              if (comfyOk && llmOk) {
                toast.success(t("Кэш VRAM выгружен (ComfyUI + LLM)"))
              } else if (comfyOk || llmOk) {
                toast.success(t("Часть выгружена из VRAM"))
              } else {
                const errors: string[] = []
                if (comfyRes.status === 'fulfilled' && comfyRes.value.error) errors.push(comfyRes.value.error)
                if (llmRes.status === 'fulfilled' && llmRes.value.error) errors.push(llmRes.value.error)
                toast.error(errors.join('; ') || 'Не удалось выгрузить кэш')
              }
            } catch {
              toast.error(t("Сервисы недоступны"))
            }
          }}
          className={`flex items-center gap-1 text-[10px] transition-colors ${vramWarn ? 'text-warning hover:text-destructive font-medium' : 'text-muted-foreground hover:text-destructive'}`}
          title={t("Выгрузить модели ComfyUI и LLM из VRAM")}
        >
          <Trash2Icon className="w-3 h-3" />
          {' '}{t("Выгрузить кэш VRAM")}
        </button>
      </div>
    </div>
  )
}
