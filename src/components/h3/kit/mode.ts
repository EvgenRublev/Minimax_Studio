'use client'

/* (правка 1197) Единый слой примитивов вкладок («каркас»).
 *
 * Назначение: убрать разнобой, который накопился из-за того, что каждая
 * вкладка рисовала шапку, группы, подписи и кнопки своими тейлвинд-классами
 * с зашитыми цветами палитры (`text-cyan-400`, `bg-violet-500/10`, …).
 * Всё здесь берёт цвет/радиус/высоту только из токенов темы (см. блок
 * `.ui-*` в src/app/globals.css), поэтому вид остаётся согласованным и в
 * «Ночной», и в «Серой», и в «Студии».
 *
 * Цветовой кодировке вкладок (у каждой свой цвет — это сохранено намеренно)
 * примитивы передают режим через `mode`, а тот превращается в локальную
 * CSS-переменную `--mode`, которую читают `.ui-*`-классы.
 */

import * as React from 'react'
import { MODE_COLOR, type ModeColorKey } from '@/lib/mode-colors'

/** Стиль с локальной переменной цвета режима (вкладки/пилюли/сегменты).
 *  Принимает и ключ режима ('refine'), и готовый цвет ('#10B981', 'var(--warning)'). */
export function modeStyle(mode?: ModeColorKey | string): React.CSSProperties | undefined {
  if (!mode) return undefined
  if (/^(#|var\(|rgb|color-mix)/.test(mode)) return cssMode(mode)
  const hex = (MODE_COLOR as Record<string, string>)[mode]
  return hex ? cssMode(hex) : undefined
}

/** Локальная переменная цвета для произвольного значения (бейдж очереди и т. п.). */
export function colorVar(hex: string): React.CSSProperties {
  return cssMode(hex)
}

function cssMode(hex: string): React.CSSProperties {
  const vars: Record<string, string> = { '--mode': hex }
  return vars as React.CSSProperties
}
