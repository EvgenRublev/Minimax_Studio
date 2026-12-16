'use client'

/**
 * ModelsWarningBanner — показывает предупреждение вверху контента,
 * если одна или несколько моделей не скачаны.
 *
 * - Загружает /api/models/status и /api/config при монтировании.
 * - Учитывает выбранную LLM-квантизацию: неактивные квантизации не считаются missing.
 * - Собирает модели со статусом 'missing' или 'error' (не 'ready', не 'downloading').
 * - Если есть — показывает жёлтый баннер с кнопкой «Скачать в настройках».
 * - Скрывается крестиком (до перезагрузки страницы).
 */
import { useState, useEffect } from 'react'
import { AlertTriangleIcon, XIcon, DownloadIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useTranslation } from 'react-i18next' // (правка 955)

interface ModelStatusItem {
  id: string
  label: string
  status: string
  relPath: string
  /** (правка 162) optional: true — модель не обязательна (баннер не требует) */
  optional?: boolean
}

interface ModelsWarningBannerProps {
  onOpenSettings: () => void
}

/** ID mmproj-файла (vision) — не сама модель, а сопутствующий файл (правка 52) */
function isLlmMmproj(id: string): boolean {
  return id === 'llm_assistant_mmproj' || id === 'llm_assistant_qwen_mmproj'
}

/** Определяет, является ли модель LLM-квантизацией (не mmproj) */
function isLlmQuant(id: string): boolean {
  return id.startsWith('llm_assistant') && !isLlmMmproj(id)
}

/** Файл, соответствующий выбранной LLM (пустая строка = дефолт Qwen). */
function resolveSelectedLlm(llmModel: string): string {
  if (!llmModel) return 'Qwen3.5-9B-Q4_K_M.gguf'
  return llmModel
}

/** (правка 52) «Семья» выбранной LLM — от неё зависит, чей mmproj считается нужным
 *  (правка 162) добавлена семья 'bonsai' — свой mmproj, не Gemma/Qwen */
function selectedLlmFamily(llmModel: string): 'gemma' | 'qwen' | 'bonsai' {
  if (/bonsai/i.test(llmModel)) return 'bonsai'
  return /qwen/i.test(llmModel) ? 'qwen' : 'gemma'
}

export function ModelsWarningBanner({ onOpenSettings }: ModelsWarningBannerProps) {
  const { t: tt } = useTranslation() // (правка 955)

  const [missing, setMissing] = useState<ModelStatusItem[]>([])
  const [dismissed, setDismissed] = useState(false)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    const check = () => {
      Promise.all([
        fetch('/api/models/status'),
        fetch('/api/config'),
      ])
        .then(([statusRes, configRes]) => Promise.all([statusRes.json(), configRes.json()]))
        .then(([data, config]) => {
          const selectedLlm = resolveSelectedLlm(config.llm_model || '')
          const family = selectedLlmFamily(selectedLlm)
          // Bonsai-наборы учитываются только при явном выборе СВОЕГО
          // поколения (правка 1344): 'bonsai25_*' НЕ проходит под префикс
          // 'bonsai_' (7-й символ — «2»), поэтому раньше записи 2.5 считались
          // missing при ЛЮБОЙ выбранной модели — плашка требовала гигабайты
          // 2.5 даже при выбранной Qwen 3.5 или Bonsai 2.
          const isBonsai2Selected = config.llm_model === 'bonsai' || config.llm_model === 'bonsai_light'
          const isBonsai25Selected = config.llm_model === 'bonsai25'
          const notReady = (data.models ?? []).filter((m: ModelStatusItem) => {
            if (m.status === 'ready' || m.status === 'downloading') return false

            // (правка 257) Подключена СВОЯ LLM (Настройки → LLM, путь к .gguf):
            // модели ассистента из набора студии не нужны — не требуем их.
            // (правка 1344) набор 2.5 тоже не требуется (тот же префиксный
            // разрыв: 'bonsai25_*' не проходит под 'bonsai_').
            if (config.llm_custom_model && (isLlmQuant(m.id) || isLlmMmproj(m.id) || m.id.startsWith('bonsai_') || m.id.startsWith('bonsai25_'))) {
              return false
            }

            // (правка 162) Опциональные модели (bonsai_model_light) не требуются
            if (m.optional) return false

            // (правка 160) Bonsai-набор: видим только когда Bonsai выбрана.
            // bonsai_mmproj — часть набора (не optional), поэтому попадает сюда.
            // (правка 1344) Поколения раздельно: записи 2.5 считаются только
            // при выбранной 2.5, набор Bonsai 2 — только при выбранной 2.
            if (m.id.startsWith('bonsai25_') && !isBonsai25Selected) return false
            if (m.id.startsWith('bonsai_') && !isBonsai2Selected) return false

            // LLM-квантизации: считаем только выбранную
            if (isLlmQuant(m.id)) {
              const file = m.relPath.split('/').pop() || ''
              if (file !== selectedLlm) return false
            }

            // (правка 52) mmproj: считаем только того семейства, что выбрано
            // (Gemma и Qwen3.5 имеют разные mmproj-файлы)
            // (правка 170) BUGFIX: при выбранной Bonsai (family === 'bonsai')
            // gemma/qwen mmproj НЕ требуются — у Bonsai свой bonsai_mmproj
            // (он обрабатывается правилом bonsai_ выше). Раньше семья 'bonsai'
            // проваливалась в ветку Gemma (isQwenMmproj=false === (family!=='qwen'))
            // и баннер вечно требовал mmproj-BF16.gguf от Gemma при полностью
            // скачанном Bonsai — «вижн-модель не скачана», хотя она на месте.
            if (isLlmMmproj(m.id)) {
              if (family === 'bonsai') return false
              const isQwenMmproj = m.id === 'llm_assistant_qwen_mmproj'
              if (isQwenMmproj !== (family === 'qwen')) return false
            }

            return true
          })
          setMissing(notReady)
        })
        .catch(() => {
          /* API недоступен — не показываем баннер */
        })
        .finally(() => setLoading(false))
    }
    check()
    // Периодический перерасчёт: раньше баннер вычислялся один раз на маунте
    // и оставался устаревшим, когда пользователь менял/докачивал модели
    // в настройках (до перезагрузки страницы).
    const t = setInterval(check, 15_000)
    return () => clearInterval(t)
  }, [])

  if (loading || dismissed || missing.length === 0) return null

  const label =
    missing.length === 1
      ? tt("Не скачана модель: {{p1}}", { p1: tt(missing[0].label) })
      : missing.length === 2
        ? tt("Не скачаны модели: {{p1}}", { p1: missing.map((m) => tt(m.label)).join(', ') })
        : tt("Не скачано моделей: {{p1}}. Генерация будет работать некорректно.", { p1: missing.length })

  return (
    <div className="flex items-center gap-2 px-4 py-1.5 bg-[var(--surface-2)] border-b border-border rounded-b-xl shrink-0">
      <AlertTriangleIcon className="w-3.5 h-3.5 text-warning shrink-0" />
      <span className="text-xs text-foreground/80 flex-1 min-w-0 truncate" title={label}>
        {label}
      </span>
      <Button
        size="sm"
        variant="ghost"
        className="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground shrink-0"
        onClick={onOpenSettings}
      >
        <DownloadIcon className="w-3 h-3" />
        {' '}{tt("Скачать в настройках")}
      </Button>
      <button
        type="button"
        onClick={() => setDismissed(true)}
        className="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-white/5 shrink-0"
        title={tt("Скрыть")}
      >
        <XIcon className="w-3 h-3" />
      </button>
    </div>
  )
}