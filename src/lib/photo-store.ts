'use client'

/**
 * (правка 1181) Стор вкладки «Изображения».
 *
 * Режим построен на ТОМ ЖЕ тракте, что и «Генерация»: те же цепочки «Текст»/
 * «Референсы», те же ассеты (RefMod), то же разрешение и сид, та же очередь и
 * тот же /api/comfy/generate. Отличается только вывод: картинка = ОДИН КАДР
 * короткого клипа (длину проходов задаёт настройка качества, правка 1414),
 * и пишется он PNG-файлом. Папку вывода
 * выбирает человек (правка 1257, поле outputFolder) — ту же, что и в
 * «Генерации»; '' = общая папка. В прежних версиях PNG писался только в
 * служебную output/photos, и те работы там и остались.
 *
 * Свой стор, а не поля gen-store: вкладки размонтируются (`page.tsx` ключует
 * содержимое по activeTab), а настройки картинки должны жить отдельно от
 * настроек видео — картинка чаще всего держит другую композицию.
 */
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
// (правка 1206) «Избранное» картинки — тост об ошибке, как в видеогалерее
import { toast } from '@/lib/toast'
import { t } from '@/lib/i18n'
import type { CropRect } from './crop' // (правка 1181) тот же тип кропа, что у референсов
// (правка 1273) пресеты-добавки к промпту (стиль/грейд/плёнка/ракурс)
import { PRESET_NONE, PROMPT_PRESETS, type PresetCategory } from './comfy/prompt-presets'

/**
 * (правка 1198, вынесен сюда правкой 1279) MIME переноса готовой картинки из
 * галереи: в зону референсов, на «Доску» и в панель источника Refine. Живёт в
 * сторе, а не в компоненте, потому что галерея теперь общий компонент
 * (`photo-gallery.tsx`) и импортировать её же саму было бы кольцо.
 */
export const PHOTO_DND_MIME = 'application/x-h3-photo-ref'

export interface PhotoRef {
  /** локальный id строки (не путь) — для ключей и croп-обновлений */
  id: string
  /** имя файла для подписи (не меняется при кропе) */
  name: string
  /** имя файла в input/ ComfyUI (или staged-имя до переноса) */
  path: string
  /** размеры оригинала — нужны, чтобы превью не прыгало до/после кропа */
  width?: number
  height?: number
  /** исходное имя (кроп делает «<имя>-crop-…png», подпись остаётся прежней) */
  originalName?: string
  /** файл в input/ ДО первого кропа — с него начинается повторный кроп */
  originalPath?: string
  /** локальное blob-превью (пусто = берём из input/) */
  previewUrl?: string
  /** кроп (доли 0..1 от оригинала) — рамка при повторном открытии */
  crop?: CropRect
}

export interface PhotoSettings {
  prompt: string
  /**
   * Режим цепочки — как в «Генерации»: 'ref' (картинки-референсы) или 't2v'
   * (только текст). «Кадры» (flf) в картинках нет: правка делается референсом.
   */
  mode: 'ref' | 't2v'
  /** пресет в том же формате, что у «Генерации» ('1280x720') */
  resolution: string
  /** свободное разрешение вместо пресета (MP-путь) */
  freeResolution: boolean
  /** мегапиксели в свободном режиме (0 = авто по пресету) */
  finalResolution: number
  /**
   * (правка 1181) Шаги ПЕРВОГО (чернового) прохода. Картинка делается той же
   * двухпроходной цепочкой, что «Референсы · Полное»: pass 1 на low-res канве →
   * 3D-апскейл латента → pass 2 по sigma-профилю. Стандарт — 6.
   */
  firstSteps: number
  /** Sigma-профиль второго прохода: '3step' (3 шага) … '7step' */
  sigmaVariant: string
  /** Канва первого прохода в Мп (меньше — быстрее; финал всё равно полный) */
  lowResMP: number
  /** Сила refiner-LoRA Open-Regenerate 2K на втором проходе (0 = выключено) */
  refinerDetail: number
  /** -1 = каждый раз новый сид */
  seed: number
  /**
   * (правка 1257) Папка проекта, куда писать PNG. '' = общая (корень output) —
   * ровно как `video.outputFolder` в «Генерации»: в одной папке могут лежать и
   * картинки, и видео. Прежние работы при этом остались в служебной `photos`.
   */
  outputFolder: string
  /**
   * (правка 1273) Пресеты-добавки к промпту: id из PROMPT_PRESETS или 'none'.
   * Выбранный фрагмент доклеивается к промпту на сервере НАПРЯМУЮ, минуя
   * ассистента; в поле ввода, истории и сайдкаре его нет (как суффикс
   * правки 1208) — настройки живут здесь и восстанавливаются персистом.
   */
  presetStyle: string
  presetGrade: string
  presetFilm: string
  presetCamera: string
}

