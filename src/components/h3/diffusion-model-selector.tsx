'use client'

/**
 * Diffusion Model Selector — строка с текущей моделью,
 * по клику раскрывается список альтернативных моделей.
 * (правка 45; правка 90 — кнопка «Добавить» с загрузкой файла
 * в models/diffusion_models/, как у LoRA;
 * правка 104 — прогресс загрузки в общем store: закрытие окна
 * настроек больше не сбрасывает индикатор и не прерывает загрузку.)
 */
import { useState, useEffect, useCallback, useRef } from 'react'
import { toast } from '@/lib/toast'
import { PackageIcon, ChevronDownIcon, CheckIcon, RotateCcwIcon, PlusIcon, Loader2Icon } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { useModelUploadStore } from '@/lib/model-upload-store'
import { useTranslation } from 'react-i18next' // (правка 955)
import { checkLocalUploadExists, pickUploadOutcome } from '@/lib/upload-outcome' // (правка 1377)

interface ModelsResponse {
  models: string[]
  default: string
  current: string
}

export function DiffusionModelSelector() {
  const { t } = useTranslation() // (правка 955)

  const [models, setModels] = useState<string[]>([])
  const [defaultModel, setDefaultModel] = useState('')
  const [selected, setSelected] = useState('')
  const [expanded, setExpanded] = useState(false)
  const [saving, setSaving] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)

  // (правка 104) Состояние загрузки — в общем store (живёт вне React-дерева):
  // Radix при закрытии диалога размонтирует панель, но загрузка и её прогресс
  // сохраняются; повторное открытие подхватывает тот же индикатор.
  const uploading = useModelUploadStore((s) => s.active && s.target === 'diffusion')
  const uploadProgress = useModelUploadStore((s) => s.progress)

  const refresh = useCallback(async () => {
    try {
      const r = await fetch('/api/comfy/diffusion-models')
      const d: ModelsResponse = await r.json()
      setModels(d.models)
      setDefaultModel(d.default)
      setSelected((prev) => prev || d.current || d.default)
    } catch {
      /* ignore */
    }
  }, [])

  useEffect(() => { void refresh() }, [refresh])

  /* (правка 90) Загрузка файла модели в models/diffusion_models/.
   * XHR ради прогресса (fetch не умеет upload progress).
   * (правка 104) Прогресс пишется в общий store — запрос живёт в этом
   * промисе вне компонента, поэтому закрытие окна настроек его НЕ
   * прерывает; тост и refresh() выполнятся в любом случае.
   * (правка 1374) Честный итог. Сервер пишет .part и переименовывает файл
   * ДО того, как ответ доходит до клиента, а гигабайтный POST на тяжёлом
   * диске мог оборваться уже после записи (Node резала сокет по своему
   * requestTimeout — см. server.js). Раньше любой сбой означал тост
   * «Ошибка загрузки модели», хотя модель в списке уже стояла. Теперь итог
   * решается по диску, а не по слову соединения; 409 («уже есть») — не ошибка. */
  const handleFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    e.target.value = ''

    // (правка 1377) Сначала спрашиваем, нет ли ЛОКАЛЬНОГО файла с таким именем:
    // дубликат не начинаем грузить (гигабайты впустую), а ранний 409 больше не
    // путается со старым файлом. Проверка не удалась (null) — не блокируем.
    const existedBefore = await checkLocalUploadExists('/api/comfy/diffusion-models', file.name)
    if (existedBefore === true) {
      toast.info(t("Такая модель уже есть в списке"), { description: file.name })
      return
    }

    const { start, setProgress, done } = useModelUploadStore.getState()
    start('diffusion', file.name)
    let status = 0
    try {
      const form = new FormData()
      form.append('file', file)
      await new Promise<void>((resolve, reject) => {
        const xhr = new XMLHttpRequest()
        xhr.open('POST', '/api/comfy/diffusion-models')
        xhr.upload.onprogress = (ev) => {
          if (ev.lengthComputable) {
            setProgress((ev.loaded / ev.total) * 100)
          }
        }
        xhr.onload = () => {
          status = xhr.status
          if (xhr.status >= 200 && xhr.status < 300) {
            resolve()
          } else {
            try { reject(new Error(JSON.parse(xhr.responseText).error || `HTTP ${xhr.status}`)) }
            catch { reject(new Error(`Upload failed (${xhr.status})`)) }
          }
        }
        xhr.onerror = () => reject(new Error('Network error'))
        xhr.send(form)
      })
      toast.success(t("Модель загружена"), { description: file.name })
    } catch (err) {
      // (правка 1377) Итог — по диску с учётом состояния ДО попытки: «успех»
      // только если файла не было и он появился; старый файл при обрыве
      // раннего 409 — «уже есть», а не «загружено».
      const existsAfter = (await checkLocalUploadExists('/api/comfy/diffusion-models', file.name)) === true
      const outcome = pickUploadOutcome({ status, existedBefore, existsAfter })
      if (outcome === 'success') {
        toast.success(t("Модель загружена"), { description: file.name })
      } else if (outcome === 'exists') {
        toast.info(t("Такая модель уже есть в списке"), { description: file.name })
      } else {
        toast.error(t("Ошибка загрузки модели"), { description: err instanceof Error ? err.message : String(err) })
      }
    } finally {
      await refresh()
      done()
    }
  }

  const save = useCallback(async (value: string) => {
    setSaving(true)
    try {
      const res = await fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ diffusion_model: value }),
      })
      if (res.ok) {
        toast.success(
          value && value !== defaultModel ? t("Модель: {{p1}}", { p1: value }) : t("Базовая модель"),
          { duration: 2500 },
        )
      }
    } catch {
      toast.error(t("Не удалось сохранить"))
    } finally {
      setSaving(false)
    }
  }, [defaultModel])

  const handleSelect = (value: string) => {
    setSelected(value)
    save(value)
    setExpanded(false)
  }

  const isDefault = !selected || selected === defaultModel
  const displayName = selected || defaultModel || '—'

  return (
    <div className="divide-y divide-border/50">
      {/* Текущая модель: шапку группы даёт карточка настроек */}
      <div className="flex items-center gap-2 px-3.5 py-2.5">
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          <PackageIcon className={cn('w-4 h-4 shrink-0', isDefault ? 'text-muted-foreground' : 'text-mode')} />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-xs font-medium text-foreground">{displayName}</span>
            <span className="text-[10px] text-muted-foreground">
              {isDefault ? t("Базовая модель") : t("Альтернативная модель")}
            </span>
          </span>
          <ChevronDownIcon className={cn('h-4 w-4 shrink-0 text-muted-foreground transition-transform', expanded && 'rotate-180')} />
        </button>
        <Button
          variant="outline"
          size="sm"
          onClick={() => fileInputRef.current?.click()}
          disabled={uploading}
          className="h-7 shrink-0 gap-1.5 text-xs"
        >
          {uploading ? <Loader2Icon className="w-3.5 h-3.5 animate-spin" /> : <PlusIcon className="w-3.5 h-3.5" />}
          {' '}{t("Добавить")}
        </Button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".safetensors"
          className="hidden"
          onChange={handleFile}
        />
      </div>

      {/* (правка 1282) Модель выбрана, а файла на диске нет: его удалили, или
          config.ini приехал с другой машины. Раньше из-за этого прогон вставал
          уже на валидации графа — «Недопустимое значение для
          <UNETLoader.unet_name>». Теперь сервер сам откатывается на базовую
          модель, и мы честно пишем об этом здесь. */}
      {selected && models.length > 0 && !models.includes(selected) && (
        <p className="px-3.5 pb-2 text-[10px] leading-snug text-destructive">
          {t("Файл выбранной модели не найден в models/diffusion_models — генерация пойдёт на базовой модели")}
        </p>
      )}

      {/* Upload progress (правка 90; правка 104 — состояние из общего store) */}
      {uploading && (
        <div className="space-y-1 px-3.5 py-2.5">
          <div className="h-1 overflow-hidden rounded-full bg-[var(--surface-1)]">
            <div
              className="h-full rounded-full bg-mode transition-all duration-200"
              style={{ width: `${uploadProgress}%` }}
            />
          </div>
          {/* (правка 1374) 100 % — это отдача байтов браузером; запись на диск
               ещё идёт. Хвост без подписи читался как зависание. */}
          <p className="text-right text-[10px] text-muted-foreground">
            {uploadProgress >= 100 ? t("Запись на диск…") : `${uploadProgress}%`}
          </p>
        </div>
      )}

      {/* Expanded list */}
      {expanded && (
        <div className="max-h-56 overflow-y-auto py-1">
          {models.map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => handleSelect(m)}
              disabled={saving}
              className={cn(
                'flex w-full items-center gap-2 px-3.5 py-1.5 text-left text-xs transition-colors',
                selected === m
                  ? 'bg-mode/10 text-mode'
                  : 'text-foreground/80 hover:bg-[var(--surface-1)]',
              )}
            >
              {selected === m && <CheckIcon className="w-3 h-3 shrink-0" />}
              <span className="flex-1 truncate">{m}</span>
              {m === defaultModel && (
                <span className="shrink-0 rounded bg-[var(--surface-3)] px-1 py-0.5 text-[9px] text-muted-foreground">
                  {t("базовая")}
                </span>
              )}
            </button>
          ))}

          {/* Reset to default */}
          {!isDefault && (
            <button
              type="button"
              onClick={() => handleSelect('')}
              disabled={saving}
              className="flex w-full items-center gap-2 px-3.5 py-1.5 text-left text-xs text-warning/80 transition-colors hover:bg-warning/10 hover:text-warning"
            >
              <RotateCcwIcon className="w-3 h-3 shrink-0" />
              {' '}{t("Вернуть базовую модель")}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
