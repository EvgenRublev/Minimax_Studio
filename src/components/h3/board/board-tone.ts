'use client'

/**
 * (правка 1221) Тон элемента «Доски» → переменная темы.
 *
 * Элемент хранит КЛЮЧ палитры (`accent | a..e`), а не цвет: так сохранённая
 * доска переживает смену темы, а проверка `check-comfy-sync.mjs` не находит
 * hex-классов в компонентах (правило правки 1197). `'accent'` = цвет самой
 * вкладки (`--mode`), остальные — смысловая палитра `--board-*` из globals.css.
 */
import type * as React from 'react'
import type { BoardTone } from '@/lib/board-store'

export const BOARD_TONE_KEYS: readonly BoardTone[] = [
  'accent', 'a', 'b', 'c', 'd', 'e', 'gray', 'white',
] as const

/** Подпись тона в тултипе свотча (ключ палитры сам по себе нечитаем). */
export const BOARD_TONE_LABELS: Record<BoardTone, string> = {
  accent: 'Цвет вкладки',
  a: 'Жёлтый',
  b: 'Голубой',
  c: 'Фиолетовый',
  d: 'Зелёный',
  e: 'Розовый',
  gray: 'Серый',
  white: 'Белый',
}

/** Значение CSS-переменной для ключа палитры. */
export function toneValue(tone: BoardTone): string {
  return tone === 'accent' ? 'var(--mode)' : `var(--board-${tone})`
}

/** Локальная переменная `--tone` для подложки/рамки элемента. */
export function toneStyle(tone: BoardTone): React.CSSProperties {
  return { ['--tone' as string]: toneValue(tone) } as React.CSSProperties
}