interface PhotoState extends PhotoSettings {
  refs: PhotoRef[]
  setPrompt: (v: string) => void
  setMode: (v: 'ref' | 't2v') => void
  setResolution: (v: string) => void
  setFreeResolution: (on: boolean) => void
  setFinalResolution: (mp: number) => void
  setFirstSteps: (v: number) => void
  setSigmaVariant: (v: string) => void
  setLowResMP: (v: number) => void
  setRefinerDetail: (v: number) => void
  setSeed: (v: number) => void
  addRef: (ref: PhotoRef) => void
  updateRef: (id: string, patch: Partial<PhotoRef>) => void
  removeRef: (id: string) => void
  /** (правка 1198) порядок списка = нумерация тегов <Picture N>, как в «Генерации» */
  moveRef: (from: number, to: number) => void
  clearRefs: () => void
  patch: (p: Partial<PhotoSettings>) => void
  /** (правка 1436) Сбросить параметры панели, сохранив промпт/режим/рефы/папку. */
  resetPhotoPanelSettings: () => void
  /** (правка 1273) выбор пресета; неизвестный id приводится к PRESET_NONE. */
  setPreset: (cat: PresetCategory, id: string) => void
}

// Дефолты совпадают с эталонным двухпроходным видео: 6 шагов pass 1.
// (правка 1290) sigma-профиль pass 2 для картинок — '5step' (5 шагов), а не
// прежние видеошные 3: на статичном кадре 3 шага заметно недотягивают
// микродетали, а лишний шаг короткого 22-кадрового графа почти не дорог.
export const PHOTO_DEFAULT_FIRST_STEPS = 6
export const PHOTO_MAX_REFS = 9
export const PHOTO_SIGMA_VARIANTS = ['3step', '4step', '5step', '6step', '7step'] as const
export const PHOTO_DEFAULT_SIGMA_VARIANT = '5step'
/**
 * (правка 1209) Заводской размер канвы pass 1. Было 0.2 Мп: на картинках он не
 * работал (ползунок был «потолком» и канву выбирал поиск по пропорции), но и
 * тот выбор упирался в стретч ×2, где 3D-апскейлер уже даёт «чешую» на мелкой
 * фактуре. 0.6 Мп — минимум, на котором фактура (борода, ткань, шерсть)
 * рисуется в первом проходе, а второй её только доводит.
 */
export const PHOTO_DEFAULT_LOW_RES_MP = 0.6

/** (правка 1436) Настройки панели «Изображения» без промпта/режима/рефов/папки. */
export const DEFAULT_PHOTO_PANEL_SETTINGS = {
  resolution: '1280x720',
  freeResolution: false,
  finalResolution: 0,
  firstSteps: PHOTO_DEFAULT_FIRST_STEPS,
  sigmaVariant: PHOTO_DEFAULT_SIGMA_VARIANT,
  lowResMP: PHOTO_DEFAULT_LOW_RES_MP,
  refinerDetail: 0,
  seed: -1,
  presetStyle: PRESET_NONE,
  presetGrade: PRESET_NONE,
  presetFilm: PRESET_NONE,
  presetCamera: PRESET_NONE,
} as const

