'use client'

/**
 * RefineTargetStore — мост «галерея → вкладка Refine» + её UI-состояние.
 *
 * Кнопка «В Refine» на карточке видео в галерее кладёт сюда имя файла из
 * общей папки output ComfyUI и шлёт событие 'h3:goto-refine'. RefineView
 * забирает цель (клик происходит ДО монтирования вкладки — как с
 * UpscaleTargetStore, событие «на лету» было бы потеряно).
 *
 * Здесь же живёт UI-состояние вкладки (источник + параметры): вкладки
 * рендерятся с key={activeTab} и размонтируются при переключении, локальное
 * useState терялось — после возврата на вкладку кнопка запуска была
 * недоступна, пока заново не перетащишь видео. Zustand-стор живёт на уровне
 * модуля и переживает размонтирования.
 */
import { create } from 'zustand'
import { AUDIO_DEFAULTS, type AudioMode, type AudioSampler } from './comfy/audio-refine'
import type { CropRect } from '@/lib/crop' // (правка 908)
import { REFINE_PASS2_SIGMA, REFINE_PASS2_STEPS } from '@/lib/comfy/refine-sigmas' // (правка 1111)
import { REFINER_LORA_STRENGTH_DEFAULT } from '@/lib/comfy/refiner-lora' // (правка 1153)
// (правка 1058) Ручки тайлового режима Tessera (только тип/дефолты —
// модуль без импортов, в клиентский бандл не тянет шаблон воркфлоу).
import { DEFAULT_TESSERA_TILES, type TesseraTileParams } from '@/lib/comfy/tessera-params'

export interface RefineTarget {
  /** Имя файла в папке output ComfyUI. */
  filename: string
  /** Подпапка output (обычно '' — галерея листит корень). */
  subfolder: string
}

/** Источник рефайна: видео из галереи (output) или файл с диска (input/). */
export interface RefineSource {
  url: string
  filename: string
  subfolder: string
  /** Файл с диска, уже загруженный в ComfyUI input/ (через /api/comfy/upload). */
  inputSource?: string
}

/** Параметры вкладки Refine — переживают переключение вкладок. */
export interface RefineUiParams {
  /** (правка 494) 'free' — свободное разрешение в Мп (см. targetMp).
   *  (правка 1164) добавлены цели 1440 и 2160 — те же короткие стороны, что у
   *  новых тиров «Генерации» и целей тайлового апскейла; сервер и так пускал
   *  144…2160, не хватало только пунктов в списке. */
  target: 'same' | '720' | '1080' | '1440' | '2160' | 'free'
  mode: 'whole' | 'chunks'
  chunkSec: '2' | '3' | '5' | '8'
  /** '2' = лёгкий ×2-рецепт (BasicScheduler 2 шага, denoise 0.2).
   *  '6'/'7' — те же лестницы сигм, что у Pass 2 генерации (6step/7step). */
  steps: '2' | '3' | '4' | '5' | '6' | '7'
  /** σ_start лестницы («Влияние Refine» в UI), 0.3–0.95. */
  strength: number
  /** (правка 1153) Сила refiner-LoRA Open-Regenerate 2K — ползунок
   *  «Детализация» (0..2, 1 = 100%). Работает в Refine целиком и «Частями». */
  detail: number
  /** (правка 1) Режим размера референсов: 'match' — без апскейла рефа
   *  (дешевле), 'max' — полное разрешение (точнее идентичность). */
  refDetail: 'match' | 'max'
  /** (правка 494) Цель «Свободное разрешение» в мегапикселях (до 4K =
   *  8.3 Мп); конвертация в короткую сторону — на сервере по реальным
   *  размерам источника (как во вкладке «Генерация», но до 4K). */
  targetMp: number
  /** (правка 1057) «Частями по тайлам» (Tessera): тайлы + временные чанки
   *  со стриминговым энкодом/декодом. Только для режима «Частями»;
   *  режим для слабых ГПУ (8 ГБ). */
  tessera: boolean
  /** (правка 1058) Ручки тайлового режима: шов, контекст, временные чанки,
   *  композит, референсы и гайд (панель «Параметры тайлов»). Живут отдельным
   *  объектом, чтобы «Сбросить» возвращало рецепт 1057. */
  tesseraParams: TesseraTileParams
}

const DEFAULT_PARAMS: RefineUiParams = {
  // (правка 413) Дефолт 'same' (без апскейла): дефолтные 720 молча
  // разгоняли 480p-исходник до ~1.25 Мп (напр. 1120×480 → 1696×736) —
  // рефайн шёл в ~2,3 раза дольше ожидаемого, а пользователь видел
  // «480p тест» в настройках генерации. Повышение — только явным выбором.
  target: 'same',
  mode: 'whole',
  chunkSec: '5',
  steps: String(REFINE_PASS2_STEPS) as '2' | '3' | '4' | '5' | '6' | '7',
  // (правка 1111) По умолчанию — пресет «Pass 2»: ровно сигмы второго прохода
  // двухпроходной генерации (σ 0.9035 → 0.6316 → 0.3158 → 0). Раньше стояло
  // «просто 0.9 влияние», и лестница чуть отличалась от эталонной.
  strength: REFINE_PASS2_SIGMA,
  detail: REFINER_LORA_STRENGTH_DEFAULT, // (правки 1153, 1158, 1170) «Детализация», 0% = рефайнер не легла
  refDetail: 'match', // (правка 1117) дефолт Match, как в генерации
  targetMp: 2.0, // (правка 494)
  tessera: false, // (правка 1057) по умолчанию — обычный оконный «Частями»
  // (правка 1058) дефолты тайлового режима = рецепт 1057 (поведение то же,
  // пока пользователь сам не подвинул ручки).
  tesseraParams: DEFAULT_TESSERA_TILES,
}

