import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { PRESET_NONE } from './prompt-presets'

/**
 * (правка 1338) Правки ВСТРОЕННЫХ пресетов: человек правит стандартный пресет
 * через правый клик → «Редактировать». Каталог живёт в коде (prompt-presets.ts),
 * поэтому правки хранятся отдельно, по id встроенного пресета: подпись +
 * фрагмент. Сам каталог не трогается — «Сбросить к оригиналу» возвращает всё,
 * а старый персист с неизменными id продолжает работать байт-в-байт.
 *
 * Как свои пресеты: localStorage (zustand persist), переживает перезапуск,
 * общий для обеих вкладок («Генерация» и «Изображения»).
 */

export interface PresetOverride {
  /** подпись карточки (plain-текст); пусто — подпись из каталога */
  label?: string
  /** фрагмент промпта (английский) */
  fragment: string
}

interface PresetOverridesState {
  byId: Record<string, PresetOverride>
  set: (id: string, ov: PresetOverride) => void
  reset: (id: string) => void
}

export const usePresetOverrides = create<PresetOverridesState>()(
  persist(
    (set) => ({
      byId: {},
      set: (id, ov) => set((s) => ({ byId: { ...s.byId, [id]: ov } })),
      reset: (id) =>
        set((s) => {
          const next = { ...s.byId }
          delete next[id]
          return { byId: next }
        }),
    }),
    {
      name: 'h3-preset-overrides',
      version: 1,
    },
  ),
)

/**
 * Для отправки на сервер: карта «выбранный id встроенного пресета → правленый
 * фрагмент». В карту попадают только реально выбранные id с непустым
 * фрагментом — как customFragmentMap, только по override-стору.
 */
export function overrideFragmentMap(
  byId: Record<string, PresetOverride>,
  selection: Record<string, string | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const id of Object.values(selection)) {
    if (!id || id === PRESET_NONE) continue
    const ov = byId[id]
    if (ov && typeof ov.fragment === 'string' && ov.fragment.trim()) {
      out[id] = ov.fragment.trim()
    }
  }
  return out
}