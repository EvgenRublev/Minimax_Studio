'use client'

/**
 * (правка 997) Выбор папки сохранения результата — одинаковый на всех
 * вкладках, прямо над кнопкой запуска.
 */
import { useEffect, useState } from 'react'
import { FolderIcon } from 'lucide-react'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'

export function OutputFolderPicker({
  value,
  onChange,
  className,
}: {
  value: string
  onChange: (folder: string) => void
  className?: string
}) {
  const { t } = useTranslation()
  const [folders, setFolders] = useState<string[]>([])

  useEffect(() => {
    let cancelled = false
    void fetch('/api/comfy/folders')
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { folders?: string[] } | null) => {
        if (!cancelled && Array.isArray(d?.folders)) setFolders(d.folders)
      })
      .catch(() => { /* папки не критичны */ })
    return () => { cancelled = true }
  }, [])

  const list = value && !folders.includes(value) ? [value, ...folders] : folders

  return (
    <label
      className={cn('flex items-center gap-2 text-[11px] text-muted-foreground', className)}
      title={t("Куда сохранить результат: общая папка output или выбранная папка проекта")}
    >
      <FolderIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <span className="shrink-0">{t("Папка:")}</span>
      <Select
        value={value || '__root__'}
        onValueChange={(v) => onChange(v === '__root__' ? '' : v)}
      >
        <SelectTrigger className="h-8 w-full min-w-0 flex-1 text-[11px]">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="__root__">{t("Общая папка")}</SelectItem>
          {list.map((f) => (
            <SelectItem key={f} value={f}>{f}</SelectItem>
          ))}
        </SelectContent>
      </Select>
    </label>
  )
}
