import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { PresetCategory } from './prompt-presets'

/**
 * (правка 1332) Свои пресеты пользователя: название + английский фрагмент
 * промпта, категория из общего справочника.
 *
 * Хранятся в localStorage (zustand persist) — переживают перезапуск студии и
 * доступны обеим вкладкам («Генерация» и «Изображения»): это настройки человека,
 * а не состояние вкладки. Выбор конкретного пресета живёт в сторе вкладки
 * (gen-store / photo-store) как обычно — здесь только сама библиотека.
 */

export interface CustomPreset {
  id: string
  category: PresetCategory
  label: string
  fragment: string
}

interface CustomPresetsState {
  items: CustomPreset[]
  add: (p: CustomPreset) => void
  update: (id: string, patch: Partial<Pick<CustomPreset, 'label' | 'fragment' | 'category'>>) => void
  remove: (id: string) => void
}

export const useCustomPresets = create<CustomPresetsState>()(
  persist(
    (set) => ({
      items: [],
      add: (p) =>
        set((s) => ({
          // дубль id маловероятен (newCustomId), но защита от повторного add
          items: s.items.some((it) => it.id === p.id) ? s.items : [...s.items, p],
        })),
      update: (id, patch) =>
        set((s) => ({
          items: s.items.map((it) => (it.id === id ? { ...it, ...patch } : it)),
        })),
      remove: (id) => set((s) => ({ items: s.items.filter((it) => it.id !== id) })),
    }),
    {
      name: 'h3-custom-presets',
      version: 1,
    },
  ),
)