'use client'

/**
 * (правка 1278) Стор подвкладки «Refine» раздела «Изображения».
 *
 * Картинка в студии — это один кадр 22-кадрового клипа (правка 1186), поэтому
 * Refine фото идёт ТЕМ ЖЕ трактом, что видео-Refine: PNG размножается до 22
 * кадров, кодируется VAE, проходит латентный апскейлер и сигма-лестницу Pass 2,
 * а на выход пишется PNG. Здесь живёт только UI-состояние (источник, промпт,
 * параметры): вкладка размонтируется при переключении подвкладок, локальный
 * useState терялся бы.
 *
 * Параметры намеренно НЕ общие с видеостором `refine-target-store`: картинка и
 * видео обычно улучшаются разными лестницами, и выбор в одном не должен менять
 * настройки другого.
 */
import { create } from 'zustand'
import { REFINER_LORA_STRENGTH_DEFAULT } from '@/lib/comfy/refiner-lora'
// (правка 1281) свои референсы — та же форма, что у видео-Refine (общая панель)
import type { RefineUserRef } from '@/lib/refine-target-store'

/** Источник — картинка из output (галерея «Изображения») или файл с диска. */
export interface PhotoRefineSource {
  filename: string
  subfolder: string
  /** Адрес превью (для панели источника). */
  url: string
  /**
   * (правка 1281) Путь в ComfyUI input/, если источник загружен с диска:
   * копия из output не нужна, сервер берёт файл напрямую (тот же механизм,
   * что у видео-Refine, правка 265).
   */
  inputSource?: string
}

export interface PhotoRefineParams {
  /** Цель: 'same' — без апскейла, пресеты — короткая сторона, 'free' — Мп. */
  target: 'same' | '720' | '1080' | '1440' | '2160' | 'free'
  steps: '2' | '3' | '4' | '5' | '6' | '7'
  /** σ_start лестницы Pass 2 («Влияние Refine»). */
  strength: number
  /** Сила refiner-LoRA Open-Regenerate 2K («Детализация»), 0..2. */
  detail: number
  /** Режим размера референсов: 'match' дешевле, 'max' точнее по идентичности. */
  refDetail: 'match' | 'max'
  /** Цель «Свободное разрешение» в Мп. */
  targetMp: number
}

/**
 * (правка 1290) Заводской профиль фото-Refine — как у второго прохода
 * «Генерации картинок»: 5 шагов, σ_start 0.9231 (лестница SIGMA_LADDERS[5]).
 * Видеовский дефолт (REFINE_PASS2_STEPS=3 / 0.9035) не трогается — он живёт в
 * refine-target-store и подходит динамичным клипам.
 */
const PHOTO_REFINE_DEFAULT_STEPS = '5' as PhotoRefineParams['steps']
const PHOTO_REFINE_DEFAULT_SIGMA = 0.9231

const DEFAULT_PARAMS: PhotoRefineParams = {
  target: 'same', // (правка 413) без апскейла, пока его не выбрали явно
  steps: PHOTO_REFINE_DEFAULT_STEPS, // (правка 1290) 5 шагов, не видеошные 3
  strength: PHOTO_REFINE_DEFAULT_SIGMA, // σ_start лестницы под эти 5 шагов
  detail: REFINER_LORA_STRENGTH_DEFAULT,
  refDetail: 'match', // (правка 1117)
  targetMp: 2.0,
}

interface PhotoRefineState {
  source: PhotoRefineSource | null
  setSource: (s: PhotoRefineSource | null) => void
  params: PhotoRefineParams
  patchParams: (p: Partial<PhotoRefineParams>) => void
  /** (правка 1436) Вернуть параметры панели к заводским (источник/промпт не трогаем). */
  resetParams: () => void
  prompt: string
  setPrompt: (p: string) => void
  /** Пользователь правил промпт — авто-подстановку из сайдкара больше не делаем. */
  promptTouched: boolean
  setPromptTouched: (v: boolean) => void
  /**
   * (правка 1281) Свои картинки-референсы: та же форма и те же слоты
   * <Picture k+1..>, что в видео-Refine (панель теперь общая — RefineSettings).
   */
  userRefs: RefineUserRef[]
  addUserRefs: (r: RefineUserRef[]) => void
  removeUserRef: (id: string) => void
  patchUserRef: (id: string, patch: Partial<Omit<RefineUserRef, 'id'>>) => void
  clearUserRefs: () => void
}

/** Адрес картинки output/ для панели источника (тот же /api/comfy/file, что у галереи). */
export function photoRefinePreviewUrl(filename: string, subfolder: string, mtime?: number): string {
  return (
    `/api/comfy/file?filename=${encodeURIComponent(filename)}` +
    `&subfolder=${encodeURIComponent(subfolder)}&type=output` +
    (mtime ? `&_t=${mtime}` : '')
  )
}

/**
 * Кнопка «В Refine» на карточке картинки: кладём источник в стор и зовём
 * страницу переключиться на подвкладку (как «В Refine» у видеогалереи).
 * Стор живёт на уровне модуля, поэтому источник доживает до монтирования
 * вкладки.
 */
export function sendPhotoToRefine(f: { filename: string; subfolder?: string; mtime?: number }): void {
  const subfolder = f.subfolder || ''
  const st = usePhotoRefine.getState()
  st.setSource({
    filename: f.filename,
    subfolder,
    url: photoRefinePreviewUrl(f.filename, subfolder, f.mtime),
  })
  // промпт — заново из сайдкара нового источника
  st.setPrompt('')
  st.setPromptTouched(false)
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('h3:goto-photo-refine'))
}

export const usePhotoRefine = create<PhotoRefineState>((set) => ({
  source: null,
  setSource: (source) => set({ source }),
  params: DEFAULT_PARAMS,
  patchParams: (p) => set((s) => ({ params: { ...s.params, ...p } })),
  resetParams: () => set(() => ({ params: { ...DEFAULT_PARAMS } })),
  prompt: '',
  setPrompt: (prompt) => set({ prompt }),
  promptTouched: false,
  setPromptTouched: (promptTouched) => set({ promptTouched }),
  userRefs: [],
  addUserRefs: (r) => set((s) => ({ userRefs: [...s.userRefs, ...r].slice(0, 8) })),
  removeUserRef: (id) => set((s) => ({ userRefs: s.userRefs.filter((x) => x.id !== id) })),
  patchUserRef: (id, patch) =>
    set((s) => ({ userRefs: s.userRefs.map((x) => (x.id === id ? { ...x, ...patch } : x)) })),
  clearUserRefs: () => set({ userRefs: [] }),
}))