export const usePhotoStore = create<PhotoState>()(
  persist(
    (set) => ({
      prompt: '',
      mode: 'ref',
      resolution: '1280x720',
      freeResolution: false,
      finalResolution: 0,
      firstSteps: PHOTO_DEFAULT_FIRST_STEPS,
      sigmaVariant: PHOTO_DEFAULT_SIGMA_VARIANT,
      lowResMP: PHOTO_DEFAULT_LOW_RES_MP,
      refinerDetail: 0,
      seed: -1,
      // (правка 1257) картинка по умолчанию идёт в общую папку, как видео
      outputFolder: '',
      // (правка 1273) по умолчанию ни один пресет НЕ выбран — в промпт ничего
      // не добавляется; фрагмент появляется только когда человек сам выбрал
      // конкретный пресет.
      presetStyle: PRESET_NONE,
      presetGrade: PRESET_NONE,
      presetFilm: PRESET_NONE,
      presetCamera: PRESET_NONE,
      refs: [],

      setPrompt: (prompt) => set({ prompt }),
      setMode: (mode) => set({ mode }),
      setResolution: (resolution) => set({ resolution }),
      setFreeResolution: (freeResolution) => set({ freeResolution }),
      setFinalResolution: (finalResolution) => set({ finalResolution }),
      setFirstSteps: (firstSteps) => set({ firstSteps: Math.max(4, Math.min(30, Math.round(firstSteps))) }),
      setSigmaVariant: (sigmaVariant) => set({
        sigmaVariant: (PHOTO_SIGMA_VARIANTS as readonly string[]).includes(sigmaVariant) ? sigmaVariant : PHOTO_DEFAULT_SIGMA_VARIANT,
      }),
      setLowResMP: (lowResMP) => set({ lowResMP: Math.max(0.1, Math.min(2, Math.round(lowResMP * 100) / 100)) }),
      setRefinerDetail: (refinerDetail) => set({ refinerDetail: Math.max(0, Math.min(2, refinerDetail)) }),
      setSeed: (seed) => set({ seed }),
      addRef: (ref) => set((s) => (
        // дубль того же файла не плодим: полоса референсов и так показывает,
        // что картинка уже в списке
        s.refs.some((r) => r.path === ref.path)
          ? s
          : { refs: [...s.refs, ref].slice(0, PHOTO_MAX_REFS) }
      )),
      updateRef: (id, patch) => set((s) => ({
        refs: s.refs.map((r) => (r.id === id ? { ...r, ...patch } : r)),
      })),
      removeRef: (id) => set((s) => ({ refs: s.refs.filter((r) => r.id !== id) })),
      // (правка 1198) порядок списка задаёт нумерацию тегов <Picture N> —
      // как в «Генерации», где стрелки «выше/ниже» есть у каждой карточки
      moveRef: (from, to) => set((st) => {
        if (from === to || from < 0 || to < 0 || from >= st.refs.length || to >= st.refs.length) return st
        const refs = [...st.refs]
        const [moved] = refs.splice(from, 1)
        refs.splice(to, 0, moved)
        return { refs }
      }),
      clearRefs: () => set({ refs: [] }),
      patch: (p) => set(p),
      resetPhotoPanelSettings: () => set(() => ({ ...DEFAULT_PHOTO_PANEL_SETTINGS })),
      // (правка 1273) id обязан быть из справочника PROMPT_PRESETS — иначе
      // (осмотренный персист, ручная правка localStorage) ставим PRESET_NONE,
      // и в промпт не уходит ничего неизвестного.
      setPreset: (cat, id) => set(() => {
        // (правка 1332) свои пресеты пользователя живут в отдельном сторе
        // (id вида 'custom-…') — они тоже «известные», не гасим в PRESET_NONE
        const known = id.startsWith('custom-') || PROMPT_PRESETS[cat]?.some((p) => p.id === id)
        const key = ({ style: 'presetStyle', grade: 'presetGrade', film: 'presetFilm', camera: 'presetCamera' } as const)[cat]
        return { [key]: known ? id : PRESET_NONE } as Partial<PhotoState>
      }),
    }),
    {
      name: 'h3-photo-settings',
      // v2 (правка 1181): режим переехал на двухпроходную цепочку — вместо
      // одного поля `steps` (шаги единственного прохода) теперь firstSteps +
      // sigmaVariant + lowResMP + refinerDetail, как в «Генерации · Полное».
      // v4 (правка 1190): однопроходного («Драфт») режима в картинках больше
      // нет — поле pipeline удалено из стора и из персиста.
      // v5 (правка 1209): заводская канва pass 1 поднята 0.2 → 0.6 Мп, старые
      // персисты с 0.2 поднимаются до нормы (ниже неё — «чешуя» апскейлера).
      // v6 (правка 1257): появилось поле outputFolder — папка, куда пишется PNG
      // (тот же выбор папки, что в «Генерации»). У старых персистов '' = общая.
      // v7 (правка 1273): пресеты-добавки к промпту (presetStyle/presetGrade/
      // presetFilm/presetCamera). У старых персистов их нет — 'none', то есть
      // поведение не меняется: ничего не добавляется.
      // v8 (правка 1290): заводской sigma-профиль pass 2 — '5step' вместо
      // '3step'. В персистах до v7 нельзя отличить «человек сам выбрал 3 шага
      // (быстрее)» от старого заводского значения, поэтому у старых персистов
      // профиль один раз ставится в новый дефолт; начиная с v8 выбор
      // сохраняется как есть.
      version: 8,
      partialize: (s) => ({
        prompt: s.prompt,
        mode: s.mode,
        resolution: s.resolution,
        freeResolution: s.freeResolution,
        finalResolution: s.finalResolution,
        firstSteps: s.firstSteps,
        sigmaVariant: s.sigmaVariant,
        lowResMP: s.lowResMP,
        refinerDetail: s.refinerDetail,
        seed: s.seed,
        // (правка 1257) выбор папки вывода картинки — настройка человека
        outputFolder: s.outputFolder,
        // (правка 1273) выбранные пресеты — тоже настройка человека
        presetStyle: s.presetStyle,
        presetGrade: s.presetGrade,
        presetFilm: s.presetFilm,
        presetCamera: s.presetCamera,
        refs: s.refs,
      }),
      migrate: (persisted, version) => {
        const raw = (persisted ?? {}) as Record<string, unknown>
        // (правка 1181) «Все 5 кадров» убрано из режима: картинка всегда один
        // кадр, поэтому старый персистный флаг просто выбрасываем.
        delete raw.allFrames
        // (правка 1190) драфта в картинках нет: старое поле pipeline не должен
        // вернуть ни один персист прошлой версии.
        delete raw.pipeline
        const num = (v: unknown, def: number, min: number, max: number) => {
          const n = Number(v)
          return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : def
        }
        const legacy = Number(raw.firstSteps ?? raw.steps)
        // (правка 1273) пресеты: значение обязано быть id из справочника
        // (или 'none'); всё прочее — мусорное поле localStorage — гасим в
        // PRESET_NONE, чтобы в промпт не уехал неизвестный фрагмент.
        const preset = (cat: PresetCategory, v: unknown) =>
          // (правка 1332) свои пресеты ('custom-…') — валидное значение наравне
          // со встроенными id; мусорное поле localStorage гасится как прежде
          typeof v === 'string' && (v === PRESET_NONE || v.startsWith('custom-') || PROMPT_PRESETS[cat].some((p) => p.id === v))
            ? v
            : PRESET_NONE
        return {
          ...raw,
          mode: raw.mode === 't2v' ? 't2v' : 'ref',
          firstSteps: Number.isFinite(legacy) ? Math.max(4, Math.min(30, Math.round(legacy))) : PHOTO_DEFAULT_FIRST_STEPS,
          // (правка 1290) старые персисты (v < 8) с «3step» — это мог быть и
          // осознанный выбор, и старый заводской дефолт: отличить нельзя,
          // поэтому ставим новый дефолт. v8+ — выбор человека не трогаем.
          sigmaVariant: version < 8 && raw.sigmaVariant === '3step'
            ? PHOTO_DEFAULT_SIGMA_VARIANT
            : typeof raw.sigmaVariant === 'string'
              && (PHOTO_SIGMA_VARIANTS as readonly string[]).includes(raw.sigmaVariant)
              ? raw.sigmaVariant
              : PHOTO_DEFAULT_SIGMA_VARIANT,
          // (правка 1209) v4 и ниже держали 0.2 — поднимаем к заводским 0.6.
          lowResMP: Math.max(
            version < 5 ? PHOTO_DEFAULT_LOW_RES_MP : 0.1,
            num(raw.lowResMP, PHOTO_DEFAULT_LOW_RES_MP, 0.1, 2),
          ),
          refinerDetail: num(raw.refinerDetail, 0, 0, 2),
          // (правка 1257) v6: папка вывода картинки. Старые персисты поля не
          // имели — для них остаётся общая папка (''), как и было раньше.
          outputFolder: typeof raw.outputFolder === 'string' ? raw.outputFolder : '',
          // (правка 1273) v7: пресеты. Старых персистов нет — 'none'
          // (ничего не добавляем), неизвестные id тоже сворачиваются в 'none'.
          presetStyle: preset('style', raw.presetStyle),
          presetGrade: preset('grade', raw.presetGrade),
          presetFilm: preset('film', raw.presetFilm),
          presetCamera: preset('camera', raw.presetCamera),
        }
      },
    },
  ),
)

