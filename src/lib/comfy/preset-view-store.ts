import { create } from 'zustand'
import { persist } from 'zustand/middleware'

/**
 * (правка 1334) Вид отображения пресетов: «Плитка» (грид карточек, правки
 * 1331/1333) или «Список» (аккордеон: строка категории раскрывается, внутри —
 * пресеты группы строками с превью).
 *
 * Выбор живёт в localStorage — одна настройка на обе вкладки («Генерация» и
 * «Изображения»), переживает перезапуск студии. Дефолт — плитка: превью на
 * виду без единого клика.
 */

export type PresetViewMode = 'grid' | 'list'

interface PresetViewState {
  mode: PresetViewMode
  setMode: (m: PresetViewMode) => void
}

export const usePresetView = create<PresetViewState>()(
  persist(
    (set) => ({
      mode: 'grid',
      setMode: (m) => set({ mode: m }),
    }),
    {
      name: 'h3-preset-view',
      version: 1,
    },
  ),
)