'use client'

/**
 * (правка 1213) Общий контроль масштаба превью для обеих галерей.
 *
 * Разъезд получился такой: в «Генерации» переключатель сделан системным
 * `.ui-icon-seg` (правка 1197 — активная ступень берёт акцент темы), а в
 * «Изображениях» своим набором tailwind-классов (`rounded-lg border
 * border-border`, `bg-mode/20 text-mode`). Один и тот же контроль в двух
 * вкладках выглядел по-разному: рамка, размер кнопок и подсветка активной
 * ступени отличались. Рядом была и вторая разница: в видеогалерее «Обновить»
 * — только значок, в картинках — значок с подписью.
 *
 * Настройка и так одна на обе вкладки (localStorage
 * `minimax.gallery.preview-size`, см. src/lib/preview-size.ts) — теперь и
 * элемент один.
 */
import { useTranslation } from 'react-i18next'
import { Grid3x3Icon, LayoutGridIcon, Maximize2Icon, RefreshCcwIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import type { PreviewSize } from '@/lib/preview-size'

/** Порядок тот же, что PREVIEW_SIZE_ORDER: крупные → средние → мелкие. */
const SIZES = [
  ['large', Maximize2Icon, 'Крупные превью'],
  ['medium', LayoutGridIcon, 'Средние превью'],
  ['small', Grid3x3Icon, 'Мелкие превью'],
] as const

export function PreviewSizeSegment({
  value,
  onChange,
}: {
  value: PreviewSize
  onChange: (size: PreviewSize) => void
}) {
  const { t: tt } = useTranslation()
  return (
    <div className="ui-icon-seg" role="group" aria-label={tt('Размер превью')}>
      {SIZES.map(([size, Icon, label]) => (
        <button
          key={size}
          type="button"
          onClick={() => onChange(size)}
          className="ui-icon-seg__item"
          title={tt(label)}
          aria-label={tt(label)}
          aria-pressed={value === size}
        >
          <Icon className="w-3.5 h-3.5" />
        </button>
      ))}
    </div>
  )
}

/** Кнопка перезагрузки галереи — одна на обе вкладки (значок + подпись). */
export function GalleryRefreshButton({ onClick }: { onClick: () => void }) {
  const { t: tt } = useTranslation()
  return (
    <Button
      size="sm"
      variant="ghost"
      className="h-7 gap-1.5 text-[12px]"
      onClick={onClick}
      title={tt('Обновить')}
    >
      <RefreshCcwIcon className="w-3.5 h-3.5" />
      {tt('Обновить')}
    </Button>
  )
}
