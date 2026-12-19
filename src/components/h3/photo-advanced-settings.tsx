'use client'

import { useEffect, useState, type ReactNode } from 'react'
import { ChevronDownIcon } from 'lucide-react'
import { motion } from 'framer-motion'
import { useTranslation } from 'react-i18next'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import {
  DEFAULT_PHOTO_QUALITY, DEFAULT_REFINE_PHOTO_QUALITY, PHOTO_LENGTHS, PHOTO_PRESETS,
  REFINE_PHOTO_PRESETS, isPhotoQuality, isRefinePhotoQuality, photoPasses, refinePhotoFrames,
} from '@/lib/comfy/photo-quality'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'

// (правка 1416) Общий блок «Изображения → Генерация / Refine».
type PhotoMode = 'generate' | 'refine'

export function PhotoAdvancedSettings({ mode, children }: { mode: PhotoMode; children?: ReactNode }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  return (
    <div className="space-y-2">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(v => !v)}
        className="w-full flex items-center justify-between px-3 py-2 rounded-lg bg-[var(--surface-2)] border border-border hover:border-mode/30 transition-all text-left"
      >
        <span className="text-xs font-medium text-muted-foreground">{t('Дополнительные параметры')}</span>
        <ChevronDownIcon className={cn('h-3.5 w-3.5 text-muted-foreground transition-transform', open && 'rotate-180')} />
      </button>
      {open && (
        <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }}
          className="space-y-3 pl-1 overflow-hidden">
          <PhotoQualityField mode={mode} />
          {children}
        </motion.div>
      )}
    </div>
  )
}

function PhotoQualityField({ mode }: { mode: PhotoMode }) {
  const { t } = useTranslation()
  const refine = mode === 'refine'
  const field = refine ? 'photo_refine_quality' : 'photo_quality'
  const title = refine ? t('Качество Refine') : t('Качество изображений')
  const [value, setValue] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    let request: AbortController | undefined
    async function load() {
      request?.abort()
      request = new AbortController()
      const { signal } = request
      try {
        const res = await fetch('/api/config', { cache: 'no-store', signal })
        if (!res.ok) throw new Error(field)
        const quality = (await res.json())[field]
        if (signal.aborted) return
        if (refine) setValue(isRefinePhotoQuality(quality) ? quality : DEFAULT_REFINE_PHOTO_QUALITY)
        else setValue(isPhotoQuality(quality) ? quality : DEFAULT_PHOTO_QUALITY)
      } catch {
        if (!signal.aborted) toast.error(t('Не удалось загрузить качество изображений'))
      }
    }
    void load()
    window.addEventListener('h3:photo-quality-changed', load)
    return () => {
      request?.abort()
      window.removeEventListener('h3:photo-quality-changed', load)
    }
  }, [field, refine, t])
  const { first, second } = photoPasses(value)
  const frames = refinePhotoFrames(value)
  const custom = value?.startsWith('custom:')
  const presets = refine ? REFINE_PHOTO_PRESETS : PHOTO_PRESETS
  const labels = [t('Турбо'), t('Быстрый'), t('Сбалансированный'), t('Качественный'), t('Максимальный')]

  async function save(next: string) {
    if (saving || next === value) return
    setSaving(true)
    try {
      const res = await fetch('/api/config', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ [field]: next }),
      })
      if (!res.ok || (await res.json())[field] !== next) throw new Error(field)
      setValue(next)
    } catch {
      toast.error(t('Не удалось сохранить качество изображений'))
    } finally {
      setSaving(false)
    }
  }

  return (
      <div className="grid min-w-0 gap-1.5">
        <div className="text-xs font-medium text-muted-foreground">{title}</div>
        <Select disabled={saving || value === null} value={custom ? 'custom' : value ?? ''}
          onValueChange={v => void save(v === 'custom' ? `custom:${refine ? frames : `${first}-${second}`}` : v)}>
          <SelectTrigger className="w-full min-w-0 text-xs" aria-label={title}>
            <SelectValue placeholder="…" />
          </SelectTrigger>
          <SelectContent>
            {presets.map((key, i) => (
              <SelectItem key={key} value={key}>{labels[i]} · {key.replace('-', ' → ')}</SelectItem>
            ))}
            <SelectItem value="custom">{t('Ручной')}</SelectItem>
          </SelectContent>
        </Select>
        {custom && refine && (
          <div className="grid gap-1 pt-1 text-xs">
            <span>{t('Количество кадров')}</span>
            <Select disabled={saving} value={String(frames)} onValueChange={v => void save(`custom:${v}`)}>
              <SelectTrigger className="w-full text-xs" aria-label={t('Количество кадров')}><SelectValue /></SelectTrigger>
              <SelectContent>
                {PHOTO_LENGTHS.map(n => <SelectItem key={n} value={String(n)}>{n}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
        )}
        {custom && !refine && (
          <div className="grid grid-cols-2 gap-3 pt-1">
            {[t('Первый проход'), t('Второй проход')].map((label, i) => (
              <div key={label} className="grid min-w-0 gap-1 text-xs">
                <span>{label}</span>
                <Select disabled={saving} value={String(i === 0 ? first : second)}
                  onValueChange={v => void save(i === 0 ? `custom:${v}-${Math.min(+v, second)}` : `custom:${first}-${v}`)}>
                  <SelectTrigger className="w-full text-xs" aria-label={label}><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {PHOTO_LENGTHS.filter(n => i === 0 || n <= first).map(n => (
                      <SelectItem key={n} value={String(n)}>{n}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            ))}
          </div>
        )}
        <div className="text-[11px] leading-snug text-muted-foreground">
          {refine ? t('Число кадров для одного прохода Refine.') : t('Кадры: первый проход → второй проход.')}
        </div>
      </div>
  )
}
