'use client'

/**
 * (правка 112) WelcomeDialog — всплывающее окно при первом запуске.
 * (правка 113) Галочка «Больше не показывать»: флаг пишется ТОЛЬКО если
 * галочка стоит; без галочки окно показывается при каждом запуске.
 * Окно сделано крупнее и спокойнее: шапка с обычной подписью,
 * карточки шагов, акцент приложения (gradient-creative).
 *
 * Краткая инструкция, как начать работать с программой:
 *   1. Настройки → «Общие» → скачать модели (единоразово);
 *   2. «Генерация» → промпт → «Сгенерировать видео»;
 *   3. Результат попадает в «Галерею», апскейл — в «Upscale».
 * Более детальная информация — на вкладке «Обучение» (кнопка-ссылка).
 */
import { useState } from 'react'
import { motion } from 'framer-motion'
import { SparklesIcon, SettingsIcon, GraduationCapIcon, XIcon, ArrowRightIcon, AlertTriangleIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useTranslation } from 'react-i18next' // (правка 955)

interface WelcomeDialogProps {
  /**
   * Закрыть окно. dontShowAgain=true — пометить как «не показывать»
   * (флаг делает родитель); false — закрыть, но при следующем запуске
   * показать снова (правка 113).
   */
  onClose: (dontShowAgain: boolean) => void
  /** Закрыть окно и открыть диалог настроек (скачать модели). */
  onOpenSettings: (dontShowAgain: boolean) => void
  /** Закрыть окно и перейти на вкладку «Обучение». */
  onGoLearn: (dontShowAgain: boolean) => void
}

interface StepDef {
  title: string
  text: string
}

function Step({ n, title, text }: { n: number } & StepDef) {
  return (
    <div className="flex items-start gap-3 rounded-lg border border-border bg-surface-2 px-3.5 py-3">
      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-border bg-surface-3 text-[11px] font-medium text-muted-foreground">
        {n}
      </span>
      <div className="min-w-0">
        <p className="text-[13px] font-medium text-foreground">{title}</p>
        <p className="mt-0.5 text-[11.5px] leading-relaxed text-muted-foreground">{text}</p>
      </div>
    </div>
  )
}