/* ─── Галерея картинок (все папки output, правка 1258) ─── */

export interface PhotoFile {
  /** имя файла PNG/JPEG в output (папка — в subfolder) */
  filename: string
  /** подпапка output: '' = общая папка, 'photos' = работы прежних версий */
  subfolder: string
  /** mtime в секундах (как в /api/comfy/files) */
  mtime: number
  size: number
  /** есть ли рядом .meta.json */
  hasMeta: boolean
  generationTime: number | null
  liked: boolean
  /** (правка 1189) пиксели картинки из заголовка файла (null — не распознан):
   *  галерея рисует карточку в настоящей пропорции, а не обрезает квадратом. */
  width: number | null
  height: number | null
}

/** Путь к файлу относительно output/ — его принимают /api/comfy/file и /api/comfy/meta. */
export function photoPath(f: PhotoFile): string {
  return `${f.subfolder ? f.subfolder + '/' : ''}${f.filename}`
}

interface PhotoGalleryState {
  photos: PhotoFile[]
  loaded: boolean
  loading: boolean
  error: string | null
  load: () => Promise<void>
  remove: (f: PhotoFile) => Promise<void>
  /** (правка 1206) «Избранное» — тот же флаг `liked` в сайдкаре, что у видео. */
  toggleLike: (f: PhotoFile) => Promise<void>
}