export interface AudioRefineDraft {
  cache: boolean
  mode: AudioMode
  denoise: number
  sampler: AudioSampler
  steps: number
  prompt: string
  refs: Array<{ name: string; path: string }>
}

interface RefineTargetState {
  panel: 'video' | 'audio'
  setPanel: (panel: 'video' | 'audio') => void
  audio: AudioRefineDraft
  patchAudio: (patch: Partial<AudioRefineDraft>) => void
  target: RefineTarget | null
  setTarget: (t: RefineTarget, panel?: 'video' | 'audio') => void
  clear: () => void
  /** UI-состояние вкладки Refine. */
  source: RefineSource | null
  setSource: (s: RefineSource | null) => void
  params: RefineUiParams
  patchParams: (p: Partial<RefineUiParams>) => void
  /** (правка 1436) Вернуть параметры панели к заводским (источник/промпт не трогаем). */
  resetParams: () => void
  /** (правка 1058) Точечно обновить ручки тайлового режима. */
  patchTesseraParams: (p: Partial<TesseraTileParams>) => void
  /** (правка 1058) Вернуть ручки к рецепту 1057. */
  resetTesseraParams: () => void
  // (правка 509) Промпт и референсы, вводимые вручную для источника с диска
  // (inputSource — у него нет .meta.json). В сторе, а не в useState вью:
  // вкладка размонтируется при переключении, локальный стейт терялся.
  prompt: string
  setPrompt: (p: string) => void
  userRefs: RefineUserRef[]
  addUserRefs: (items: RefineUserRef[]) => void
  removeUserRef: (id: string) => void
  clearUserRefs: () => void
  /** (правка 908) Обновить поля референса (кроп: новый path + оригинал). */
  patchUserRef: (id: string, patch: Partial<Omit<RefineUserRef, 'id'>>) => void
}

/** (правка 908) Картинка-референс, загруженная пользователем для
 *  источника с диска (залита в ComfyUI input/ через /api/comfy/upload). */
export interface RefineUserRef {
  id: string
  path: string
  name: string
  previewUrl: string
  /** Кроп: нормализованный прямоугольник 0..1 от оригинала. */
  crop?: CropRect
  /** Файл в input/ ДО кропа — повторный кроп начинается с него. */
  originalPath?: string
  /** Исходное имя файла (подпись при повторном кропе). */
  originalName?: string
}

export const useRefineTarget = create<RefineTargetState>((set, get) => ({
  panel: 'video',
  setPanel: (panel) => set({ panel }),
  audio: { ...AUDIO_DEFAULTS, prompt: '', refs: [] },
  patchAudio: (patch) => set(s => ({ audio: { ...s.audio, ...patch } })),
  target: null,
  setTarget: (target, panel = 'video') => set({ target, panel }),
  clear: () => set({ target: null }),
  source: null,
  // (правка 716) blob:URL предыдущего файла с диска ревокаем — каждый
  // перевыбор источника оставлял блоб в памяти до конца сессии (в
  // controlnet-target-store.ts это уже сделано, здесь — нет).
  setSource: (source) => {
    const prev = get().source
    if (prev?.url.startsWith('blob:') && prev.url !== source?.url) {
      try { URL.revokeObjectURL(prev.url) } catch { /* noop */ }
    }
    set({ source })
  },
  params: DEFAULT_PARAMS,
  patchParams: (p) => set((s) => ({ params: { ...s.params, ...p } })),
  resetParams: () => set(() => ({
    params: { ...DEFAULT_PARAMS, tesseraParams: { ...DEFAULT_PARAMS.tesseraParams } },
  })),
  // (правка 1058) Ручки тайлов — отдельным объектом; «Сбросить» — к рецепту.
  patchTesseraParams: (p) => set((s) => ({
    params: { ...s.params, tesseraParams: { ...s.params.tesseraParams, ...p } },
  })),
  resetTesseraParams: () => set((s) => ({
    params: { ...s.params, tesseraParams: { ...DEFAULT_TESSERA_TILES } },
  })),
  prompt: '',
  setPrompt: (prompt) => set({ prompt }),
  userRefs: [],
  addUserRefs: (items) => set((s) => ({ userRefs: [...s.userRefs, ...items] })),
  // (правка 716) Превью удалённых референсов тоже ревокаем — блоб жил до
  // конца сессии.
  removeUserRef: (id) => set((s) => {
    const gone = s.userRefs.find((r) => r.id === id)
    if (gone?.previewUrl?.startsWith('blob:')) {
      try { URL.revokeObjectURL(gone.previewUrl) } catch { /* noop */ }
    }
    return { userRefs: s.userRefs.filter((r) => r.id !== id) }
  }),
  clearUserRefs: () => set((s) => {
    for (const r of s.userRefs) {
      if (r.previewUrl?.startsWith('blob:')) {
        try { URL.revokeObjectURL(r.previewUrl) } catch { /* noop */ }
      }
    }
    return { userRefs: [] }
  }),
  // (правка 908) Кроп референса: path → обрезанная копия в input/. Старое
  // blob-превью при подмене ревокаем — картинку берём из input/ по новому path.
  patchUserRef: (id, patch) => set((s) => ({
    userRefs: s.userRefs.map((r) => {
      if (r.id !== id) return r
      if (patch.previewUrl !== undefined && patch.previewUrl !== r.previewUrl &&
          r.previewUrl?.startsWith('blob:')) {
        try { URL.revokeObjectURL(r.previewUrl) } catch { /* noop */ }
      }
      return { ...r, ...patch }
    }),
  })),
}))