export function WelcomeDialog({ onClose, onOpenSettings, onGoLearn }: WelcomeDialogProps) {
  const { t } = useTranslation() // (правка 955)

  // (правка 113) «Больше не показывать» — по умолчанию снята:
  // без галочки окно будет появляться при каждом запуске.
  const [hideForever, setHideForever] = useState(false)

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className="modal-backdrop fixed inset-0 z-[10000] flex items-center justify-center bg-black/70 p-4"
      onClick={() => onClose(hideForever)}
    >
      <motion.div
        initial={{ scale: 0.97, opacity: 0 }}
        animate={{ scale: 1, opacity: 1 }}
        exit={{ scale: 0.97, opacity: 0 }}
        className="w-full max-w-lg max-h-[85vh] rounded-2xl border border-border bg-surface-1 overflow-hidden flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="overflow-hidden flex items-center gap-3.5 px-5 py-4 border-b border-border shrink-0">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border bg-surface-2">
            <SparklesIcon className="h-4 w-4 text-muted-foreground" />
          </span>
          <div className="flex-1 min-w-0">
            <h2 className="text-[17px] font-semibold leading-tight tracking-tight text-foreground">
              {t("Добро пожаловать в")}{' '} MiniMax H3 Studio 7
            </h2>
            <p className="mt-1 text-[11.5px] text-muted-foreground">
              {t("Генерация видео со звуком — прямо на вашей видеокарте")}
            </p>
          </div>
          <button
            type="button"
            onClick={() => onClose(hideForever)}
            className="p-2 rounded-lg text-muted-foreground hover:text-foreground hover:bg-surface-2 transition-colors shrink-0"
            title={t("Закрыть")}
          >
            <XIcon className="w-4.5 h-4.5" />
          </button>
        </div>

        {/* Steps (краткая инструкция) */}
        <div className="px-5 py-4 space-y-2 overflow-y-auto">
          <p className="text-[10px] font-medium uppercase tracking-[0.14em] text-muted-foreground">
            {t("Чтобы начать — три шага")}
          </p>
          <Step
            n={1}
            title={t("Скачайте модели")}
            text="Настройки (шестерёнка внизу сайдбара) → «Общие» → «Скачать все». Это единоразово — после этого интернет больше не нужен."
          />
          <Step
            n={2}
            title={t("Сгенерируйте первое видео")}
            text="Вкладка «Генерация»: выберите режим (Текст / Кадры / Референсы), опишите сцену (или попросите Ассистента), выберите разрешение и длительность — «Сгенерировать видео»."
          />
          <Step
            n={3}
            title={t("Смотрите результат")}
            text="Готовые видео сохраняются в «Галерею», сделать их чётче можно на вкладке «Upscale»."
          />

          {/* (правка 132) Предупреждение про файл подкачки — частая причина ошибок */}
          <div className="rounded-lg border border-warning/25 bg-warning/[0.05] px-3.5 py-3 space-y-2">
            <div className="flex items-center gap-2">
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-warning/10">
                <AlertTriangleIcon className="w-3.5 h-3.5 text-warning" />
              </span>
              <p className="text-[12.5px] font-medium text-warning">{t("Важно: увеличьте файл подкачки")}</p>
            </div>
            <p className="text-[11.5px] text-muted-foreground leading-relaxed">
              {t("Для работы программы нужен большой файл подкачки (virtual memory). Если он небольшой — программа может выдавать ошибку «не хватает памяти».")}
            </p>
            <div className="rounded-lg border border-border bg-surface-2 px-3 py-2 text-[11.5px] text-foreground/80 leading-relaxed space-y-1">
              <p className="font-medium text-foreground">{t("Как увеличить:")}</p>
              <p>1. Win + R → <code className="font-mono bg-surface-3 px-1 rounded">sysdm.cpl</code> → Enter</p>
              <p>{t("2. Вкладка «Дополнительно» → «Быстродействие» → «Параметры» → «Виртуальная память» → «Изменить»")}</p>
              <p>{t("3. Снять галочку «Автоматически определять»")}</p>
              <p>{t("4. Выбрать диск, поле «Максимальный размер (МБ)» = 32768 (или больше)")}</p>
              <p>{t("5. «Установить» → «ОК» →")}{' '} <b>{t("перезагрузить ПК")}</b></p>
            </div>
          </div>

          {/* Ссылка на подробный тур */}
          <div className="rounded-lg border border-border bg-surface-2 px-3.5 py-2.5 flex items-center gap-3">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-surface-3">
              <GraduationCapIcon className="w-3.5 h-3.5 text-muted-foreground" />
            </span>
            <p className="text-[11.5px] text-muted-foreground flex-1 min-w-0 leading-relaxed">
              {t("Подробный пошаговый тур с картинками — на вкладке")}{' '} <span className="font-medium text-foreground">{t("«Обучение»")}</span>
            </p>
            <button
              type="button"
              onClick={() => onGoLearn(hideForever)}
              className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11.5px] font-medium text-foreground bg-surface-3 hover:bg-surface-4 border border-border transition-colors"
            >
              {t("Открыть")}{' '}
              <ArrowRightIcon className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* Footer (галочка «больше не показывать» + кнопки) */}
        <div className="border-t border-border px-5 py-3.5 space-y-3 shrink-0">
          <label className="flex items-center gap-2.5 cursor-pointer select-none group">
            <input
              type="checkbox"
              checked={hideForever}
              onChange={(e) => setHideForever(e.target.checked)}
              className="w-4 h-4 rounded accent-[var(--primary)] cursor-pointer shrink-0"
            />
            <span className="text-xs text-muted-foreground group-hover:text-foreground transition-colors">
              {t("Больше не показывать это окно")}
            </span>
          </label>
          <div className="flex items-center gap-2.5">
            <Button
              variant="outline"
              size="sm"
              className="flex-1"
              onClick={() => onOpenSettings(hideForever)}
            >
              <SettingsIcon className="w-3.5 h-3.5" />
              {' '}{t("Открыть настройки")}
            </Button>
            <Button size="sm" className="flex-1" onClick={() => onClose(hideForever)}>
              {t("Понятно")}
            </Button>
          </div>
        </div>
      </motion.div>
    </motion.div>
  )
}
