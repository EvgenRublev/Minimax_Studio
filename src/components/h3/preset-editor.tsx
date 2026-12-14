import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { PROMPT_PRESETS, type PresetCategory } from '@/lib/comfy/prompt-presets'
import { findCustom, newCustomId, normalizeCustom } from '@/lib/comfy/preset-custom'
import { useCustomPresets } from '@/lib/comfy/preset-custom-store'

/**
 * (правка 1332) Редактор своих пресетов: название + английский фрагмент
 * промпта в любой из пяти категорий. «Взять за основу» подставляет фрагмент
 * любого встроенного пресета — человек правит его под себя и переиспользует.
 * Ниже — список своих пресетов выбранной категории: Изменить / Удалить.
 *
 * Библиотека живёт в localStorage (preset-custom-store) — переживает
 * перезапуск; после «Сохранить» родитель может сразу выбрать свежий пресет.
 */

const CATEGORIES: PresetCategory[] = ['style', 'grade', 'film', 'camera', 'motion']

const CATEGORY_LABEL: Record<PresetCategory, string> = {
  style: 'Стиль',
  grade: 'Колор-грейд',
  film: 'Плёнка и оптика',
  camera: 'Ракурс и композиция',
  motion: 'Движение камеры',
}

export function PresetEditor({
  open,
  category,
  onClose,
  onSaved,
}: {
  open: boolean
  category?: PresetCategory
  onClose: () => void
  /** после «Сохранить» — выбрать свежий пресет в вкладке */
  onSaved?: (cat: PresetCategory, id: string) => void
}) {
  const { t: tt } = useTranslation()
  const items = useCustomPresets((s) => s.items)
  const add = useCustomPresets((s) => s.add)
  const update = useCustomPresets((s) => s.update)
  const remove = useCustomPresets((s) => s.remove)

  const [cat, setCat] = useState<PresetCategory>('style')
  const [name, setName] = useState('')
  const [fragment, setFragment] = useState('')
  const [editId, setEditId] = useState<string | null>(null)

  // (образец 467) при каждом открытии — чистая форма на выбранную категорию
  useEffect(() => {
    if (!open) return
    setCat(category || 'style')
    setName('')
    setFragment('')
    setEditId(null)
  }, [open, category])

  const mine = items.filter((it) => it.category === cat)

  const save = () => {
    const norm = normalizeCustom(name, fragment)
    if (!norm) {
      toast.error(tt('Название 2–60 символов, фрагмент 3–400 символов'))
      return
    }
    if (editId) {
      update(editId, { label: norm.label, fragment: norm.fragment, category: cat })
      toast.success(tt('Пресет обновлён'))
    } else {
      const id = newCustomId()
      add({ id, category: cat, label: norm.label, fragment: norm.fragment })
      toast.success(tt('Пресет добавлен'))
      onSaved?.(cat, id)
    }
    onClose()
  }

  const edit = (id: string) => {
    const it = findCustom(items, id)
    if (!it) return
    setEditId(id)
    setCat(it.category)
    setName(it.label)
    setFragment(it.fragment)
  }

  const basePick = (pid: string) => {
    const src = PROMPT_PRESETS[cat].find((p) => p.id === pid)
    if (src) setFragment(src.fragment)
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{tt('Редактор пресета')}</DialogTitle>
        </DialogHeader>

        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <span className="text-xs text-muted-foreground">{tt('Категория')}</span>
              <Select value={cat} onValueChange={(v) => setCat(v as PresetCategory)}>
                <SelectTrigger className="w-full h-9 bg-[var(--surface-2)] border-border text-sm rounded-md">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className="bg-[var(--surface-3)] border-border">
                  {CATEGORIES.map((c) => (
                    <SelectItem key={c} value={c}>{tt(CATEGORY_LABEL[c])}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <span className="text-xs text-muted-foreground">{tt('Взять за основу')}</span>
              <Select onValueChange={basePick}>
                <SelectTrigger className="w-full h-9 bg-[var(--surface-2)] border-border text-sm rounded-md">
                  <SelectValue placeholder={tt('Взять за основу')} />
                </SelectTrigger>
                <SelectContent className="bg-[var(--surface-3)] border-border">
                  {PROMPT_PRESETS[cat].map((p) => (
                    <SelectItem key={p.id} value={p.id}>{tt(p.label)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="space-y-1">
            <span className="text-xs text-muted-foreground">{tt('Название пресета')}</span>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={60}
              placeholder={tt('Название пресета')}
              className="h-9 w-full rounded-md border border-border bg-[var(--surface-2)] px-3 text-sm text-foreground"
            />
          </div>

          <div className="space-y-1">
            <span className="text-xs text-muted-foreground">{tt('Фрагмент промпта (английский)')}</span>
            <textarea
              value={fragment}
              onChange={(e) => setFragment(e.target.value)}
              maxLength={400}
              rows={5}
              placeholder={tt('Фрагмент промпта (английский)')}
              className="w-full rounded-md border border-border bg-[var(--surface-2)] px-3 py-2 text-sm text-foreground"
            />
          </div>

          {mine.length > 0 && (
            <div className="space-y-1">
              <span className="text-xs text-muted-foreground">{tt('Мои пресеты')}</span>
              {mine.map((it) => (
                <div
                  key={it.id}
                  className="flex items-center justify-between gap-2 rounded-md border border-border bg-[var(--surface-2)] px-2 py-1.5"
                >
                  <span className="truncate text-xs text-foreground">{it.label}</span>
                  <span className="flex shrink-0 gap-1">
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-6 px-2 text-xs"
                      onClick={() => edit(it.id)}
                    >
                      {tt('Изменить')}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-6 px-2 text-xs text-destructive"
                      onClick={() => remove(it.id)}
                    >
                      {tt('Удалить')}
                    </Button>
                  </span>
                </div>
              ))}
            </div>
          )}

          <p className="text-[10px] text-muted-foreground/70 leading-snug">
            {tt('Свой пресет хранится в программе — переживает перезапуск')}
          </p>
        </div>

        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>{tt('Отмена')}</Button>
          <Button size="sm" onClick={save}>
            {editId ? tt('Обновить пресет') : tt('Сохранить пресет')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}