export const usePhotoGallery = create<PhotoGalleryState>()((set, get) => ({
  photos: [],
  loaded: false,
  loading: false,
  error: null,

  /* (правка 1257/1258) Галерея картинок берёт ИЗОБРАЖЕНИЯ СО ВСЕХ папок:
     картинка теперь пишется туда же, куда и видео (выбор папки в
     «Изображениях»), а служебная `photos` остаётся только для работ прежних
     версий. type=image: PNG/JPEG, постеры видео живут в .thumbs (dot-папка,
     наружу не отдаётся), поэтому пересечения с видеогалереей нет. */
  load: async () => {
    if (get().loading) return
    set({ loading: true })
    try {
      const res = await fetch(`/api/comfy/files?type=image&include_hot=1&_t=${Date.now()}`, { cache: 'no-store' })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        set({ loading: false, error: data?.error || `Ошибка ${res.status}` })
        return
      }
      const data = await res.json()
      const photos: PhotoFile[] = (data.files ?? [])
        // (правка 1258) никакой привязки к 'photos': картинки лежат там же,
        // где выбранная папка вывода (общая папка или папка проекта)
        .map((f: { filename: string; subfolder?: string; mtime?: number; size?: number; hasMeta?: boolean; generationTime?: number | null; liked?: boolean; width?: number | null; height?: number | null }) => ({
          filename: f.filename,
          subfolder: f.subfolder || '',
          mtime: f.mtime ?? 0,
          size: f.size ?? 0,
          hasMeta: !!f.hasMeta,
          generationTime: f.generationTime ?? null,
          liked: !!f.liked,
          // (правка 1189) пропорция файла из заголовка — форма карточки
          width: typeof f.width === 'number' ? f.width : null,
          height: typeof f.height === 'number' ? f.height : null,
        }))
      // (правка 1192) порядок — по дате генерации (mtime убыв.), со стабильным
      // вторичным ключом: у карточек одного и того же mtime порядок не должен
      // меняться от перезагрузки страницы (иначе галерея «прыгает»).
      photos.sort((a, b) => (b.mtime - a.mtime) || b.filename.localeCompare(a.filename))
      set({ photos, loaded: true, loading: false, error: null })
    } catch (e) {
      set({ loading: false, error: e instanceof Error ? e.message : String(e) })
    }
  },

  remove: async (f) => {
    try {
      const res = await fetch('/api/comfy/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: f.filename, subfolder: f.subfolder || '' }),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        throw new Error(data?.error || `Ошибка ${res.status}`)
      }
      set((s) => ({ photos: s.photos.filter((x) => !(x.filename === f.filename && x.subfolder === f.subfolder)) }))
    } catch (e) {
      // удаление — из UI; ошибку покажет вызывающий компонент
      throw e
    }
  },

  // (правка 1206) «Избранное» картинки — ровно тот же механизм, что у видео:
  // флаг `liked` в сайдкаре .meta.json рядом с файлом (/api/comfy/like).
  // Сначала оптимистично меняем флаг в списке, при ошибке откатываем ровно то
  // значение, которое было до клика.
  toggleLike: async (f) => {
    const key = `${f.subfolder}/${f.filename}`
    const prevLiked = f.liked === true
    const nextLiked = !prevLiked
    const patchLiked = (liked: boolean) => set((s) => ({
      photos: s.photos.map((x) => (`${x.subfolder}/${x.filename}` === key ? { ...x, liked } : x)),
    }))
    patchLiked(nextLiked)
    try {
      const res = await fetch('/api/comfy/like', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: f.filename, subfolder: f.subfolder, liked: nextLiked }),
      })
      if (!res.ok) throw new Error(String(res.status))
    } catch {
      patchLiked(prevLiked)
      toast.error(t("Не удалось сохранить отметку «избранное»"))
    }
  },
}))
