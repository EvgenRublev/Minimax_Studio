'use client'

/**
 * (правка 720, v3..v5) MontageView — видеоредактор: таймлайн с линейкой,
 * плейхедом и воспроизведением всей сборки; галерея справа (drag&drop).
 * Сборка — POST /api/montage/render (жесткие склейки, без переходов).
 * v5: разрез клипа на плейхеде (S), полноэкранный превью (F), удаление
 * выделенного (Del), дубликат клипа (D), звук вкл/выкл в превью.
 * v7: двойной буфер превью — следующий клип прогревается в скрытом <video>,
 * на стыке буферы меняются видимостью: склейка без скачка и чёрного кадра.
 * v8: общая громкость таймлайна (мастер) + своя громкость у каждого клипа;
 * обе и в превью, и вплавляются в рендер (volume= у входа и после concat).
 * v9: параметры вкладки (состав, подрезки, громкости, зум...) сохраняются в
 * localStorage; исправлен обмен буферов на стыке клипов (swapTo по индексу
 * буфера, а не клипа) и старт нового клипа с позиции подрезки, а не с нуля.
 * v10: ревизия таймлайна — линейка без float-дрейфа шага; позиция прогрева
 * резервного буфера не теряется, если метаданные ещё не загружены.
 * v11: пауза остаётся на верном кадре (выделение следует за плейхедом);
 * кинополоса строится по подрезке (зум/разрез больше не растягивают и не
 * сжимают чужие кадры); полный экран — CSS-оверлей (в Electron нативный
 * fullscreen ненадёжен). Новое: отмена/повтор (Ctrl+Z/Ctrl+Shift+Z), магнит
 * плейхеда к краям клипов, покадровый шаг «,»/«.», сдвиг клипа Alt+стрелки,
 * вписывание таймлайна, «+» в галерее (вставка на плейхеде), фейды звука
 * клипа (и в превью, и в рендер через afade), луп текущего клипа, подсказка
 * длительности при подрезке, копирование пути готового файла.
 * v12 (правки 840-845): плейхед при игре двигается через ref без ре-рендера
 * всей вкладки на каждый кадр; кинополосы чистятся за удалёнными шотами;
 * detached <video> выгружаются, setState после unmount нет; ссылки на удалённые
 * файлы галереи снимаются с таймлайна; снимок истории сборки откатывается при
 * ошибке; кнопка «Собрать» показывает прогресс сборки (GET /api/montage/render).
 *
 * v13 (правка 913): панель свойств шота/слоя/аудио (позиция, вписывание в
 * кадр, скорость, громкость, фейды, отражение, длительность «в кадре»/«в
 * сборке»), выбор папки и поиск в галерее, настройки сборки в шапке (размер
 * кадра, fps, вписывание, CRF, кодек), зум таймлайна колесом и головка-флажок
 * плейхеда; effRange() больше не выходит за длительность исходника, fadeGain()
 * учитывает скорость клипа.
 */

import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from '@/lib/toast'
import {
  ClapperboardIcon,
  CopyIcon,
  DownloadIcon,
  EyeIcon,
  EyeOffIcon,
  FilmIcon,
  FolderOpenIcon,
  FrameIcon,
  LinkIcon,
  Loader2Icon,
  MagnetIcon,
  // (правка 874) кнопки «+ слой» и «+ аудио»
  LayersIcon,
  MusicIcon,
  MaximizeIcon,
  MinimizeIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  Redo2Icon,
  Repeat1Icon,
  RepeatIcon,
  ScissorsIcon,
  SearchIcon,
  SkipBackIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  TrashIcon,
  Undo2Icon,
  Volume2Icon,
  VolumeXIcon,
  Wand2Icon, // (правка 856) «В Refine» на клипе
  XIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from 'lucide-react'
import { cn } from '@/lib/utils'
// (правка 1197) цветовой код вкладки + примитивы каркаса
import { MODE_COLOR } from '@/lib/mode-colors'
import { colorVar } from '@/components/h3/kit/mode'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Slider } from '@/components/ui/slider'
import { useGalleryRefresh } from '@/lib/gallery-refresh-store'
import { useMontageTarget } from '@/lib/montage-target-store' // (правка 855)
import { useMontageReturn } from '@/lib/montage-return-store' // (правка 857)
import { useRefineTarget } from '@/lib/refine-target-store' // (правка 856)
import { useFsFullscreen } from '@/lib/use-fs-fullscreen' // (правка 869)
import { dispersionCoeffs, dispersionMaxShift } from '@/lib/montage-dispersion' // (правка 898)
import { collectGrainOverlays, grainOverlayOpacity, grainOverlaySoftOpacity, timelineHasGrain } from '@/lib/montage-grain' // (правка 910, 1235, 1252)
import { tempShifts } from '@/lib/montage-temp' // (правка 966)
// (правка 1430) серверный документ монтажа: модель + синхронизация с MCP
import { useMontageServerSync } from '@/lib/montage-sync'
import type { MontageDoc } from '@/lib/montage-model'
import { useVideoGallery } from './use-video-gallery'
import { notifyGenerationDone } from '@/lib/sound' // (правка 1113)
import type { VideoGalleryFile } from './video-gallery-grid'
import { useTranslation } from 'react-i18next' // (правка 955)
import { createPortal } from 'react-dom' // (правка 1064) контекстное меню таймлайна

/** Один шот монтажной последовательности (порядок = позиция в списке) */
type MontageShot = {
  key: string
  filename: string
  subfolder: string
  url: string
  name: string
  /** Подрезка начала, сек; пусто = с начала */
  trimStart: string
  /** Подрезка конца, сек; пусто/0 = до конца */
  trimEnd: string
  /** Полная длительность исходника, сек (0 = неизвестна) */
  duration: number
  /** Громкость клипа, 0..1 (вплавляется в рендер); не задана = 1 */
  vol?: number
  /** (правка 720 v11) плавное появление звука клипа, сек; 0 = нет */
  fadeIn?: number
  /** (правка 720 v11) плавное затухание звука клипа в конце, сек; 0 = нет */
  fadeOut?: number
  /** (правка 849) скорость клипа, 0.25..4; не задана = 1 (правка 848 бэкенда) */
  speed?: number
  /** (правка 849, 859) картинные эффекты клипа */
  fx?: ShotFx
  /** (правка 860) пустой промежуток (пауза, сек >= 0) перед этим клипом на таймлайне */
  gap?: number
  /** (правка 1064) звук клипа отделён на аудиодорожку — свой звук выключен */
  muted?: boolean
  /** (правка 1064) ключ аудиоклипа, отделённого от этого клипа (A1+) */
  audioClipKey?: string
  /** (правка 1064) есть ли в исходнике звуковая дорожка (undefined = неизвестно) */
  hasAudio?: boolean
}

// (правка 874, 877) клип видео-слоя (дорожки V2+): лежит поверх базовой дорожки в окне [at, at+эфф.длит.).
// trimStart/trimEnd — числа (сек), speed — множитель; fit — как кадрируется в кадре;
// звук слоя смешивается с базой так же, как у клипа базовой дорожки (громкость/фейды/mute)
type LayerClip = {
  key: string
  filename: string
  subfolder?: string
  name: string
  url: string // /api/comfy/file?... — для превью
  at: number
  track: number // >=1; меньше — ниже; верхний перекрывает нижние
  trimStart: number
  trimEnd: number
  speed: number
  fit: 'stretch' | 'cover' | 'contain' | 'blur'
  duration: number
  hidden?: boolean
  /** (правка 876) картинные эффекты слоя — те же, что у клипа базовой дорожки */
  fx?: ShotFx
  /** (правка 877) громкость звука слоя, 0..1; не задана = 1
   *  (правка 1166) новые клипы слоя звук несут отдельно (audioClipKey), поэтому
   *  эти поля остались только для совместимости со старыми проектами. */
  vol?: number
  /** (правка 877) плавное появление звука слоя, сек; 0 = нет */
  fadeIn?: number
  /** (правка 877) плавное затухание звука слоя в конце, сек; 0 = нет */
  fadeOut?: number
  /** (правка 877) выключить звук слоя (картинка остаётся). (правка 1166) у
   *  клипа со вынесенным звуком всегда true: носитель звука — аудиоклип. */
  muted?: boolean
  /** (правка 1166) ключ аудиоклипа (A1+), в который вынесен звук этого слоя */
  audioClipKey?: string
  /** (правка 1166) есть ли в исходнике звуковая дорожка (undefined = неизвестно) */
  hasAudio?: boolean
}

// (правка 874) аудиоклип звуковой дорожки (A1+): файл импортирован на сервер (.montage-audio)
type AudioClip = {
  key: string
  file: string // имя файла на сервере — для рендера
  name: string
  url: string // /api/montage/audio?f=... — для превью
  at: number
  track: number // >=1
  trimStart: number
  trimEnd: number
  vol: number // % (100 = без изменения)
  fadeIn: number
  fadeOut: number
  duration: number
  muted?: boolean
  /** (правка 1064) аудио отделено от клипа видео — ключ этого клипа */
  fromShotKey?: string
  /** (правка 1166) то же для клипа видео-слоя (V2+): ключ слоя */
  fromLayerKey?: string
}

/** (правка 874, 883) снимок таймлайна для истории (отмена/повтор), включая число дорожек */
type HistSnap = {
  shots: MontageShot[]
  layers: LayerClip[]
  audios: AudioClip[]
  layerTracks?: number
  audioTracks?: number
}

/** (правка 859, 861) 5 узловых точек 2D-кривой [x, y] (0..1):
 *  0: Чёрные (0,0), 1: Тени (0.25,0.25), 2: Средние (0.5,0.5), 3: Света (0.75,0.75), 4: Белые (1,1).
 *  Каждая точка двигается и вверх/вниз (Y), и влево/вправо (X), как в DaVinci Resolve. */
type CurveNode = [number, number]
/** (правка 1124) Кривая — УПОРЯДОЧЕННЫЙ по X список точек любой длины.
 *  Пустой список = прямая (identity), точек на графике нет. */
type CurvePts = CurveNode[]

type ShotCurves = {
  master?: CurvePts
  r?: CurvePts
  g?: CurvePts
  b?: CurvePts
}

/** (правка 884) ключи индивидуального байпаса каждого эффекта */
type FxBypassKey = 'flip' | 'curves' | 'temp' | 'hue' | 'bright' | 'contrast' | 'sat' | 'dispersion' | 'grain'

/** (правка 849, 859, 861, 884) картинные эффекты шота (совпадают с полем fx в /api/montage/render) */
type ShotFx = {
  flipH?: boolean
  flipV?: boolean
  /** яркость −0.5..0.5 */
  bright?: number
  /** контраст −0.5..0.5 */
  contrast?: number
  /** насыщенность 0..2 */
  sat?: number
  /** (правка 861) температура −100..100 (холоднее..теплее) */
  temp?: number
  /** (правка 861) сдвиг оттенка HUE −180..180° */
  hue?: number
  /** (правка 859, 861) 5-точечные 2D-кривые цвета (Мастер RGB и поканально R/G/B) */
  curves?: ShotCurves
  /** (правка 859, 861) радиальная хроматическая дисперсия (центр чистый, к краям до 20) */
  dispersion?: number
  /** (правка 884) радиальная маска чистого центра для дисперсии, 0..90% (по умолчанию 35%) */
  dispersionMask?: number
  /** (правка 859) киношный анимированный шум (зерно 35mm), 0..100% */
  grain?: number
  /** (правка 884) общий байпас всех эффектов клипа для сравнения До/После */
  bypass?: boolean
  /** (правка 884) индивидуальный байпас каждого эффекта отдельно */
  bypassed?: Partial<Record<FxBypassKey, boolean>>
}

/**
 * (правка 1124) Нормализация: поддерживает новый список точек любой длины,
 * legacy-формат из 5 точек и совсем старый [y1,y2,y3]. Неявные концы (0,0) и
 * (1,1) отбрасываются — они и так есть у любой кривой, поэтому старые проекты
 * с нетронутой диагональю открываются БЕЗ точек на графике.
 */
function normalizeCurvePts(raw?: unknown): CurvePts {
  const clean = (arr: CurveNode[]): CurvePts =>
    arr
      .filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y))
      .map(([x, y]) => [clamp01(x), clamp01(y)] as CurveNode)
      .sort((a, b) => a[0] - b[0])
      .filter(([x, y], i, all) => {
        // неявные концы кривой
        if ((x <= 0.004 || x >= 0.996) && Math.abs(y - x) <= 0.004) return false
        // точки, схлопнувшиеся по X
        const prev = all[i - 1]
        return !prev || x - prev[0] > 0.004
      })

  if (!Array.isArray(raw) || raw.length === 0) return []
  // legacy [y1, y2, y3] на x = 0.25 / 0.5 / 0.75
  if (raw.length === 3 && typeof raw[0] === 'number') {
    return clean([
      [0.25, clamp01(Number(raw[0]))],
      [0.5, clamp01(Number(raw[1]))],
      [0.75, clamp01(Number(raw[2]))],
    ])
  }
  if (!Array.isArray(raw[0])) return []
  const pts: CurveNode[] = []
  for (let i = 0; i < raw.length; i++) {
    const p = raw[i] as unknown
    const def = i * 0.25
    const x = Array.isArray(p) && Number.isFinite(p[0]) ? clamp01(Number(p[0])) : def
    const y = Array.isArray(p) && Number.isFinite(p[1]) ? clamp01(Number(p[1])) : def
    pts.push([x, y])
  }
  return clean(pts)
}

/** (правка 849) настройки секвенции (правка 846 бэкенда) */
type SeqSettings = {
  /** 0 = «как у первого клипа» */
  w: number
  h: number
  /** 0 = 24 к/с */
  fps: number
  fit: 'stretch' | 'cover' | 'contain' | 'blur'
  quality: 'high' | 'standard' | 'fast'
  /** (правка 882) кодировщик результата */
  codec: 'auto' | 'cpu' | 'gpu'
}

const DEFAULT_SEQ: SeqSettings = { w: 0, h: 0, fps: 0, fit: 'stretch', quality: 'standard', codec: 'auto' }

/** (правка 849) пресеты секвенции: разрешение + соотношения сторон
 *  (правка 1164) добавлены 2560×1440 и 3840×2160 — те же 1440p/4K, что теперь
 *  есть в «Генерации», Refine и тайловом апскейле. Монтаж — сборка готовых
 *  клипов, GPU не нужен, но экспорт 4K заметно тяжелее по диску и времени. */
const SEQ_SIZES: Array<{ label: string; w: number; h: number }> = [
  { label: 'Авто (как первый клип)', w: 0, h: 0 },
  { label: '1920×1080 (16:9)', w: 1920, h: 1080 },
  { label: '1280×720 (16:9)', w: 1280, h: 720 },
  { label: '2560×1440 (16:9)', w: 2560, h: 1440 },
  { label: '3840×2160 (16:9, 4K)', w: 3840, h: 2160 },
  { label: '1080×1920 (9:16, Reels/Shorts)', w: 1080, h: 1920 },
  { label: '1080×1080 (1:1)', w: 1080, h: 1080 },
]

/** (правка 849) пресеты скорости клипа */
const SPEED_STEPS = [0.25, 0.5, 1, 1.5, 2, 4]

/** строка последовательности: шот + его место на шкале сборки (с учётом паузы gap перед ним) */
type SeqRow = { shot: MontageShot; r: { start: number; end: number }; offset: number; len: number; gap: number }

/** (правка 1064) пункт контекстного меню клипа (ПКМ на таймлайне) */
type CtxMenuItem = {
  id: string
  label: string
  hint?: string
  danger?: boolean
  disabled?: boolean
  run: () => void
}

let shotCounter = 0
const newShotKey = () => `shot-${Date.now()}-${++shotCounter}`
// (правка 874) ключи клипов слоёв и аудио (тот же счётчик — ключи не пересекаются)
const newLayerKey = () => `lay-${Date.now()}-${++shotCounter}`
const newAudioKey = () => `aud-${Date.now()}-${++shotCounter}`

const MAX_SHOTS = 60
/** (правка 874) мягкие защитные лимиты для слоёв и аудио (как DaVinci, но с крышкой) */
const MAX_LAYER_CLIPS = 40
const MAX_AUDIO_CLIPS = 60
const MAX_TRACKS = 12

/** за сколько секунд до конца клипа прогревать резервный буфер превью */
const PREWARM = 1.5

const showToast = (msg: string, kind: 'success' | 'error' = 'success') =>
  kind === 'error' ? toast.error(msg) : toast.success(msg)

const clamp01 = (n: number) => Math.max(0, Math.min(1, n))

// (правка 1411) Фейды в секундах таймлайна. Два последовательных afade в FFmpeg
// перемножают громкость в области перекрытия.
function clipFadeGain(time: number, length: number, fadeIn = 0, fadeOut = 0) {
  const maxFade = Math.max(0, Math.min(30, length - 0.01))
  const fi = Math.min(fadeIn, maxFade)
  const fo = Math.min(fadeOut, maxFade)
  return (fi > 0.01 ? clamp01(time / fi) : 1) * (fo > 0.01 ? clamp01((length - time) / fo) : 1)
}

/**
 * (правка 720 v9) параметры вкладки переживают переключение вкладок и
 * перезапуск: состав таймлайна и настройки сохраняем в localStorage.
 */
const LS_KEY = 'h3_montage_v1'

type MontageSaved = {
  shots?: MontageShot[]
  // (правка 874) видео-слои и звуковые дорожки
  layers?: LayerClip[]
  audios?: AudioClip[]
  // (правка 883) открытые пустые дорожки V2+ и A1+
  layerTracks?: number
  audioTracks?: number
  selectedKey?: string | null
  folderFilter?: string
  pps?: number
  loop?: boolean
  trackH?: number
  /** (правка 1063) высота панели таймлайна, px */
  tlH?: number
  vScale?: number
  masterVol?: number
  muted?: boolean
  /** (правка 720 v11) новые переключатели транспорта */
  snap?: boolean
  loopClip?: boolean
  /** (правка 849) настройки секвенции */
  seq?: SeqSettings
}

/** «12,5» → 12.5; некорректное → null */
function parseSec(raw: string): number | null {
  const s = (raw || '').trim().replace(',', '.')
  if (!s) return null
  const n = Number(s)
  return Number.isFinite(n) && n >= 0 ? n : null
}

/** время мм:сс.т для транспорта */
function fmtT(sec: number): string {
  const s = Math.max(0, sec)
  const m = Math.floor(s / 60)
  return `${m}:${(s - m * 60).toFixed(1).padStart(4, '0')}`
}

/** шаг подписей линейки: чтобы между рисками было не меньше 80 px */
const RULER_STEPS = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200]
function pickStep(total: number, pps: number): number {
  for (const st of RULER_STEPS) if (st * pps >= 80 && total / st <= 300) return st
  return RULER_STEPS[RULER_STEPS.length - 1]
}

/** Длительность видео через метаданные <video> (декодирование не запускается) */
function getVideoDuration(url: string): Promise<number> {
  return new Promise((resolve) => {
    const v = document.createElement('video')
    v.preload = 'metadata'
    // (правка 842) отвязываем элемент после ожидания: раньше detached <video>
    // с src оставался жить в JS и держал медиа-ресурс/соединение
    const drop = () => {
      v.onloadedmetadata = null
      v.onerror = null
      v.removeAttribute('src')
      v.load()
    }
    v.onloadedmetadata = () => {
      const d = Number.isFinite(v.duration) ? v.duration : 0
      drop()
      resolve(d)
    }
    v.onerror = () => {
      drop()
      resolve(0)
    }
    v.src = url
  })
}

/** эффективный диапазон показа шота на таймлайне (с учётом trim) */
function effRange(s: MontageShot): { start: number; end: number } {
  const st = parseSec(s.trimStart)
  const en = parseSec(s.trimEnd)
  const full = s.duration || 0
  let start = st && st > 0 ? st : 0
  if (full > 0 && start >= full - 0.1) start = Math.max(0, full - 0.1)
  let end = full || (en && en > start ? en : start + 2)
  if (en && en > 0) end = Math.min(end, en)
  if (end <= start) end = full > 0 ? Math.min(full, start + 0.1) : start + 0.2
  return { start, end }
}

/** (правка 1124) отличается ли канал от прямой: любая точка вне диагонали y = x */
function isCurveActive(raw?: unknown): boolean {
  const pts = normalizeCurvePts(raw)
  return pts.some(([x, y]) => Math.abs(y - x) > 0.004)
}

function hasCurves(c?: ShotCurves): boolean {
  if (!c) return false
  return isCurveActive(c.master) || isCurveActive(c.r) || isCurveActive(c.g) || isCurveActive(c.b)
}

/**
 * (правка 1124) Монотонная кубическая интерполяция (Фрич–Карлсон, как в
 * DaVinci Resolve) по ЛЮБОМУ числу узлов. Неявные концы (0,0)/(1,1) добавляются,
 * если своих точек в 0/1 нет; за крайними точками значение удерживается.
 */
function evalCurve(raw: unknown, x: number): number {
  if (!raw || !isCurveActive(raw)) return x
  const pts = normalizeCurvePts(raw)
  if (pts.length === 0) return x
  const nodes: CurveNode[] = []
  if (pts[0][0] > 0.002) nodes.push([0, 0])
  nodes.push(...pts)
  if (pts[pts.length - 1][0] < 0.998) nodes.push([1, 1])

  const cx = Math.max(0, Math.min(1, x))
  if (nodes.length === 1) return nodes[0][1]
  if (cx <= nodes[0][0]) return nodes[0][1]
  if (cx >= nodes[nodes.length - 1][0]) return nodes[nodes.length - 1][1]

  const n = nodes.length
  const xs = nodes.map((p) => p[0])
  const ys = nodes.map((p) => p[1])
  const dx: number[] = []
  const m: number[] = []
  for (let i = 0; i < n - 1; i++) {
    const dxi = Math.max(0.001, xs[i + 1] - xs[i])
    dx.push(dxi)
    m.push((ys[i + 1] - ys[i]) / dxi)
  }
  const tangents: number[] = [m[0]]
  for (let i = 1; i < n - 1; i++) {
    if (m[i - 1] * m[i] <= 0) {
      tangents.push(0)
    } else {
      const w1 = 2 * dx[i] + dx[i - 1]
      const w2 = dx[i] + 2 * dx[i - 1]
      tangents.push((w1 + w2) / (w1 / m[i - 1] + w2 / m[i]))
    }
  }
  tangents.push(m[n - 2])

  let k = 0
  while (k < n - 2 && cx > xs[k + 1]) k++
  const h = dx[k]
  const t = (cx - xs[k]) / h
  const t2 = t * t
  const t3 = t2 * t
  const h00 = 2 * t3 - 3 * t2 + 1
  const h10 = t3 - 2 * t2 + t
  const h01 = -2 * t3 + 3 * t2
  const h11 = t3 - t2
  const v = h00 * ys[k] + h10 * h * tangents[k] + h01 * ys[k + 1] + h11 * h * tangents[k + 1]
  return Math.max(0, Math.min(1, v))
}

/** (правка 859, 861) строит строку из 17 значений 0..1 для SVG <feFuncR/G/B type="table"> с учётом температуры */
function buildChannelTable(master?: CurvePts, ch?: CurvePts, tempShift = 0): string {
  const out: string[] = []
  // (правка 966) 65 узлов вместо 17: SVG-таблица линейно интерполируется между
  // ними, и при редкой сетке температура в превью отличалась от ffmpeg до 2/255.
  for (let i = 0; i <= 64; i++) {
    const x = i / 64
    let v = evalCurve(master, evalCurve(ch, x))
    if (tempShift !== 0) {
      // мягкий сдвиг баланса белого с сохранением 0 и 1 (колокол синуса/параболы)
      v = Math.max(0, Math.min(1, v + tempShift * (0.35 + 0.65 * Math.sin(Math.PI * v))))
    }
    out.push(v.toFixed(3))
  }
  return out.join(' ')
}

/** (правка 859, 861) SVG path кривой канала на канве WxH для редактора кривых */
function buildCurveSvgPath(pts: CurvePts | undefined, W: number, H: number): string {
  const steps = 40
  const parts: string[] = []
  for (let i = 0; i <= steps; i++) {
    const x = i / steps
    const y = evalCurve(pts, x)
    const px = (x * W).toFixed(1)
    const py = ((1 - y) * H).toFixed(1)
    parts.push(`${i === 0 ? 'M' : 'L'}${px},${py}`)
  }
  return parts.join(' ')
}

/** (правка 850, 859, 861) есть ли у шота хотя бы один активный эффект */
function hasFx(fx?: ShotFx): boolean {
  if (!fx) return false
  return !!(
    fx.flipH ||
    fx.flipV ||
    fx.bright ||
    fx.contrast ||
    (fx.sat !== undefined && fx.sat !== 1) ||
    (fx.temp && Math.abs(fx.temp) >= 1) ||
    (fx.hue && Math.abs(fx.hue) >= 1) ||
    hasCurves(fx.curves) ||
    (fx.dispersion && fx.dispersion > 0) ||
    (fx.grain && fx.grain > 0)
  )
}

/** (правка 859, 861, 884) глубокое клонирование объекта эффектов для копирования между клипами */
function cloneFx(fx?: ShotFx): ShotFx {
  if (!fx) return {}
  return {
    flipH: fx.flipH,
    flipV: fx.flipV,
    bright: fx.bright,
    contrast: fx.contrast,
    sat: fx.sat,
    temp: fx.temp,
    hue: fx.hue,
    dispersion: fx.dispersion,
    dispersionMask: fx.dispersionMask,
    grain: fx.grain,
    bypass: fx.bypass,
    bypassed: fx.bypassed ? { ...fx.bypassed } : undefined,
    curves: fx.curves
      ? {
          master: fx.curves.master ? normalizeCurvePts(fx.curves.master) : undefined,
          r: fx.curves.r ? normalizeCurvePts(fx.curves.r) : undefined,
          g: fx.curves.g ? normalizeCurvePts(fx.curves.g) : undefined,
          b: fx.curves.b ? normalizeCurvePts(fx.curves.b) : undefined,
        }
      : undefined,
  }
}

/** (правка 884) возвращает эффекты с учётом общего и поэффектного байпаса */
function effectiveFx(fx?: ShotFx): ShotFx | undefined {
  if (!fx || fx.bypass) return undefined
  const b = fx.bypassed || {}
  return {
    flipH: b.flip ? undefined : fx.flipH,
    flipV: b.flip ? undefined : fx.flipV,
    bright: b.bright ? undefined : fx.bright,
    contrast: b.contrast ? undefined : fx.contrast,
    sat: b.sat ? undefined : fx.sat,
    temp: b.temp ? undefined : fx.temp,
    hue: b.hue ? undefined : fx.hue,
    curves: b.curves ? undefined : fx.curves,
    dispersion: b.dispersion ? undefined : fx.dispersion,
    dispersionMask: fx.dispersionMask,
    grain: b.grain ? undefined : fx.grain,
  }
}

/** (правка 884) есть ли хотя бы один активный (не в байпасе) эффект */
function hasActiveFx(fx?: ShotFx): boolean {
  return hasFx(effectiveFx(fx))
}

/** (правка 858, 859, 861, 884) CSS-представление эффектов шота для мгновенного превью в плеере */
function shotFxCss(fx: ShotFx | undefined, svgFilterId?: string): { filter?: string; scaleX: number; scaleY: number } {
  const efx = effectiveFx(fx)
  if (!efx) return { scaleX: 1, scaleY: 1 }
  const filters: string[] = []
  if (
    svgFilterId &&
    (hasCurves(efx.curves) || (efx.dispersion && efx.dispersion > 0) || (efx.temp && Math.abs(efx.temp) >= 1))
  ) {
    filters.push(`url(#${svgFilterId})`)
  }
  if (efx.hue && Math.abs(efx.hue) >= 1) filters.push(`hue-rotate(${efx.hue.toFixed(0)}deg)`)
  if (efx.bright) filters.push(`brightness(${Math.max(0.2, 1 + efx.bright).toFixed(2)})`)
  if (efx.contrast) filters.push(`contrast(${Math.max(0.2, 1 + efx.contrast).toFixed(2)})`)
  if (efx.sat !== undefined && efx.sat !== 1) filters.push(`saturate(${Math.max(0, efx.sat).toFixed(2)})`)
  return {
    filter: filters.length ? filters.join(' ') : undefined,
    scaleX: efx.flipH ? -1 : 1,
    scaleY: efx.flipV ? -1 : 1,
  }
}

/** (правка 876, 884) нужны ли эффектам SVG-фильтр (кривые/температура/дисперсия) */
function needsSvgFx(fx?: ShotFx): boolean {
  const efx = effectiveFx(fx)
  return !!(efx && (hasCurves(efx.curves) || (efx.dispersion && efx.dispersion > 0) || (efx.temp && Math.abs(efx.temp) >= 1)))
}

/** (правка 884, 898) кэш радиальных карт дисперсии: ключ — сила + маска + аспект */
const radialDispMapCache = new Map<string, string>()

/** (правка 876, 884, 898) SVG-фильтр цветокоррекции для мгновенного превью
 *  (кривые + температура + радиальная дисперсия); учитывает байпас.
 *  diagPx — полудиагональ кадра в CSS px: от неё зависит сила смещения, чтобы
 *  превью не «гуляло» вместе с размером окна и совпадало с рендером. */
// (правка 1411) Движение плейхеда не меняет таблицы RGB и карту дисперсии.
const FxSvgFilter = memo(function FxSvgFilter({
  fx,
  id,
  dispMap,
  diagPx = 0,
  aspect = 16 / 9,
}: {
  fx?: ShotFx
  id: string
  dispMap: string
  diagPx?: number
  aspect?: number
}) {
  const efx = effectiveFx(fx)
  const c = efx?.curves
  // (правка 966) Температура — из общей с рендером формулы, иначе превью и
  // финальный файл показывали разный баланс белого.
  const ts = tempShifts(efx?.temp)
  const disp = efx?.dispersion && efx.dispersion > 0 ? efx.dispersion : 0
  const maskPct = typeof efx?.dispersionMask === 'number' ? Math.max(0, Math.min(90, Math.round(efx.dispersionMask))) : 35
  const mapUrl = disp > 0 ? (createRadialDispMapDataUrl(disp, maskPct, aspect) || dispMap) : dispMap
  /* (правка 898) feDisplacementMap смещает на scale*(канал-0.5), канал хранит
     единичное направление*вес, поэтому максимум смещения = scale/2. В рендере
     максимальное смещение (в углах) = dispersionMaxShift * полудиагональ кадра.
     Отсюда scale. */
  const dispScale = disp > 0 && diagPx > 0 ? 2 * dispersionMaxShift(disp, maskPct) * diagPx : 0
  const rTab = buildChannelTable(c?.master, c?.r, ts.r)
  const gTab = buildChannelTable(c?.master, c?.g, ts.g)
  const bTab = buildChannelTable(c?.master, c?.b, ts.b)
  return (
    /* (правка 897) Регион фильтра — ровно кадр: раньше x/y/width/height
       расширяли его на 4%, и «нулевая» кромка карты дисперсии оказывалась за
       пределами кадра — у краёв оставалась видимая рамка из разложенных
       цветов. */
    <filter id={id} colorInterpolationFilters="sRGB" x="0%" y="0%" width="100%" height="100%">
      <feComponentTransfer in="SourceGraphic" result="curved">
        <feFuncR type="table" tableValues={rTab} />
        <feFuncG type="table" tableValues={gTab} />
        <feFuncB type="table" tableValues={bTab} />
      </feComponentTransfer>
      {disp > 0 && mapUrl && (
        <>
          <feImage href={mapUrl} x="0%" y="0%" width="100%" height="100%" preserveAspectRatio="none" result="dispMap" />
          {/* (правка 897) «Подложки» исходных R/B: там, где feDisplacementMap
              вышел за кадр и вернул прозрачность (у краёв картинки/полей),
              канал добирается из исходного пикселя. Без этого screen-сборка
              теряла канал и рисовала цветную рамку по периметру. */}
          <feColorMatrix in="curved" type="matrix" values="1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0" result="chR0" />
          <feColorMatrix in="curved" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0" result="chB0" />
          <feDisplacementMap in="curved" in2="dispMap" scale={dispScale} xChannelSelector="R" yChannelSelector="G" result="radR" />
          <feColorMatrix in="radR" type="matrix" values="1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0" result="chR" />
          <feComposite in="chR" in2="chR0" operator="over" result="chRFull" />
          <feColorMatrix in="curved" type="matrix" values="0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0" result="chG" />
          <feDisplacementMap in="curved" in2="dispMap" scale={-dispScale} xChannelSelector="R" yChannelSelector="G" result="radB" />
          <feColorMatrix in="radB" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0" result="chB" />
          <feComposite in="chB" in2="chB0" operator="over" result="chBFull" />
          <feBlend in="chRFull" in2="chG" mode="screen" result="rg" />
          <feBlend in="rg" in2="chBFull" mode="screen" result="abFull" />
          <feComposite in="abFull" in2="dispMap" operator="in" result="abEdges" />
          <feMerge>
            <feMergeNode in="curved" />
            <feMergeNode in="abEdges" />
          </feMerge>
        </>
      )}
    </filter>
  )
})

/**
 * (правка 861, 884, 898) Карта радиальной линзовой дисперсии для SVG-превью.
 *
 * Профиль смещения повторяет то, что делает рендер (ffmpeg lenscorrection с
 * коэффициентами из src/lib/montage-dispersion.ts):
 *   смещение(r) = (k1·r² + k2·r⁴) · расстояние_до_центра, r нормирован так,
 *   что r=1 в углах кадра. Поэтому у центра смещение почти нулевое (~r³),
 *   а у краёв и углов — максимальное; отдельная маска центра не нужна.
 *   Ползунок «маска центра» (maskPct) влияет на силу через k1/k2 — ровно как
 *   в рендере.
 *
 * Аспект кадра учитывается (правка 898): раньше карта была квадратной и
 * растягивалась на кадр 16:9, из-за чего вертикальное смещение было в ~1.8 раза
 * сильнее горизонтального и не совпадало с рендером.
 */
function createRadialDispMapDataUrl(disp = 10, maskPct = 35, aspect = 16 / 9): string {
  const d0 = Math.max(1, Math.min(20, Math.round(disp * 10) / 10))
  const m0 = Math.max(0, Math.min(90, Math.round(maskPct)))
  const a0 = Math.max(0.2, Math.min(4, Math.round(aspect * 100) / 100))
  const key = `${d0}|${m0}|${a0}`
  const cached = radialDispMapCache.get(key)
  if (cached) return cached
  try {
    const H = 180
    const W = Math.max(2, Math.round(H * a0))
    const c = document.createElement('canvas')
    c.width = W
    c.height = H
    const ctx = c.getContext('2d')
    if (!ctx) return ''
    const img = ctx.createImageData(W, H)
    const d = img.data
    const { k1, k2, zoom } = dispersionCoeffs(d0, m0)
    const maxShift = dispersionMaxShift(d0, m0)
    const z2 = zoom * zoom
    const diag = Math.hypot(a0, 1)
    for (let y = 0; y < H; y++) {
      const ny = (y / (H - 1)) * 2 - 1 // -1..1 по высоте
      for (let x = 0; x < W; x++) {
        const nx = (x / (W - 1)) * 2 - 1 // -1..1 по ширине
        // физические координаты (пропорциональны пикселям кадра)
        const ax = nx * a0
        const ay = ny
        const len = Math.hypot(ax, ay)
        const r = len / diag // 0 в центре, 1 в углах
        let weight = 0
        let dirx = 0
        let diry = 0
        if (len > 1e-6) {
          dirx = ax / len
          diry = ay / len
          /* профиль рендера: смещение = (k1·r'² + k2·r'⁴) · расстояние до центра,
             нормировано на максимум в углу кадра. Множитель r уже даёт «чистый»
             центр (смещение ~r³ у середины) — отдельная маска не нужна, иначе
             превью расходилось бы с рендером. Маска центра в UI управляет
             силой через k1/k2 (см. dispersionCoeffs). */
          const rp2 = (r * r) / z2
          weight = Math.max(0, Math.min(1, ((k1 * rp2 + k2 * rp2 * rp2) * r) / maxShift))
        }
        const idx = (y * W + x) * 4
        d[idx] = Math.round(128 + dirx * weight * 127)
        d[idx + 1] = Math.round(128 + diry * weight * 127)
        d[idx + 2] = 128
        d[idx + 3] = Math.round(weight * 255)
      }
    }
    ctx.putImageData(img, 0, 0)
    const url = c.toDataURL('image/png')
    radialDispMapCache.set(key, url)
    return url
  } catch {
    return ''
  }
}

/** (правка 859) генерирует тайл монохромного плёночного зерна 160×160 для анимированного наложения */
function createGrainTileDataUrl(): string {
  try {
    const size = 160
    const c = document.createElement('canvas')
    c.width = size
    c.height = size
    const ctx = c.getContext('2d')
    if (!ctx) return ''
    const img = ctx.createImageData(size, size)
    const d = img.data
    for (let i = 0; i < d.length; i += 4) {
      // сумма двух случайных величин даёт мягкое треугольное (псевдо-гауссово) зерно kolem 128
      const v = Math.round(((Math.random() + Math.random()) * 0.5) * 255)
      d[i] = v
      d[i + 1] = v
      d[i + 2] = v
      d[i + 3] = 255
    }
    ctx.putImageData(img, 0, 0)
    return c.toDataURL('image/png')
  } catch {
    return ''
  }
}

/** (правка 849) скорость шота: те же границы 0.25..4, что и в /api/montage/render */
function shotSpeed(s: MontageShot): number {
  const v = typeof s.speed === 'number' && Number.isFinite(s.speed) ? s.speed : 1
  return Math.max(0.25, Math.min(4, v))
}

/**
 * ключ кинополосы: файл + диапазон подрезки. (правка 720 v11) полоса строится
 * ТОЛЬКО по видимому диапазону — иначе при зуме кадры растягиваются, а после
 * разреза весь файл сжимается в половинку блока.
 */
// (правка 882) размеры квантуются шагом 8 px: драг высоты дорожки или зума
// переснимал ПОЛОСУ на каждый пиксель (ключ менялся каждые 4 px); теперь
// перевыпуск только при смене бакета, погрешность растяжки ≤ 4 px незаметна.
const stripBucketW = (w: number) => Math.max(16, Math.round(w / 8) * 8)
const stripBucketH = (h: number) => Math.max(24, Math.round(h / 8) * 8)

const stripKey = (url: string, r: { start: number; end: number }, w: number, h: number) =>
  // (правка 854) размер блока в ключе: ячейки снимаются в пропорции видео под
  // конкретный блок, при зуме/высоте дорожки полоса переснимается (с 882 — шаг 8 px).
  `${url}|${r.start.toFixed(2)}|${r.end.toFixed(2)}|${stripBucketW(w)}x${stripBucketH(h)}`

/**
 * кинополоса клипа: кадры диапазона [r.start, r.end] через canvas → dataURL.
 * (правка 854, 860) полотно снимается точно под блок (cw x ch), а каждый кадр
 * внутри ячейки (cellW x ch) рисуется по правилу object-fit: cover (центральный
 * кроп из v.videoWidth x v.videoHeight) — при любом растягивании высоты
 * таймлайна или зуме кадры никогда не сплющиваются и не растягиваются.
 */
function makeStrip(url: string, r: { start: number; end: number }, w: number, h: number, signal: AbortSignal): Promise<string | null> {
  return new Promise((resolve) => {
    const s = r.start > 0 ? r.start : 0
    const e = r.end > s ? r.end : s + 2
    const d = e - s
    let n = 1
    let cellW = 80
    // В длинном клипе всё равно снимаем максимум 20 кадров. Ограничиваем память canvas.
    const cw = Math.min(8192, Math.max(16, Math.round(w)))
    const ch = Math.max(24, Math.round(h))
    const v = document.createElement('video')
    v.muted = true
    v.preload = 'auto'
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d')
    let i = 0
    let done = false
    const finish = (res: string | null) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      // (правка 842) полностью выгружаем декодер: одного «пустого src» мало
      v.onloadeddata = null
      v.onseeked = null
      v.onerror = null
      v.removeAttribute('src')
      v.load()
      resolve(res)
    }
    const timer = setTimeout(() => finish(null), 12000)
    const abort = () => finish(null)
    signal.addEventListener('abort', abort, { once: true })
    const seek = () => {
      if (i >= n) {
        try { finish(canvas.toDataURL('image/jpeg', 0.65)) } catch { finish(null) }
        return
      }
      v.currentTime = Math.max(s, Math.min(e - 0.05, s + (d * (i + 0.5)) / n))
    }
    v.onloadeddata = () => {
      const vw = v.videoWidth > 0 ? v.videoWidth : 640
      const vh = v.videoHeight > 0 ? v.videoHeight : 360
      const aspect = vw / vh
      const tileW = Math.max(16, ch * aspect)
      n = Math.max(1, Math.min(20, Math.ceil(cw / tileW)))
      cellW = cw / n
      canvas.width = cw
      canvas.height = ch
      seek()
    }
    v.onseeked = () => {
      if (ctx) {
        try {
          const vw = v.videoWidth > 0 ? v.videoWidth : 640
          const vh = v.videoHeight > 0 ? v.videoHeight : 360
          const srcAspect = vw / vh
          const dstAspect = cellW / ch
          let sx = 0
          let sy = 0
          let sw = vw
          let sh = vh
          if (srcAspect > dstAspect) {
            sw = vh * dstAspect
            sx = (vw - sw) * 0.5
          } else {
            sh = vw / dstAspect
            sy = (vh - sh) * 0.5
          }
          const dx = Math.floor(i * cellW)
          const dw = Math.ceil((i + 1) * cellW) - dx
          ctx.drawImage(v, sx, sy, sw, sh, dx, 0, dw, ch)
        } catch { /* кадр не получился */ }
      }
      i += 1
      seek()
    }
    v.onerror = () => finish(null)
    v.src = url
  })
}

export function MontageView() {
  const { t: tt } = useTranslation() // (правка 955)

  const { files, folders, loading } = useVideoGallery()
  const { bump } = useGalleryRefresh.getState()

  const [shots, setShots] = useState<MontageShot[]>([])
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [folderFilter, setFolderFilter] = useState('__all__')
  const [search, setSearch] = useState('')
  const [rendering, setRendering] = useState(false)
  const [result, setResult] = useState<{ filename: string; url: string } | null>(null)
  /** превью: выбранный шот, клип сборки при проигрывании или результат */
  const [previewSrc, setPreviewSrc] = useState<string | null>(null)
  /** масштаб таймлайна, пикселей в секунду */
  const [pps, setPps] = useState(30)
  /** индекс вставки при перетаскивании (null = не перетаскиваем) */
  const [dropIdx, setDropIdx] = useState<number | null>(null)
  /** играет ли вся сборка целиком */
  const [playing, setPlaying] = useState(false)
  /** курсор времени на шкале сборки, с */
  const [playT, setPlayT] = useState(0)
  /** кинополосы клипов: url+подрезка -> dataURL ('' = снять не удалось) */
  const [strips, setStrips] = useState<Record<string, string>>({})
  /** зациклить воспроизведение всей последовательности */
  const [loop, setLoop] = useState(false)
  /** высота дорожки таймлайна, px */
  const [trackH, setTrackH] = useState(64)
  /** (правка 1063) высота панели таймлайна (видимая область дорожек), px.
   *  Тянем границу превью/таймлайн — меняется ТОЛЬКО она; высота самих
   *  дорожек фиксирована и меняется лишь Ctrl+колесо. */
  const [tlH, setTlH] = useState(240)
  /** (правка 1064) контекстное меню клипа (ПКМ): отделить/присоединить аудио,
   *  удалить клип. Позиция — экранные координаты, items — пункты меню. */
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; items: CtxMenuItem[] } | null>(null)
  const openCtxMenuAt = useCallback((x: number, y: number, items: CtxMenuItem[]) => {
    const w = 262
    const h = items.length * 46 + 14
    setCtxMenu({
      x: Math.max(8, Math.min(x, window.innerWidth - w - 8)),
      y: Math.max(8, Math.min(y, window.innerHeight - h - 8)),
      items,
    })
  }, [])

  // (правка 1064) Esc закрывает контекстное меню клипа
  useEffect(() => {
    if (!ctxMenu) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setCtxMenu(null) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [ctxMenu])

  // (правка 1094) клик мимо меню закрывает его. Раньше для этого служил
  // полноэкранный оверлей (`fixed inset-0`), но он перехватывал и следующий
  // right-click: панорама таймлайна «съедалась» закрытием меню, а при
  // удержании правой кнопки указатель вообще не доходил до клипа. Слушатель на
  // document ничего не перехватывает; само меню останавливает pointerdown.
  useEffect(() => {
    if (!ctxMenu) return
    const onPointerDown = (e: PointerEvent) => {
      const t = e.target as Node | null
      if (t && (t as HTMLElement).closest?.('[data-clip-ctx-menu]')) return
      setCtxMenu(null)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [ctxMenu])
  /** масштаб превью: доля панели 0.2..1 */
  const [vScale, setVScale] = useState(0.8)
  /** (правка 898) размер панели превью в CSS px — чтобы сила дисперсии в
   *  превью совпадала с рендером (смещение в долях кадра, а не в пикселях) */
  const [panelBox, setPanelBox] = useState({ w: 0, h: 0 })
  /** превью развернуто на весь экран (правка 869) — общий хук, см. use-fs-fullscreen */
  const { isFs, setIsFs, toggleFs: toggleFullscreen } = useFsFullscreen()
  /** выключить звук в превью */
  const [muted, setMuted] = useState(false)
  /** (правка 720 v8) общая громкость таймлайна, 0..1; вплавляется и в рендер */
  const [masterVol, setMasterVol] = useState(1)
  /** (правка 720 v11) магнит: плейхед притягивается к краям клипов */
  const [snap, setSnap] = useState(true)
  /** (правка 720 v11) зациклить текущий клип (повторять его, не переходя дальше) */
  const [loopClip, setLoopClip] = useState(false)
  /** (правка 720 v11) подсказка новой длительности при тяге за край блока */
  const [trimBadge, setTrimBadge] = useState<{ x: number; y: number; text: string } | null>(null)
  /** (правка 720 v11) счётчик перерисовки из-за истории (кнопки Отмены/Повтора) */
  const [histTick, setHistTick] = useState(0)
  /** (правка 853) настройки секвенции: разрешение/частота/вписывание/качество */
  const [seqSet, setSeqSet] = useState<SeqSettings>(DEFAULT_SEQ)
  /** (правка 853) открыт ли поповер настроек секвенции */
  const [seqOpen, setSeqOpen] = useState(false)
  /** (правка 859) вкладка правой панели: галерея | свойства | эффекты */
  const [rightTab, setRightTab] = useState<'gallery' | 'props' | 'fx'>('gallery')
  /** (правка 874) видео-слои (дорожки V2+): поверх базы, трек выше — перекрывает */
  const [layers, setLayers] = useState<LayerClip[]>([])
  const layersRef = useRef<LayerClip[]>([])
  /** (правка 874) нижняя граница числа рядов слоёв в UI («+ слой» добавляет ряд) */
  /** (правка 1063) сразу два видеоряда (V1 + V2) и один аудиоряд (A1), все пустые */
  const [layerTracks, setLayerTracks] = useState(0)
  const layerTracksRef = useRef(0)
  const [selectedLayerKey, setSelectedLayerKey] = useState<string | null>(null)
  /** (правка 874) аудиоклипы звуковых дорожек (A1+) */
  const [audios, setAudios] = useState<AudioClip[]>([])
  const audiosRef = useRef<AudioClip[]>([])
  const [audioTracks, setAudioTracks] = useState(1)
  const audioTracksRef = useRef(1)
  const [selectedAudioKey, setSelectedAudioKey] = useState<string | null>(null)
  /** (правка 883) контейнер превью для точного лимита при растягивании таймлайна */
  const previewBoxRef = useRef<HTMLDivElement | null>(null)
  /** (правка 874) DOM-элементы слоистых <video>/<audio> в превью: key -> элемент
   *  (для fit=blur — контейнер с двумя <video>) */
  const layerElsRef = useRef<Map<string, HTMLVideoElement | HTMLDivElement>>(new Map())
  const audioElsRef = useRef<Map<string, HTMLAudioElement>>(new Map())
  /** (правка 874) скрытый <input type=file> импорта звука */
  const audioFileInputRef = useRef<HTMLInputElement | null>(null)
  /** (правка 859) редактируемый канал кривых цвета */
  const [curveCh, setCurveCh] = useState<'master' | 'r' | 'g' | 'b'>('master')
  /** (правка 859) буфер скопированных эффектов для переноса на другие клипы */
  const [copiedFx, setCopiedFx] = useState<ShotFx | null>(null)
  /** (правка 860) стоит ли плейхед сейчас в пустом промежутке между клипами (чёрный кадр) */
  const [inGap, setInGap] = useState(false)
  const inGapRef = useRef(false)
  /** (правка 860) таймер проигрывания пустого промежутка (паузы между клипами) */
  const gapPlayRef = useRef<{ startWall: number; startT: number; endT: number; nextIdx: number } | null>(null)
  /** (правка 860) последняя готовая кинополоса каждого шота (чтобы при ресайзе дорожки не мигало) */
  const lastStripByShotRef = useRef<Record<string, string>>({})
  // (правка 876) последняя готовая полоса для клипа слоя (пока строится новая)
  const lastStripByLayerRef = useRef<Record<string, string>>({})
  /** (правка 859, 861) dataURL тайла киношного зерна, карты радиальной дисперсии и DOM-реф анимированного слоя */
  const [grainTile, setGrainTile] = useState('')
  const [radialDispMap, setRadialDispMap] = useState('')
  const grainOverlayRef = useRef<HTMLDivElement | null>(null)
  const curveSvgRef = useRef<SVGSVGElement | null>(null)
  useEffect(() => {
    setGrainTile(createGrainTileDataUrl())
    setRadialDispMap(createRadialDispMapDataUrl())
  }, [])

  /** источник текущего drag (dataTransfer данные на dragover недоступны) */
  const dragRef = useRef<
    | { kind: 'gallery'; file: VideoGalleryFile }
    | { kind: 'move'; key: string }
    | { kind: 'move-layer'; key: string }
    | { kind: 'move-audio'; key: string }
    | null
  >(null)
  /** true, пока тянем за край блока (гасит HTML5-drag блока) */
  const suppressDrag = useRef(false)
  const trackRef = useRef<HTMLDivElement>(null)
  const scrollerRef = useRef<HTMLDivElement>(null)
  /** два <video> в превью: активный виден, резервный прогревается под следующий клип */
  const previewARef = useRef<HTMLVideoElement>(null)
  const previewBRef = useRef<HTMLVideoElement>(null)
  /** индекс видимого буфера: 0 = A, 1 = B */
  const [buf, setBuf] = useState(0)
  const bufRef = useRef(0)
  const playingRef = useRef(false)
  /** индекс клипа сборки в текущем src превью (-1 = не клип сборки) */
  const idxRef = useRef(-1)
  /** курсор времени для обработчиков (зеркало playT) */
  const seqTRef = useRef(0)
  /** позиция внутри исходника для каждого буфера после смены src */
  const wantSeekRef = useRef<(number | null)[]>([null, null])
  /** (правка 858) коалесинг seek: пока декодер занят (v.seeking), не отменяем
   *  текущий декод кадра, а запоминаем свежую цель и прыгаем туда в onSeeked */
  const pendingSeekRef = useRef<(number | null)[]>([null, null])
  /** (правка 858) какой ключ шота сейчас отображается в каждом буфере (для CSS fx) */
  const bufShotKeyRef = useRef<(string | null)[]>([null, null])
  /** резервный буфер: клип и позиция старта; null = буфер не прогрет */
  const stageSeekRef = useRef<{ idx: number; t: number } | null>(null)
  const rafRef = useRef(0)
  /** (правка 858) rAF-троттлинг обновления React-состояния playT при ведении мыши */
  const scrubRafRef = useRef(0)
  /** (правка 858) идёт ли активный скраб мышью (блокирует фоновые makeStrip) */
  const scrubbingRef = useRef(false)
  /** (правка 858) DOM-узел таймкода транспорта для обновления в 0 мс без ре-рендера */
  const timecodeRef = useRef<HTMLSpanElement | null>(null)
  /** (правка 1406) таймкод живёт в ДВУХ стабильных детских span: React владеет
   *  только самими span, а их текст пишет syncPlayheadDOM. Раньше текст был
   *  children самого span, а syncPlayheadDOM заменял его через textContent —
   *  React держал ссылки на уже отсоединённые текстовые узлы и после любого
   *  скраба патчил пустоту: таймкод оставался старым («0:10.0 / 0:17.0» после
   *  «Очистить»). Внутренние span развязывают владение текстом. */
  const tcCurRef = useRef<HTMLSpanElement | null>(null)
  const tcTotRef = useRef<HTMLSpanElement | null>(null)
  /** звук вкл/выкл в превью (зеркало для обработчиков) */
  const mutedRef = useRef(false)
  /** зеркало общей громкости для обработчиков */
  const masterVolRef = useRef(1)
  /** ключ клипа, чью громкость показывает статичное превью (null = не клип) */
  const previewVolKeyRef = useRef<string | null>(null)
  const ppsRef = useRef(30)
  /** высота дорожки для обработчика ресайза */
  const trackHRef = useRef(64)
  /** (правка 1063) высота панели таймлайна для обработчика ресайза */
  const tlHRef = useRef(240)
  /** (правка 720 v11) зеркала переключателей транспорта для rAF-обработчика */
  const snapRef = useRef(true)
  const loopClipRef = useRef(false)
  /** (правка 720 v11) история таймлайна для Ctrl+Z / Ctrl+Shift+Z
   *  (правка 874) снапшот теперь {shots, layers, audios} */
  const undoRef = useRef<HistSnap[]>([])
  const redoRef = useRef<HistSnap[]>([])
  /** точка времени, которую держим под курсором при зуме колесом */
  const zoomAnchorRef = useRef<{ t: number; x: number } | null>(null)
  /** (правка 1064) двигалась ли мышь при панорамировании ПКМ: после реальной
   *  панорамы контекстное меню не открываем (иначе оно всплывает на отпускании) */
  const panMovedRef = useRef(false)
  /** (правка 1064) открыть меню по экранной точке — вызывается и из contextmenu,
   *  и из отпускания ПКМ (панорамирование захватывает указатель, и contextmenu
   *  на вложенных клипах приходит не всегда) */
  const openClipMenuAtRef = useRef<((x: number, y: number, hint?: Element | null) => void) | null>(null)
  /** (правка 1064) аудиоклип, который тащат прямо сейчас: рефлов привязанного
   *  звука не должен двигать его сам — его ведёт drag, а видеоклип едет за ним */
  const dragAudioKeyRef = useRef<string | null>(null)
  /** (правка 1064) последнее открытие меню: один right-click даёт и contextmenu,
   *  и pointerup — второй вызов того же места игнорируем */
  const ctxOpenedRef = useRef<{ x: number; y: number; t: number } | null>(null)
  /** зеркало shots для обработчиков без зависимостей */
  const shotsRef = useRef<MontageShot[]>([])
  /** (правка 842) после unmount колбэки длительности/кинополос не должны звать setState */
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      cancelAnimationFrame(scrubRafRef.current)
      scrubRafRef.current = 0
    }
  }, [])
  /** (правка 840) DOM-узел плейхеда: его двигаем каждый кадр без ре-рендера */
  const playheadRef = useRef<HTMLDivElement | null>(null)
  /** (правка 845) прогресс текущей сборки, %; null = нет данных */
  const [renderPct, setRenderPct] = useState<number | null>(null)

  const videoFiles = useMemo(() => {
    let list = files
    if (folderFilter !== '__all__') list = list.filter((f) => inFolder(f.subfolder || '', folderFilter))
    const q = search.trim().toLowerCase()
    if (q) list = list.filter((f) => f.filename.toLowerCase().includes(q))
    return [...list].sort((a, b) => (b.mtime || 0) - (a.mtime || 0))
  }, [files, folderFilter, search])

  const selected = shots.find((s) => s.key === selectedKey) || null
  // (правка 874) выделенные слой/аудио + точечные правки из панели свойств
  const selectedLayer = layers.find((l) => l.key === selectedLayerKey) || null
  const selectedAudio = audios.find((a) => a.key === selectedAudioKey) || null
  /**
   * (правка 893) Выбор клипа эксклюзивен для всех типов дорожек: клик по клипу
   * базы/слоя/аудио снимает выделение с остальных. Раньше клик по базе не
   * сбрасывал выделенный слой (панель свойств приоритетнее), и «свойства
   * одного клипа» оставались на экране при выборе клипа на другой дорожке.
   */
  /** (правка 899) доп. клипы мультивыбора по типам: «основной» клип (selectedKey /
   *  selectedLayerKey / selectedAudioKey) нужен панели свойств, а группа задаётся
   *  здесь. Ctrl/Cmd/Shift+клик добавляет или снимает клип с группы. */
  const [selExtra, setSelExtra] = useState<{ shot: string[]; layer: string[]; audio: string[] }>({ shot: [], layer: [], audio: [] })
  /** (правка 899) мультимножество всех выделенных клипов по типам — для обработчиков
   *  перетаскивания/клавиш, которые живут вне замыкания рендера */
  const selSetRef = useRef<{ shot: Set<string>; layer: Set<string>; audio: Set<string> }>({ shot: new Set(), layer: new Set(), audio: new Set() })

  const selectClip = useCallback((kind: 'shot' | 'layer' | 'audio', key: string | null) => {
    setSelectedKey(kind === 'shot' ? key : null)
    setSelectedLayerKey(kind === 'layer' ? key : null)
    setSelectedAudioKey(kind === 'audio' ? key : null)
    // (правка 899) одиночный выбор всегда сбрасывает группу
    setSelExtra((p) => (p.shot.length || p.layer.length || p.audio.length ? { shot: [], layer: [], audio: [] } : p))
  }, [])

  /** (правка 899) Ctrl/Cmd/Shift+клик по клипу: добавить/убрать из группы */
  const toggleClipSelection = useCallback((kind: 'shot' | 'layer' | 'audio', key: string) => {
    setSelExtra((p) => {
      const cur = p[kind]
      const has = cur.includes(key)
      return { ...p, [kind]: has ? cur.filter((k) => k !== key) : [...cur, key] }
    })
  }, [])

  useEffect(() => {
    selSetRef.current = {
      shot: new Set(selectedKey ? [selectedKey, ...selExtra.shot] : selExtra.shot),
      layer: new Set(selectedLayerKey ? [selectedLayerKey, ...selExtra.layer] : selExtra.layer),
      audio: new Set(selectedAudioKey ? [selectedAudioKey, ...selExtra.audio] : selExtra.audio),
    }
  }, [selectedKey, selectedLayerKey, selectedAudioKey, selExtra])

  /** (правка 899) снять выделение со всех клипов (клик по пустому месту таймлайна) */
  const clearClipSelection = useCallback(() => {
    setSelectedKey(null)
    setSelectedLayerKey(null)
    setSelectedAudioKey(null)
    setSelExtra({ shot: [], layer: [], audio: [] })
  }, [])

  /** (правка 899) рисует ли клип «выбранным» (одиночный выбор или группа) */
  const isClipSelected = useCallback(
    (kind: 'shot' | 'layer' | 'audio', key: string) => {
      if (selExtra[kind].includes(key)) return true
      const primary = kind === 'shot' ? selectedKey : kind === 'layer' ? selectedLayerKey : selectedAudioKey
      return primary === key
    },
    [selExtra, selectedKey, selectedLayerKey, selectedAudioKey],
  )
  const patchLayer = useCallback((key: string, patch: Partial<LayerClip>) => {
    setLayers((prev) => prev.map((x) => (x.key === key ? { ...x, ...patch } : x)))
  }, [])
  const patchAudio = useCallback((key: string, patch: Partial<AudioClip>) => {
    setAudios((prev) => prev.map((x) => (x.key === key ? { ...x, ...patch } : x)))
  }, [])

  const seq = useMemo<SeqRow[]>(() => {
    let acc = 0
    return shots.map((shot) => {
      // (правка 860) учитываем пустой промежуток (gap) перед клипом на таймлайне
      const gap = Math.max(0, typeof shot.gap === 'number' && Number.isFinite(shot.gap) ? shot.gap : 0)
      acc += gap
      const r = effRange(shot)
      // (правка 849) скорость меняет место шота на шкале: 2× ⇒ вдвое короче
      const len = (r.end - r.start) / shotSpeed(shot)
      const row: SeqRow = { shot, r, offset: acc, len, gap }
      acc += len
      return row
    })
  }, [shots])
  const totalSec = seq.length ? seq[seq.length - 1].offset + seq[seq.length - 1].len : 0

  // (правка 874) эффективная длина на таймлайне для слоёв/аудио, сек на выходе
  const layerLen = useCallback((l: LayerClip) => Math.max(0.05, (l.duration - l.trimStart - l.trimEnd) / (l.speed || 1)), [])
  const audioLen = useCallback((a: AudioClip) => Math.max(0.05, a.duration - a.trimStart - a.trimEnd), [])
  /** Полная длина рабочей шкалы, включая скрытые клипы, доступные для правки. */
  const tlEnd = useMemo(() => {
    let e = totalSec
    for (const l of layers) e = Math.max(e, l.at + layerLen(l))
    for (const a of audios) e = Math.max(e, a.at + audioLen(a))
    return e
  }, [totalSec, layers, audios, layerLen, audioLen])
  /** индексы рядов слоёв сверху вниз (верхний ряд — самый верхний трек); V1 — база, её тут нет */
  const layerRows = useMemo(() => {
    const maxT = Math.min(MAX_TRACKS, Math.max(layerTracks, layers.reduce((m, l) => Math.max(m, l.track), 0)))
    const rows: number[] = []
    for (let t = maxT; t >= 1; t--) rows.push(t)
    return rows
  }, [layerTracks, layers])
  /** индексы аудиорядов сверху вниз: A1, A2, ... */
  const audioRows = useMemo(() => {
    const maxT = Math.min(MAX_TRACKS, Math.max(audioTracks, audios.reduce((m, a) => Math.max(m, a.track), 0)))
    const rows: number[] = []
    for (let t = 1; t <= maxT; t++) rows.push(t)
    return rows
  }, [audioTracks, audios])

  // зеркала для rAF/клавиатурных обработчиков, чтобы не зависеть от замыканий
  const seqRef = useRef<SeqRow[]>([])
  useEffect(() => { seqRef.current = seq }, [seq])
  /** (правка 1064) прошлые позиции видеоклипов на шкале — по ним видим, что база
   *  перестроилась (вставка/перетаскивание/удаление клипа сдвигает соседние) */
  const shotOffsetsRef = useRef<Record<string, number>>({})
  /**
   * (правка 1123) Пока звук ПРИКЛЕЕН к видеоклипу (shot.audioClipKey ↔
   * audio.fromShotKey), он обязан повторять клип целиком: позицию на шкале,
   * подрезку по исходнику (trimStart/trimEnd) и длительность. Раньше
   * синхронизировалась только позиция — обрезка клипа за края звук не трогала,
   * и «единый» клип расползался. Теперь источник истины — видеоклип: звук
   * пересчитывается из его effRange при любом изменении шотов.
   *
   * Скорость: звук не тянется вместе с видео (atempo для клипа отдельный), поэтому
   * при speed ≠ 1 пара автоматически разъединяется — иначе звук поедет.
   */
  useEffect(() => {
    const next: Record<string, number> = {}
    for (const r of seq) next[r.shot.key] = r.offset
    shotOffsetsRef.current = next

    const rows = new Map(seq.map((r) => [r.shot.key, r]))
    const want = new Map<string, { at: number; trimStart: number; trimEnd: number }>()
    const unlinkShots: string[] = []
    const unlinkLayers: string[] = []
    for (const s of shots) {
      if (!s.audioClipKey) continue
      const r = rows.get(s.key)
      if (!r) continue
      if (Math.abs(shotSpeed(s) - 1) > 0.001) {
        // скорость изменилась — звук отвязываем, он остаётся независимым
        unlinkShots.push(s.key)
        continue
      }
      const eff = effRange(s)
      want.set(s.audioClipKey, {
        at: Math.max(0, r.offset),
        trimStart: Math.max(0, eff.start),
        trimEnd: s.duration > 0 ? Math.max(0, s.duration - eff.end) : 0,
      })
    }
    // (правка 1166) то же для клипов видео-слоёв V2+: у слоя позиция абсолютная
    // (l.at), подрезка — его trimStart/trimEnd, поэтому звук повторяет слой
    // напрямую, без пересчёта через последовательность базы.
    for (const l of layers) {
      if (!l.audioClipKey) continue
      if (Math.abs((l.speed || 1) - 1) > 0.001) {
        unlinkLayers.push(l.key)
        continue
      }
      want.set(l.audioClipKey, {
        at: Math.max(0, l.at),
        trimStart: Math.max(0, l.trimStart || 0),
        trimEnd: l.duration > 0 ? Math.max(0, l.duration - (l.trimStart || 0) - layerLen(l)) : 0,
      })
    }

    if (unlinkShots.length || unlinkLayers.length) {
      const ss = new Set(unlinkShots)
      const ll = new Set(unlinkLayers)
      if (ss.size) setShots((prev) => prev.map((s) => (ss.has(s.key) ? { ...s, audioClipKey: undefined } : s)))
      if (ll.size) setLayers((prev) => prev.map((l) => (ll.has(l.key) ? { ...l, audioClipKey: undefined } : l)))
      setAudios((prev) => prev.map((a) => {
        if (a.fromShotKey && ss.has(a.fromShotKey)) return { ...a, fromShotKey: undefined }
        if (a.fromLayerKey && ll.has(a.fromLayerKey)) return { ...a, fromLayerKey: undefined }
        return a
      }))
      showToast('Скорость клипа ≠ 1× — звук отвязан и остался на своей дорожке')
      return
    }

    if (!want.size) return
    setAudios((cur) => {
      let changed = false
      const out = cur.map((a) => {
        if (!a.fromShotKey && !a.fromLayerKey) return a
        const w = want.get(a.key)
        if (!w) return a
        const at = +w.at.toFixed(3)
        const ts = +w.trimStart.toFixed(3)
        const te = +w.trimEnd.toFixed(3)
        if (Math.abs(a.at - at) < 0.01 && Math.abs(a.trimStart - ts) < 0.01 && Math.abs(a.trimEnd - te) < 0.01) return a
        changed = true
        return { ...a, at, trimStart: ts, trimEnd: te }
      })
      return changed ? out : cur
    })
  }, [seq, shots, layers, layerLen])
  /** (правка 879) полная длина композиции: учитывает все дорожки, не только V1 */
  const tlEndRef = useRef(0)
  // (правка 1406) зеркало обновляется СИНХРОННО при рендере, а не пассивным
  // эффектом: синхронизация таймкода/плейхеда читает tlEndRef сразу после
  // мутации DOM, и раньше успевала записать старую сумму (зависший таймкод).
  tlEndRef.current = tlEnd
  useEffect(() => { ppsRef.current = pps }, [pps])
  // (правка 1406) таймкод при изменениях состояния (стоп, очистка, загрузка
  // сохранённой монтажки) выставляется из ACTУЛЬНЫХ playT/tlEnd — внутренние
  // span вне React-владения текстом, поэтому записывать их можно свободно.
  useEffect(() => {
    const cur = tcCurRef.current
    const totEl = tcTotRef.current
    if (cur) cur.textContent = fmtT(playT)
    if (totEl) totEl.textContent = fmtT(tlEnd)
  }, [playT, tlEnd])
  useEffect(() => { trackHRef.current = trackH }, [trackH])
  useEffect(() => { tlHRef.current = tlH }, [tlH])
  useEffect(() => { shotsRef.current = shots }, [shots])
  // (правка 874) зеркала слоёв/аудио для обработчиков без зависимостей
  useEffect(() => { layersRef.current = layers }, [layers])
  useEffect(() => { audiosRef.current = audios }, [audios])
  useEffect(() => { layerTracksRef.current = layerTracks }, [layerTracks])
  useEffect(() => { audioTracksRef.current = audioTracks }, [audioTracks])
  /**
   * (правка 893) Магнит — общий для ВСЕХ дорожек. Точки притяжения: 0, плейхед
   * и оба края каждого клипа (база V1, слои V2+, аудио), кроме самого
   * перетаскиваемого. Раньше база притягивалась только к базе, а слои — только
   * к базе и соседям того же типа, поэтому клип не «прилипал» к клипу на
   * другой дорожке.
   */
  const snapPointsExcept = useCallback(
    (skip: { shot?: string; layer?: string; audio?: string }) => {
      // (правка 893) плейхед — и его край для клипа, упирающегося в него концом
      const pts: number[] = [0, seqTRef.current]
      for (const r of seqRef.current) {
        if (r.shot.key === skip.shot) continue
        pts.push(r.offset, r.offset + r.len)
      }
      for (const l of layersRef.current) {
        if (l.key === skip.layer) continue
        pts.push(l.at, l.at + layerLen(l))
      }
      for (const a of audiosRef.current) {
        if (a.key === skip.audio) continue
        pts.push(a.at, a.at + audioLen(a))
      }
      return pts
    },
    [layerLen, audioLen],
  )
  /**
   * (правка 893) Притягивает ЛЮБОЙ из двух краёв клипа (старт и конец) к
   * ближайшей точке магнита: можно подтащить и началом к концу чужого клипа,
   * и концом к началу. Возвращает скорректированный старт клипа.
   */
  const snapClipStart = useCallback((want: number, len: number, pts: number[], tol: number) => {
    let best = want
    let bestD = tol + 0.0001
    for (const p of pts) {
      const dStart = Math.abs(want - p)
      if (dStart < bestD) { bestD = dStart; best = p }
      const dEnd = Math.abs(want + len - p)
      if (dEnd < bestD) { bestD = dEnd; best = p - len }
    }
    return bestD <= tol ? Math.max(0, best) : want
  }, [])
  // (правка 874) синхронизация слоистых <video>/<audio> с курсором превью:
  // играем только окна клипов, рассинхрон > 0.35 с подтягиваем seek'ом
  const layerVideosOf = (host: HTMLVideoElement | HTMLDivElement): HTMLVideoElement[] =>
    host.tagName === 'VIDEO' ? [host as HTMLVideoElement] : Array.from(host.querySelectorAll('video'))
  useEffect(() => {
    const live = new Set<string>()
    if (!result) {
      for (const l of layers) {
        if (l.hidden) continue
        const sp = l.speed || 1
        const len = layerLen(l)
        if (playT < l.at || playT >= l.at + len) continue
        const host = layerElsRef.current.get(l.key)
        if (!host) continue
        live.add(l.key)
        const want = Math.min(l.trimStart + (playT - l.at) * sp, Math.max(0, (l.duration || 0) - 0.01))
        // (правка 877) звук слоя: громкость клипа × фейды × общая громкость, mute слоя/превью
        const local = playT - l.at
        const g = clipFadeGain(local, len, l.fadeIn, l.fadeOut)
        const lvol = clamp01((l.vol ?? 1) * g * masterVol)
        const silent = muted || !!l.muted
        for (const v of layerVideosOf(host)) {
          // (правка 876) скорость слоя учитываем и в превью (playbackRate)
          if (Math.abs(v.playbackRate - sp) > 0.01) v.playbackRate = sp
          // (правка 877) звук слоя в превью — как у базы и аудиодорожек
          if (v.muted !== silent) v.muted = silent
          v.volume = silent ? 0 : lvol
          if (playing) {
            if (Math.abs(v.currentTime - want) > 0.35) { try { v.currentTime = Math.max(0, want) } catch { /* ignore */ } }
            if (v.paused) void v.play().catch(() => {})
          } else {
            // (правка 879) пауза останавливает и слои, которые играли в текущем окне
            if (!v.paused) v.pause()
            // (правка 876) на паузе кадр слоя позиционируется по плейхеду — как у базы
            if (Math.abs(v.currentTime - want) > 0.02) {
              try { v.currentTime = Math.max(0, want) } catch { /* ignore */ }
            }
          }
        }
      }
      for (const a of audios) {
        if (a.muted) continue
        const len = audioLen(a)
        if (playT < a.at || playT >= a.at + len) continue
        const el = audioElsRef.current.get(a.key)
        if (!el) continue
        live.add(a.key)
        const want = Math.min(a.trimStart + (playT - a.at), Math.max(0, (a.duration || 0) - 0.01))
        if (playing) {
          if (Math.abs(el.currentTime - want) > 0.35) { try { el.currentTime = Math.max(0, want) } catch { /* ignore */ } }
          const gain = clipFadeGain(playT - a.at, len, a.fadeIn, a.fadeOut)
          el.volume = muted ? 0 : clamp01(((a.vol ?? 100) / 100) * masterVol * gain)
          if (el.paused) void el.play().catch(() => {})
        } else {
          // (правка 879) пауза останавливает и звук, играющий в текущем окне
          if (!el.paused) el.pause()
          // (правка 876) готовим позицию звука к старту воспроизведения
          if (Math.abs(el.currentTime - want) > 0.02) {
            try { el.currentTime = Math.max(0, want) } catch { /* ignore */ }
          }
        }
      }
    }
    for (const [k, host] of layerElsRef.current) {
      if (live.has(k)) continue
      for (const v of layerVideosOf(host)) if (!v.paused) v.pause()
    }
    for (const [k, el] of audioElsRef.current) if (!live.has(k) && !el.paused) el.pause()
  }, [playT, playing, result, layers, audios, muted, masterVol, layerLen, audioLen])
  useEffect(() => { snapRef.current = snap }, [snap])
  useEffect(() => { loopClipRef.current = loopClip }, [loopClip])

  // (правка 720 v9) восстановление сохранённых параметров при монтаже вкладки
  const hydrated = useRef(false)
  useEffect(() => {
    let s: MontageSaved = {}
    try {
      const raw = JSON.parse(localStorage.getItem(LS_KEY) || '{}')
      if (raw && typeof raw === 'object') s = raw
    } catch { /* битые данные — стартуем пусто */ }
    if (Array.isArray(s.shots)) {
      setShots(s.shots.filter((x) => x && typeof x.key === 'string' && typeof x.url === 'string').slice(0, MAX_SHOTS))
    }
    // (правка 874) слои и аудио: валидация полей, мягкие лимиты рядов/клипов
    if (Array.isArray(s.layers)) {
      const ls = s.layers
        .filter((x) => x && typeof x.key === 'string' && typeof x.filename === 'string' && typeof x.url === 'string')
        .slice(0, MAX_LAYER_CLIPS)
        .map((x) => ({
          key: x.key as string,
          filename: x.filename as string,
          subfolder: typeof x.subfolder === 'string' ? x.subfolder : '',
          name: typeof x.name === 'string' ? x.name : (x.filename as string),
          url: x.url as string,
          at: Number.isFinite(x.at as number) ? Math.max(0, x.at as number) : 0,
          track: Number.isFinite(x.track as number) ? Math.max(1, Math.round(x.track as number)) : 1,
          trimStart: Number.isFinite(x.trimStart as number) ? Math.max(0, x.trimStart as number) : 0,
          trimEnd: Number.isFinite(x.trimEnd as number) ? Math.max(0, x.trimEnd as number) : 0,
          speed: Number.isFinite(x.speed as number) ? Math.max(0.25, Math.min(4, x.speed as number)) : 1,
          // (правка 883) все видеодорожки масштабируются целиком по умолчанию (contain), без обрезки
          fit: (['stretch', 'cover', 'contain', 'blur'] as const).includes(x.fit as 'blur') ? (x.fit as LayerClip['fit']) : 'contain',
          duration: Number.isFinite(x.duration as number) ? Math.max(0, x.duration as number) : 0,
          hidden: x.hidden === true,
          // (правка 876) эффекты слоя: валидируем через cloneFx, мусор отбрасываем
          fx: x.fx && typeof x.fx === 'object' && hasFx(x.fx as ShotFx) ? cloneFx(x.fx as ShotFx) : undefined,
          // (правка 877) звук слоя
          vol: Number.isFinite(x.vol as number) ? clamp01(x.vol as number) : undefined,
          fadeIn: Number.isFinite(x.fadeIn as number) ? Math.max(0, Math.min(30, x.fadeIn as number)) : undefined,
          fadeOut: Number.isFinite(x.fadeOut as number) ? Math.max(0, Math.min(30, x.fadeOut as number)) : undefined,
          muted: x.muted === true,
          // (правка 1166) связь со звуком, вынесенным на A-дорожку
          audioClipKey: typeof x.audioClipKey === 'string' ? x.audioClipKey : undefined,
          hasAudio: x.hasAudio === true ? true : x.hasAudio === false ? false : undefined,
        }))
      setLayers(ls)
      const savedLT = Number.isFinite(s.layerTracks as number) ? Math.max(0, Math.min(MAX_TRACKS, Math.round(s.layerTracks as number))) : 0
      // (правка 1098) Без «минимума V2»: по умолчанию в монтажке ОДНА
      // видеодорожка (база V1), пустой ряд V2 больше не рисуется.
      // Сохранённые проекты: клипы слоёв восстанавливают свои ряды; ровно
      // одна «лишняя» дорожка БЕЗ клипов — это старый дефолт (=1), его
      // выбрасываем; две и больше — пользователь создавал сам, оставляем.
      const layerMaxT = ls.reduce((m, l) => Math.max(m, l.track), 0)
      const restoredLT = layerMaxT > 0
        ? Math.max(layerMaxT, savedLT)
        : (savedLT > 1 ? savedLT : 0)
      setLayerTracks(Math.min(MAX_TRACKS, Math.max(0, restoredLT)))
    } else if (Number.isFinite(s.layerTracks as number)) {
      const lt = Math.max(0, Math.min(MAX_TRACKS, Math.round(s.layerTracks as number)))
      setLayerTracks(lt > 1 ? lt : 0)
    }
    // (правка 1165) Ключи живых аудиоклипов — чтобы проверить ссылки клипов.
    let savedAudioKeys = new Set<string>()
    if (Array.isArray(s.audios)) {
      const as = s.audios
        .filter((x) => x && typeof x.key === 'string' && typeof x.file === 'string' && typeof x.url === 'string')
        .slice(0, MAX_AUDIO_CLIPS)
        .map((x) => ({
          key: x.key as string,
          file: x.file as string,
          name: typeof x.name === 'string' ? x.name : (x.file as string),
          url: x.url as string,
          at: Number.isFinite(x.at as number) ? Math.max(0, x.at as number) : 0,
          track: Number.isFinite(x.track as number) ? Math.max(1, Math.round(x.track as number)) : 1,
          trimStart: Number.isFinite(x.trimStart as number) ? Math.max(0, x.trimStart as number) : 0,
          trimEnd: Number.isFinite(x.trimEnd as number) ? Math.max(0, x.trimEnd as number) : 0,
          vol: Number.isFinite(x.vol as number) ? Math.max(0, Math.min(200, x.vol as number)) : 100,
          fadeIn: Number.isFinite(x.fadeIn as number) ? Math.max(0, x.fadeIn as number) : 0,
          fadeOut: Number.isFinite(x.fadeOut as number) ? Math.max(0, x.fadeOut as number) : 0,
          duration: Number.isFinite(x.duration as number) ? Math.max(0, x.duration as number) : 0,
          muted: x.muted === true,
          // (правка 1064) связь с видеоклипом, от которого отделён звук
          fromShotKey: typeof x.fromShotKey === 'string' ? x.fromShotKey : undefined,
          // (правка 1166) то же для клипа видео-слоя
          fromLayerKey: typeof x.fromLayerKey === 'string' ? x.fromLayerKey : undefined,
        }))
      setAudios(as)
      savedAudioKeys = new Set(as.map((a) => a.key))
      const savedAT = Number.isFinite(s.audioTracks as number) ? Math.max(0, Math.min(MAX_TRACKS, Math.round(s.audioTracks as number))) : 0
      // (правка 1063) минимум A1 — аудиодорожка видна сразу, пустая
      setAudioTracks(Math.max(1, savedAT, as.reduce((m, a) => Math.max(m, a.track), 0)))
    } else if (Number.isFinite(s.audioTracks as number)) {
      setAudioTracks(Math.max(1, Math.min(MAX_TRACKS, Math.round(s.audioTracks as number))))
    }
    // (правка 1165, 1166) Ссылка audioClipKey обязана вести на живой аудиоклип —
    // и у клипа базы, и у клипа слоя. В проектах, сохранённых до этих правок,
    // она могла пережить удаление аудиодорожки (removeAudioTrack/removeVideoTrack
    // ссылки не чистили): клип «считал», что его звук на дорожке, и не предлагал
    // отделить аудио заново.
    setShots((prev) => {
      if (!prev.some((x) => x.audioClipKey && !savedAudioKeys.has(x.audioClipKey))) return prev
      return prev.map((x) => (x.audioClipKey && !savedAudioKeys.has(x.audioClipKey) ? { ...x, audioClipKey: undefined } : x))
    })
    setLayers((prev) => {
      if (!prev.some((x) => x.audioClipKey && !savedAudioKeys.has(x.audioClipKey))) return prev
      return prev.map((x) => (x.audioClipKey && !savedAudioKeys.has(x.audioClipKey) ? { ...x, audioClipKey: undefined } : x))
    })
    if (typeof s.selectedKey === 'string') setSelectedKey(s.selectedKey)
    if (typeof s.folderFilter === 'string') setFolderFilter(s.folderFilter)
    if (Number.isFinite(s.pps)) setPps(Math.max(8, Math.min(240, s.pps as number)))
    if (typeof s.loop === 'boolean') setLoop(s.loop)
    if (Number.isFinite(s.trackH)) setTrackH(Math.max(40, Math.min(480, s.trackH as number)))
    // (правка 1063) высота панели таймлайна
    if (Number.isFinite(s.tlH)) setTlH(Math.max(96, Math.min(900, s.tlH as number)))
    if (Number.isFinite(s.vScale)) setVScale(Math.max(0.2, Math.min(1, s.vScale as number)))
    if (Number.isFinite(s.masterVol)) setMasterVol(clamp01(s.masterVol as number))
    if (typeof s.muted === 'boolean') setMuted(s.muted)
    if (typeof s.snap === 'boolean') { setSnap(s.snap); snapRef.current = s.snap }
    if (typeof s.loopClip === 'boolean') { setLoopClip(s.loopClip); loopClipRef.current = s.loopClip }
    // (правка 849) секвенция: значения клампим так же, как принимает бэкенд
    if (s.seq && typeof s.seq === 'object') {
      const q = s.seq
      const num = (v: unknown, hi: number) => (Number.isFinite(v as number) ? Math.max(0, Math.min(hi, v as number)) : 0)
      setSeqSet({
        w: num(q.w, 7680),
        h: num(q.h, 4320),
        fps: num(q.fps, 120),
        fit: (['stretch', 'cover', 'contain', 'blur'] as const).includes(q.fit as 'blur') ? q.fit as SeqSettings['fit'] : 'stretch',
        quality: (['high', 'standard', 'fast'] as const).includes(q.quality as 'fast') ? q.quality as SeqSettings['quality'] : 'standard',
        // (правка 882) кодировщик: загодя недопустимое значение = «Авто»
        codec: (['auto', 'cpu', 'gpu'] as const).includes(q.codec as 'cpu') ? q.codec as SeqSettings['codec'] : 'auto',
      })
    }
    hydrated.current = true
  }, [])

  // (правка 720 v9, 858) пишем параметры с коротким дебаунсом (и синхронно при
  // уходе со вкладки), чтобы во время трима/зума/скраба не блокировать главный поток
  useEffect(() => {
    if (!hydrated.current) return
    const payload: MontageSaved = {
      shots, layers, audios, layerTracks, audioTracks, selectedKey, folderFilter, pps, loop, trackH, tlH, vScale, masterVol, muted, snap, loopClip, seq: seqSet,
    }
    const save = () => {
      try {
        localStorage.setItem(LS_KEY, JSON.stringify(payload))
      } catch { /* приватный режим / квота */ }
    }
    const timer = setTimeout(save, 180)
    return () => {
      clearTimeout(timer)
      save()
    }
  }, [shots, layers, audios, layerTracks, audioTracks, selectedKey, folderFilter, pps, loop, trackH, tlH, vScale, masterVol, muted, snap, loopClip, seqSet])

  // (правка 1430) применение серверного документа монтажа: снимок мог изменить
  // MCP-агент или другое окно студии. Все поля вкладки берутся из нормализованной
  // модели, поэтому после применения следующий автосинк не шлёт эхо обратно.
  const applyRemoteDoc = useCallback((d: MontageDoc) => {
    setShots(d.shots)
    setLayers(d.layers)
    setAudios(d.audios)
    setLayerTracks(d.layerTracks)
    setAudioTracks(d.audioTracks)
    setSeqSet(d.seq)
    setSelectedKey(d.selectedKey)
    setSelectedLayerKey(null)
    setSelectedAudioKey(null)
    setFolderFilter(d.folderFilter)
    setPps(d.pps)
    setLoop(d.loop)
    setTrackH(d.trackH)
    setTlH(d.tlH)
    setVScale(d.vScale)
    setMasterVol(d.masterVol)
    setMuted(d.muted)
    setSnap(d.snap)
    snapRef.current = d.snap
    setLoopClip(d.loopClip)
    loopClipRef.current = d.loopClip
  }, [])

  // (правка 1430) синхронизация с data/state/montage.json (опрос ревизий, дебаунс-PUT)
  const syncPayload = useMemo(
    () => ({
      shots, layers, audios, layerTracks, audioTracks, selectedKey, folderFilter, pps, loop, trackH, tlH, vScale, masterVol, muted, snap, loopClip, seq: seqSet,
    }),
    [shots, layers, audios, layerTracks, audioTracks, selectedKey, folderFilter, pps, loop, trackH, tlH, vScale, masterVol, muted, snap, loopClip, seqSet],
  )
  useMontageServerSync(syncPayload, applyRemoteDoc)

  // (правка 858) если в сохранённом таймлайне остались шоты с duration === 0
  // (вкладку закрыли до завершения измерения), домеряем их при монтировании
  const durProbedRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    if (!hydrated.current) return
    for (const s of shots) {
      if (s.duration > 0 || durProbedRef.current.has(s.key)) continue
      durProbedRef.current.add(s.key)
      getVideoDuration(s.url).then((d) => {
        if (d > 0 && mountedRef.current) {
          setShots((cur) => cur.map((x) => (x.key === s.key && !x.duration ? { ...x, duration: d } : x)))
        }
      })
    }
    // (правка 874) так же домеряем длительность видео-слоёв
    for (const l of layers) {
      if (l.duration > 0 || durProbedRef.current.has(l.key)) continue
      durProbedRef.current.add(l.key)
      getVideoDuration(l.url).then((d) => {
        if (d > 0 && mountedRef.current) {
          setLayers((cur) => cur.map((x) => (x.key === l.key && !x.duration ? { ...x, duration: d } : x)))
        }
      })
    }
  }, [shots, layers])

  // (правка 1423) Старые проекты: звук, отделённый до фикса, короче видео на
  // 20–30 мс (m4a без паддинга) — на стыках клипов слышен провал. Тихо
  // пере-извлекаем такой звук уже с подтяжкой до длительности видео;
  // позиция, подрезки, громкость и фейды аудиоклипа сохраняются.
  const audioRepairRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    if (!hydrated.current) return
    for (const a of audios) {
      if (audioRepairRef.current.has(a.key)) continue
      const ownerShot = a.fromShotKey ? shots.find((s) => s.key === a.fromShotKey) : undefined
      const ownerLayer = a.fromLayerKey ? layers.find((l) => l.key === a.fromLayerKey) : undefined
      const owner = ownerShot ?? ownerLayer
      if (!owner) continue
      const ownerDur = owner.duration || 0
      if (!(ownerDur > 0) || !(a.duration > 0) || a.duration >= ownerDur - 0.0005) continue
      // Только небольшой недобор и только дорожка, извлечённая из этого видео
      // (у импортированной музыки name другой — её не трогаем).
      if (a.duration / ownerDur < 0.9 || a.name !== owner.name) continue
      if (ownerShot ? ownerShot.audioClipKey !== a.key : ownerLayer!.audioClipKey !== a.key) continue
      audioRepairRef.current.add(a.key)
      const filename = ownerShot ? ownerShot.filename : ownerLayer!.filename
      const subfolder = ownerShot ? ownerShot.subfolder : ownerLayer!.subfolder
      void (async () => {
        try {
          const res = await fetch('/api/montage/audio', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fromVideo: { name: filename, subfolder: subfolder || undefined } }),
          })
          const data = await res.json().catch(() => ({}))
          const newDur = Number(data?.duration)
          if (!res.ok || typeof data?.file !== 'string' || !(newDur > a.duration + 0.0005)) return
          if (!mountedRef.current) return
          setAudios((prev) => prev.map((x) => x.key === a.key ? {
            ...x,
            file: data.file,
            url: typeof data.url === 'string' ? data.url : `/api/montage/audio?f=${encodeURIComponent(data.file)}`,
            name: typeof data.name === 'string' && data.name ? data.name : x.name,
            duration: newDur,
          } : x))
        } catch { /* сеть/ffmpeg недоступны — попробуем при следующем открытии вкладки */ }
      })()
    }
  }, [audios, shots, layers])

  // (правка 843) в сохранённом таймлайне могут остаться ссылки на УДАЛЁННЫЕ файлы
  // галереи (url больше не отдаётся, превью и рендер битые). Когда галерея
  // отрендерилась непустым списком — снимаем с таймлайна то, чего в ней нет.
  useEffect(() => {
    if (loading || files.length === 0 || !hydrated.current) return
    const aliveKey = (s: { subfolder?: string; filename: string }) => `${s.subfolder || ''}|${s.filename}`
    const alive = new Set(files.map((f) => aliveKey(f)))
    const gone = shotsRef.current.filter((s) => !alive.has(aliveKey(s))).length
    // (правка 874) мёртвые видео-слои снимаем так же (аудио живёт в .montage-audio — не трогаем)
    const goneL = layersRef.current.filter((l) => !alive.has(aliveKey(l))).length
    if (!gone && !goneL) return
    setShots((prev) => {
      const next = prev.filter((s) => alive.has(aliveKey(s)))
      return next.length === prev.length ? prev : next
    })
    setLayers((prev) => {
      const next = prev.filter((l) => alive.has(aliveKey(l)))
      return next.length === prev.length ? prev : next
    })
    const cur = selectedKey ? shotsRef.current.find((x) => x.key === selectedKey) : null
    if (cur && !alive.has(aliveKey(cur))) setSelectedKey(null)
    const curL = selectedLayerKey ? layersRef.current.find((x) => x.key === selectedLayerKey) : null
    if (curL && !alive.has(aliveKey(curL))) setSelectedLayerKey(null)
    showToast(`С таймлайна убрано удалённых файлов: ${gone + goneL}`, 'error')
  }, [files, loading, selectedKey, selectedLayerKey])

  // (правка 898) следим за размером панели превью: от него зависит масштаб
  // смещения дисперсии (доли кадра), чтобы превью совпадало с рендером.
  useEffect(() => {
    const el = previewBoxRef.current
    if (!el) return
    const update = (w: number, h: number) => {
      setPanelBox((p) => (p.w === Math.round(w) && p.h === Math.round(h) ? p : { w: Math.round(w), h: Math.round(h) }))
    }
    const r0 = el.getBoundingClientRect()
    update(r0.width, r0.height)
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect
      if (r) update(r.width, r.height)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  /** (правка 898) полудиагональ кадра превью в CSS px и его аспект — калибровка
   *  силы дисперсии: смещение задаётся в долях кадра, как в ffmpeg-рендерe */
  const fxDiagPx = useMemo(
    () => (panelBox.w > 0 && panelBox.h > 0 ? (Math.hypot(panelBox.w, panelBox.h) * vScale) / 2 : 0),
    [panelBox, vScale],
  )
  const fxAspect = useMemo(
    () => (panelBox.w > 0 && panelBox.h > 0 ? panelBox.w / panelBox.h : 16 / 9),
    [panelBox],
  )

  // зум таймлайна колесом мыши (вверх = крупнее), точка под курсором остаётся на месте
  // (правка 1063) Ctrl+колесо — высота ВСЕХ дорожек сразу (дорожки фиксированы
  // и больше не тянутся вместе с границей таймлайна).
  useEffect(() => {
    const el = scrollerRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      if (e.ctrlKey || e.metaKey) {
        const step = e.deltaY < 0 ? 8 : -8
        setTrackH((h) => Math.max(40, Math.min(480, h + step)))
        return
      }
      // (правка 1063) Shift+колесо — вертикальная прокрутка дорожек: обычное
      // колесо занято зумом, а при увеличенных дорожках в панель влезают не все
      if (e.shiftKey) {
        el.scrollTop += e.deltaY
        return
      }
      const old = ppsRef.current
      const next = Math.min(240, Math.max(8, e.deltaY < 0 ? Math.round(old * 1.25) : Math.round(old / 1.25)))
      if (next === old) return
      const track = el.firstElementChild as HTMLElement | null
      if (track) zoomAnchorRef.current = { t: (e.clientX - track.getBoundingClientRect().left) / old, x: e.clientX }
      // (правка 1406) зеркало обновляем сразу: несколько wheel-событий за один
      // кадр (быстрое колесо) раньше считали все от СТАРОГО ppsRef и зум
      // терял ход — гасилась ступень на каждый лишний тик колеса.
      ppsRef.current = next
      setPps(next)
    }
    // нативный listener: React на wheel вешает passive, в нём preventDefault не работает
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  // (правка 896) панорамирование таймлайна: зажать ПРАВУЮ кнопку мыши и
  // тянуть влево-вправо (или вверх-вниз по дорожкам). Контекстное меню на
  // таймлайне теперь своё (правка 1064), системное подавляется в contextmenu.
  // Левая кнопка не затрагивается — клипы/бегунок продолжают работать как раньше.
  useEffect(() => {
    const el = scrollerRef.current
    if (!el) return
    let drag: { x: number; y: number; left: number; top: number; id: number; captured?: boolean } | null = null
    const onDown = (e: PointerEvent) => {
      if (e.button !== 2) return
      // (правка 1064) здесь НЕ preventDefault: отменённый pointerdown в Chrome
      // подавляет и contextmenu, поэтому своё меню вообще не приходило. Вместо
      // этого на время панорамы запрещаем выделение текста.
      panMovedRef.current = false
      drag = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop, id: e.pointerId }
      el.style.userSelect = 'none'
      // (правка 1094) setPointerCapture НЕ здесь: захват указателя навешивается
      // ещё до contextmenu и в Electron/Chromium мешает событию дойти до клипа
      // (путь «contextmenu по клипу» отваливался, оставался лишь запасной
      // pointerup). Захват ставим на первом реальном сдвиге — панораме.
      el.style.cursor = 'grab'
    }
    const onMove = (e: PointerEvent) => {
      if (!drag) return
      // (правка 1064) сдвиг засчитываем только если панель РЕАЛЬНО прокрутилась:
      // дёрганье мыши на пару пикселей не должно отменять контекстное меню
      const l = el.scrollLeft
      const tp = el.scrollTop
      el.scrollLeft = drag.left - (e.clientX - drag.x)
      el.scrollTop = drag.top - (e.clientY - drag.y)
      if (el.scrollLeft !== l || el.scrollTop !== tp) {
        panMovedRef.current = true
        if (!drag.captured) {
          drag.captured = true
          try { el.setPointerCapture(drag.id) } catch { /* noop */ }
        }
        // (правка 1075) contextmenu приходит в момент нажатия ПКМ, то есть ДО
        // того как мы узнали, что это панорама. Меню, которое уже выскочило,
        // убираем: иначе после прокрутки оно висит невидимым оверлеем и съедает
        // следующий клик по таймлайну.
        setCtxMenu(null)
      }
    }
    const end = (e?: PointerEvent) => {
      if (!drag) return
      const wasCaptured = drag.captured
      drag = null
      el.style.cursor = ''
      el.style.userSelect = ''
      if (wasCaptured && e) { try { el.releasePointerCapture(e.pointerId) } catch { /* noop */ } }
    }
    const onUp = (e: PointerEvent) => {
      if (e.button !== 2) return
      const wasDrag = panMovedRef.current
      end(e)
      // (правка 1064) ПКМ без движения — меню клипа под курсором
      if (!wasDrag) openClipMenuAtRef.current?.(e.clientX, e.clientY)
    }
    const onCancel = (e: PointerEvent) => end(e)
    // (правка 1064) right-click: подавляем системное меню и открываем своё. В
    // Chrome контекстное событие приходит МЕЖДУ pointerdown и pointerup, поэтому
    // оно и есть основной путь; pointerup оставлен запасным (разные браузеры/
    // тачпад), дубликат отсекает защита в openClipMenuAt.
    const onContextMenu = (e: MouseEvent) => {
      e.preventDefault()
      if (panMovedRef.current) { panMovedRef.current = false; return }
      openClipMenuAtRef.current?.(e.clientX, e.clientY, e.target as Element | null)
    }
    el.addEventListener('pointerdown', onDown)
    el.addEventListener('pointermove', onMove)
    el.addEventListener('pointerup', onUp)
    el.addEventListener('pointercancel', onCancel)
    el.addEventListener('contextmenu', onContextMenu)
    return () => {
      el.removeEventListener('pointerdown', onDown)
      el.removeEventListener('pointermove', onMove)
      el.removeEventListener('pointerup', onUp)
      el.removeEventListener('pointercancel', onCancel)
      el.removeEventListener('contextmenu', onContextMenu)
      el.style.cursor = ''
    }
  }, [])

  // после зума докручиваем скролл, чтобы момент времени под курсором не уехал
  useEffect(() => {
    const a = zoomAnchorRef.current
    const el = scrollerRef.current
    zoomAnchorRef.current = null
    if (!a || !el) return
    const track = el.firstElementChild as HTMLElement | null
    if (!track) return
    el.scrollLeft = Math.max(0, el.scrollLeft + (track.getBoundingClientRect().left - a.x + a.t * pps))
  }, [pps])

  // превью: результат важнее выбора; выбор не перебивает проигрывание сборки
  // (правка 858) при паузе и скрабе не перезаписываем previewSrc поверх
  // буфера, который уже показывает клип под плейхедом (previewVolKeyRef)
  useEffect(() => {
    if (result) {
      inGapRef.current = false
      setInGap(false)
      wantSeekRef.current[bufRef.current] = null
      pendingSeekRef.current[bufRef.current] = null
      previewVolKeyRef.current = null
      bufShotKeyRef.current[bufRef.current] = null
      setPreviewSrc(result.url)
    } else if (selected && !playing && idxRef.current < 0 && !previewVolKeyRef.current) {
      previewVolKeyRef.current = selected.key
      bufShotKeyRef.current[bufRef.current] = selected.key
      const r = effRange(selected)
      wantSeekRef.current[bufRef.current] = r.start
      setPreviewSrc(selected.url)
    } else if (!shots.length && !playing) {
      previewVolKeyRef.current = null
      bufShotKeyRef.current = [null, null]
      setPreviewSrc(null)
    }
  }, [result, selected, playing, shots.length])

  /** индекс строки seq, которой принадлежит время t на шкале сборки */
  const findRow = (t: number): number => {
    const sq = seqRef.current
    for (let i = 0; i < sq.length; i++) if (t < sq[i].offset + sq[i].len - 0.001) return i
    return sq.length - 1
  }

  /**
   * (правка 860) определяет, попадает ли время t на шкале сборки внутрь клипа
   * или в пустой промежуток (gap) перед клипом idx.
   */
  const findAtTime = (t: number): { inGap: boolean; idx: number } => {
    const sq = seqRef.current
    for (let i = 0; i < sq.length; i++) {
      if (t < sq[i].offset - 0.004) return { inGap: true, idx: i }
      if (t < sq[i].offset + sq[i].len - 0.001) return { inGap: false, idx: i }
    }
    return { inGap: false, idx: Math.max(0, sq.length - 1) }
  }

  /** <video> буфера превью по индексу */
  const bufEl = (b: number): HTMLVideoElement | null => (b === 0 ? previewARef.current : previewBRef.current)

  /**
   * (правка 858) Мгновенно (0 мс, без React-рендера) обновляет положение линии
   * плейхеда, текст таймкода и зеркало seqTRef.
   */
  const syncPlayheadDOM = useCallback((t: number, total?: number) => {
    seqTRef.current = t
    const ph = playheadRef.current
    if (ph) ph.style.left = `${t * ppsRef.current}px`
    // (правка 1406) пишем в стабильные внутренние span таймкода (см. tcCurRef):
    // React владеет только самими span, текст — только отсюда.
    const tc = timecodeRef.current
    if (tc) {
      const tot = total ?? tlEndRef.current
      const cur = tcCurRef.current
      const totEl = tcTotRef.current
      if (cur) cur.textContent = fmtT(t)
      if (totEl) totEl.textContent = fmtT(tot)
    }
  }, [])

  /**
   * (правка 858) Быстрый seek буфера b без очереди отменённых декодов:
   * если декодер сейчас ищет кадр (v.seeking === true), не сбиваем его новым
   * currentTime (иначе при ведении мыши картинка замирает до остановки руки),
   * а сохраняем самую свежую цель в pendingSeekRef[b] — onSeeked тут же
   * прыгнет туда.
   */
  const seekBufferTo = useCallback((b: number, target: number, immediate = false) => {
    const v = bufEl(b)
    if (!v) return
    if (v.readyState < 1) {
      wantSeekRef.current[b] = target
      pendingSeekRef.current[b] = null
      return
    }
    wantSeekRef.current[b] = null
    if (!immediate && v.seeking) {
      pendingSeekRef.current[b] = target
      return
    }
    pendingSeekRef.current[b] = null
    if (Math.abs(v.currentTime - target) > 0.004) {
      try { v.currentTime = target } catch { wantSeekRef.current[b] = target }
    }
  }, [])

  /** (правка 720 v11) коэффициент фейда звука клипа на localT (сек исходника,
   *  а длительности fadeIn/fadeOut заданы в секундах таймлайна с учётом скорости) */
  const fadeGain = useCallback((row: SeqRow, localT: number): number => {
    const time = (localT - row.r.start) / shotSpeed(row.shot)
    return clipFadeGain(time, row.len, row.shot.fadeIn, row.shot.fadeOut)
  }, [])

  /** итоговая громкость клипа i: мастер × громкость клипа × фейды (если задан localT).
   *  (правка 1064) если звук клипа отделён на аудиодорожку (muted), сам видеоэлемент
   *  молчит: иначе в превью звучали бы и видео, и его аудиоклип — двойной звук. */
  const effVol = useCallback((i: number, localT?: number): number => {
    const row = i >= 0 ? seqRef.current[i] : undefined
    const c = row ? (row.shot.muted ? 0 : (row.shot.vol ?? 1)) : 1
    const f = row && localT != null ? fadeGain(row, localT) : 1
    return clamp01(masterVolRef.current * c * f)
  }, [fadeGain])

  /** сбрасывает состояние резервного буфера превью */
  const resetStage = useCallback(() => {
    stageSeekRef.current = null
  }, [])

  /**
   * Греет резервный буфер под клип i: ставит src и позицию, ждёт декода кадра.
   * Элемент скрыт (opacity 0, но в макете) — стартовый кадр отрисован заранее,
   * и на стыке он просто становится видимым: без чёрного кадра и перезагрузки.
   */
  const stageClip = useCallback((b: number, i: number, localT: number) => {
    const el = bufEl(b)
    const row = seqRef.current[i]
    if (!el || !row) return
    const t = Math.max(row.r.start, Math.min(row.r.end - 0.01, localT))
    stageSeekRef.current = { idx: i, t }
    bufShotKeyRef.current[b] = row.shot.key
    // (правка 851) скорость шота в превью: браузерный playbackRate (звук тоже темпится)
    el.playbackRate = shotSpeed(row.shot)
    el.pause()
    el.muted = true // на время прогрева звук только у видимого буфера
    if (el.getAttribute('src') !== row.shot.url) {
      pendingSeekRef.current[b] = null
      wantSeekRef.current[b] = t
      el.src = row.shot.url
      el.load()
    } else {
      seekBufferTo(b, t, true)
    }
  }, [seekBufferTo])

  /** меняет активный буфер на прогретый резервный (стык без скачка) */
  const swapTo = useCallback((b: number) => {
    const el = bufEl(b)
    const st = stageSeekRef.current
    if (!el || !st) return
    const old = bufEl(b === 0 ? 1 : 0)
    if (old) {
      old.pause()
      old.muted = true
    }
    gapPlayRef.current = null
    if (inGapRef.current) {
      inGapRef.current = false
      setInGap(false)
    }
    stageSeekRef.current = null
    idxRef.current = st.idx
    const srow = seqRef.current[st.idx]
    if (srow) {
      previewVolKeyRef.current = srow.shot.key
      bufShotKeyRef.current[b] = srow.shot.key
      setPreviewSrc(srow.shot.url)
      el.playbackRate = shotSpeed(srow.shot)
    }
    bufRef.current = b
    setBuf(b)
    if (Math.abs(el.currentTime - st.t) > 0.08) {
      try { el.currentTime = st.t } catch { /* ignore */ }
    }
    el.muted = mutedRef.current
    el.volume = effVol(st.idx, st.t)
    void el.play().catch(() => { /* автоплей заблокирован */ })
    // (правка 858) сразу начинаем греть освободившийся буфер под следующий клип
    const nextIdx = st.idx + 1
    if (nextIdx < seqRef.current.length) {
      stageClip(b === 0 ? 1 : 0, nextIdx, seqRef.current[nextIdx].r.start)
    }
  }, [effVol, stageClip])

  /** ставит в активный буфер клип i сборки на время localT (шкала исходника) */
  const showClip = useCallback((i: number, localT: number, autoplay: boolean) => {
    const row = seqRef.current[i]
    if (!row) return
    gapPlayRef.current = null
    if (inGapRef.current) {
      inGapRef.current = false
      setInGap(false)
    }
    resetStage()
    idxRef.current = i
    previewVolKeyRef.current = row.shot.key
    const t = Math.max(row.r.start, Math.min(row.r.end - 0.01, localT))
    // (правка 858) если резервный буфер уже держит этот URL — переключаемся на
    // него мгновенно без перезагрузки src и без чёрной вспышки
    let b = bufRef.current
    const curV = bufEl(b)
    const altB = b === 0 ? 1 : 0
    const altV = bufEl(altB)
    if (curV && curV.getAttribute('src') !== row.shot.url && altV && altV.getAttribute('src') === row.shot.url) {
      curV.pause()
      curV.muted = true
      b = altB
      bufRef.current = b
      setBuf(b)
    }
    const v = bufEl(b)
    if (!v) return
    bufShotKeyRef.current[b] = row.shot.key
    setPreviewSrc(row.shot.url)
    v.muted = mutedRef.current
    v.volume = effVol(i, t)
    // (правка 851) скорость шота в превью
    v.playbackRate = shotSpeed(row.shot)
    if (v.getAttribute('src') === row.shot.url && v.readyState >= 1) {
      seekBufferTo(b, t, true)
      if (autoplay) void v.play().catch(() => { /* автоплей заблокирован */ })
    } else {
      // новый файл: старт даём на loadedmetadata (см. JSX превью) — иначе
      // первые кадры и звук идут с нуля файла, а не с позиции подрезки
      pendingSeekRef.current[b] = null
      wantSeekRef.current[b] = t
      if (v.getAttribute('src') !== row.shot.url) {
        v.src = row.shot.url
        v.load()
      }
    }
    // (правка 858) параллельно прогреваем следующий клип во втором буфере
    const nextIdx = i + 1
    if (nextIdx < seqRef.current.length) {
      stageClip(b === 0 ? 1 : 0, nextIdx, seqRef.current[nextIdx].r.start)
    }
  }, [resetStage, effVol, seekBufferTo, stageClip])

  /** (правка 860) запускает проигрывание пустого промежутка (паузы) до начала клипа nextIdx */
  const startGapPlay = useCallback((fromT: number, toT: number, nextIdx: number) => {
    // (правка 994) В пустом промежутке не должно быть слышно ни текущий, ни
    // прогреваемый следующий клип: пауза + принудительный mute, иначе браузер
    // успевал отдать звук из уже загруженного соседнего <video>.
    for (const v of [previewARef.current, previewBRef.current]) {
      if (v) {
        v.pause()
        v.muted = true
      }
    }
    idxRef.current = -1
    inGapRef.current = true
    setInGap(true)
    gapPlayRef.current = { startWall: performance.now(), startT: fromT, endT: toT, nextIdx }
    const sq = seqRef.current
    if (nextIdx >= 0 && nextIdx < sq.length) {
      setPreviewSrc(sq[nextIdx].shot.url)
      stageClip(bufRef.current === 0 ? 1 : 0, nextIdx, sq[nextIdx].r.start)
    }
  }, [stageClip])

  const stopSeq = useCallback((resetHead: boolean) => {
    playingRef.current = false
    setPlaying(false)
    cancelAnimationFrame(rafRef.current)
    gapPlayRef.current = null
    resetStage()
    // (правка 720 v11) пауза: выделение едет за плейхедом — тогда превью
    // совпадает с уже показанным буфером, src не перезагружается и кадр остаётся
    const i = idxRef.current
    if (!resetHead && i >= 0) {
      const row = seqRef.current[i]
      if (row) {
        previewVolKeyRef.current = row.shot.key
        setSelectedKey(row.shot.key)
      }
    }
    idxRef.current = -1
    for (const v of [previewARef.current, previewBRef.current]) if (v) v.pause()
    if (resetHead) {
      inGapRef.current = false
      setInGap(false)
      syncPlayheadDOM(0)
      setPlayT(0)
    } else {
      setPlayT(seqTRef.current)
    }
  }, [resetStage, syncPlayheadDOM])

  const playSeq = useCallback(() => {
    const sq = seqRef.current
    // (правка 879) дорожки равноценны: играем всю композицию, даже если V1 пуста
    const endT = tlEndRef.current
    if (endT <= 0) return
    setResult(null)
    const start = seqTRef.current >= endT - 0.05 ? 0 : seqTRef.current
    syncPlayheadDOM(start, endT)
    setPlayT(start)
    setPlaying(true)
    playingRef.current = true
    // пустая V1 или позиция за её концом — идём по часам, слои/звук играют сами
    if (!sq.length || start >= totalSec - 0.001) {
      startGapPlay(start, endT, -1)
      return
    }
    const loc = findAtTime(start)
    if (loc.inGap) {
      startGapPlay(start, sq[loc.idx].offset, loc.idx)
      return
    }
    const row = sq[loc.idx]
    // (правка 858) переводим время сборки start в локальное время исходника клипа
    const local = row.r.start + Math.max(0, start - row.offset) * shotSpeed(row.shot)
    showClip(loc.idx, local, true)
  }, [showClip, totalSec, syncPlayheadDOM, startGapPlay])

  const pauseSeq = useCallback(() => {
    stopSeq(false)
  }, [stopSeq])

  const togglePlay = useCallback(() => {
    if (playingRef.current) pauseSeq()
    else playSeq()
  }, [pauseSeq, playSeq])

  /**
   * переносит курсор сборки на время t (шкала сборки).
   * (правка 858) fastScrub=true при ведении мыши: DOM плейхеда и таймкода
   * обновляются синхронно в 0 мс, кадр ищется с коалесингом по onSeeked, а
   * React-состояние playT троттлится до 1 раза за rAF.
   * (правка 860) если время попадает в пустой промежуток между клипами (gap) —
   * в превью показывается чёрный кадр.
   */
  const seekTo = useCallback((t: number, fastScrub = false, allowSnap = true) => {
    const sq = seqRef.current
    // (правка 879) шкала принадлежит всей композиции, а не только V1
    const endT = tlEndRef.current
    if (endT <= 0) return
    const baseEnd = sq.length ? sq[sq.length - 1].offset + sq[sq.length - 1].len : 0
    let ct = Math.max(0, Math.min(endT, t))
    // (правка 720 v11) магнит: рядом с границей клипа плейхед прилипает к ней
    if (allowSnap && snapRef.current) {
      const tol = Math.min(0.15, 7 / Math.max(8, ppsRef.current))
      for (const r of sq) {
        if (Math.abs(ct - r.offset) <= tol) { ct = r.offset; break }
        if (Math.abs(ct - (r.offset + r.len)) <= tol) { ct = Math.min(endT, r.offset + r.len); break }
      }
    }
    // (правка 858) мгновенно двигаем плейхед и таймкод в DOM без ожидания React
    syncPlayheadDOM(ct, endT)
    if (fastScrub) {
      if (!scrubRafRef.current) {
        scrubRafRef.current = requestAnimationFrame(() => {
          scrubRafRef.current = 0
          if (mountedRef.current) setPlayT(seqTRef.current)
        })
      }
    } else {
      setPlayT(ct)
    }
    // (правка 879) пустая V1 или время за её концом: кадр пустой, слои/звук идут
    const pastBase = !sq.length || ct >= baseEnd - 0.001
    const loc = pastBase ? { inGap: true, idx: 0 } : findAtTime(ct)
    if (pastBase || loc.inGap) {
      const gapEnd = pastBase ? endT : sq[loc.idx].offset
      if (playingRef.current) {
        startGapPlay(ct, gapEnd, pastBase ? -1 : loc.idx)
      } else {
        gapPlayRef.current = null
        idxRef.current = -1
        for (const v of [previewARef.current, previewBRef.current]) {
          if (v) {
            v.pause()
            v.muted = true
          }
        }
        if (!inGapRef.current) {
          inGapRef.current = true
          setInGap(true)
        }
        if (!pastBase) {
          const nrow = sq[loc.idx]
          if (nrow) {
            setPreviewSrc(nrow.shot.url)
            stageClip(bufRef.current === 0 ? 1 : 0, loc.idx, nrow.r.start)
          }
        }
      }
      return
    }
    gapPlayRef.current = null
    if (inGapRef.current) {
      inGapRef.current = false
      setInGap(false)
    }
    const i = loc.idx
    const row = sq[i]
    // (правка 851) шкала сборки пересчитывается через скорость: local = start + dt·speed
    const local = Math.max(row.r.start, Math.min(row.r.end - 0.005, row.r.start + (ct - row.offset) * shotSpeed(row.shot)))
    if (playingRef.current) {
      showClip(i, local, true)
    } else {
      resetStage()
      idxRef.current = -1
      previewVolKeyRef.current = row.shot.key
      // (правка 858) если другой буфер уже держит этот клип — переключаемся на
      // него без перезагрузки src (переход через склейку при скрабе мгновенный)
      let b = bufRef.current
      const curV = bufEl(b)
      const altB = b === 0 ? 1 : 0
      const altV = bufEl(altB)
      if (curV && curV.getAttribute('src') !== row.shot.url && altV && altV.getAttribute('src') === row.shot.url) {
        b = altB
        bufRef.current = b
        setBuf(b)
      }
      bufShotKeyRef.current[b] = row.shot.key
      setPreviewSrc(row.shot.url)
      const v = bufEl(b)
      if (v) {
        v.volume = effVol(i, local)
        v.playbackRate = shotSpeed(row.shot)
        if (v.getAttribute('src') === row.shot.url) {
          seekBufferTo(b, local, !fastScrub)
        } else {
          pendingSeekRef.current[b] = null
          wantSeekRef.current[b] = local
          v.src = row.shot.url
          v.load()
        }
      }
      // предпрогреваем соседний клип во втором буфере для бесшовного скраба через стык
      const neighborIdx = ct - row.offset > row.len * 0.5 ? i + 1 : i - 1
      if (neighborIdx >= 0 && neighborIdx < sq.length) {
        const nb = b === 0 ? 1 : 0
        const nv = bufEl(nb)
        const nrow = sq[neighborIdx]
        if (nv && nrow) {
          const targetT = neighborIdx > i ? nrow.r.start : Math.max(nrow.r.start, nrow.r.end - 0.05)
          if (
            nv.getAttribute('src') !== nrow.shot.url ||
            !stageSeekRef.current ||
            stageSeekRef.current.idx !== neighborIdx ||
            Math.abs(stageSeekRef.current.t - targetT) > 0.05
          ) {
            stageClip(nb, neighborIdx, targetT)
          }
        }
      }
    }
  }, [showClip, resetStage, effVol, syncPlayheadDOM, seekBufferTo, stageClip, startGapPlay])

  // (правка 1411) Магнит применяется к мыши. Шаг в один кадр часто меньше его допуска.
  const scrubBy = useCallback((dt: number) => {
    setResult(null)
    seekTo(seqTRef.current + dt, false, false)
  }, [seekTo])

  /**
   * (правка 720 v11) снимок таймлайна перед изменением — для Ctrl+Z.
   * Храним сами шоты: подрезки, громкости, фейды, порядок.
   */
  const pushHistory = useCallback(() => {
    undoRef.current.push({
      shots: shotsRef.current.map((s) => ({ ...s })),
      layers: layersRef.current.map((l) => ({ ...l })),
      audios: audiosRef.current.map((a) => ({ ...a })),
      layerTracks: layerTracksRef.current,
      audioTracks: audioTracksRef.current,
    })
    if (undoRef.current.length > 50) undoRef.current.shift()
    redoRef.current = []
    setHistTick((v) => v + 1)
  }, [])

  /* ------------------------------------------------------------------
   * (правка 1064, 1165) Звук видео — отдельная сущность на A-дорожке.
   * Импортированное видео со звуком сразу раскладывается на видеоклип V1 и
   * аудиоклип A1 (синхронно, с теми же подрезками), а звук видеоклипа глушится.
   * «Присоединить аудио» — про привязку на таймлайне (звук едет вместе с клипом),
   * а НЕ про возврат звука внутрь видеоклипа: настроек аудио у видеоклипа нет.
   * Связь хранится в shot.audioClipKey / audio.fromShotKey.
   * ------------------------------------------------------------------ */

  /** первая аудиодорожка, где интервал [start, start+dur) свободен */
  const pickFreeAudioTrack = useCallback((start: number, dur: number): number => {
    const maxT = Math.min(MAX_TRACKS, Math.max(audioTracks, audiosRef.current.reduce((m, a) => Math.max(m, a.track), 0)))
    const busy = (t: number) =>
      audiosRef.current.some((a) => a.track === t && start < a.at + audioLen(a) - 0.01 && start + (dur || 1e9) > a.at + 0.01)
    for (let t = 1; t <= maxT; t++) if (!busy(t)) return t
    return Math.min(MAX_TRACKS, Math.max(1, maxT + 1))
  }, [audioTracks, audioLen])

  /** (правка 1165, 1166) Снять ссылку audioClipKey у клипов (база V1 и слои
   *  V2+), чей звук удалён. Только ссылку: звук видеоклипа мы НЕ включаем —
   *  удалённый звук удалён. */
  const clearAudioLinks = useCallback((removedKeys: Set<string>) => {
    if (!removedKeys.size) return
    setShots((prev) =>
      prev.some((s) => s.audioClipKey && removedKeys.has(s.audioClipKey))
        ? prev.map((s) => (s.audioClipKey && removedKeys.has(s.audioClipKey) ? { ...s, audioClipKey: undefined } : s))
        : prev,
    )
    setLayers((prev) =>
      prev.some((l) => l.audioClipKey && removedKeys.has(l.audioClipKey))
        ? prev.map((l) => (l.audioClipKey && removedKeys.has(l.audioClipKey) ? { ...l, audioClipKey: undefined } : l))
        : prev,
    )
  }, [])

  /**
   * Удаление аудиоклипов с A-дорожки.
   *
   * (правка 1064) Раньше здесь же включался звук тем видеоклипам, у которых не
   * осталось связанного звука («иначе клип молчал бы вечно»). На практике это
   * выглядело багом: пользователь удаляет аудиоклип, а звук «переползает»
   * обратно в видеоклип, и в его настройках ни с того ни с сего появляются
   * громкость и фейды.
   * (правка 1165) Видео и звук — разные сущности: удалён аудиоклип — звука нет,
   * видеоклип остаётся ровно таким, каким был (со своим `muted`). Ссылку
   * `shot.audioClipKey` снимаем обязательно: иначе клип считал бы, что его звук
   * всё ещё на дорожке, и не предложил бы отделить его заново.
   */
  const dropAudioClips = useCallback((removedKeys: Set<string>) => {
    if (!removedKeys.size) return
    setAudios((cur) => cur.filter((a) => !removedKeys.has(a.key)))
    clearAudioLinks(removedKeys)
    setSelectedAudioKey((cur) => (cur && removedKeys.has(cur) ? null : cur))
    setSelExtra((p) => {
      const keep = p.audio.filter((k) => !removedKeys.has(k))
      return keep.length === p.audio.length ? p : { ...p, audio: keep }
    })
  }, [clearAudioLinks])

  /**
   * (правка 1166) Аудиоклип, приклеенный к клипу видео — базы (V1) или слоя
   * (V2+). Сначала ищем по ссылке клипа, потом по обратной связи клипа: после
   * «Разъединить аудио» ссылка снята, но звук всё ещё несёт этот клип.
   */
  const gluedAudioOf = useCallback((owner: { shot?: string; layer?: string }): AudioClip | null => {
    if (owner.shot) {
      const s = shotsRef.current.find((x) => x.key === owner.shot)
      const byKey = s?.audioClipKey ? audiosRef.current.find((a) => a.key === s.audioClipKey) : null
      return byKey ?? audiosRef.current.find((a) => a.fromShotKey === owner.shot) ?? null
    }
    const l = layersRef.current.find((x) => x.key === owner.layer)
    const byKey = l?.audioClipKey ? audiosRef.current.find((a) => a.key === l.audioClipKey) : null
    return byKey ?? audiosRef.current.find((a) => a.fromLayerKey === owner.layer) ?? null
  }, [])

  /** (правка 1166) Все звуки, приклеенные к набору клипов данного типа. */
  const gluedAudioKeys = useCallback((kind: 'shot' | 'layer', keys: Set<string>): Set<string> => {
    const out = new Set<string>()
    if (kind === 'shot') for (const s of shotsRef.current) if (keys.has(s.key) && s.audioClipKey) out.add(s.audioClipKey)
    else for (const l of layersRef.current) if (keys.has(l.key) && l.audioClipKey) out.add(l.audioClipKey)
    for (const a of audiosRef.current) {
      if (a.fromShotKey && keys.has(a.fromShotKey)) out.add(a.key)
      if (a.fromLayerKey && keys.has(a.fromLayerKey)) out.add(a.key)
    }
    return out
  }, [])

  /**
   * (правка 1166) Копия приклеенного звука для копии клипа: тот же файл
   * .montage-audio, новый ключ и новый хозяин. Позицию и подрезку допишет
   * эффект синхронизации (правка 1123) — приклеенный звук идёт за своим клипом.
   */
  const copyGluedAudio = useCallback((srcAudioKey: string, owner: { shot?: string; layer?: string }): string | null => {
    const a = audiosRef.current.find((x) => x.key === srcAudioKey)
    if (!a || audiosRef.current.length >= MAX_AUDIO_CLIPS) return null
    const copy: AudioClip = { ...a, key: newAudioKey(), fromShotKey: owner.shot, fromLayerKey: owner.layer }
    setAudios((prev) => [...prev, copy])
    setAudioTracks((cur) => Math.max(cur, copy.track))
    return copy.key
  }, [])

  /**
   * (правка 1166) Перевесить приклеенный звук на другого хозяина: клип базы ↔
   * клип слоя. Заново не извлекаем — тот же носитель и те же подрезки.
   */
  const relinkGluedAudio = useCallback((audioKey: string, owner: { shot?: string; layer?: string }) => {
    setAudios((prev) =>
      prev.map((a) => (a.key === audioKey ? { ...a, fromShotKey: owner.shot, fromLayerKey: owner.layer } : a)),
    )
  }, [])

  /**
   * Отделить звук клипа на аудиодорожку. `at` — позиция клипа на шкале (для
   * только что вставленного клипа состояние ещё не обновилось, поэтому передаём
   * её явно). `auto` — тихий режим для импорта (без выделения аудиоклипа).
   */
  const detachAudio = useCallback(async (shotKey: string, opts?: { at?: number; auto?: boolean; shot?: MontageShot }) => {
    const shot = opts?.shot ?? shotsRef.current.find((s) => s.key === shotKey)
    if (!shot) return
    if (shot.audioClipKey) {
      if (!opts?.auto) showToast('Звук этого клипа уже на отдельной дорожке')
      return
    }
    if (shot.hasAudio === false) {
      showToast('В этом видео нет звуковой дорожки', 'error')
      return
    }
    if (shotSpeed(shot) !== 1) {
      showToast('Отделить звук можно только у клипа со скоростью 1×', 'error')
      return
    }
    if (audiosRef.current.length >= MAX_AUDIO_CLIPS) {
      showToast(`Не более ${MAX_AUDIO_CLIPS} аудиоклипов`, 'error')
      return
    }
    const row = seqRef.current.find((r) => r.shot.key === shotKey)
    const at = Math.max(0, +(opts?.at ?? row?.offset ?? 0).toFixed(3))
    try {
      const res = await fetch('/api/montage/audio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fromVideo: { name: shot.filename, subfolder: shot.subfolder || undefined } }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || typeof data?.file !== 'string') {
        // (правка 1064) «нет аудиодорожки» — штатная ситуация для галерейных
        // клипов: запоминаем и молча выходим (иначе при добавлении каждого
        // беззвучного ролика был бы toast)
        if (data?.noAudio === true) {
          setShots((prev) => prev.map((s) => (s.key === shotKey ? { ...s, hasAudio: false } : s)))
          if (!opts?.auto) showToast('В этом видео нет звуковой дорожки', 'error')
          return
        }
        if (!opts?.auto) showToast(String(data?.error || 'Не удалось отделить звук'), 'error')
        return
      }
      const r = effRange(shot)
      const dur = Number.isFinite(data.duration) && data.duration > 0 ? data.duration : (shot.duration || 0)
      const trimStart = +Math.max(0, r.start).toFixed(3)
      const trimEnd = shot.duration > 0 ? +Math.max(0, shot.duration - r.end).toFixed(3) : 0
      const clip: AudioClip = {
        key: newAudioKey(),
        file: data.file,
        name: typeof data.name === 'string' && data.name ? data.name : shot.name,
        url: typeof data.url === 'string' ? data.url : `/api/montage/audio?f=${encodeURIComponent(data.file)}`,
        at,
        track: pickFreeAudioTrack(at, Math.max(0.05, dur - trimStart - trimEnd)),
        trimStart,
        trimEnd,
        // громкость/фейды клипа переезжают на аудиоклип — звук не меняется
        vol: Math.round(clamp01(shot.vol ?? 1) * 100),
        fadeIn: shot.fadeIn || 0,
        fadeOut: shot.fadeOut || 0,
        duration: dur,
        fromShotKey: shot.key,
      }
      pushHistory()
      setAudios((prev) => [...prev, clip])
      setAudioTracks((cur) => Math.max(cur, clip.track))
      setShots((prev) =>
        prev.map((s) =>
          s.key === shotKey
            ? { ...s, muted: true, audioClipKey: clip.key, hasAudio: true }
            : s,
        ),
      )
      setResult(null)
      showToast(
        opts?.auto
          ? `Звук импортированного видео — на дорожке A${clip.track}`
          : `Звук «${shot.name}» отделён на дорожку A${clip.track}`,
      )
    } catch (e) {
      showToast(`Не удалось отделить звук: ${e instanceof Error ? e.message : String(e)}`, 'error')
    }
  }, [pickFreeAudioTrack, pushHistory])

  /**
   * (правка 1166) Звук клипа видео-слоя (V2+) — тоже отдельный клип на
   * A-дорожке, изначально привязанный к слою. Правила те же, что у базовой
   * дорожки (правка 1064): только скорость 1×, подрезка наследуется слоем,
   * связь хранится в layer.audioClipKey ↔ audio.fromLayerKey, а свой звук слоя
   * глушится, чтобы он не играл дважды.
   */
  const detachLayerAudio = useCallback(async (layerKey: string, opts?: { auto?: boolean; layer?: LayerClip }) => {
    const layer = opts?.layer ?? layersRef.current.find((l) => l.key === layerKey)
    if (!layer) return
    if (layer.audioClipKey) {
      if (!opts?.auto) showToast('Звук этого клипа уже на отдельной дорожке')
      return
    }
    if (layer.hasAudio === false) {
      if (!opts?.auto) showToast('В этом видео нет звуковой дорожки', 'error')
      return
    }
    if ((layer.speed || 1) !== 1) {
      if (!opts?.auto) showToast('Отделить звук можно только у клипа со скоростью 1×', 'error')
      return
    }
    if (audiosRef.current.length >= MAX_AUDIO_CLIPS) {
      if (!opts?.auto) showToast(`Не более ${MAX_AUDIO_CLIPS} аудиоклипов`, 'error')
      return
    }
    try {
      const res = await fetch('/api/montage/audio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fromVideo: { name: layer.filename, subfolder: layer.subfolder || undefined } }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || typeof data?.file !== 'string') {
        if (data?.noAudio === true) {
          // беззвучный исходник — запоминаем и не показываем блок «Отделить аудио»
          setLayers((prev) => prev.map((l) => (l.key === layerKey ? { ...l, hasAudio: false } : l)))
          if (!opts?.auto) showToast('В этом видео нет звуковой дорожки', 'error')
          return
        }
        if (!opts?.auto) showToast(String(data?.error || 'Не удалось отделить звук'), 'error')
        return
      }
      const dur = Number.isFinite(data.duration) && data.duration > 0 ? data.duration : (layer.duration || 0)
      const ts = +Math.max(0, layer.trimStart || 0).toFixed(3)
      const te = +Math.max(0, layer.trimEnd || 0).toFixed(3)
      const at = +Math.max(0, layer.at || 0).toFixed(3)
      const clip: AudioClip = {
        key: newAudioKey(),
        file: data.file,
        name: typeof data.name === 'string' && data.name ? data.name : layer.name,
        url: typeof data.url === 'string' ? data.url : `/api/montage/audio?f=${encodeURIComponent(data.file)}`,
        at,
        track: pickFreeAudioTrack(at, Math.max(0.05, dur - ts - te)),
        trimStart: ts,
        trimEnd: te,
        // громкость/фейды слоя переезжают на аудиоклип — звук не меняется
        vol: Math.round(clamp01(layer.vol ?? 1) * 100),
        fadeIn: layer.fadeIn || 0,
        fadeOut: layer.fadeOut || 0,
        duration: dur,
        fromLayerKey: layer.key,
      }
      pushHistory()
      setAudios((prev) => [...prev, clip])
      setAudioTracks((cur) => Math.max(cur, clip.track))
      setLayers((prev) =>
        prev.map((l) => (l.key === layerKey ? { ...l, muted: true, audioClipKey: clip.key, hasAudio: true } : l)),
      )
      setResult(null)
      if (!opts?.auto) showToast(`Звук «${layer.name}» отделён на дорожку A${clip.track}`)
    } catch (e) {
      showToast(`Не удалось отделить звук: ${e instanceof Error ? e.message : String(e)}`, 'error')
    }
  }, [pickFreeAudioTrack, pushHistory])

  /**
   * (правка 1064) «Присоединить аудио» = ПРИКЛЕИТЬ аудиоклип к видеоклипу на
   * таймлайне, а не убрать его с дорожки. Аудиоклип остаётся на своём месте со
   * всеми своими настройками, но обзаводится связью с клипом: при перестроении
   * базовой дорожки он едет вместе с видео, а если тащить сам звук — за ним
   * сдвигается и видеоклип. «По временной шкале» — при приклеивании звук
   * ставится ровно на позицию клипа.
   */
  const glueAudio = useCallback((shotKey: string, audioKey: string) => {
    const shot = shotsRef.current.find((s) => s.key === shotKey)
    const audio = audiosRef.current.find((a) => a.key === audioKey)
    if (!shot || !audio || shot.audioClipKey === audioKey) return
    const row = seqRef.current.find((r) => r.shot.key === shotKey)
    const at = Math.max(0, +(row?.offset ?? audio.at).toFixed(3))
    // у звука мог быть другой хозяин, а у клипа — другой звук: снимаем старые связи
    const prevOwner = audio.fromShotKey && audio.fromShotKey !== shotKey ? audio.fromShotKey : null
    pushHistory()
    setAudios((prev) =>
      prev.map((a) => {
        if (a.key === audioKey) return { ...a, fromShotKey: shotKey, at }
        if (a.fromShotKey === shotKey) return { ...a, fromShotKey: undefined }
        return a
      }),
    )
    setShots((prev) =>
      prev.map((s) => {
        // сущности раздельные: свой звук клипа не глушим и не включаем — привязка
        // только про таймлайн. (правка 1165) У прежнего хозяина тоже НЕ включаем
        // звук: его носитель теперь принадлежит другому клипу, а сам клип нем —
        // «вернуть звук» можно только отделив аудио заново.
        if (s.key === shotKey) return { ...s, audioClipKey: audioKey }
        if (prevOwner === s.key) return { ...s, audioClipKey: undefined }
        return s
      }),
    )
    setResult(null)
    showToast(`Звук приклеен к клипу «${shot.name}»`)
  }, [pushHistory])

  /**
   * (правка 1064) «Разъединить аудио» — снять только привязку на таймлайне:
   * аудиоклип остаётся на своей дорожке и по-прежнему несёт звук этого видео
   * (свой звук видеоклипа всё так же глушится), но двигать их можно порознь.
   */
  const unglueAudio = useCallback((shotKey: string) => {
    const shot = shotsRef.current.find((s) => s.key === shotKey)
    if (!shot || !shot.audioClipKey) return
    pushHistory()
    setAudios((prev) => prev.map((a) => (a.fromShotKey === shotKey ? { ...a, fromShotKey: undefined } : a)))
    setShots((prev) => prev.map((s) => (s.key === shotKey ? { ...s, audioClipKey: undefined } : s)))
    setResult(null)
    showToast(`Звук больше не привязан к клипу «${shot.name}»`)
  }, [pushHistory])


  /**
   * (правка 1166) Те же «приклеить / разъединить» для клипа видео-слоя V2+.
   * При приклеивании собственный звук слоя глушится: иначе он зазвучит дважды —
   * из файла видео и из приклеенного аудиоклипа.
   */
  const glueLayerAudio = useCallback((layerKey: string, audioKey: string) => {
    const layer = layersRef.current.find((l) => l.key === layerKey)
    const audio = audiosRef.current.find((a) => a.key === audioKey)
    if (!layer || !audio || layer.audioClipKey === audioKey) return
    const at = +Math.max(0, layer.at || audio.at).toFixed(3)
    const prevOwner = audio.fromLayerKey && audio.fromLayerKey !== layerKey ? audio.fromLayerKey : null
    pushHistory()
    setAudios((prev) =>
      prev.map((a) => {
        if (a.key === audioKey) return { ...a, fromLayerKey: layerKey, fromShotKey: undefined, at }
        if (a.fromLayerKey === layerKey) return { ...a, fromLayerKey: undefined }
        return a
      }),
    )
    setLayers((prev) =>
      prev.map((l) => {
        if (l.key === layerKey) return { ...l, audioClipKey: audioKey, muted: true, hasAudio: true }
        // (правка 1165) прежний хозяин звук не получает: его носитель теперь
        // принадлежит другому клипу
        if (prevOwner === l.key) return { ...l, audioClipKey: undefined }
        return l
      }),
    )
    setResult(null)
    showToast(`Звук приклеен к клипу «${layer.name}»`)
  }, [pushHistory])

  /** (правка 1166) Снять привязку звука со слоя: клип остаётся на своей дорожке. */
  const unglueLayerAudio = useCallback((layerKey: string) => {
    const layer = layersRef.current.find((l) => l.key === layerKey)
    if (!layer || !layer.audioClipKey) return
    pushHistory()
    setAudios((prev) => prev.map((a) => (a.fromLayerKey === layerKey ? { ...a, fromLayerKey: undefined } : a)))
    setLayers((prev) => prev.map((l) => (l.key === layerKey ? { ...l, audioClipKey: undefined } : l)))
    setResult(null)
    showToast(`Звук больше не привязан к клипу «${layer.name}»`)
  }, [pushHistory])


  const undo = useCallback(() => {
    const prev = undoRef.current.pop()
    if (!prev) return
    redoRef.current.push({
      shots: shotsRef.current.map((s) => ({ ...s })),
      layers: layersRef.current.map((l) => ({ ...l })),
      audios: audiosRef.current.map((a) => ({ ...a })),
      layerTracks: layerTracksRef.current,
      audioTracks: audioTracksRef.current,
    })
    setHistTick((v) => v + 1)
    stopSeq(false)
    setResult(null)
    setShots(prev.shots)
    setLayers(prev.layers)
    setAudios(prev.audios)
    setLayerTracks(prev.layerTracks ?? prev.layers.reduce((m, l) => Math.max(m, l.track), 0))
    setAudioTracks(prev.audioTracks ?? prev.audios.reduce((m, a) => Math.max(m, a.track), 0))
    setSelectedKey((cur) => (cur && prev.shots.some((s) => s.key === cur) ? cur : null))
    setSelectedLayerKey((cur) => (cur && prev.layers.some((l) => l.key === cur) ? cur : null))
    setSelectedAudioKey((cur) => (cur && prev.audios.some((a) => a.key === cur) ? cur : null))
  }, [stopSeq])

  const redo = useCallback(() => {
    const next = redoRef.current.pop()
    if (!next) return
    undoRef.current.push({
      shots: shotsRef.current.map((s) => ({ ...s })),
      layers: layersRef.current.map((l) => ({ ...l })),
      audios: audiosRef.current.map((a) => ({ ...a })),
      layerTracks: layerTracksRef.current,
      audioTracks: audioTracksRef.current,
    })
    setHistTick((v) => v + 1)
    stopSeq(false)
    setResult(null)
    setShots(next.shots)
    setLayers(next.layers)
    setAudios(next.audios)
    setLayerTracks(next.layerTracks ?? next.layers.reduce((m, l) => Math.max(m, l.track), 0))
    setAudioTracks(next.audioTracks ?? next.audios.reduce((m, a) => Math.max(m, a.track), 0))
    setSelectedKey((cur) => (cur && next.shots.some((s) => s.key === cur) ? cur : null))
    setSelectedLayerKey((cur) => (cur && next.layers.some((l) => l.key === cur) ? cur : null))
    setSelectedAudioKey((cur) => (cur && next.audios.some((a) => a.key === cur) ? cur : null))
  }, [stopSeq])

  /** (правка 883, 1063) тянем границу между превью и таймлайном — делим дельту
   *  мыши 1:1: граница идёт ровно под курсором. В отличие от старого поведения,
   *  меняется высота ПАНЕЛИ таймлайна (её видимая область), а не высота
   *  дорожек: дорожки фиксированы и масштабируются только Ctrl+колесом. */
  const startTlResize = useCallback((e: React.PointerEvent) => {
    e.preventDefault()
    suppressDrag.current = true
    const startY = e.clientY
    const startH = tlHRef.current
    const previewH = previewBoxRef.current?.getBoundingClientRect().height ?? 360
    // превью не даём схлопнуться ниже 120 px — столько же оставляем таймлайну снизу
    const maxH = Math.max(96, Math.round(startH + Math.max(0, previewH - 120)))
    const onMove = (ev: PointerEvent) => {
      const nextH = Math.round(startH + (startY - ev.clientY))
      setTlH(Math.max(96, Math.min(maxH, nextH)))
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      suppressDrag.current = false
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }, [])

  // пока играет: плейхед и переключение клипов идут за currentTime активного буфера
  // (правка 860) а в пустых промежутках (gap) — по часам gapPlayRef с чёрным экраном
  useEffect(() => {
    if (!playing) return
    let lastStateCommit = 0
    const tick = (now: number) => {
      const sq = seqRef.current
      const tot = tlEndRef.current
      const baseEnd = sq.length ? sq[sq.length - 1].offset + sq[sq.length - 1].len : 0
      const gp = gapPlayRef.current
      if (gp) {
        const t = Math.min(gp.endT, gp.startT + (now - gp.startWall) / 1000)
        syncPlayheadDOM(t, tot)
        if (now - lastStateCommit >= 160) {
          lastStateCommit = now
          setPlayT(t)
        }
        const sc = scrollerRef.current
        if (sc) {
          const x = t * ppsRef.current
          if (x > sc.scrollLeft + sc.clientWidth - 80) sc.scrollLeft = x - sc.clientWidth + 120
          else if (x < sc.scrollLeft) sc.scrollLeft = Math.max(0, x - 20)
        }
        if (t >= gp.endT - 0.015) {
          const ni = gp.nextIdx
          if (ni < 0) {
            // (правка 879) хвост композиции без клипов V1: луп или стоп
            if (loop) {
              syncPlayheadDOM(0, tot)
              setPlayT(0)
              if (sq.length && sq[0].gap < 0.02) showClip(0, sq[0].r.start, true)
              else startGapPlay(0, sq.length ? sq[0].offset : tot, sq.length ? 0 : -1)
            } else stopSeq(false)
          } else {
            const sb = bufRef.current === 0 ? 1 : 0
            const sel = bufEl(sb)
            const stg = stageSeekRef.current
            if (stg && stg.idx === ni && sel && sel.readyState >= 2) swapTo(sb)
            else if (sq[ni]) showClip(ni, sq[ni].r.start, true)
            else stopSeq(false)
          }
        }
        rafRef.current = requestAnimationFrame(tick)
        return
      }
      const i = idxRef.current
      const row = i >= 0 ? sq[i] : undefined
      const v = bufEl(bufRef.current)
      if (v && row && !v.paused) {
        const sp = shotSpeed(row.shot)
        const ct = Math.max(row.r.start, Math.min(row.r.end, v.currentTime))
        // (правка 851, 858) позиция на шкале сборки: dt исходника ДЕЛИТСЯ на скорость шота
        const t = row.offset + (ct - row.r.start) / sp
        syncPlayheadDOM(t, tot)
        if (now - lastStateCommit >= 160) {
          lastStateCommit = now
          setPlayT(t)
        }
        // плавная автопрокрутка дорожки за плейхедом прямо в rAF
        const sc = scrollerRef.current
        if (sc) {
          const x = t * ppsRef.current
          if (x > sc.scrollLeft + sc.clientWidth - 80) sc.scrollLeft = x - sc.clientWidth + 120
          else if (x < sc.scrollLeft) sc.scrollLeft = Math.max(0, x - 20)
        }
        v.volume = effVol(i, ct)
        const ni = i + 1
        const sb = bufRef.current === 0 ? 1 : 0
        const endMargin = Math.max(0.035, 0.035 * sp)
        if (loopClipRef.current) {
          // (правка 720 v11) луп текущего клипа: доводим до конца и перезапускаем
          if (ct >= row.r.end - endMargin) {
            try { v.currentTime = row.r.start + 0.001 } catch { /* ignore */ }
            syncPlayheadDOM(row.offset, tot)
            setPlayT(row.offset)
          }
        } else if (ni < sq.length) {
          // заранее греем резервный буфер под следующий клип (с поправкой на скорость)
          if ((!stageSeekRef.current || stageSeekRef.current.idx !== ni) && (row.r.end - ct) / sp <= PREWARM * 1.5) {
            stageClip(sb, ni, sq[ni].r.start)
          }
          if (ct >= row.r.end - endMargin) {
            // (правка 860) если перед следующим клипом есть пустой промежуток (gap),
            // проигрываем паузу (чёрный кадр + тишина) до его старта sq[ni].offset
            if (sq[ni].gap >= 0.02) {
              startGapPlay(row.offset + row.len, sq[ni].offset, ni)
            } else {
              const sel = bufEl(sb)
              const stg = stageSeekRef.current
              if (stg && stg.idx === ni && sel && sel.readyState >= 2) swapTo(sb)
              else showClip(ni, sq[ni].r.start, true)
            }
          }
        } else if (ct >= row.r.end - endMargin) {
          // (правка 879) за концом последнего клипа V1 композиция может продолжаться
          // слоями/аудио — доигрываем хвост по часам, а не обрываем воспроизведение
          if (tot > baseEnd + 0.02) {
            startGapPlay(baseEnd, tot, -1)
          } else if (loop) {
            syncPlayheadDOM(0, tot)
            setPlayT(0)
            if (sq[0].gap >= 0.02) startGapPlay(0, sq[0].offset, 0)
            else showClip(0, sq[0].r.start, true)
          } else stopSeq(false)
        }
      }
      rafRef.current = requestAnimationFrame(tick)
    }
    rafRef.current = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(rafRef.current)
  }, [playing, loop, showClip, stopSeq, stageClip, swapTo, effVol, syncPlayheadDOM, startGapPlay])

  // звук в превью: у скрытого буфера всегда тихо, чтобы не было двойного звука
  useEffect(() => {
    mutedRef.current = muted
    // (правка 994) В пустом промежутке оба буфера молчат, даже если один из
    // них успел загрузить следующий клип.
    if (previewARef.current) previewARef.current.muted = muted || inGap || buf !== 0
    if (previewBRef.current) previewBRef.current.muted = muted || inGap || buf !== 1
  }, [muted, buf, inGap])

  // громкость активного буфера: мастер × громкость клипа × фейды; в превью результата
  // громкость уже вплавляна в файл, там = 1
  useEffect(() => {
    masterVolRef.current = masterVol
    const v = bufEl(bufRef.current)
    if (!v) return
    const i = idxRef.current
    const key = i >= 0 ? seqRef.current[i]?.shot.key : previewVolKeyRef.current
    const shot = key ? shots.find((s) => s.key === key) : null
    if (!shot) { v.volume = 1; return }
    // (правка 720 v11) фейды клипа действуют и в превью, по позиции currentTime
    const row = i >= 0 ? seqRef.current[i] : seqRef.current.find((r) => r.shot.key === key)
    const local = row ? Math.max(row.r.start, Math.min(row.r.end, v.currentTime)) : undefined
    v.volume = clamp01(masterVol * (shot.muted ? 0 : (shot.vol ?? 1)) * (row && local != null ? fadeGain(row, local) : 1))
  }, [masterVol, shots, result, previewSrc, buf, fadeGain])

  // ставим src на активный <video> прямо (без key), если он отличается
  useEffect(() => {
    const v = bufEl(bufRef.current)
    if (!v) return
    const cur = v.getAttribute('src')
    if (previewSrc == null) {
      if (cur != null) { v.removeAttribute('src'); v.load() }
      return
    }
    if (cur === previewSrc) return
    v.src = previewSrc
    v.load()
  }, [previewSrc])

  // кинополосы для блоков; ключ — файл + подрезка, при смене
  // подрезки/разрезе полоса переснимается по новому диапазону.
  // (правка 854) ключ и съёмка учитывают размер блока (зум/высота дорожки).
  // (правка 858) неблокирующая съёмка: дебаунс 250 мс, пауза на время игры и
  // перетаскивания, и по 1 клипу за раз — декодер видео остаётся свободным для
  // мгновенного скраба и воспроизведения.
  const stripDims = useCallback(
    (row: { len: number }) => ({
      w: stripBucketW(row.len * pps),
      h: stripBucketH(trackH),
    }),
    [pps, trackH],
  )
  // (правка 876) размеры/окно кинополосы для чипа слоя (тот же кэш strips, что у базы)
  const layerStripReq = useCallback(
    (l: LayerClip) => {
      const w = stripBucketW(layerLen(l) * pps)
      const h = stripBucketH(trackH)
      const start = l.trimStart
      const end = Math.max(start + 0.05, (l.duration || 0) - l.trimEnd)
      return { w, h, r: { start, end } }
    },
    [layerLen, pps, trackH],
  )
  const stripJobs = useMemo(() => {
    type StripJob = { url: string; r: { start: number; end: number }; w: number; h: number; shotKey?: string; layerKey?: string }
    const jobs: StripJob[] = []
    for (const row of seq) {
      const { w, h } = stripDims(row)
      jobs.push({ url: row.shot.url, r: row.r, w, h, shotKey: row.shot.key })
    }
    // (правка 876) полосы для чипов слоёв V2+ — как у базовой дорожки
    for (const l of layers) {
      if (!l.duration) continue
      const { w, h, r } = layerStripReq(l)
      jobs.push({ url: l.url, r, w, h, layerKey: l.key })
    }
    return jobs.map((j) => ({ ...j, key: stripKey(j.url, j.r, j.w, j.h) }))
  }, [seq, stripDims, layers, layerStripReq])
  useEffect(() => {
    // (правка 1411) Чистим и запасные полосы удалённых клипов.
    const live = new Set(stripJobs.map((j) => j.key))
    const shots = new Set(stripJobs.map((j) => j.shotKey))
    const layers = new Set(stripJobs.map((j) => j.layerKey))
    const oldShots = lastStripByShotRef.current
    const oldLayers = lastStripByLayerRef.current
    for (const k of Object.keys(oldShots)) if (!shots.has(k)) delete oldShots[k]
    for (const k of Object.keys(oldLayers)) if (!layers.has(k)) delete oldLayers[k]
    setStrips((prev) => {
      const keys = Object.keys(prev)
      if (!keys.some((k) => !live.has(k))) return prev
      const next: Record<string, string> = {}
      for (const k of keys) if (live.has(k)) next[k] = prev[k]
      return next
    })
  }, [stripJobs])
  useEffect(() => {
    if (playing) return
    // Пустая строка — уже обработанная ошибка, иначе битый файл блокирует всю очередь.
    const job = stripJobs.find((j) => strips[j.key] === undefined)
    if (!job) return
    const controller = new AbortController()
    const start = async () => {
      if (playingRef.current) return
      if (scrubbingRef.current || suppressDrag.current) {
        timer = setTimeout(start, 240)
        return
      }
      const data = await makeStrip(job.url, job.r, job.w, job.h, controller.signal).catch(() => null)
      if (controller.signal.aborted) return
      if (data && job.shotKey) lastStripByShotRef.current[job.shotKey] = data
      if (data && job.layerKey) lastStripByLayerRef.current[job.layerKey] = data
      setStrips((prev) => ({ ...prev, [job.key]: data ?? '' }))
    }
    let timer = setTimeout(start, 240)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [stripJobs, strips, playing])

  // скраб по линейке и за головку плейхеда
  const startScrub = useCallback((e: React.PointerEvent) => {
    if (e.button !== 0) return // (правка 896) правой кнопкой — панорамирование таймлайна
    e.preventDefault()
    const track = trackRef.current
    if (!track) return
    setResult(null)
    // (правка 899) клик по фону таймлайна снимает группу выделения; на клип под
    // плейхедом выделение вернётся в onUp, если плейхед реально на клипе
    clearClipSelection()
    scrubbingRef.current = true
    const wasPlaying = playingRef.current
    if (wasPlaying) stopSeq(false)
    const at = (cx: number, fast: boolean) => {
      const rect = track.getBoundingClientRect()
      seekTo((cx - rect.left) / ppsRef.current, fast)
    }
    at(e.clientX, false)
    const onMove = (ev: PointerEvent) => at(ev.clientX, true)
    const onUp = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      scrubbingRef.current = false
      if (scrubRafRef.current) {
        cancelAnimationFrame(scrubRafRef.current)
        scrubRafRef.current = 0
      }
      at(ev.clientX, false)
      // выделяем клип, на котором остановился плейхед (правка 899: если плейхед
      // в пустом промежутке — выделение остаётся снятым)
      const sq = seqRef.current
      if (sq.length) {
        const t = seqTRef.current
        const row = sq[findRow(t)]
        if (row && t >= row.offset - 0.001 && t < row.offset + row.len - 0.001) selectClip('shot', row.shot.key)
      }
      if (wasPlaying) playSeq()
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }, [seekTo, stopSeq, playSeq, clearClipSelection, selectClip])

  const addShot = useCallback(
    (f: VideoGalleryFile, atIdx?: number, hasAudio?: boolean): MontageShot | null => {
      if (shotsRef.current.length >= MAX_SHOTS) {
        showToast('Максимум 60 шотов на таймлайне', 'error')
        return null
      }
      pushHistory()
      stopSeq(true)
      const shot: MontageShot = {
        key: newShotKey(), filename: f.filename, subfolder: f.subfolder || '', url: f.url,
        name: f.filename.replace(/\.[^.]+$/, ''), trimStart: '', trimEnd: '', duration: 0,
        ...(hasAudio === undefined ? {} : { hasAudio }),
      }
      setShots((prev) => {
        const idx = atIdx == null ? prev.length : Math.max(0, Math.min(atIdx, prev.length))
        const next = [...prev]
        next.splice(idx, 0, shot)
        return next
      })
      setSelectedKey(shot.key)
      setResult(null)
      // реальная длительность для ширины блока и trim
      getVideoDuration(f.url).then((d) => {
        // (правка 842) не дёргаем setState, если вкладка уже размонтирована
        if (d > 0 && mountedRef.current) setShots((cur) => cur.map((x) => (x.key === shot.key ? { ...x, duration: d } : x)))
      })
      // (правка 1064) клип со звуком сразу раскладывается на видеодорожку +
      // аудиодорожку (как Detach Audio в Resolve). Позицию считаем ДО обновления
      // seq: состояние дорожек ещё старое. Если звука нет — detachAudio молча
      // ставит hasAudio=false и ничего не делает.
      if (hasAudio !== false) {
        const sq0 = seqRef.current
        const idx0 = atIdx == null ? sq0.length : Math.max(0, Math.min(atIdx, sq0.length))
        const at0 = idx0 === 0 ? 0 : sq0[idx0 - 1].offset + sq0[idx0 - 1].len
        void detachAudio(shot.key, { at: at0, auto: true, shot })
      }
      return shot
    },
    [stopSeq, pushHistory, detachAudio],
  )

  /** (правка 974) Видео с диска → в output (чтобы его видели рендер и галерея)
   *  и сразу на таймлайн. (правка 1064) если в файле есть звук — он сразу идёт
   *  на аудиодорожку (как Detach Audio в Resolve), клип остаётся без своего звука. */
  const importAndAddVideo = useCallback(
    async (fileObj: File, atIdx?: number) => {
      if (shotsRef.current.length >= MAX_SHOTS) {
        showToast(`Максимум ${MAX_SHOTS} шотов на таймлайне`, 'error')
        return
      }
      const fd = new FormData()
      fd.append('file', fileObj)
      try {
        const res = await fetch('/api/montage/video', { method: 'POST', body: fd })
        const data = await res.json().catch(() => ({}))
        if (!res.ok || typeof data?.filename !== 'string') {
          showToast(String(data?.error || 'Не удалось импортировать видео'), 'error')
          return
        }
        // true/false/null(неизвестно). Решение о раскладке принимает addShot:
        // при неизвестном он сам попытается отделить звук, и сервер молча
        // сообщит, что аудиодорожки нет.
        const audioFlag = data.hasAudio === true ? true : data.hasAudio === false ? false : undefined
        addShot({
          filename: data.filename,
          subfolder: typeof data.subfolder === 'string' ? data.subfolder : '',
          url: typeof data.url === 'string'
            ? data.url
            : `/api/comfy/file?filename=${encodeURIComponent(data.filename)}&type=output`,
        }, atIdx, audioFlag)
      } catch (e) {
        showToast(`Импорт видео не удался: ${e instanceof Error ? e.message : String(e)}`, 'error')
      }
    },
    [addShot],
  )

  const removeShot = useCallback((key: string) => {
    pushHistory()
    stopSeq(false)
    // (правка 1123, 1166) Приклеенный звук — часть клипа: удаляем его вместе с
    // видео, а не оставляем сиротой на дорожке (как было до правки).
    const linkedAudio = gluedAudioKeys('shot', new Set([key]))
    if (linkedAudio.size) {
      setAudios((prev) => prev.filter((a) => !linkedAudio.has(a.key)))
      setSelectedAudioKey((cur) => (cur && linkedAudio.has(cur) ? null : cur))
      setSelExtra((p) => {
        const keep = p.audio.filter((k) => !linkedAudio.has(k))
        return keep.length === p.audio.length ? p : { ...p, audio: keep }
      })
    }
    setShots((prev) => {
      const i = prev.findIndex((s) => s.key === key)
      if (i < 0) return prev
      // (правка 899) удаление БЕЗ ripple: место удалённого клипа (его пауза +
      // длительность) передаётся следующему клипу, поэтому остальные стоят на
      // своих местах, а не сдвигаются влево, заполняя пробел
      const gone = prev[i]
      const rg = effRange(gone)
      const space = Math.max(0, (gone.gap ?? 0) + (rg.end - rg.start) / shotSpeed(gone))
      const next = prev.filter((s) => s.key !== key)
      if (space > 0.001 && i < next.length) {
        const g = +(((next[i].gap ?? 0) + space)).toFixed(3)
        next[i] = { ...next[i], gap: g < 0.01 ? undefined : g }
      }
      return next
    })
    setSelectedKey((cur) => (cur === key ? null : cur))
    setSelExtra((p) => (p.shot.includes(key) ? { ...p, shot: p.shot.filter((k) => k !== key) } : p))
  }, [stopSeq, pushHistory, gluedAudioKeys])

  /** разрез шота под плейхедом на две части (S) */
  /**
   * (правка 880) разрез клипа слоя по времени сборки t: возвращает [лево, право]
   * или null, если разрезать нельзя (края, неизвестная длительность).
   */
  const splitLayerAt = useCallback((l: LayerClip, t: number): [LayerClip, LayerClip] | null => {
    if (!l.duration) return null
    const len = layerLen(l)
    if (t < l.at + 0.05 || t >= l.at + len - 0.05) return null
    const local = l.trimStart + (t - l.at) * (l.speed || 1)
    if (local >= l.duration - l.trimEnd - 0.05) return null
    const left: LayerClip = { ...l, trimEnd: Math.max(0, +(l.duration - local).toFixed(3)) }
    const right: LayerClip = { ...l, key: newLayerKey(), at: +t.toFixed(3), trimStart: +Math.max(0, local).toFixed(3) }
    return [left, right]
  }, [layerLen])

  /** (правка 880) разрез аудиоклипа по времени сборки t */
  const splitAudioAt = useCallback((a: AudioClip, t: number): [AudioClip, AudioClip] | null => {
    if (!a.duration) return null
    const len = audioLen(a)
    if (t < a.at + 0.05 || t >= a.at + len - 0.05) return null
    const local = Math.max(0, Math.min(a.duration - 0.05, a.trimStart + (t - a.at)))
    const left: AudioClip = { ...a, trimEnd: Math.max(0, +(a.duration - local).toFixed(3)) }
    // (правка 1064) связь с видеоклипом остаётся у обеих половинок: «присоединить
    // аудио» должно убрать со дорожки весь звук этого клипа, а удаление одной
    // половинки не должно включать звук видеоклипу, если вторая половина на месте
    const right: AudioClip = { ...a, key: newAudioKey(), at: +t.toFixed(3), trimStart: +local.toFixed(3) }
    return [left, right]
  }, [audioLen])

  /** (правка 880) разрез клипа базы по времени сборки t (скорость шота учтена) */
  const splitShotAt = useCallback((row: SeqRow, t: number): [MontageShot, MontageShot] | null => {
    const local = row.r.start + (t - row.offset) * shotSpeed(row.shot)
    if (local <= row.r.start + 0.05 || local >= row.r.end - 0.05) return null
    const cut = local.toFixed(2)
    const left: MontageShot = { ...row.shot, trimEnd: cut }
    // (правка 860) правая половинка идёт встык за левой (gap: 0)
    // (правка 1064) отделённый звук остаётся связан с обеими половинками: аудиоклип
    // на своей дорожке и так покрывает весь исходный интервал, так что звук не
    // пропадает и не удваивается
    const right: MontageShot = { ...row.shot, key: newShotKey(), trimStart: cut, trimEnd: row.shot.trimEnd, gap: 0 }
    return [left, right]
  }, [])

  /**
   * (правка 1166) Разрез приклеенного звука вместе с разрезаемым клипом (базы
   * или слоя): левая половина звука остаётся у левого клипа, правый клип
   * получает свой аудиоклип. Возвращает пару новых аудиоклипов, ключ, который
   * надо заменить, и пару клипов со свежими связями; null — если звука у клипа
   * нет или разрез ему не подходит (край, неизвестная длительность).
   */
  const splitGluedAudio = useCallback(
    <C extends { key: string; audioClipKey?: string }>(
      pair: [C, C],
      kind: 'shot' | 'layer',
      t: number,
    ): { origKey: string; left: AudioClip; right: AudioClip; pair: [C, C] } | null => {
      const src = pair[0].audioClipKey
      const a = src ? audiosRef.current.find((x) => x.key === src) : null
      if (!a) return null
      const ap = splitAudioAt(a, t)
      if (!ap) return null
      const link = (x: AudioClip, ownerKey: string): AudioClip =>
        kind === 'shot'
          ? { ...x, fromShotKey: ownerKey, fromLayerKey: undefined }
          : { ...x, fromLayerKey: ownerKey, fromShotKey: undefined }
      const left = link(ap[0], pair[0].key)
      const right = link(ap[1], pair[1].key)
      return {
        origKey: a.key,
        left,
        right,
        pair: [{ ...pair[0], audioClipKey: left.key }, { ...pair[1], audioClipKey: right.key }],
      }
    },
    [splitAudioAt],
  )

  const splitAtPlayhead = useCallback(() => {
    const t = seqTRef.current
    const sq = seqRef.current
    // (правка 876) разрез по плейхеду работает для любого выделенного клипа:
    // очерёдность та же, что у Del/D и панели свойств — слой → аудио → база
    const lay = selectedLayerKey ? layersRef.current.find((x) => x.key === selectedLayerKey) : null
    const aud = selectedAudioKey ? audiosRef.current.find((x) => x.key === selectedAudioKey) : null
    if (lay) {
      stopSeq(false)
      if (!lay.duration) {
        showToast('Длительность исходника ещё не известна — попробуйте позже', 'error')
        return
      }
      const pair = splitLayerAt(lay, t)
      if (!pair) {
        showToast('Поставьте плейхед внутрь клипа слоя (не на его край)', 'error')
        return
      }
      if (layersRef.current.length >= MAX_LAYER_CLIPS) {
        showToast(`Не более ${MAX_LAYER_CLIPS} клипов видео-слоёв`, 'error')
        return
      }
      // (правка 1166) приклеенный звук слоя режется вместе с самим слоем
      const g = splitGluedAudio(pair, 'layer', t)
      if (g && audiosRef.current.length >= MAX_AUDIO_CLIPS) {
        showToast(`Не более ${MAX_AUDIO_CLIPS} аудиоклипов`, 'error')
        return
      }
      const finalPair = g ? g.pair : pair
      if (lay.audioClipKey && !g) {
        // звук слоя разрезать не удалось (длительность неизвестна) — правая
        // половина остаётся без звука: свой звук клипа не включаем (правка 1165)
        finalPair[1] = { ...finalPair[1], audioClipKey: undefined, muted: true }
      }
      pushHistory()
      if (g) setAudios((prev) => prev.flatMap((x) => (x.key === g.origKey ? [g.left, g.right] : [x])))
      setLayers((prev) => prev.flatMap((x) => (x.key === lay.key ? finalPair : [x])))
      setSelectedLayerKey(finalPair[1].key)
      setResult(null)
      return
    }
    if (aud) {
      stopSeq(false)
      if (!aud.duration) {
        showToast('Длительность файла ещё не известна — попробуйте позже', 'error')
        return
      }
      // (правка 1123, 1166) приклеенный звук (к клипу базы или слоя) режется
      // только вместе со своим клипом
      if (aud.fromShotKey || aud.fromLayerKey) {
        showToast('Звук приклеен к клипу — разрежьте видеоклип или сначала «Разъединить аудио»', 'error')
        return
      }
      const pair = splitAudioAt(aud, t)
      if (!pair) {
        showToast('Поставьте плейхед внутрь аудиоклипа (не на его край)', 'error')
        return
      }
      if (audiosRef.current.length >= MAX_AUDIO_CLIPS) {
        showToast(`Не более ${MAX_AUDIO_CLIPS} аудиоклипов`, 'error')
        return
      }
      pushHistory()
      setAudios((prev) => prev.flatMap((x) => (x.key === aud.key ? pair : [x])))
      setSelectedAudioKey(pair[1].key)
      setResult(null)
      return
    }
    // (правка 880) клип не выделен — режем всё, что стоит под плейхедом, на всех
    // дорожках (как лезвие в DaVinci): база, слои V2+ и все аудиодорожки
    const baseEnd = sq.length ? sq[sq.length - 1].offset + sq[sq.length - 1].len : 0
    const loc = sq.length && t < baseEnd - 0.001 ? findAtTime(t) : null
    const row = loc && !loc.inGap ? sq[loc.idx] : null
    // (правка 1123, 1165, 1166) у разрезаемого клипа есть ПРИКЛЕЕННЫЙ звук →
    // режем и его: левая половина звука остаётся у левого клипа, правый клип
    // получает правую половину. До правки так делалось только для базы V1 —
    // теперь и для слоёв V2+. Если звук разрезать не удалось, правая половина
    // остаётся без звука: свой звук клипа мы не включаем (правка 1165).
    const audioSwap = new Map<string, [AudioClip, AudioClip]>()
    const splitOwner = <C extends { key: string; audioClipKey?: string; muted?: boolean }>(
      pair: [C, C] | null,
      kind: 'shot' | 'layer',
    ): [C, C] | null => {
      if (!pair) return null
      const g = splitGluedAudio(pair, kind, t)
      if (g) {
        audioSwap.set(g.origKey, [g.left, g.right])
        return g.pair
      }
      if (pair[0].audioClipKey) return [pair[0], { ...pair[1], audioClipKey: undefined, muted: true }]
      return pair
    }
    const shotPair = splitOwner(row ? splitShotAt(row, t) : null, 'shot')
    const layPairs = layersRef.current
      .map((l) => ({ key: l.key, pair: splitOwner(splitLayerAt(l, t), 'layer') }))
      .filter((p): p is { key: string; pair: [LayerClip, LayerClip] } => !!p.pair)
    const swapped = new Set(audioSwap.keys())
    const audPairs = audiosRef.current
      // приклеенный звук режет splitOwner выше, отдельно его не трогаем
      .filter((a) => !a.fromShotKey && !a.fromLayerKey && !swapped.has(a.key))
      .map((a) => ({ key: a.key, pair: splitAudioAt(a, t) }))
      .filter((p): p is { key: string; pair: [AudioClip, AudioClip] } => !!p.pair)
    if (!shotPair && !layPairs.length && !audPairs.length) {
      if (row) showToast('Поставьте плейхед внутрь клипа (не на его край)', 'error')
      else showToast('Поставьте плейхед на клип любой дорожки', 'error')
      return
    }
    if (layPairs.length && layersRef.current.length + layPairs.length > MAX_LAYER_CLIPS) {
      showToast(`Не более ${MAX_LAYER_CLIPS} клипов видео-слоёв`, 'error')
      return
    }
    if ((audPairs.length || audioSwap.size) && audiosRef.current.length + audPairs.length + audioSwap.size > MAX_AUDIO_CLIPS) {
      showToast(`Не более ${MAX_AUDIO_CLIPS} аудиоклипов`, 'error')
      return
    }
    if (shotPair && shotsRef.current.length >= MAX_SHOTS) {
      showToast('Максимум 60 шотов на таймлайне', 'error')
      return
    }
    stopSeq(false)
    pushHistory()
    if (shotPair && row) {
      setShots((prev) => {
        const idx = prev.findIndex((s) => s.key === row.shot.key)
        if (idx < 0) return prev
        const next = [...prev]
        next.splice(idx, 1, shotPair[0], shotPair[1])
        return next
      })
      setSelectedKey(shotPair[1].key)
    }
    if (layPairs.length) {
      const lmap = new Map(layPairs.map((p) => [p.key, p.pair]))
      setLayers((prev) => prev.flatMap((x) => (lmap.has(x.key) ? lmap.get(x.key) as [LayerClip, LayerClip] : [x])))
      setSelectedLayerKey(layPairs[0].pair[1].key)
    }
    if (audioSwap.size) {
      setAudios((prev) => prev.flatMap((x) => {
        const p = audioSwap.get(x.key)
        return p ? [p[0], p[1]] : [x]
      }))
    }
    if (audPairs.length) {
      const amap = new Map(audPairs.map((p) => [p.key, p.pair]))
      setAudios((prev) => prev.flatMap((x) => (amap.has(x.key) ? amap.get(x.key) as [AudioClip, AudioClip] : [x])))
      if (!shotPair && !layPairs.length) setSelectedAudioKey(audPairs[0].pair[1].key)
    }
    setResult(null)
  }, [stopSeq, pushHistory, selectedLayerKey, selectedAudioKey, splitLayerAt, splitAudioAt, splitShotAt, splitGluedAudio])

  /** копия шота сразу за оригиналом (D) */
  const duplicateShot = useCallback((key: string) => {
    const src = shotsRef.current.find((s) => s.key === key)
    if (!src) return
    if (shotsRef.current.length >= MAX_SHOTS) {
      showToast('Максимум 60 шотов на таймлайне', 'error')
      return
    }
    pushHistory()
    stopSeq(false)
    const copy: MontageShot = { ...src, key: newShotKey() }
    // (правка 1166) у копии свой приклеенный звук: тот же файл .montage-audio,
    // новый ключ и новый хозяин. До правки копия наследовала audioClipKey
    // оригинала — двое клипов «владели» одним звуком, и молчал тот, за кем
    // эффект синхронизации не успевал.
    if (src.audioClipKey) {
      const copyAudio = copyGluedAudio(src.audioClipKey, { shot: copy.key })
      if (copyAudio) copy.audioClipKey = copyAudio
      else copy.muted = true
    }
    setShots((prev) => {
      const i = prev.findIndex((s) => s.key === key)
      if (i < 0) return prev
      const next = [...prev]
      next.splice(i + 1, 0, copy)
      return next
    })
    selectClip('shot', copy.key)
    setResult(null)
  }, [stopSeq, pushHistory, selectClip, copyGluedAudio])

  /** (правка 720 v11) сдвинуть клип в последовательности (Alt+← / Alt+→) */
  const moveShot = useCallback((key: string | null, dir: -1 | 1) => {
    if (!key) return
    const prev = shotsRef.current
    const from = prev.findIndex((s) => s.key === key)
    const to = from + dir
    if (from < 0 || to < 0 || to >= prev.length) return
    pushHistory()
    stopSeq(false)
    const next = [...prev]
    const [moved] = next.splice(from, 1)
    next.splice(to, 0, moved)
    setShots(next)
  }, [stopSeq, pushHistory])

  /** (правка 874) положить файл галереи клипом на слой track (по умолчанию — верхний ряд, по плейхеду) */
  const addLayerClip = useCallback(
    (f: VideoGalleryFile, at?: number, track?: number) => {
      if (layersRef.current.length >= MAX_LAYER_CLIPS) {
        showToast(`Не более ${MAX_LAYER_CLIPS} клипов видео-слоёв`, 'error')
        return
      }
      const trk = Math.min(MAX_TRACKS, Math.max(1, track ?? Math.max(1, layerTracks)))
      pushHistory()
      const lay: LayerClip = {
        key: newLayerKey(), filename: f.filename, subfolder: f.subfolder || '',
        name: f.filename.replace(/\.[^.]+$/, ''), url: f.url,
        at: Math.max(0, at ?? seqTRef.current), track: trk,
        // (правка 883) contain по умолчанию — все дорожки масштабируются целиком без обрезки
        trimStart: 0, trimEnd: 0, speed: 1, fit: 'contain', duration: 0,
      }
      setLayers((prev) => [...prev, lay])
      setLayerTracks((cur) => Math.max(cur, trk))
      setSelectedLayerKey(lay.key)
      setSelectedKey(null)
      setSelectedAudioKey(null)
      setResult(null)
      getVideoDuration(f.url).then((d) => {
        if (d > 0 && mountedRef.current) setLayers((cur) => cur.map((x) => (x.key === lay.key ? { ...x, duration: d } : x)))
      })
      // (правка 1166) звук слоя сразу становится отдельным клипом на A-дорожке,
      // привязанным к этому слою: у самого слоя настроек аудио нет.
      void detachLayerAudio(lay.key, { auto: true, layer: lay })
    },
    [layerTracks, pushHistory, detachLayerAudio],
  )

  /**
   * (правка 878) базовая дорожка — обычная дорожка: клип V1 можно перетащить
   * на любой ряд V2+ (и обратно). Здесь шот базы превращается в клип слоя:
   * сохраняются подрезка, скорость, эффекты, громкость/фейды; на месте шота в
   * базе остаётся дырка, чтобы клипы справа не прыгали.
   */
  const shotToLayer = useCallback(
    (key: string, track: number, at: number, opts?: { history?: boolean }) => {
      const row = seqRef.current.find((r) => r.shot.key === key)
      if (!row) return
      if (layersRef.current.length >= MAX_LAYER_CLIPS) {
        showToast(`Не более ${MAX_LAYER_CLIPS} клипов видео-слоёв`, 'error')
        return
      }
      const shot = row.shot
      const sp = shotSpeed(shot)
      const r = effRange(shot)
      const duration = shot.duration > 0 ? shot.duration : r.end
      const trimStart = Math.max(0, Math.min(r.start, duration))
      const trimEnd = Math.max(0, duration - r.end)
      const trk = Math.min(MAX_TRACKS, Math.max(1, track))
      // (правка 1166) звук едет вместе с картинкой: если у шота уже есть
      // приклеенный аудиоклип, он переводится на слой (тот же файл, те же
      // подрезки), а не извлекается заново.
      const carry = gluedAudioOf({ shot: key })
      const lay: LayerClip = {
        key: newLayerKey(),
        filename: shot.filename,
        subfolder: shot.subfolder || '',
        name: shot.name,
        url: shot.url,
        at: Math.max(0, at),
        track: trk,
        trimStart: +trimStart.toFixed(3),
        trimEnd: +trimEnd.toFixed(3),
        speed: sp,
        // (правка 883) contain по умолчанию — как на V1, без обрезки
        fit: 'contain',
        duration,
        fx: shot.fx,
        vol: carry ? undefined : shot.vol,
        fadeIn: carry ? undefined : shot.fadeIn,
        fadeOut: carry ? undefined : shot.fadeOut,
        hasAudio: shot.hasAudio,
      }
      if (carry) {
        lay.audioClipKey = carry.key
        lay.muted = true
        lay.hasAudio = true
      } else if (shot.muted) {
        // (правка 1165) звук этого видео уже удаляли с A-дорожки: слой тоже нем,
        // и заново извлекать его не нужно
        lay.muted = true
      }
      if (opts?.history !== false) {
        pushHistory()
        stopSeq(false)
      }
      setShots((prev) => {
        const i = prev.findIndex((s) => s.key === key)
        if (i < 0) return prev
        const next = prev.map((s) => ({ ...s }))
        const removed = next.splice(i, 1)[0]
        const gapBefore = Math.max(0, typeof removed.gap === 'number' ? removed.gap : 0)
        // освободившееся место отдаём следующему клипу как паузу — правые клипы
        // остаются на тех же абсолютных позициях
        if (i < next.length) {
          const curGap = Math.max(0, typeof next[i].gap === 'number' ? next[i].gap : 0)
          const g = +(curGap + gapBefore + row.len).toFixed(3)
          next[i] = { ...next[i], gap: g < 0.01 ? undefined : g }
        }
        return next
      })
      setLayers((prev) => [...prev, lay])
      setLayerTracks((cur) => Math.max(cur, trk))
      setSelectedLayerKey(lay.key)
      setSelectedKey(null)
      setSelectedAudioKey(null)
      setResult(null)
      // (правка 1166) переклеиваем звук на новый клип либо выносим заново
      if (carry) relinkGluedAudio(carry.key, { layer: lay.key })
      else if (!shot.muted && shot.hasAudio !== false) void detachLayerAudio(lay.key, { auto: true, layer: lay })
      if (!(shot.duration > 0)) {
        getVideoDuration(shot.url).then((d) => {
          if (d > 0 && mountedRef.current) {
            setLayers((cur) =>
              cur.map((x) =>
                x.key === lay.key
                  ? { ...x, duration: Math.max(d, x.trimStart + x.trimEnd + 0.05) }
                  : x,
              ),
            )
          }
        })
      }
    },
    [pushHistory, stopSeq, gluedAudioOf, relinkGluedAudio, detachLayerAudio],
  )

  /**
   * (правка 878) слой V2+ → базовая дорожка V1. Вставка с overwrite-логикой,
   * как в DaVinci: новый клип кладётся в точку `at` и перекрывает базу —
   * пересекающиеся клипы обрезаются, полностью закрытые удаляются, а длинный
   * клип под ним делится на две части. Подрезка/скорость/эффекты/звук клипа
   * слоя переносятся в шот; паузы базы пересчитываются по абсолютным позициям.
   */
  const layerToShot = useCallback(
    (key: string, at: number, opts?: { history?: boolean }) => {
      const layer = layersRef.current.find((l) => l.key === key)
      if (!layer) return
      const sp = layer.speed || 1
      const len = layerLen(layer)
      const start = Math.max(0, at)
      const end = start + len
      const ts = Math.max(0, layer.trimStart)
      const te = Math.max(0, layer.trimEnd)
      const duration = layer.duration > 0 ? layer.duration : ts + te + len * sp
      type Seg = { shot: MontageShot; s: number; e: number }
      const segs: Seg[] = []
      for (const row of seqRef.current) {
        const s = row.offset
        const e = row.offset + row.len
        // вне окна вставки — клип остаётся как есть
        if (e <= start + 0.001 || s >= end - 0.001) {
          segs.push({ shot: row.shot, s, e })
          continue
        }
        const rowSp = shotSpeed(row.shot)
        const rr = effRange(row.shot)
        if (s < start - 0.001 && e > end + 0.001) {
          // клип длиннее окна — делим на левую и правую части
          const leftEndSrc = rr.start + (start - s) * rowSp
          const rightStartSrc = rr.start + (end - s) * rowSp
          segs.push({ shot: { ...row.shot, trimEnd: leftEndSrc.toFixed(3) }, s, e: start })
          segs.push({
            shot: { ...row.shot, key: newShotKey(), trimStart: rightStartSrc.toFixed(3) },
            s: end,
            e,
          })
        } else if (s < start - 0.001) {
          // перекрыт хвост — обрезаем конец
          const srcEnd = rr.start + (start - s) * rowSp
          segs.push({ shot: { ...row.shot, trimEnd: srcEnd.toFixed(3) }, s, e: start })
        } else if (e > end + 0.001) {
          // перекрыто начало — обрезаем начало
          const srcStart = rr.start + (end - s) * rowSp
          segs.push({ shot: { ...row.shot, trimStart: srcStart.toFixed(3) }, s: end, e })
        }
        // полностью закрыт — удаляем
      }
      if (segs.length + 1 > MAX_SHOTS) {
        showToast(`Максимум ${MAX_SHOTS} шотов на таймлайне`, 'error')
        return
      }
      // (правка 1166) звук слоя переезжает вместе с картинкой: приклеенный
      // аудиоклип становится звуком нового шота базы, а не новым извлечением
      const carry = gluedAudioOf({ layer: key })
      const newShot: MontageShot = {
        key: newShotKey(),
        filename: layer.filename,
        subfolder: layer.subfolder || '',
        url: layer.url,
        name: layer.name,
        trimStart: ts > 0.001 ? ts.toFixed(3) : '',
        trimEnd: te > 0.001 ? te.toFixed(3) : '',
        duration,
        vol: carry ? undefined : layer.vol,
        fadeIn: carry ? undefined : layer.fadeIn,
        fadeOut: carry ? undefined : layer.fadeOut,
        speed: sp,
        fx: layer.fx,
        gap: undefined,
        hasAudio: layer.hasAudio,
        muted: carry ? true : layer.muted,
        audioClipKey: carry?.key,
      }
      segs.push({ shot: newShot, s: start, e: end })
      segs.sort((a, b) => a.s - b.s)
      let prevEnd = 0
      const nextShots: MontageShot[] = segs.map((seg) => {
        const gap = Math.max(0, +(seg.s - prevEnd).toFixed(3))
        prevEnd = seg.e
        return { ...seg.shot, gap: gap < 0.01 ? undefined : gap }
      })
      if (opts?.history !== false) {
        pushHistory()
        stopSeq(false)
      }
      setShots(nextShots)
      setLayers((prev) => prev.filter((l) => l.key !== key))
      setSelectedLayerKey(null)
      setSelectedKey(newShot.key)
      setSelectedAudioKey(null)
      setResult(null)
      // (правка 1166) приклеенный звук слоя переводим на новый клип базы
      if (carry) relinkGluedAudio(carry.key, { shot: newShot.key })
      if (!(layer.duration > 0)) {
        getVideoDuration(layer.url).then((d) => {
          if (d > 0 && mountedRef.current) {
            setShots((cur) => cur.map((x) => (x.key === newShot.key ? { ...x, duration: d } : x)))
          }
        })
      }
    },
    [layerLen, pushHistory, stopSeq, gluedAudioOf, relinkGluedAudio],
  )

  const removeLayerClip = useCallback((key: string) => {
    pushHistory()
    // (правка 1166) приклеенный звук — часть клипа: удаляем его вместе со слоем
    const linked = gluedAudioKeys('layer', new Set([key]))
    if (linked.size) dropAudioClips(linked)
    setLayers((prev) => prev.filter((l) => l.key !== key))
    setSelectedLayerKey((cur) => (cur === key ? null : cur))
    setSelExtra((p) => (p.layer.includes(key) ? { ...p, layer: p.layer.filter((k) => k !== key) } : p))
  }, [pushHistory, gluedAudioKeys, dropAudioClips])

  const duplicateLayerClip = useCallback((key: string) => {
    const src = layersRef.current.find((l) => l.key === key)
    if (!src) return
    if (layersRef.current.length >= MAX_LAYER_CLIPS) {
      showToast(`Не более ${MAX_LAYER_CLIPS} клипов видео-слоёв`, 'error')
      return
    }
    pushHistory()
    const copy: LayerClip = { ...src, key: newLayerKey(), at: src.at + layerLen(src) }
    // (правка 1166) копия слоя получает копию своего приклеенного звука
    if (src.audioClipKey) {
      const copyAudio = copyGluedAudio(src.audioClipKey, { layer: copy.key })
      if (copyAudio) copy.audioClipKey = copyAudio
      else copy.muted = true
    }
    setLayers((prev) => [...prev, copy])
    selectClip('layer', copy.key)
  }, [pushHistory, layerLen, selectClip, copyGluedAudio])

  /** (правка 874) импорт звука с диска (POST /api/montage/audio) + клип на ряд track по плейхеду */
  const importAndAddAudio = useCallback(
    async (fileObj: File, at?: number, track?: number) => {
      if (audiosRef.current.length >= MAX_AUDIO_CLIPS) {
        showToast(`Не более ${MAX_AUDIO_CLIPS} аудиоклипов`, 'error')
        return
      }
      const fd = new FormData()
      fd.append('file', fileObj)
      try {
        const res = await fetch('/api/montage/audio', { method: 'POST', body: fd })
        const data = await res.json().catch(() => ({}))
        if (!res.ok || typeof data?.file !== 'string') {
          showToast(String(data?.error || 'Не удалось импортировать аудио'), 'error')
          return
        }
        pushHistory()
        // (правка 880) без явной дорожки ставим клип на первую аудиодорожку, где
        // он ни с чем не пересекается; если все заняты — заводим новую
        const start = Math.max(0, at ?? seqTRef.current)
        const dur = Number.isFinite(data.duration) ? data.duration : 0
        let trk: number
        if (track != null) {
          trk = Math.min(MAX_TRACKS, Math.max(1, track))
        } else {
          const maxT = Math.min(MAX_TRACKS, Math.max(audioTracks, audiosRef.current.reduce((m, a) => Math.max(m, a.track), 0)))
          const busy = (t: number) => audiosRef.current.some((a) =>
            a.track === t && start < a.at + audioLen(a) - 0.01 && start + (dur || 1e9) > a.at + 0.01)
          let free = 0
          for (let t = 1; t <= maxT; t++) if (!busy(t)) { free = t; break }
          trk = free || Math.min(MAX_TRACKS, maxT + 1)
        }
        const clip: AudioClip = {
          key: newAudioKey(), file: data.file, name: typeof data.name === 'string' ? data.name : fileObj.name,
          url: typeof data.url === 'string' ? data.url : `/api/montage/audio?f=${encodeURIComponent(data.file)}`,
          at: start, track: trk,
          trimStart: 0, trimEnd: 0, vol: 100, fadeIn: 0, fadeOut: 0,
          duration: dur,
        }
        setAudios((prev) => [...prev, clip])
        setAudioTracks((cur) => Math.max(cur, trk))
        setSelectedAudioKey(clip.key)
        setSelectedKey(null)
        setSelectedLayerKey(null)
      } catch (e) {
        showToast(`Импорт аудио не удался: ${e instanceof Error ? e.message : String(e)}`, 'error')
      }
    },
    [audioTracks, audioLen, pushHistory],
  )

  const removeAudioClip = useCallback((key: string) => {
    pushHistory()
    // (правка 1165) удаляем звук целиком: звук видеоклипа обратно не включаем
    dropAudioClips(new Set([key]))
  }, [pushHistory, dropAudioClips])

  /**
   * (правка 1064) ПКМ по таймлайну: клип под курсором → контекстное меню
   * (отделить/присоединить аудио, удалить). Точка берётся через
   * elementFromPoint: меню открывается и из contextmenu, и из отпускания ПКМ.
   */
  const openClipMenuAt = useCallback((x: number, y: number, hint?: Element | null) => {
    // один right-click может прийти и как contextmenu, и как pointerup
    const now = Date.now()
    const last = ctxOpenedRef.current
    if (last && now - last.t < 500 && Math.abs(last.x - x) < 8 && Math.abs(last.y - y) < 8) return
    ctxOpenedRef.current = { x, y, t: now }

    // элемент под курсором: сначала hit-test по точке (при захвате указателя
    // event.target может быть сам скроллер), затем цель события
    const cands: HTMLElement[] = []
    const efp = document.elementFromPoint(x, y) as HTMLElement | null
    if (efp) cands.push(efp)
    if (hint instanceof HTMLElement && hint !== efp) cands.push(hint)
    if (!cands.length) return

    const sel = selSetRef.current
    const clipEl = cands.map((c) => c.closest('[data-clip]') as HTMLElement | null).find(Boolean)
    const clipKey = clipEl?.dataset.clip
    if (clipKey) {
      const shot = shotsRef.current.find((s) => s.key === clipKey)
      if (!shot) return
      // (правка 1064) если клип уже в выделении — не перевыделяем: иначе снимем
      // выделенный аудиоклип, а именно пара «видео + аудио» и нужна для «Присоединить»
      if (!sel.shot.has(clipKey)) selectClip('shot', clipKey)
      const items: CtxMenuItem[] = []
      if (!shot.audioClipKey) {
        items.push({
          id: 'detach',
          label: tt("Отделить аудио"),
          hint: shot.hasAudio === false ? tt("в клипе нет звука") : tt("на отдельную дорожку"),
          disabled: shot.hasAudio === false,
          run: () => void detachAudio(clipKey),
        })
      } else {
        items.push({
          id: 'unglue',
          label: tt("Разъединить аудио"),
          hint: tt("звук останется на своей дорожке"),
          run: () => unglueAudio(clipKey),
        })
      }
      const audioSel = Array.from(sel.audio)
      if (audioSel.length === 1 && audioSel[0] !== shot.audioClipKey) {
        const a = audiosRef.current.find((x) => x.key === audioSel[0])
        if (a) {
          items.push({
            id: 'attach',
            label: tt("Присоединить аудио"),
            hint: a.name.length > 16 ? `${a.name.slice(0, 16)}…` : a.name,
            run: () => glueAudio(clipKey, a.key),
          })
        }
      }
      items.push({ id: 'remove', label: tt("Удалить клип"), danger: true, run: () => removeShot(clipKey) })
      openCtxMenuAt(x, y, items)
      return
    }

    // (правка 1074) клипы на дорожках V2..Vn: раньше у них не было data-атрибута,
    // поэтому right-click по слою не находил клип и меню вообще не появлялось.
    const layerEl = cands.map((c) => c.closest('[data-layer-key]') as HTMLElement | null).find(Boolean)
    const layerKey = layerEl?.dataset.layerKey
    if (layerKey) {
      const l = layersRef.current.find((x) => x.key === layerKey)
      if (!l) return
      if (!sel.layer.has(layerKey)) selectClip('layer', layerKey)
      const items: CtxMenuItem[] = [
        {
          id: 'hide',
          label: l.hidden ? tt("Показать клип") : tt("Скрыть клип"),
          hint: tt("дорожка V{{p1}}", { p1: (l.track ?? 0) + 1 }),
          run: () => { pushHistory(); patchLayer(layerKey, { hidden: !l.hidden }) },
        },
        // (правка 1166) звук слоя — такой же отдельный клип на A-дорожке, как у
        // базы: меню управляет им (вынести / разъединить), а не mute слоя
        !l.audioClipKey
          ? {
              id: 'detach',
              label: tt("Отделить аудио"),
              hint: l.hasAudio === false ? tt("в клипе нет звука") : tt("на отдельную дорожку"),
              disabled: l.hasAudio === false || (l.speed || 1) !== 1,
              run: () => void detachLayerAudio(layerKey),
            }
          : {
              id: 'unglue',
              label: tt("Разъединить аудио"),
              hint: tt("звук останется на своей дорожке"),
              run: () => unglueLayerAudio(layerKey),
            },
      ]
      const audioSel = Array.from(sel.audio)
      if (audioSel.length === 1 && audioSel[0] !== l.audioClipKey) {
        const a = audiosRef.current.find((x) => x.key === audioSel[0])
        if (a) {
          items.push({
            id: 'attach',
            label: tt("Присоединить аудио"),
            hint: a.name.length > 16 ? `${a.name.slice(0, 16)}…` : a.name,
            run: () => glueLayerAudio(layerKey, a.key),
          })
        }
      }
      items.push({ id: 'remove', label: tt("Удалить клип"), danger: true, run: () => removeLayerClip(layerKey) })
      openCtxMenuAt(x, y, items)
      return
    }

    const audioEl = cands.map((c) => c.closest('[data-audio-key]') as HTMLElement | null).find(Boolean)
    const audioKey = audioEl?.dataset.audioKey
    if (audioKey) {
      const a = audiosRef.current.find((x2) => x2.key === audioKey)
      if (!a) return
      if (!sel.audio.has(audioKey)) selectClip('audio', audioKey)
      const items: CtxMenuItem[] = []
      const shotSel = Array.from(sel.shot)
      if (shotSel.length === 1 && shotSel[0] !== a.fromShotKey) {
        const s = shotsRef.current.find((x2) => x2.key === shotSel[0])
        if (s) {
          items.push({
            id: 'attach',
            label: tt("Присоединить аудио"),
            hint: s.name.length > 16 ? `${s.name.slice(0, 16)}…` : s.name,
            run: () => glueAudio(s.key, audioKey),
          })
        }
      }
      if (a.fromShotKey) {
        items.push({
          id: 'unglue',
          label: tt("Разъединить аудио"),
          hint: tt("звук останется на своей дорожке"),
          run: () => unglueAudio(a.fromShotKey as string),
        })
      }
      // (правка 1166) тот же выбор для слоя V2+: приклеить звук к нему или
      // снять привязку, если он уже приклеен
      const layerSel = Array.from(sel.layer)
      if (!shotSel.length && layerSel.length === 1 && layerSel[0] !== a.fromLayerKey) {
        const l2 = layersRef.current.find((x2) => x2.key === layerSel[0])
        if (l2) {
          items.push({
            id: 'attach',
            label: tt("Присоединить аудио"),
            hint: l2.name.length > 16 ? `${l2.name.slice(0, 16)}…` : l2.name,
            run: () => glueLayerAudio(l2.key, audioKey),
          })
        }
      }
      if (a.fromLayerKey) {
        items.push({
          id: 'unglue',
          label: tt("Разъединить аудио"),
          hint: tt("звук останется на своей дорожке"),
          run: () => unglueLayerAudio(a.fromLayerKey as string),
        })
      }
      items.push({ id: 'remove', label: tt("Удалить аудио"), danger: true, run: () => removeAudioClip(audioKey) })
      openCtxMenuAt(x, y, items)
    }
  }, [selectClip, openCtxMenuAt, glueAudio, unglueAudio, detachAudio, glueLayerAudio, unglueLayerAudio, detachLayerAudio, removeShot, removeAudioClip, removeLayerClip, patchLayer, pushHistory, tt])

  useEffect(() => { openClipMenuAtRef.current = openClipMenuAt }, [openClipMenuAt])

  /** (правка 1064) React-путь того же меню (нативный contextmenu на таймлайне) */
  const onTimelineContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    if (panMovedRef.current) { panMovedRef.current = false; return }
    openClipMenuAt(e.clientX, e.clientY, e.target as Element | null)
  }, [openClipMenuAt])

  /**
   * (правка 1094) React-путь для отдельного элемента клипа (база, слой, аудио).
   * Нативный слушатель скроллера тоже получает это событие, но дубль отсекает
   * защита в openClipMenuAt. Через ref, чтобы обработчик не «протухал», пока
   * слушатель скроллера навешан один раз.
   */
  const onClipContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    if (panMovedRef.current) { panMovedRef.current = false; return }
    openClipMenuAtRef.current?.(e.clientX, e.clientY, e.currentTarget)
  }, [])

  /** (правка 899) удалить все выделенные клипы (группу) сразу, одним снимком истории;
   *  база — без ripple: освободившееся место каждого удалённого клипа переходит
   *  следующему по позиции клипу */
  const deleteSelectedClips = useCallback(() => {
    const sel = selSetRef.current
    if (!sel.shot.size && !sel.layer.size && !sel.audio.size) return false
    pushHistory()
    stopSeq(false)
    if (sel.shot.size) {
      setShots((prev) => {
        let out = prev
        for (const k of sel.shot) {
          const i = out.findIndex((s) => s.key === k)
          if (i < 0) continue
          const gone = out[i]
          const rg = effRange(gone)
          const space = Math.max(0, (gone.gap ?? 0) + (rg.end - rg.start) / shotSpeed(gone))
          const next = out.filter((s) => s.key !== k)
          if (space > 0.001 && i < next.length) {
            const g = +((next[i].gap ?? 0) + space).toFixed(3)
            next[i] = { ...next[i], gap: g < 0.01 ? undefined : g }
          }
          out = next
        }
        return out
      })
    }
    if (sel.layer.size) setLayers((prev) => prev.filter((l) => !sel.layer.has(l.key)))
    // (правка 1064, 1123, 1165, 1166) Приклеенный звук — часть клипа: удаляя
    // видеоклипы (базы V1 или слоёв V2+), их связанные аудиоклипы тоже убираем
    // с дорожки, а не оставляем сиротами посреди таймлайна.
    // (правка 1165) И наоборот: удаляя аудиоклипы, звук видеоклипам НЕ
    // возвращаем — удалил звук на A-дорожке значит остался без звука.
    if (sel.shot.size) {
      const linked = gluedAudioKeys('shot', sel.shot)
      if (linked.size) dropAudioClips(linked)
    }
    if (sel.layer.size) {
      const linked = gluedAudioKeys('layer', sel.layer)
      if (linked.size) dropAudioClips(linked)
    }
    if (sel.audio.size) dropAudioClips(sel.audio)
    setSelectedKey(null)
    setSelectedLayerKey(null)
    setSelectedAudioKey(null)
    setSelExtra({ shot: [], layer: [], audio: [] })
    return true
  }, [stopSeq, pushHistory, dropAudioClips, gluedAudioKeys])

  /**
   * (правка 883) удаление видеодорожки:
   * - t >= 1 (V2, V3…): удаляет клипы этой дорожки, сдвигает верхние дорожки (track > t)
   *   на 1 вниз и уменьшает число открытых дорожек на 1;
   * - t === 0 (V1, когда есть V2+): удаляет V1, переносит клипы V2 (track === 1) на V1
   *   с сохранением их позиций на шкале и сдвигает остальные дорожки вниз.
   */
  const removeVideoTrack = useCallback((t: number) => {
    const rowsNow = Math.max(layerTracksRef.current, layersRef.current.reduce((m, l) => Math.max(m, l.track), 0))
    if (t <= 0) {
      if (rowsNow <= 0) {
        if (!shotsRef.current.length) return
        pushHistory()
        stopSeq(false)
        // (правка 1166) чистим и приклеенные к этим клипам звуки
        const linked = gluedAudioKeys('shot', new Set(shotsRef.current.map((s) => s.key)))
        setShots([])
        if (linked.size) dropAudioClips(linked)
        setSelectedKey(null)
        setResult(null)
        showToast('Дорожка V1 очищена')
        return
      }
      pushHistory()
      stopSeq(false)
      setResult(null)
      const v2Clips = layersRef.current
        .filter((l) => l.track === 1)
        .sort((a, b) => a.at - b.at)
      let prevEnd = 0
      const promoted: MontageShot[] = []
      // (правка 1166) приклеенный звук слоя переводится на новый клип базы
      const carryTo = new Map<string, string>()
      for (const l of v2Clips) {
        const start = Math.max(prevEnd, l.at)
        const len = layerLen(l)
        const gap = Math.max(0, +(start - prevEnd).toFixed(3))
        prevEnd = start + len
        const shotKey = newShotKey()
        const carry = gluedAudioOf({ layer: l.key })
        if (carry) carryTo.set(carry.key, shotKey)
        promoted.push({
          key: shotKey,
          filename: l.filename,
          subfolder: l.subfolder || '',
          url: l.url,
          name: l.name,
          trimStart: l.trimStart > 0.001 ? l.trimStart.toFixed(3) : '',
          trimEnd: l.trimEnd > 0.001 ? l.trimEnd.toFixed(3) : '',
          duration: l.duration,
          vol: carry ? undefined : l.vol,
          fadeIn: carry ? undefined : l.fadeIn,
          fadeOut: carry ? undefined : l.fadeOut,
          speed: l.speed,
          fx: l.fx,
          gap: gap < 0.01 ? undefined : gap,
          hasAudio: l.hasAudio,
          muted: carry ? true : l.muted,
          audioClipKey: carry?.key,
        })
      }
      setShots(promoted)
      if (carryTo.size) {
        setAudios((prev) =>
          prev.map((a) => (carryTo.has(a.key) ? { ...a, fromLayerKey: undefined, fromShotKey: carryTo.get(a.key) } : a)),
        )
      }
      setLayers((prev) => prev.filter((l) => l.track > 1).map((l) => ({ ...l, track: l.track - 1 })))
      setLayerTracks(Math.max(0, rowsNow - 1))
      setSelectedKey(null)
      setSelectedLayerKey(null)
      showToast('Удалена видеодорожка V1')
      return
    }
    if (t > rowsNow) return
    pushHistory()
    stopSeq(false)
    setResult(null)
    const removedKeys = new Set(layersRef.current.filter((l) => l.track === t).map((l) => l.key))
    // (правка 1166) приклеенный звук удалённых клипов слоя уходит вместе с ними
    const linked = gluedAudioKeys('layer', removedKeys)
    if (linked.size) dropAudioClips(linked)
    setLayers((prev) =>
      prev
        .filter((l) => l.track !== t)
        .map((l) => (l.track > t ? { ...l, track: l.track - 1 } : l)),
    )
    setLayerTracks(Math.max(0, rowsNow - 1))
    setSelectedLayerKey((cur) => (cur && removedKeys.has(cur) ? null : cur))
    showToast(`Удалена видеодорожка V${t + 1}`)
  }, [pushHistory, stopSeq, layerLen, gluedAudioKeys, gluedAudioOf, dropAudioClips])

  /**
   * (правка 883) удаление аудиодорожки A{t}: убирает её клипы, сдвигает
   * дорожки с номером > t на 1 вверх и уменьшает число аудиодорожек на 1.
   */
  const removeAudioTrack = useCallback((t: number) => {
    const rowsNow = Math.max(audioTracksRef.current, audiosRef.current.reduce((m, a) => Math.max(m, a.track), 0))
    if (t < 1 || t > rowsNow) return
    pushHistory()
    stopSeq(false)
    setResult(null)
    const removedKeys = new Set(audiosRef.current.filter((a) => a.track === t).map((a) => a.key))
    setAudios((prev) =>
      prev
        .filter((a) => a.track !== t)
        .map((a) => (a.track > t ? { ...a, track: a.track - 1 } : a)),
    )
    // (правка 1165) У клипов, чей звук стоял на этой дорожке, снимаем ссылку —
    // но звук им НЕ возвращаем: удалённая дорожка означает «звука нет».
    clearAudioLinks(removedKeys)
    setAudioTracks(Math.max(0, rowsNow - 1))
    setSelectedAudioKey((cur) => (cur && removedKeys.has(cur) ? null : cur))
    showToast(`Удалена аудиодорожка A${t}`)
  }, [pushHistory, stopSeq, clearAudioLinks])

  const duplicateAudioClip = useCallback((key: string) => {
    const src = audiosRef.current.find((a) => a.key === key)
    if (!src) return
    if (audiosRef.current.length >= MAX_AUDIO_CLIPS) {
      showToast(`Не более ${MAX_AUDIO_CLIPS} аудиоклипов`, 'error')
      return
    }
    pushHistory()
    const copy: AudioClip = { ...src, key: newAudioKey(), at: src.at + audioLen(src) }
    setAudios((prev) => [...prev, copy])
    selectClip('audio', copy.key)
  }, [pushHistory, audioLen, selectClip])

  /**
   * Превью на весь экран (F). (правка 720 v11) В кадре окна с невидимым
   * заголовком (titleBarStyle hidden) нативный requestFullscreen в Electron
   * срабатывает через раз, поэтому полный экран делаем CSS-оверлеем на весь
   * вьюпорт (тот же прием, что в video-lightbox). (правки 868, 869) сам оверлей
   * таскбар не прячет — настоящий фулскрин окна включает общий хук
   * useFsFullscreen (Electron-мост / браузерный Fullscreen API).
   */

  // (правка 859) обновление эффектов выбранного клипа и копирование между клипами
  // (правка 876) цель панели «Эффекты»: выделенный слой важнее базового клипа
  // (та же очерёдность, что в панели свойств и у хоткеев Del/D)
  const fxTarget: (MontageShot | LayerClip) | null = selectedLayer || selected
  const updateSelectedFx = useCallback((patch: Partial<ShotFx> | ((prev: ShotFx) => ShotFx)) => {
    const apply = <T extends { fx?: ShotFx }>(x: T): T => {
      const cur = x.fx || {}
      const nextFx = typeof patch === 'function' ? patch(cur) : { ...cur, ...patch }
      return { ...x, fx: nextFx }
    }
    if (selectedLayerKey) {
      setLayers((prev) => prev.map((x) => (x.key === selectedLayerKey ? apply(x) : x)))
    } else if (selectedKey) {
      setShots((prev) => prev.map((x) => (x.key === selectedKey ? apply(x) : x)))
    }
  }, [selectedKey, selectedLayerKey])

  const resetSelectedFx = useCallback(() => {
    if (selectedLayerKey) {
      pushHistory()
      setLayers((prev) => prev.map((x) => (x.key === selectedLayerKey ? { ...x, fx: undefined } : x)))
      showToast('Эффекты слоя сброшены')
    } else if (selectedKey) {
      pushHistory()
      setShots((prev) => prev.map((x) => (x.key === selectedKey ? { ...x, fx: undefined } : x)))
      showToast('Эффекты клипа сброшены')
    }
  }, [selectedKey, selectedLayerKey, pushHistory])

  const applyFxToTargets = useCallback((sourceFx: ShotFx | undefined, targetKeys: string[], label: string) => {
    if (!targetKeys.length) return
    pushHistory()
    const targetSet = new Set(targetKeys)
    // (правка 876) ключи могут быть у клипов базы и у слоёв — обновляем и тех, и других
    setShots((prev) =>
      prev.map((x) => (targetSet.has(x.key) ? { ...x, fx: hasFx(sourceFx) ? cloneFx(sourceFx) : undefined } : x)),
    )
    setLayers((prev) =>
      prev.map((x) => (targetSet.has(x.key) ? { ...x, fx: hasFx(sourceFx) ? cloneFx(sourceFx) : undefined } : x)),
    )
    showToast(label)
  }, [pushHistory])

  // (правка 859, 884, 910) анимированный киношный шум в превью: 24 кадра/с
  // сдвигает тайл зерна; учитывает общий/поэффектный байпас и слои V2+.
  const activePreviewKey = !result ? (previewVolKeyRef.current ?? bufShotKeyRef.current[buf] ?? selectedKey) : null
  const activePreviewShot = activePreviewKey ? shots.find((s) => s.key === activePreviewKey) ?? selected : selected
  // (правка 886, 910) источник киношного шума — ПО КАЖДОМУ видимому клипу.
  //
  // В рендере (ffmpeg) зерно применяется к каждому клипу отдельно, поэтому и в
  // превью рисуем по оверлею на клип (правило — в src/lib/montage-grain.ts):
  //   • раньше единственный оверлей был закрыт условием `!inGap`, а inGap
  //     считается только по базовой дорожке — слой V2+ над пустым местом базы
  //     играл без шума вообще;
  //   • шум нижнего слоя терялся, если верхний слой без шума: источником
  //     считался только САМЫЙ верхний видимый слой.
  // Порядок отрисовки — как у видео: база z=1 (под слоями), слой — 5+track.
  const grainOverlays = useMemo(() => {
    if (result) return []
    return collectGrainOverlays({
      playT,
      inGap,
      baseGrain: effectiveFx(activePreviewShot?.fx)?.grain ?? 0,
      layers: layers.map((l) => ({
        key: l.key,
        track: l.track,
        at: l.at,
        len: layerLen(l),
        hidden: l.hidden,
        grain: effectiveFx(l.fx)?.grain ?? 0,
      })),
    })
  }, [result, activePreviewShot, inGap, layers, playT, layerLen])
  /* (правка 1235) зерно на таймлайне меняет профиль кодирования сборки, поэтому
     «Высокое (CRF 18)» в панели — это про тихий таймлайн; при шуме рендер берёт
     зерновой профиль. Показываем это честно, иначе пользователь не понимает,
     почему файл не похож на превью. */
  const hasGrainFx = useMemo(
    () => timelineHasGrain(shots.map((s) => effectiveFx(s.fx)), layers.map((l) => effectiveFx(l.fx))),
    [shots, layers],
  )
  useEffect(() => {
    if (!grainOverlays.length) return
    const iv = setInterval(() => {
      const box = grainOverlayRef.current
      if (!box) return
      const ox = Math.floor(Math.random() * 160)
      const oy = Math.floor(Math.random() * 160)
      // Один сдвиг на кадр для всех оверлеев — зерно «одной плёнки», а не разное.
      for (const el of Array.from(box.children)) {
        ;(el as HTMLElement).style.backgroundPosition = `${ox}px ${oy}px`
      }
    }, 42)
    return () => clearInterval(iv)
  }, [grainOverlays.length])

  // пробел = play/pause, стрелки = шаг ±0.1 с, «,»/«.» = кадр назад/вперёд,
  // S = разрез, D = дубликат, F = полный экран (Esc — выход), Alt+стрелки =
  // сдвинуть клип в последовательности, Del = убрать выделенный,
  // Ctrl+Z / Ctrl+Shift+Z (Ctrl+Y) = отмена/повтор (кроме полей ввода)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null
      const tag = el?.tagName ?? ''
      const inputType = tag === 'INPUT' ? ((el as HTMLInputElement).type || 'text').toLowerCase() : ''
      // (правка 865) «текстовые» поля забирают все клавиши: там пробел — это
      // пробел, а не воспроизведение. Ползунки/чекбоксы/кнопки к ним не относятся.
      const isTextEntry =
        tag === 'TEXTAREA' ||
        (tag === 'INPUT' && !['range', 'checkbox', 'radio', 'button', 'submit', 'reset', 'color', 'file'].includes(inputType)) ||
        !!el?.isContentEditable
      if (isTextEntry) return
      // (правка 865) пробел = play/pause ВСЕГДА, даже если фокус остался на
      // кнопке или ползунке после клика: раньше срабатывало родное действие
      // (кнопка нажималась заново, селект открывался), а воспроизведение нет.
      if (e.code === 'Space' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault()
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
        togglePlay()
        return
      }
      if (e.key === 'Escape') {
        if (isFs) {
          e.preventDefault()
          setIsFs(false)
        }
        return
      }
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        const k = e.key.toLowerCase()
        if (k === 'z' || k === 'я') {
          e.preventDefault()
          if (e.shiftKey) redo()
          else undo()
        } else if (k === 'y' || k === 'н') {
          e.preventDefault()
          redo()
        }
        return
      }
      if (!seqRef.current.length && !layersRef.current.length && !audiosRef.current.length) return
      if (e.altKey && e.key === 'ArrowLeft') {
        e.preventDefault()
        moveShot(selectedKey, -1)
      } else if (e.altKey && e.key === 'ArrowRight') {
        e.preventDefault()
        moveShot(selectedKey, 1)
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault()
        scrubBy(-0.1)
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        scrubBy(0.1)
      } else if ([',', '<', 'б', 'Б'].includes(e.key)) {
        e.preventDefault()
        // (правка 853) шаг кадром — по частоте секвенции (0 = 24, как в рендере)
        scrubBy(-1 / (seqSet.fps || 24))
      } else if (['.', '>', 'ю', 'Ю'].includes(e.key)) {
        e.preventDefault()
        scrubBy(1 / (seqSet.fps || 24))
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        // (правка 874, 899) удаляем выделение: слой, аудио или базовый клип;
        // если выделена группа (Ctrl/Shift+клик) — удаляем всю группу сразу
        if (deleteSelectedClips()) e.preventDefault()
      } else if (['s', 'S', 'ы', 'Ы'].includes(e.key)) {
        e.preventDefault()
        splitAtPlayhead()
      } else if (['d', 'D', 'в', 'В'].includes(e.key)) {
        // (правка 874) дубликат выделенного клипа любого типа
        if (selectedLayerKey) {
          e.preventDefault()
          duplicateLayerClip(selectedLayerKey)
        } else if (selectedAudioKey) {
          e.preventDefault()
          duplicateAudioClip(selectedAudioKey)
        } else if (selectedKey) {
          e.preventDefault()
          duplicateShot(selectedKey)
        }
      } else if (['f', 'F', 'а', 'А'].includes(e.key)) {
        e.preventDefault()
        toggleFullscreen()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [
    togglePlay, scrubBy, selectedKey, selectedLayerKey, selectedAudioKey,
    deleteSelectedClips, splitAtPlayhead, duplicateShot,
    duplicateLayerClip, duplicateAudioClip, toggleFullscreen, moveShot, undo, redo, isFs, seqSet.fps,
  ])

  /**
   * (правка 884) подрезка шота на V1:
   * - при сжатии от начала (side === 'start') начальная граница перемещается вправо
   *   (пауза gap перед клипом увеличивается на величину подрезки), конечная граница
   *   клипа остаётся на месте, и все следующие клипы остаются на своих местах;
   * - при сжатии с конца (side === 'end') пауза перед следующим клипом компенсирует
   *   изменение длины, чтобы остальные клипы после этого тоже оставались на местах.
   */
  const setTrim = useCallback((key: string, side: 'start' | 'end', value: number, dur: number) => {
    setShots((prev) => {
      const idx = prev.findIndex((s) => s.key === key)
      if (idx < 0) return prev
      const s = prev[idx]
      const r = effRange(s)
      const sp = shotSpeed(s)
      const next = [...prev]
      if (side === 'start') {
        const oldGap = Math.max(0, typeof s.gap === 'number' && Number.isFinite(s.gap) ? s.gap : 0)
        const minSt = idx > 0 ? Math.max(0, r.start - oldGap * sp) : 0
        const st = Math.max(minSt, Math.min(value, (dur || r.end) - 0.1))
        const deltaTimeline = (st - r.start) / sp
        const newGap = Math.max(0, +(oldGap + deltaTimeline).toFixed(3))
        next[idx] = {
          ...s,
          trimStart: st <= 0.001 ? '' : st.toFixed(2),
          gap: newGap < 0.01 ? undefined : newGap,
        }
        return next
      }
      const hasNext = idx + 1 < next.length
      const nextShot = hasNext ? next[idx + 1] : null
      const nextGap0 = nextShot ? Math.max(0, typeof nextShot.gap === 'number' && Number.isFinite(nextShot.gap) ? nextShot.gap : 0) : 0
      const maxEn = hasNext
        ? Math.min(dur || Number.POSITIVE_INFINITY, r.end + nextGap0 * sp)
        : (dur || Number.POSITIVE_INFINITY)
      const en = Math.min(Math.max(value, r.start + 0.1), maxEn)
      const deltaLen = (en - r.end) / sp
      next[idx] = {
        ...s,
        trimEnd: dur && en >= dur - 0.01 ? '' : en.toFixed(2),
      }
      if (hasNext && nextShot) {
        const newNextGap = Math.max(0, +(nextGap0 - deltaLen).toFixed(3))
        next[idx + 1] = {
          ...nextShot,
          gap: newNextGap < 0.01 ? undefined : newNextGap,
        }
      }
      return next
    })
  }, [])

  const visibleLayers = useMemo(() => layers.filter((l) => !l.hidden), [layers])
  const renderClipCount = shots.length + visibleLayers.length
  const runRender = useCallback(async () => {
    if (!renderClipCount || rendering) return
    // (правка 720 v11) правки в полях свойств не имеют своей точки снимка —
    // сохраняем перед ними историю на ходу (кнопка «Собрать» нажимается редко)
    // (правка 844) снимок кладём руками и при НЕудачной сборке снимаем его:
    // иначе после любой ошибки Ctrl+Z «срабатывает вхолостую»
    const histSnap: HistSnap = {
      shots: shotsRef.current.map((s) => ({ ...s })),
      layers: layersRef.current.map((l) => ({ ...l })),
      audios: audiosRef.current.map((a) => ({ ...a })),
    }
    undoRef.current.push(histSnap)
    if (undoRef.current.length > 50) undoRef.current.shift()
    redoRef.current = []
    setHistTick((v) => v + 1)
    const dropHistSnapshot = () => {
      const i = undoRef.current.indexOf(histSnap)
      if (i >= 0) undoRef.current.splice(i, 1)
      setHistTick((v) => v + 1)
    }
    stopSeq(false)
    setRendering(true)
    setResult(null)
    try {
      const res = await fetch('/api/montage/render', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          inputs: shots.map((s) => {
            const r = effRange(s)
            const hasStart = parseSec(s.trimStart) != null && r.start > 0.001
            const hasEnd = parseSec(s.trimEnd) != null && (!s.duration || r.end < s.duration - 0.01)
            return {
              name: s.filename,
              subfolder: s.subfolder || undefined,
              trimStart: hasStart ? +r.start.toFixed(3) : undefined,
              trimEnd: hasEnd ? +r.end.toFixed(3) : undefined,
              // (правка 1064) звук клипа отделён на аудиодорожку — свой звук молчит
              vol: s.muted ? 0 : (s.vol ?? 1),
              fadeIn: s.fadeIn || undefined,
              fadeOut: s.fadeOut || undefined,
              // (правка 850, 859, 860) скорость, эффекты и пауза (gap) перед клипом
              speed: s.speed && s.speed !== 1 ? shotSpeed(s) : undefined,
              fx: hasFx(s.fx) ? s.fx : undefined,
              gap: s.gap && s.gap >= 0.02 ? +s.gap.toFixed(3) : undefined,
            }
          }),
          // (правка 1122) masterVol (громкость превью на таймлайне) в рендер
          // НЕ отправляем: она влияет только на прослушивание в монтажке.
          // (правка 874) видео-слои: трек от 0 (первый над базой), подрезка конца —
          // АБСОЛЮТНАЯ секунда конца исходника (бэкенд делает trim=start:end)
          layers: visibleLayers
            .map((l) => ({
              name: l.filename,
              subfolder: l.subfolder || undefined,
              at: +l.at.toFixed(3),
              track: Math.max(0, l.track - 1),
              trimStart: l.trimStart > 0.001 ? +l.trimStart.toFixed(3) : undefined,
              trimEnd:
                l.duration > 0 && l.trimEnd > 0.001 ? +Math.max(0.05, l.duration - l.trimEnd).toFixed(3) : undefined,
              speed: l.speed !== 1 ? l.speed : undefined,
              fit: l.fit,
              // (правка 876) эффекты слоя едут в рендер так же, как у базовых клипов
              fx: hasFx(l.fx) ? l.fx : undefined,
              // (правка 877) звук слоя: громкость/фейды; muted = vol 0
              vol: l.muted ? 0 : (l.vol ?? 1),
              fadeIn: (l.fadeIn || 0) > 0.04 ? +l.fadeIn!.toFixed(2) : undefined,
              fadeOut: (l.fadeOut || 0) > 0.04 ? +l.fadeOut!.toFixed(2) : undefined,
            })),
          // (правка 874) аудиоклипы звуковых дорожек (muted не едут в микс)
          audios: audios
            .filter((a) => !a.muted)
            .map((a) => ({
              file: a.file,
              at: +a.at.toFixed(3),
              trimStart: a.trimStart > 0.001 ? +a.trimStart.toFixed(3) : undefined,
              trimEnd:
                a.duration > 0 && a.trimEnd > 0.001 ? +Math.max(0.05, a.duration - a.trimEnd).toFixed(3) : undefined,
              vol: (a.vol ?? 100) / 100,
              fadeIn: a.fadeIn > 0.04 ? +a.fadeIn.toFixed(2) : undefined,
              fadeOut: a.fadeOut > 0.04 ? +a.fadeOut.toFixed(2) : undefined,
            })),
          // (правка 850) настройки секвенции (правка 846 бэкенда)
          seq: seqSet,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        dropHistSnapshot()
        showToast(String(data?.error || 'Не удалось собрать видео'), 'error')
        return
      }
      setResult({ filename: data.filename, url: data.url })
      showToast(`Видео собрано: ${data.filename}`, 'success')
      notifyGenerationDone() // (правка 1113) — звук завершения сборки
      bump()
    } catch (e) {
      dropHistSnapshot()
      showToast(`Ошибка сборки: ${e instanceof Error ? e.message : String(e)}`, 'error')
    } finally {
      setRendering(false)
    }
  }, [shots, visibleLayers, audios, renderClipCount, seqSet, rendering, bump, stopSeq])

  // (правка 845) пока идёт сборка, опрашиваем GET /api/montage/render: там
  // прогресс ffmpeg (-progress pipe:1) — без этого «Сборка…» висит без индикатора
  useEffect(() => {
    if (!rendering) {
      setRenderPct(null)
      return
    }
    let stop = false
    const poll = async () => {
      try {
        const d = await (await fetch('/api/montage/render')).json()
        const p = d?.progress?.pct
        if (!stop && typeof p === 'number') setRenderPct(p)
      } catch { /* сервер перезапустили — дождёмся следующего тика */ }
    }
    poll()
    const iv = setInterval(poll, 800)
    return () => {
      stop = true
      clearInterval(iv)
    }
  }, [rendering])

  /** индекс вставки под курсором */
  const computeDropIdx = useCallback((clientX: number): number => {
    const track = trackRef.current
    if (!track) return shots.length
    const blocks = Array.from(track.querySelectorAll<HTMLElement>('[data-clip]'))
    for (let i = 0; i < blocks.length; i++) {
      const r = blocks[i].getBoundingClientRect()
      if (clientX < r.left + r.width / 2) return i
    }
    return blocks.length
  }, [shots.length])

  const onTimelineDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    const d = dragRef.current
    const idx = computeDropIdx(e.clientX)
    setDropIdx(null)
    dragRef.current = null
    const el = e.target as HTMLElement | null
    const trackEl = trackRef.current
    const atX = trackEl ? Math.max(0, (e.clientX - trackEl.getBoundingClientRect().left) / ppsRef.current) : seqTRef.current
    // (правка 874) сброс на ряд видео-слоя: файл галереи -> клип слоя на этом треке
    const lRow = el?.closest('[data-layer-row]') as HTMLElement | null
    if (lRow) {
      if (d?.kind === 'gallery') addLayerClip(d.file, atX, Number(lRow.dataset.layerRow) || 1)
      return
    }
    // (правка 874) сброс на аудиоряд: аудиофайл прямо из проводника (или dragRef не галерея — игнор)
    const aRow = el?.closest('[data-audio-row]') as HTMLElement | null
    if (aRow) {
      const files = Array.from(e.dataTransfer?.files || [])
      const f0 = files.find((x) => x.type.startsWith('audio/') || /\.(mp3|wav|m4a|aac|ogg|oga|flac|opus|wma|mka|mp2)$/i.test(x.name))
      if (f0) void importAndAddAudio(f0, atX, Number(aRow.dataset.audioRow) || 1)
      return
    }
    // (правка 974) видеофайл из проводника — на видео-дорожку таймлайна
    const files = Array.from(e.dataTransfer?.files || [])
    const fVideo = files.find((x) => x.type.startsWith('video/') || /\.(mp4|mov|webm|mkv|avi|m4v|wmv|flv|ts|mts|m2ts|3gp|mpg|mpeg)$/i.test(x.name))
    if (!d && fVideo) {
      void importAndAddVideo(fVideo, idx)
      return
    }
    if (!d) return
    if (d.kind === 'gallery') {
      addShot(d.file, idx)
      return
    }
    if (d.kind !== 'move') return // (правка 874) слои/аудио двигаются pointer-drag'ом внутри своих рядов
    pushHistory()
    setShots((prev) => {
      const from = prev.findIndex((s) => s.key === d.key)
      if (from < 0) return prev
      const next = [...prev]
      const [moved] = next.splice(from, 1)
      const to = idx > from ? idx - 1 : idx
      next.splice(Math.max(0, Math.min(to, next.length)), 0, moved)
      return next
    })
  }, [addShot, addLayerClip, importAndAddAudio, importAndAddVideo, computeDropIdx, pushHistory])

  /** тяга за край блока — подрезка в секундах (+ подсказка новой длительности и живой кадр в превью) */
  const startTrimDrag = useCallback(
    (e: React.PointerEvent, shot: MontageShot, side: 'start' | 'end') => {
      if (e.button !== 0) return // (правка 896) правой кнопкой — панорамирование таймлайна
      e.preventDefault()
      e.stopPropagation()
      stopSeq(false)
      setResult(null)
      selectClip('shot', shot.key)
      suppressDrag.current = true
      const startX = e.clientX
      const r0 = effRange(shot)
      const dur = shot.duration || 0
      const sp = shotSpeed(shot)
      let pushed = false
      let trimRaf = 0
      let pendingNv = side === 'start' ? r0.start : r0.end
      // готовим буфер под этот шот, чтобы показывать живой кадр точки разреза
      const b = bufRef.current
      const v = bufEl(b)
      previewVolKeyRef.current = shot.key
      bufShotKeyRef.current[b] = shot.key
      setPreviewSrc(shot.url)
      if (v && v.getAttribute('src') !== shot.url) {
        wantSeekRef.current[b] = pendingNv
        v.src = shot.url
        v.load()
      }
      const onMove = (ev: PointerEvent) => {
        if (!pushed) {
          pushed = true
          pushHistory()
        }
        // dt на таймлайне переводим в секунды исходника с учётом скорости шота
        const dt = ((ev.clientX - startX) / pps) * sp
        const nv = side === 'start' ? r0.start + dt : r0.end + dt
        pendingNv = nv
        const st = side === 'start' ? Math.max(0, Math.min(nv, (dur || r0.end) - 0.1)) : r0.start
        const en = side === 'end' ? Math.min(Math.max(nv, r0.start + 0.1), dur || Number.POSITIVE_INFINITY) : r0.end
        // (правка 858) живой показ кадра точки подрезки в превью (как в Premiere)
        seekBufferTo(b, side === 'start' ? st : Math.max(st, en - 0.02))
        if (!trimRaf) {
          const bx = ev.clientX
          const by = ev.clientY
          trimRaf = requestAnimationFrame(() => {
            trimRaf = 0
            setTrim(shot.key, side, pendingNv, dur)
            setTrimBadge({ x: bx, y: by, text: tt("{{p1}} с", { p1: (Math.max(0.1, en - st) / sp).toFixed(2) }) })
          })
        }
      }
      const onUp = () => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        if (trimRaf) {
          cancelAnimationFrame(trimRaf)
          trimRaf = 0
        }
        if (pushed) setTrim(shot.key, side, pendingNv, dur)
        setTrimBadge(null)
        setTimeout(() => { suppressDrag.current = false }, 0)
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
    },
    [pps, setTrim, stopSeq, pushHistory, seekBufferTo, selectClip],
  )

  /**
   * (правка 860) Свободное перемещение клипа по таймлайну мышью:
   * - тянем вправо/влево — клип плавно меняет позицию старта (между клипами
   *   может оставаться пустое пространство gap >= 0);
   * - если включён Магнит (snap), края клипа прилипают к 0, к плейхеду и к
   *   краям соседних клипов (чтобы легко ставить и встык);
   * - если перетащить центр клипа за центр соседнего — клипы меняются местами;
   * - если просто кликнули без перетаскивания — выделяем клип и ставим плейхед.
   */
  const startClipDrag = useCallback(
    (e: React.PointerEvent, row: SeqRow) => {
      if (e.button !== 0) return
      const targetEl = e.target as HTMLElement | null
      if (targetEl && (targetEl.closest('button') || targetEl.closest('[data-trim-handle]'))) return
      e.preventDefault()
      e.stopPropagation()
      const startX = e.clientX
      const sq0 = seqRef.current.map((r) => ({
        shot: r.shot,
        offset: r.offset,
        len: r.len,
        gap: r.gap,
      }))
      const dragIdx = sq0.findIndex((r) => r.shot.key === row.shot.key)
      if (dragIdx < 0) return
      const dragItem = sq0[dragIdx]
      const startY = e.clientY
      /* (правка 899) мультивыбор: Ctrl/Cmd/Shift+клик добавляет/снимает клип с
         группы и не начинает перенос. Если клип уже в группе — переносим всю
         группу, иначе только его. */
      if (e.ctrlKey || e.metaKey || e.shiftKey) {
        e.stopPropagation()
        toggleClipSelection('shot', row.shot.key)
        return
      }
      const inGroup = selSetRef.current.shot.has(row.shot.key)
      const group = new Set<string>(inGroup ? Array.from(selSetRef.current.shot) : [row.shot.key])
      const trackLeft = trackRef.current?.getBoundingClientRect().left ?? 0
      const grabOffset = Math.max(
        0,
        (startX - trackLeft) / Math.max(8, ppsRef.current) - dragItem.offset,
      )
      // (правка 878) ряды слоёв: при вертикальном перетаскивании клип базы
      // превращается в клип слоя (V1 → V2+)
      const layerBoxes: Array<{ track: number; top: number; bottom: number }> = []
      for (const el of Array.from(
        scrollerRef.current?.querySelectorAll<HTMLElement>('[data-layer-row]') || [],
      )) {
        const r = el.getBoundingClientRect()
        layerBoxes.push({
          track: Number(el.dataset.layerRow) || 1,
          top: r.top,
          bottom: r.bottom,
        })
      }
      const detectLayerTrack = (clientY: number): number | null => {
        for (const b of layerBoxes) {
          if (clientY >= b.top - 3 && clientY <= b.bottom + 3) return b.track
        }
        const baseTop = trackRef.current?.getBoundingClientRect().top
        if (baseTop == null) return null
        const topRowTop = layerBoxes.length
          ? Math.min(...layerBoxes.map((b) => b.top))
          : baseTop
        const rowH = layerBoxes.length
          ? Math.max(20, Math.max(...layerBoxes.map((b) => b.bottom - b.top)))
          : Math.max(24, trackHRef.current)
        if (clientY >= topRowTop - rowH && clientY < topRowTop) {
          const maxT = layerBoxes.length ? Math.max(...layerBoxes.map((b) => b.track)) : 0
          if (maxT + 1 > MAX_TRACKS) return null
          return maxT + 1
        }
        return null
      }
      const atFromX = (clientX: number) =>
        Math.max(0, (clientX - trackLeft) / Math.max(8, ppsRef.current) - grabOffset)
      let moved = false
      let dragRaf = 0
      let latestX = startX
      let latestY = startY

      const applyMove = (clientX: number, clientY: number) => {
        // (правка 878) курсор над рядом слоя — базу не двигаем, на отпускании
        // клип уедет на этот ряд
        const vTrack = detectLayerTrack(clientY)
        if (vTrack != null) {
          const at = atFromX(clientX)
          setTrimBadge({
            x: clientX,
            y: clientY,
            text: tt("→ V{{p1}} · {{p2}} с", { p1: vTrack + 1, p2: at.toFixed(2) }),
          })
          return
        }
        const curPps = Math.max(8, ppsRef.current)
        const dt = (clientX - startX) / curPps
        let wantStart = Math.max(0, dragItem.offset + dt)
        if (snapRef.current) {
          const tol = Math.min(0.18, 8 / curPps)
          // (правка 893) магнит общий: база + слои + аудио, оба края клипа
          const snapPts = snapPointsExcept({ shot: dragItem.shot.key })
          wantStart = snapClipStart(wantStart, dragItem.len, snapPts, tol)
        }
        /* (правка 899, v2) обмен слотами отключён: клип (или группа выделенных
           клипов) скользит по шкале и УПИРАЕТСЯ в соседний клип — дальше не идёт.
           Порядок клипов не меняется, соседи стоят на местах; встык ставится
           ровно встык. */
        const shift = wantStart - dragItem.offset
        let dLow = -Infinity
        let dHigh = Infinity
        for (let i = 0; i < sq0.length; i++) {
          if (!group.has(sq0[i].shot.key)) continue
          const prev = sq0[i - 1]
          if (!prev || !group.has(prev.shot.key)) {
            const low = (prev ? prev.offset + prev.len : 0) - sq0[i].offset
            if (low > dLow) dLow = low
          }
          const next = sq0[i + 1]
          if (next && !group.has(next.shot.key)) {
            const hi = next.offset - (sq0[i].offset + sq0[i].len)
            if (hi < dHigh) dHigh = hi
          }
        }
        const d = Math.min(Math.max(shift, dLow), dHigh)
        const blocked = Math.abs(d - shift) > 0.001
        const offs = sq0.map((x) => (group.has(x.shot.key) ? Math.max(0, x.offset + d) : x.offset))
        const nextShots: MontageShot[] = []
        let prevEnd = 0
        let actualDragStart = dragItem.offset
        let actualDragGap = 0
        for (let i = 0; i < sq0.length; i++) {
          const gap = Math.max(0, +(offs[i] - prevEnd).toFixed(3))
          if (i === dragIdx) {
            actualDragStart = offs[i]
            actualDragGap = gap
          }
          nextShots.push({ ...sq0[i].shot, gap: gap < 0.01 ? undefined : gap })
          prevEnd = offs[i] + sq0[i].len
        }
        setShots(nextShots)
        setTrimBadge({
          x: clientX,
          y: clientY,
          text: tt("{{p1}} с{{p2}}{{p3}}", { p1: actualDragStart.toFixed(2), p2: actualDragGap >= 0.02 ? ` (пауза +${actualDragGap.toFixed(2)} с)` : ' (встык)', p3: blocked ? ' · упор' : '' }),
        })
      }

      const onMove = (ev: PointerEvent) => {
        latestX = ev.clientX
        latestY = ev.clientY
        if (!moved) {
          if (Math.abs(ev.clientX - startX) < 3 && Math.abs(ev.clientY - startY) < 3) return
          moved = true
          suppressDrag.current = true
          stopSeq(false)
          setResult(null)
          // (правка 899) клип уже в группе — выделение (и панель свойств) не трогаем
          if (!inGroup) selectClip('shot', row.shot.key)
          pushHistory()
        }
        if (!dragRaf) {
          dragRaf = requestAnimationFrame(() => {
            dragRaf = 0
            applyMove(latestX, latestY)
          })
        }
      }

      const onUp = (ev: PointerEvent) => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        if (dragRaf) {
          cancelAnimationFrame(dragRaf)
          dragRaf = 0
        }
        setTrimBadge(null)
        if (moved) {
          // (правка 878) финальная проверка: курсор над рядом слоя — конвертация
          // (правка 899) если вели группу — конвертируем всю группу со своими
          // относительными позициями
          const vTrack = detectLayerTrack(ev.clientY)
          if (vTrack != null) {
            const atBase = atFromX(ev.clientX)
            for (const key of group) {
              const r = sq0.find((x) => x.shot.key === key)
              if (!r) continue
              shotToLayer(key, vTrack, Math.max(0, atBase + (r.offset - dragItem.offset)), { history: false })
            }
          } else {
            applyMove(ev.clientX, ev.clientY)
          }
          setTimeout(() => { suppressDrag.current = false }, 0)
        } else {
          // обычный клик без перетаскивания: выбираем клип и переносим плейхед в точку клика
          selectClip('shot', row.shot.key)
          setResult(null)
          const track = trackRef.current
          if (track) {
            const clickT = (ev.clientX - track.getBoundingClientRect().left) / ppsRef.current
            const clamped = Math.max(row.offset, Math.min(row.offset + Math.max(0.01, row.len - 0.02), clickT))
            seekTo(clamped)
          } else {
            seekTo(row.offset)
          }
        }
      }

      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
    },
    [stopSeq, pushHistory, seekTo, shotToLayer, snapPointsExcept, snapClipStart, toggleClipSelection],
  )

  /**
   * (правка 874) свободный pointer-drag клипа слоя/аудио: горизонталь — позиция
   * at (магнит к 0, плейхеду, стыкам базы и краям соседних свободных клипов),
   * вертикаль — смена ряда того же типа.
   */
  const startFreeClipDrag = useCallback(
    (e: React.PointerEvent, kind: 'layer' | 'audio', clip: LayerClip | AudioClip) => {
      if (e.button !== 0) return
      const targetEl = e.target as HTMLElement | null
      if (targetEl && (targetEl.closest('button') || targetEl.closest('[data-trim-handle]'))) return
      e.preventDefault()
      e.stopPropagation()
      /* (правка 899) мультивыбор на слоях и аудио: Ctrl/Cmd/Shift+клик — добавить/снять
         клип с группы; перенос группы работает теми же дельтами по времени и ряду. */
      if (e.ctrlKey || e.metaKey || e.shiftKey) {
        toggleClipSelection(kind, clip.key)
        return
      }
      const inGroup = selSetRef.current[kind].has(clip.key)
      const group = new Set<string>(inGroup ? Array.from(selSetRef.current[kind]) : [clip.key])
      const at0Map = new Map<string, number>()
      for (const x of kind === 'layer' ? layersRef.current : audiosRef.current) {
        if (group.has(x.key)) at0Map.set(x.key, x.at)
      }
      const startX = e.clientX
      const at0 = clip.at
      const len = kind === 'layer' ? layerLen(clip as LayerClip) : audioLen(clip as AudioClip)
      /* (правка 1064) приклеенный звук ведёт за собой видеоклип: клип базы стоит на
         шкале не свободно, а через свою паузу (gap) перед ним, поэтому сдвиг звука
         превращаем в сдвиг gap'а хозяина. Рефлов на это время молчит (иначе звук
         уехал бы дважды). */
      const linkedShotKey = kind === 'audio' ? (clip as AudioClip).fromShotKey ?? null : null
      const linkedRow0 = linkedShotKey ? seqRef.current.find((r) => r.shot.key === linkedShotKey) ?? null : null
      const linkedGap0 = linkedRow0?.shot.gap ?? 0
      // (правка 1166) то же для приклеенного звука клипа слоя V2+
      const linkedLayerKey = kind === 'audio' ? (clip as AudioClip).fromLayerKey ?? null : null
      const linkedLayerAt0 = linkedLayerKey ? layersRef.current.find((l) => l.key === linkedLayerKey)?.at ?? 0 : 0
      if (kind === 'audio') dragAudioKeyRef.current = clip.key
      const rows: Array<{ kind: 'layer' | 'audio'; track: number; top: number; bottom: number }> = []
      for (const el of Array.from(scrollerRef.current?.querySelectorAll<HTMLElement>('[data-layer-row],[data-audio-row]') || [])) {
        const r = el.getBoundingClientRect()
        if (el.dataset.layerRow != null) rows.push({ kind: 'layer', track: Number(el.dataset.layerRow) || 1, top: r.top, bottom: r.bottom })
        else if (el.dataset.audioRow != null) rows.push({ kind: 'audio', track: Number(el.dataset.audioRow) || 1, top: r.top, bottom: r.bottom })
      }
      // (правка 878) слой можно бросить на V1 (превратится в клип базы) или
      // выше верхнего ряда — тогда создаётся новый ряд V(N+1)
      const baseRect = trackRef.current?.getBoundingClientRect() ?? null
      const layerRowsGeo = rows.filter((r) => r.kind === 'layer')
      const topLayerTop = layerRowsGeo.length
        ? Math.min(...layerRowsGeo.map((r) => r.top))
        : baseRect?.top ?? null
      const layerRowH = layerRowsGeo.length
        ? Math.max(20, Math.max(...layerRowsGeo.map((r) => r.bottom - r.top)))
        : Math.max(24, trackHRef.current)
      const isOverBase = (y: number) =>
        !!baseRect && y >= baseRect.top - 4 && y <= baseRect.bottom + 4
      // (правка 880) под нижним аудиорядом — новая дорожка A(N+1)
      const audioRowsGeo = rows.filter((r) => r.kind === 'audio')
      const bottomAudioBottom = audioRowsGeo.length
        ? Math.max(...audioRowsGeo.map((r) => r.bottom))
        : baseRect?.bottom ?? null
      const audioRowH = audioRowsGeo.length
        ? Math.max(18, Math.max(...audioRowsGeo.map((r) => r.bottom - r.top)))
        : Math.max(22, Math.round(trackHRef.current * 0.45))
      const newAudioTrack = (y: number): number | null => {
        if (bottomAudioBottom == null) return null
        if (y > bottomAudioBottom && y <= bottomAudioBottom + audioRowH) {
          const maxT = audioRowsGeo.length ? Math.max(...audioRowsGeo.map((r) => r.track)) : 0
          if (maxT + 1 > MAX_TRACKS) return null
          return maxT + 1
        }
        return null
      }
      const newTopTrack = (y: number): number | null => {
        if (topLayerTop == null) return null
        if (y >= topLayerTop - layerRowH && y < topLayerTop) {
          const maxT = layerRowsGeo.length
            ? Math.max(...layerRowsGeo.map((r) => r.track))
            : 0
          if (maxT + 1 > MAX_TRACKS) return null
          return maxT + 1
        }
        return null
      }
      const setClip = (at: number, track: number) => {
        // (правка 899) дельта применяется ко всей выделенной группе: клипы едут
        // синхронно и сохраняют интервалы друг между другом
        const applyTo = <T extends { key: string; at: number; track: number }>(x: T): T | null => {
          if (!group.has(x.key)) return null
          const base = at0Map.get(x.key)
          const nextAt = +Math.max(0, (base ?? x.at) + (at - at0)).toFixed(3)
          return { ...x, at: nextAt, track }
        }
        if (kind === 'layer') setLayers((prev) => prev.map((x) => applyTo(x) ?? x))
        else setAudios((prev) => prev.map((x) => applyTo(x) ?? x))
      }
      let moved = false
      let dragRaf = 0
      let latestX = startX
      let latestY = e.clientY
      let curAt = at0
      let curTrack = clip.track
      const applyMove = (clientX: number, clientY: number) => {
        const curPps = Math.max(8, ppsRef.current)
        let want = Math.max(0, at0 + (clientX - startX) / curPps)
        if (snapRef.current) {
          const tol = Math.min(0.18, 8 / curPps)
          // (правка 893) магнит общий: база + все слои + все аудио, оба края
          const snapPts = snapPointsExcept(kind === 'layer' ? { layer: clip.key } : { audio: clip.key })
          want = snapClipStart(want, len, snapPts, tol)
        }
        // (правка 878) над V1 — превращаем слой в клип базы; над верхним рядом —
        // новый ряд. В этих зонах слой пока не двигаем, только показываем бейдж.
        if (kind === 'layer') {
          if (isOverBase(clientY)) {
            setTrimBadge({ x: clientX, y: clientY, text: tt("→ V1 · {{p1}} с", { p1: want.toFixed(2) }) })
            return
          }
          const nt = newTopTrack(clientY)
          if (nt != null) {
            setTrimBadge({ x: clientX, y: clientY, text: tt("→ V{{p1}} · {{p2}} с", { p1: nt + 1, p2: want.toFixed(2) }) })
            return
          }
        }
        // (правка 880) под нижним аудиорядом — перенос на новую дорожку A(N+1)
        if (kind === 'audio') {
          const nt = newAudioTrack(clientY)
          if (nt != null) {
            setTrimBadge({ x: clientX, y: clientY, text: tt("→ A{{p1}} · {{p2}} с", { p1: nt, p2: want.toFixed(2) }) })
            return
          }
        }
        let track = curTrack
        for (const r of rows) {
          if (r.kind !== kind) continue
          if (clientY >= r.top - 4 && clientY <= r.bottom + 4) { track = r.track; break }
        }
        // (правка 1064) тащим приклеенный звук — за ним едет и видеоклип-хозяин
        if (linkedShotKey && linkedRow0) {
          const g = +Math.max(0, linkedGap0 + (want - at0)).toFixed(3)
          if (Math.abs(g - linkedGap0) > 0.001) {
            setShots((prev) =>
              prev.map((s) => (s.key === linkedShotKey ? { ...s, gap: g < 0.01 ? undefined : g } : s)),
            )
          }
        }
        // (правка 1166) ...и клип слоя-хозяин (у слоя позиция абсолютная)
        if (linkedLayerKey) {
          const l0 = layersRef.current.find((x) => x.key === linkedLayerKey)
          if (l0) {
            const a = +Math.max(0, linkedLayerAt0 + (want - at0)).toFixed(3)
            if (Math.abs(a - (l0.at || 0)) > 0.001) patchLayer(linkedLayerKey, { at: a })
          }
        }
        curAt = +want.toFixed(3)
        curTrack = Math.min(MAX_TRACKS, Math.max(1, track))
        setClip(curAt, curTrack)
        setTrimBadge({ x: clientX, y: clientY, text: tt("{{p1}} с · {{p2}}{{p3}}", { p1: curAt.toFixed(2), p2: kind === 'layer' ? 'V' : 'A', p3: curTrack }) })
      }
      const onMove = (ev: PointerEvent) => {
        latestX = ev.clientX
        latestY = ev.clientY
        if (!moved) {
          if (Math.abs(ev.clientX - startX) < 3) return
          moved = true
          suppressDrag.current = true
          stopSeq(false)
          setResult(null)
          // (правка 899) клип уже в группе — выделение не сбрасываем
          if (!inGroup) selectClip(kind, clip.key)
          pushHistory()
        }
        if (!dragRaf) {
          dragRaf = requestAnimationFrame(() => {
            dragRaf = 0
            applyMove(latestX, latestY)
          })
        }
      }
      const onUp = (ev: PointerEvent) => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        if (dragRaf) { cancelAnimationFrame(dragRaf); dragRaf = 0 }
        setTrimBadge(null)
        if (dragAudioKeyRef.current === clip.key) dragAudioKeyRef.current = null
        if (moved) {
          // (правка 878) вертикальные зоны: на V1 слой превращается в клип базы,
          // над верхним рядом — переносится на новый ряд V(N+1)
          if (kind === 'layer') {
            const at = Math.max(0, at0 + (ev.clientX - startX) / Math.max(8, ppsRef.current))
            if (isOverBase(ev.clientY)) {
              // (правка 899) группа слоем на V1: каждый со своим смещением
              for (const key of group) {
                const base = at0Map.get(key) ?? at0
                layerToShot(key, +Math.max(0, at + (base - at0)).toFixed(3), { history: false })
              }
              setTimeout(() => { suppressDrag.current = false }, 0)
              return
            }
            const nt = newTopTrack(ev.clientY)
            if (nt != null) {
              setLayers((prev) => prev.map((x) => (group.has(x.key) ? { ...x, track: nt } : x)))
              setLayerTracks((cur) => Math.max(cur, nt))
              setTimeout(() => { suppressDrag.current = false }, 0)
              return
            }
          }
          // (правка 880) аудиоклип под нижним рядом → новая дорожка A(N+1)
          if (kind === 'audio') {
            const at = Math.max(0, at0 + (ev.clientX - startX) / Math.max(8, ppsRef.current))
            const nt = newAudioTrack(ev.clientY)
            if (nt != null) {
              setAudios((prev) =>
                prev.map((x) => {
                  if (!group.has(x.key)) return x
                  const base = at0Map.get(x.key) ?? x.at
                  return { ...x, at: +Math.max(0, at + (base - at0)).toFixed(3), track: nt }
                }),
              )
              setAudioTracks((cur) => Math.max(cur, nt))
              setTimeout(() => { suppressDrag.current = false }, 0)
              return
            }
          }
          applyMove(ev.clientX, ev.clientY)
          setTimeout(() => { suppressDrag.current = false }, 0)
        } else {
          selectClip(kind, clip.key)
          setResult(null)
          const track = trackRef.current
          if (track) seekTo(Math.max(0, (ev.clientX - track.getBoundingClientRect().left) / ppsRef.current))
        }
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
    },
    [stopSeq, pushHistory, seekTo, layerLen, audioLen, layerToShot, snapPointsExcept, snapClipStart, toggleClipSelection],
  )

  /** (правка 874, 884) подрезка клипа слоя/аудио за край:
   *  при сжатии от начала (side === 'start') начальная граница at перемещается
   *  вправо за курсором мыши, а конечная граница остаётся на месте */
  const startFreeTrimDrag = useCallback(
    (e: React.PointerEvent, kind: 'layer' | 'audio', clip: LayerClip | AudioClip, side: 'start' | 'end') => {
      if (e.button !== 0) return // (правка 896) правой кнопкой — панорамирование таймлайна
      // (правка 1123) приклеенный звук подрезается только вместе с клипом
      if (kind === 'audio' && (clip as AudioClip).fromShotKey) {
        showToast('Звук приклеен к клипу — сначала «Разъединить аудио»', 'error')
        return
      }
      e.preventDefault()
      e.stopPropagation()
      // (правка 1424) подрезка слоя/аудио тоже останавливает воспроизведение
      // и убирает прошлый результат: иначе превью показывает не тот кадр.
      stopSeq(false)
      setResult(null)
      suppressDrag.current = true
      selectClip(kind, clip.key)
      const startX = e.clientX
      const at0 = clip.at
      const ts0 = clip.trimStart
      const te0 = clip.trimEnd
      const dur = clip.duration || 0
      const sp = kind === 'layer' ? (clip as LayerClip).speed || 1 : 1
      const peers =
        kind === 'layer'
          ? layersRef.current.filter((x) => x.key !== clip.key && x.track === clip.track)
          : audiosRef.current.filter((x) => x.key !== clip.key && x.track === clip.track)
      let leftLimitAt = 0
      for (const p of peers) {
        const pEnd = p.at + (kind === 'layer' ? layerLen(p as LayerClip) : audioLen(p as AudioClip))
        if (pEnd <= at0 + 0.01) leftLimitAt = Math.max(leftLimitAt, pEnd)
      }
      const minTs = Math.max(0, ts0 - Math.max(0, at0 - leftLimitAt) * sp)
      const maxTs = dur > 0 ? Math.max(0, dur - te0 - 0.05) : 0
      const maxTe = dur > 0 ? Math.max(0, dur - ts0 - 0.05) : 0
      let pushed = false
      let ts = ts0
      let te = te0
      let nextAt = at0
      let raf = 0
      /**
       * (правка 1424) Показать в превью фактический кадр клипа слоя на его
       * новой границе. У V1 startTrimDrag сразу переводит свой буфер, а у слоя
       * отдельного буфера нет — кадр живёт в слоистом <video>, который виден
       * только когда playT попадает в его окно, а currentTime считается из
       * playT. Раньше подрезка слоя двигала только его trim/at, плейхед не
       * ехал, и в превью оставался старый кадр. seekTo двигает и плейхед
       * (чтобы слой смонтировался), и базовый кадр под ним.
       */
      const showLayerTrimFrame = (t: number) => {
        if (kind !== 'layer') return
        const tt0 = Math.max(0, t)
        // tlEndRef ещё старый до рендера после commit(); если тянем конец
        // слоя вправо, не даём seekTo обрезать цель по старой границе.
        if (tt0 > tlEndRef.current) tlEndRef.current = tt0
        seekTo(tt0, true, false)
      }
      if (kind === 'layer' && dur > 0) {
        const outLen0 = Math.max(0, (dur - ts0 - te0) / sp)
        const eps0 = Math.min(0.02 / sp, outLen0 * 0.25)
        showLayerTrimFrame(side === 'start' ? at0 : at0 + outLen0 - eps0)
      }
      const commit = () => {
        if (kind === 'layer') {
          setLayers((prev) =>
            prev.map((x) =>
              x.key === clip.key ? { ...x, at: +nextAt.toFixed(3), trimStart: +ts.toFixed(3), trimEnd: +te.toFixed(3) } : x,
            ),
          )
        } else {
          setAudios((prev) =>
            prev.map((x) =>
              x.key === clip.key ? { ...x, at: +nextAt.toFixed(3), trimStart: +ts.toFixed(3), trimEnd: +te.toFixed(3) } : x,
            ),
          )
        }
      }
      const onMove = (ev: PointerEvent) => {
        if (!pushed) { pushed = true; pushHistory() }
        const srcDt = ((ev.clientX - startX) / ppsRef.current) * sp
        if (side === 'start') {
          ts = Math.max(minTs, Math.min(ts0 + srcDt, maxTs))
          nextAt = Math.max(leftLimitAt, at0 + (ts - ts0) / sp)
        } else {
          te = Math.max(0, Math.min(te0 - srcDt, maxTe))
        }
        if (!raf) {
          const bx = ev.clientX
          const by = ev.clientY
          raf = requestAnimationFrame(() => {
            raf = 0
            commit()
            const outLen = dur > 0 ? (dur - ts - te) / sp : 0
            // (правка 1424) живой кадр у края: начало — сам кадр начала,
            // конец — последний включённый кадр (чуть левее exclusive-границы).
            if (outLen > 0) {
              const eps = Math.min(0.02 / sp, outLen * 0.25)
              showLayerTrimFrame(side === 'start' ? nextAt : nextAt + outLen - eps)
            }
            setTrimBadge({ x: bx, y: by, text: dur > 0 ? tt("{{p1}} с", { p1: outLen.toFixed(2) }) : '…' })
          })
        }
      }
      const onUp = () => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        if (raf) { cancelAnimationFrame(raf); raf = 0 }
        if (pushed) commit()
        setTrimBadge(null)
        setTimeout(() => { suppressDrag.current = false }, 0)
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
    },
    [pushHistory, layerLen, audioLen, selectClip, stopSeq, seekTo],
  )

  /** (правка 720 v11) вписать всю сборку в видимую ширину таймлайна */
  const fitZoom = useCallback(() => {
    const el = scrollerRef.current
    const endT = tlEndRef.current
    if (!el || endT <= 0) return
    const w = el.clientWidth - 20
    if (w <= 0) return
    setPps(Math.max(8, Math.min(240, Math.floor(w / endT))))
  }, [])

  /** (правка 720 v11) позиция вставки сразу за клипом, где стоит плейхед */
  const insertAtPlayheadIdx = useCallback((): number | undefined => {
    const sq = seqRef.current
    if (!sq.length) return undefined
    return Math.min(sq.length, findRow(seqTRef.current) + 1)
  }, [findRow])

  // (правка 855) приём цели из галереи («В Монтаж»): добавляем следующим клипом
  // (или на плейхеде). Монтирование вкладки происходит ПОСЛЕ смены таба, поэтому
  // цель живёт в zustand-сторе, а не в событии.
  const montageTarget = useMontageTarget((s) => s.target)
  useEffect(() => {
    if (!montageTarget || !hydrated.current) return
    const url = `/api/comfy/file?filename=${encodeURIComponent(montageTarget.filename)}&subfolder=${encodeURIComponent(montageTarget.subfolder)}&type=output`
    const f = { filename: montageTarget.filename, subfolder: montageTarget.subfolder, url } as VideoGalleryFile
    addShot(f, montageTarget.atPlayhead ? insertAtPlayheadIdx() : undefined)
    useMontageTarget.getState().clear()
  }, [montageTarget, addShot, insertAtPlayheadIdx])

  // (правка 856) «В Refine» с клипа: источник — файл целиком (подрезка/скорость
  // не переносятся); цель кладём в RefineTargetStore + переключаем вкладку.
  // (правка 857) заодно помечаем шот как ждущий чистовик — по возврату он
  // будет заменён отрефайненной версией (подрезки сохранятся).
  const sendShotToRefine = useCallback((shot: MontageShot) => {
    useRefineTarget.getState().setTarget({ filename: shot.filename, subfolder: shot.subfolder })
    useMontageReturn.getState().add({ shotKey: shot.key, filename: shot.filename, subfolder: shot.subfolder })
    window.dispatchEvent(new CustomEvent('h3:goto-refine'))
  }, [])

  // (правка 878) «В Refine» для клипа слоя — паритет с базовой дорожкой:
  // по возврату чистовик заменит файл слоя, сохранив подрезку/скорость/звук.
  const sendLayerToRefine = useCallback((layer: LayerClip) => {
    useRefineTarget.getState().setTarget({ filename: layer.filename, subfolder: layer.subfolder || '' })
    useMontageReturn.getState().add({
      shotKey: layer.key,
      filename: layer.filename,
      subfolder: layer.subfolder || '',
    })
    window.dispatchEvent(new CustomEvent('h3:goto-refine'))
  }, [])

  // (правка 857) возврат чистовика из Refine: шот, отправленный кнопкой
  // «В Refine», подменяется отрефайненным файлом. Ждём, пока файл появится в
  // галерее (иначе правка 843 сняла бы шот как «удалённый»); все настройки
  // клипа — подрезка по краям, громкость, фейды, скорость, эффекты, переход —
  // остаются как были. Дубли/половинки одного исходника заменяются тем же
  // чистовиком.
  const pendingReturn = useMontageReturn((s) => s.pending)
  const arrivals = useMontageReturn((s) => s.arrivals)
  useEffect(() => {
    if (!hydrated.current || loading || files.length === 0 || !arrivals.length) return
    const keys = Object.keys(pendingReturn)
    if (!keys.length) return
    const consumedArrivals = new Set<string>()
    for (const key of keys) {
      const p = pendingReturn[key]
      // (правка 878) чистовик может ждать как клип базы, так и клип слоя V2+
      if (
        !shotsRef.current.some((s) => s.key === key) &&
        !layersRef.current.some((l) => l.key === key)
      ) {
        useMontageReturn.getState().drop(key)
        continue
      }
      const a = arrivals.find(
        (x) => x.sourceFilename === p.filename && (x.sourceSubfolder || '') === (p.subfolder || ''),
      )
      if (!a) continue
      const f = files.find((x) => x.filename === a.filename && (x.subfolder || '') === (a.subfolder || ''))
      if (!f) continue // чистовик ещё не в списке галереи — дождёмся bump
      stopSeq(false)
      pushHistory()
      setShots((prev) =>
        prev.map((s) =>
          s.key === key
            ? {
                ...s,
                filename: f.filename,
                subfolder: f.subfolder || '',
                url: f.url,
                name: f.filename.replace(/\.[^.]+$/, ''),
                duration: 0,
              }
            : s,
        ),
      )
      // (правка 878) подмена файла у клипа слоя — подрезка и звук остаются
      setLayers((prev) =>
        prev.map((l) =>
          l.key === key
            ? {
                ...l,
                filename: f.filename,
                subfolder: f.subfolder || '',
                url: f.url,
                name: f.filename.replace(/\.[^.]+$/, ''),
                duration: 0,
              }
            : l,
        ),
      )
      useMontageReturn.getState().drop(key)
      consumedArrivals.add(a.filename)
      // реальная длительность чистовика (у Refine она может отличаться на доли
      // секунды от драфта) — блок перестроится по ней
      getVideoDuration(f.url).then((d) => {
        if (d > 0 && mountedRef.current) {
          setShots((cur) => cur.map((x) => (x.key === key ? { ...x, duration: d } : x)))
          setLayers((cur) => cur.map((x) => (x.key === key ? { ...x, duration: d } : x)))
        }
      })
      showToast(`Клип заменён чистовиком Refine: ${f.filename}`, 'success')
    }
    for (const fn of consumedArrivals) {
      useMontageReturn.getState().dropArrival(fn)
    }
  }, [arrivals, pendingReturn, files, loading, stopSeq, pushHistory])

  /** (правка 720 v11) копирование ссылки (и через неё пути) готового файла */
  const copyResult = useCallback(async () => {
    if (!result) return
    const href = new URL(result.url, window.location.origin).href
    try {
      await navigator.clipboard.writeText(href)
      showToast('Ссылка на результат скопирована', 'success')
    } catch {
      showToast('Не удалось скопировать ссылку', 'error')
    }
  }, [result])

  // (правка 865) клик мышью не оставляет фокус на кнопке/ползунке: иначе после
  // любого клика элемент подсвечен рамкой фокуса, а пробел уходит «в него».
  // Текстовые поля не трогаем — в них фокус нужен для ввода.
  const dropMouseFocus = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const el = e.target as HTMLElement | null
    const ctl = el?.closest('button, input') as HTMLElement | null
    if (!ctl) return
    if (ctl instanceof HTMLInputElement) {
      const t = (ctl.type || 'text').toLowerCase()
      if (!['range', 'checkbox', 'radio', 'button', 'submit', 'reset', 'color', 'file'].includes(t)) return
    }
    requestAnimationFrame(() => ctl.blur())
  }, [])

  // (правка 879) линейка и вписывание считаются по всей композиции (все дорожки)
  // (правка 1406) разметка посекундная: мелкие штрихи — каждая секунда (при
  // pps ≥ 8 это ≥ 8 px, видны всегда), средние — rulerStep/5, крупные — с
  // подписью. Шкала рисуется и на пустом таймлайне (по горизонтали ~10 с),
  // чтобы место будущих клипов было видно до первого файла.
  const rulerStep = pickStep(Math.max(tlEnd, 10), pps)
  const secondsLabel = tt("с")
  const rulerLabels = useMemo(() => {
    const labels: React.ReactElement[] = []
    const digits = rulerStep < 0.5 ? 2 : rulerStep < 1 ? 1 : 0
    const end = tlEnd > 0 ? tlEnd : Math.min(10, 370 / pps)
    for (let i = 0; i * rulerStep <= end + 0.001; i++) {
      const t = +(i * rulerStep).toFixed(3)
      labels.push(
        <span key={t} className="absolute top-0.5 font-mono text-[10px] leading-4 tabular-nums text-muted-foreground"
          style={{ left: `${t * pps + 3}px` }}>
          {t.toFixed(digits)}{secondsLabel}
        </span>,
      )
    }
    return labels
  }, [tlEnd, pps, rulerStep, secondsLabel])

  // (правка 720 v11) стеки истории живут в ref, а histTick заставляет
  // перерисовать состояние кнопок Отмены/Повтора
  const canUndo = histTick >= 0 && undoRef.current.length > 0
  const canRedo = histTick >= 0 && redoRef.current.length > 0

  return (
    <div
      className="flex h-full w-full min-w-0 bg-background text-foreground"
      // (правка 1197) цветовой код вкладки: из него красятся метка,
      // активные секции и рамки выделений
      style={colorVar(MODE_COLOR.montage)}
      onPointerUp={dropMouseFocus}
    >
      {/* центр: шапка + превью + транспорт + таймлайн */}
      <section className="flex min-w-0 flex-1 flex-col">
        {/* шапка: заголовок + настройки секвенции + сборка (правка 861: настройки таймлайна перенесены вниз к таймлайну) */}
        <div className="flex flex-wrap items-center gap-2.5 border-b border-border bg-[var(--surface-1)] px-4 py-2.5">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-mode/15 text-mode ring-1 ring-mode/25">
            <ScissorsIcon className="h-3.5 w-3.5 shrink-0" />
          </div>
          <h2 className="text-sm font-semibold text-foreground">{tt("Монтаж")}</h2>
          <Badge variant="secondary" className="font-mono text-[11px] font-normal tabular-nums text-muted-foreground">
            {shots.length} {' '}{tt("шот")}{shots.length === 1 ? '' : shots.length >= 2 && shots.length <= 4 ? tt("а") : tt("ов")} · ≈ {tlEnd.toFixed(1)} {' '}{tt("с")}
          </Badge>
          <div className="ml-auto flex items-center gap-2">
            {/* (правка 853) настройки секвенции — как проект/секвенция в Premiere */}
            <div className="relative">
              <button
                className={cn(
                  'inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors',
                  seqOpen
                    ? 'border-mode/60 bg-mode/15 text-foreground ring-1 ring-mode/30'
                    : 'border-border bg-[var(--surface-2)] text-muted-foreground hover:bg-[var(--surface-3)] hover:text-foreground',
                )}
                onClick={() => setSeqOpen((v) => !v)}
                title={tt("Настройки секвенции: разрешение, частота кадров, вписывание, качество")}
              >
                <ClapperboardIcon className="h-3.5 w-3.5 text-mode" />
                <span>{seqSet.w && seqSet.h ? `${seqSet.w}×${seqSet.h}` : tt("Авто")}</span>
                <span className="text-muted-foreground">· {seqSet.fps ? `${seqSet.fps} fps` : '24 fps'}</span>
              </button>
              {seqOpen && (
                <>
                  {/* клик мимо — закрыть поповер */}
                  <div className="fixed inset-0 z-30" onClick={() => setSeqOpen(false)} />
                  <div className="absolute right-0 top-full z-40 mt-1.5 w-64 space-y-2.5 rounded-xl border border-border bg-popover p-3 text-xs text-popover-foreground shadow-2xl">
                    <div>
                      <div className="mb-1.5 text-[10px] font-semibold text-muted-foreground">{tt("Размер кадра")}</div>
                      <div className="space-y-0.5">
                        {SEQ_SIZES.map((s) => {
                          const active = seqSet.w === s.w && seqSet.h === s.h
                          return (
                            <button
                              key={tt(s.label)}
                              className={cn(
                                'flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left transition-colors',
                                active
                                  ? 'bg-mode/15 font-medium text-mode'
                                  : 'text-foreground/80 hover:bg-[var(--surface-2)] hover:text-foreground',
                              )}
                              onClick={() => setSeqSet((q) => ({ ...q, w: s.w, h: s.h }))}
                            >
                              <span>{tt(s.label)}</span>
                              {active && <span className="h-1.5 w-1.5 rounded-full bg-mode/15" />}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                    <div>
                      <div className="mb-1.5 text-[10px] font-semibold text-muted-foreground">{tt("Частота кадров")}</div>
                      <div className="grid grid-cols-4 gap-1">
                        {[0, 24, 30, 60].map((f) => {
                          const active = seqSet.fps === f
                          return (
                            <button
                              key={f}
                              className={cn(
                                'rounded-md border px-1.5 py-1 font-mono text-[11px] transition-colors',
                                active
                                  ? 'border-mode/60 bg-mode/15 font-medium text-mode'
                                  : 'border-border bg-[var(--surface-2)] text-muted-foreground hover:bg-[var(--surface-3)] hover:text-foreground',
                              )}
                              onClick={() => setSeqSet((q) => ({ ...q, fps: f }))}
                            >
                              {f === 0 ? tt("Авто (24)") : `${f}`}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                    <div>
                      <div className="mb-1.5 text-[10px] font-semibold text-muted-foreground">{tt("Вписывание клипов")}</div>
                      <div className="space-y-0.5">
                        {([
                          ['stretch', 'Растянуть по кадру'],
                          ['cover', 'Заполнить кадр (кроп)'],
                          ['contain', 'Вписать с полями'],
                          ['blur', 'Вписать, фон размытый'],
                        ] as const).map(([k, label]) => {
                          const active = seqSet.fit === k
                          return (
                            <button
                              key={k}
                              className={cn(
                                'flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left transition-colors',
                                active
                                  ? 'bg-mode/15 font-medium text-mode'
                                  : 'text-foreground/80 hover:bg-[var(--surface-2)] hover:text-foreground',
                              )}
                              onClick={() => setSeqSet((q) => ({ ...q, fit: k }))}
                            >
                              <span>{label}</span>
                              {active && <span className="h-1.5 w-1.5 rounded-full bg-mode/15" />}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                    <div>
                      <div className="mb-1.5 text-[10px] font-semibold text-muted-foreground">{tt("Качество кодирования")}</div>
                      <div className="space-y-0.5">
                        {([
                          ['high', 'Высокое (CRF 18)'],
                          ['standard', 'Обычное (CRF 20)'],
                          ['fast', 'Черновик (быстро, CRF 28)'],
                        ] as const).map(([k, label]) => {
                          const active = seqSet.quality === k
                          return (
                            <button
                              key={k}
                              className={cn(
                                'flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left transition-colors',
                                active
                                  ? 'bg-mode/15 font-medium text-mode'
                                  : 'text-foreground/80 hover:bg-[var(--surface-2)] hover:text-foreground',
                              )}
                              onClick={() => setSeqSet((q) => ({ ...q, quality: k }))}
                            >
                              <span>{label}</span>
                              {active && <span className="h-1.5 w-1.5 rounded-full bg-mode/15" />}
                            </button>
                          )
                        })}
                      </div>
                      {/* (правка 1235) подсказка про зерно: без неё «высокое
                          качество» выглядит обманом — при шуме рендер намеренно
                          берёт другой профиль кодирования */}
                      {hasGrainFx ? (
                        <div className="mt-1.5 text-[10px] leading-snug text-muted-foreground">
                          {tt("На таймлайне есть киношный шум: он накладывается уже на кадр нужного размера и только по яркости — как в превью. Файл с зерном весит заметно больше — так и должно быть; видеокарта держит зерно чуть хуже процессора.")}
                        </div>
                      ) : null}
                    </div>
                    {/* (правка 882) кодировщик результата: NVENC быстрее libx264 в разы,
                        но требует видеокарту NVIDIA; auto сам определит и откатится на CPU */}
                    <div>
                      <div className="mb-1.5 text-[10px] font-semibold text-muted-foreground">{tt("Кодирование")}</div>
                      <div className="space-y-0.5">
                        {([
                          ['auto', 'Авто (видеокарта, если есть)'],
                          ['cpu', 'Процессор (x264)'],
                          ['gpu', 'Видеокарта (NVENC)'],
                        ] as const).map(([k, label]) => {
                          const active = (seqSet.codec ?? 'auto') === k
                          return (
                            <button
                              key={k}
                              className={cn(
                                'flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left transition-colors',
                                active
                                  ? 'bg-mode/15 font-medium text-mode'
                                  : 'text-foreground/80 hover:bg-[var(--surface-2)] hover:text-foreground',
                              )}
                              onClick={() => setSeqSet((q) => ({ ...q, codec: k }))}
                            >
                              <span>{label}</span>
                              {active && <span className="h-1.5 w-1.5 rounded-full bg-mode/15" />}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  </div>
                </>
              )}
            </div>
            {result && (
              <div className="flex items-center gap-1 rounded-lg border border-success/30 bg-success/10 px-2.5 py-1 text-xs">
                <a
                  href={result.url}
                  download={result.filename}
                  className="inline-flex items-center gap-1.5 font-medium text-success hover:underline"
                >
                  <DownloadIcon className="h-3.5 w-3.5" />
                  <span className="max-w-[160px] truncate">{result.filename}</span>
                </a>
                <button
                  className="ml-1 rounded p-0.5 text-muted-foreground transition-colors hover:bg-[var(--surface-2)] hover:text-foreground"
                  onClick={copyResult}
                  title={tt("Скопировать ссылку на готовый файл")}
                >
                  <LinkIcon className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
            <Button
              size="sm"
              className="h-8 gap-1.5 rounded-lg bg-[var(--primary)] px-3.5 text-xs font-semibold text-primary-foreground shadow-sm hover:brightness-95 disabled:opacity-40"
              disabled={!renderClipCount || rendering}
              onClick={runRender}
            >
              {rendering ? (
                <>
                  <Loader2Icon className="h-3.5 w-3.5 animate-spin" />
                  <span>{tt("Сборка…")}{renderPct != null ? ` ${renderPct}%` : ''}</span>
                </>
              ) : (
                <>
                  <FilmIcon className="h-3.5 w-3.5" />
                  <span>{tt("Собрать (")}{renderClipCount})</span>
                </>
              )}
            </Button>
          </div>
        </div>

        {/* большое превью: видео чуть меньше панели, масштаб настраивается;
            два буфера — видимый и прогретый под следующий клип (стык без скачка) */}
        {/* (правка 881, 883) min-h-[120px] + previewBoxRef: панель превью никогда
            не схлопнется в ноль, а видео на любой дорожке уменьшается в масштабе */}
        <div
          ref={previewBoxRef}
          className={cn('montage-preview relative min-h-[120px] flex-1 overflow-hidden bg-black', isFs && 'fixed inset-0 z-[9999]')}
        >
          {/* (правка 859, 861) живые SVG-фильтры для каждого буфера: 5-точечные кривые цвета RGB,
              температура и радиальная дисперсия (центр кадра чистый, к краям нарастает) */}
          <svg width="0" height="0" className="pointer-events-none absolute opacity-0" aria-hidden>
            <defs>
              {[0, 1].map((b) => {
                const bKey = buf === b ? (previewVolKeyRef.current ?? bufShotKeyRef.current[b] ?? selectedKey) : bufShotKeyRef.current[b]
                const bShot = !result && bKey ? shots.find((s) => s.key === bKey) : null
                return <FxSvgFilter key={b} fx={bShot?.fx} id={`h3-fx-buf-${b}`} dispMap={radialDispMap} diagPx={fxDiagPx} aspect={fxAspect} />
              })}
              {/* (правка 876) SVG-фильтры эффектов клипов слоёв V2+ (только когда нужны) */}
              {layers.map((l) =>
                needsSvgFx(l.fx) ? (
                  <FxSvgFilter key={`l-${l.key}`} fx={l.fx} id={`h3-fx-layer-${l.key}`} dispMap={radialDispMap} diagPx={fxDiagPx} aspect={fxAspect} />
                ) : null,
              )}
            </defs>
          </svg>
          {/* (правка 874, 877, 883) видео-слои поверх базового кадра, синхронно playT.
              Бокс видео = vScale% × vScale% панели с object-fit: contain — при уменьшении
              высоты панели видео уменьшается в масштабе целиком и никогда не обрезается. */}
          {!result &&
            layers.map((l) => {
              const len = layerLen(l)
              if (l.hidden || playT < l.at || playT >= l.at + len) return null
              // (правка 876) эффекты слоя показываем в превью так же, как у базовых клипов
              const fxCss = shotFxCss(l.fx, `h3-fx-layer-${l.key}`)
              return (
                <video
                  key={l.key}
                  ref={(el) => {
                    if (el) layerElsRef.current.set(l.key, el)
                    else layerElsRef.current.delete(l.key)
                  }}
                  src={l.url}
                  playsInline
                  preload="auto"
                  className="absolute object-contain"
                  style={{
                    left: '50%',
                    top: '50%',
                    transform: `translate(-50%, -50%) scale(${fxCss.scaleX}, ${fxCss.scaleY})`,
                    filter: fxCss.filter,
                    width: `${Math.round(vScale * 100)}%`,
                    height: `${Math.round(vScale * 100)}%`,
                    maxWidth: '100%',
                    maxHeight: `${Math.round(vScale * 100)}%`,
                    objectFit: 'contain',
                    zIndex: 5 + l.track,
                  }}
                />
              )
            })}
          {/* (правка 874) аудиоклипы звуковых дорожек в превью (скрытые <audio>), микшируются с базой */}
          {!result &&
            audios.map((a) => {
              const len = audioLen(a)
              if (a.muted || playT < a.at || playT >= a.at + len) return null
              return (
                <audio
                  key={a.key}
                  ref={(el) => {
                    if (el) audioElsRef.current.set(a.key, el)
                    else audioElsRef.current.delete(a.key)
                  }}
                  src={a.url}
                  preload="auto"
                  className="hidden"
                />
              )
            })}
          {[0, 1].map((b) => {
            // (правка 858, 859) живые CSS+SVG эффекты (отражение, кривые, дисперсия, яркость/контраст/насыщенность)
            const bKey = buf === b ? (previewVolKeyRef.current ?? bufShotKeyRef.current[b] ?? selectedKey) : bufShotKeyRef.current[b]
            const bShot = !result && bKey ? shots.find((s) => s.key === bKey) : null
            const fxCss = shotFxCss(bShot?.fx, `h3-fx-buf-${b}`)
            return (
              <video
                key={b}
                ref={b === 0 ? previewARef : previewBRef}
                playsInline
                preload="auto"
                className="absolute cursor-pointer object-contain"
                style={{
                  left: '50%',
                  top: '50%',
                  transform: `translate(-50%, -50%) scale(${fxCss.scaleX}, ${fxCss.scaleY})`,
                  filter: fxCss.filter,
                  width: `${Math.round(vScale * 100)}%`,
                  height: `${Math.round(vScale * 100)}%`,
                  maxWidth: '100%',
                  maxHeight: `${Math.round(vScale * 100)}%`,
                  objectFit: 'contain',
                  opacity: !inGap && buf === b ? 1 : 0,
                  pointerEvents: buf === b ? 'auto' : 'none',
                }}
                onClick={togglePlay}
                onLoadedMetadata={(e) => {
                  const v = e.currentTarget
                  const w = wantSeekRef.current[b]
                  if (w != null) {
                    try { v.currentTime = w } catch { /* ignore */ }
                    wantSeekRef.current[b] = null
                  }
                  // гретый резерв остаётся на паузе, играем только активный буфер
                  if (playingRef.current && !inGapRef.current && bufRef.current === b) void v.play().catch(() => {})
                }}
                onSeeked={(e) => {
                  // (правка 858) коалесинг seek при быстром скрабе: если за время декода
                  // кадра курсор ушёл дальше, сразу запускаем декод самой свежей точки
                  const next = pendingSeekRef.current[b]
                  if (next != null) {
                    pendingSeekRef.current[b] = null
                    const v = e.currentTarget
                    if (Math.abs(v.currentTime - next) > 0.004) {
                      try { v.currentTime = next } catch { /* ignore */ }
                    }
                  }
                }}
                onEnded={(e) => {
                  if (!playingRef.current || inGapRef.current || bufRef.current !== b) return
                  const i = idxRef.current
                  const sq = seqRef.current
                  const row = i >= 0 ? sq[i] : undefined
                  if (loopClipRef.current && row) {
                    const v = e.currentTarget
                    try { v.currentTime = row.r.start + 0.001 } catch { /* ignore */ }
                    void v.play().catch(() => {})
                    syncPlayheadDOM(row.offset)
                    setPlayT(row.offset)
                    return
                  }
                  const baseEnd = sq.length ? sq[sq.length - 1].offset + sq[sq.length - 1].len : 0
                  if (i >= 0 && i + 1 < sq.length) {
                    const ni = i + 1
                    if (sq[ni].gap >= 0.02 && row) {
                      startGapPlay(row.offset + row.len, sq[ni].offset, ni)
                    } else {
                      const sb = b === 0 ? 1 : 0
                      const sel = bufEl(sb)
                      const stg = stageSeekRef.current
                      if (stg && stg.idx === ni && sel && sel.readyState >= 2) swapTo(sb)
                      else showClip(ni, sq[ni].r.start, true)
                    }
                  }
                  // (правка 879) хвост композиции за концом V1 доигрываем по часам
                  else if (tlEndRef.current > baseEnd + 0.02) startGapPlay(baseEnd, tlEndRef.current, -1)
                  else if (loop && sq.length) {
                    syncPlayheadDOM(0)
                    setPlayT(0)
                    if (sq[0].gap >= 0.02) startGapPlay(0, sq[0].offset, 0)
                    else showClip(0, sq[0].r.start, true)
                  }
                  else stopSeq(false)
                }}
                onTimeUpdate={(e) => {
                  // на паузе не даём уйти за границу подрезки
                  const i = idxRef.current
                  if (i < 0 || playingRef.current || bufRef.current !== b) return
                  const v = e.currentTarget
                  const row = seqRef.current[i]
                  if (row && v.currentTime >= row.r.end - 0.02) v.currentTime = Math.max(row.r.start, row.r.end - 0.02)
                }}
              />
            )
          })}
          {/* (правка 859, 884, 910) анимированный киношный шум (зерно 35mm, 24 к/с):
              отдельный слой на КАЖДЫЙ видимый клип с эффектом — база и слои V2+ */}
          {grainOverlays.length > 0 && grainTile && (
            <div ref={grainOverlayRef} className="pointer-events-none absolute inset-0">
              {grainOverlays.map((g) => (
                /* (правка 1252) на каждый клип ДВА слоя зерна: overlay (как
                   было) плюс компаньон soft-light. Одиночный overlay давит
                   зерно в тенях и на светах (σ 9.4 на базе 32 против 37.6 на
                   128), а ffmpeg в файле добавляет постоянное σ по всему
                   кадру — из-за этого файл выглядел шумнее превью. Второй
                   слой лежит ПОСЛЕ первого в DOM, поэтому при равном z-index
                   он рисуется поверх него. */
                <Fragment key={g.key}>
                  <div
                    className="pointer-events-none absolute"
                    style={{
                      left: '50%',
                      top: '50%',
                      transform: 'translate(-50%, -50%)',
                      width: `${Math.round(vScale * 100)}%`,
                      height: `${Math.round(vScale * 100)}%`,
                      backgroundImage: `url(${grainTile})`,
                      backgroundRepeat: 'repeat',
                      mixBlendMode: 'overlay',
                      // (правка 1235) формула силы — общая с рендером: из неё же
                      // считается noise= в ffmpeg, поэтому превью и файл совпадают
                      opacity: grainOverlayOpacity(g.grain),
                      // (правка 910) порядок как у видео: база 1, слой 5+track
                      zIndex: g.z,
                    }}
                  />
                  <div
                    className="pointer-events-none absolute"
                    style={{
                      left: '50%',
                      top: '50%',
                      transform: 'translate(-50%, -50%)',
                      width: `${Math.round(vScale * 100)}%`,
                      height: `${Math.round(vScale * 100)}%`,
                      backgroundImage: `url(${grainTile})`,
                      backgroundRepeat: 'repeat',
                      mixBlendMode: 'soft-light',
                      opacity: grainOverlaySoftOpacity(g.grain),
                      zIndex: g.z,
                    }}
                  />
                </Fragment>
              ))}
            </div>
          )}
          {!previewSrc && !layers.length && !audios.length && (
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3 text-muted-foreground">
              <div className="flex h-14 w-14 items-center justify-center rounded-2xl border border-border bg-[var(--surface-1)]/80 shadow-inner">
                <FilmIcon className="h-6 w-6 text-mode/70" />
              </div>
              <div className="text-center">
                <div className="text-xs font-medium text-foreground/80">
                  {shots.length
                    ? tt("Выберите клип на таймлайне или нажмите «Играть»")
                    : tt("Таймлайн пуст")}
                </div>
                <div className="mt-0.5 text-[11px] text-muted-foreground">
                  {shots.length
                    ? tt("Пробел — старт/пауза · S — разрез · Колесо мыши — масштаб")
                    : tt("Перетащите видео из галереи справа на любую дорожку")}
                </div>
              </div>
            </div>
          )}
          {result && (
            <div className="absolute left-3 top-3 flex items-center gap-1.5 rounded-lg border border-success/40 bg-success/10/85 px-2.5 py-1 text-xs font-medium text-success shadow-lg backdrop-blur-md">
              <span className="h-1.5 w-1.5 rounded-full bg-success" />
              {' '}{tt("Готово:")}{' '} {result.filename}
            </div>
          )}
          {isFs && (
            <button
              className="absolute right-3 top-3 z-10 rounded-lg border border-white/15 bg-black/70 p-2 text-white/80 backdrop-blur-md transition-colors hover:bg-black/90 hover:text-white"
              onClick={() => setIsFs(false)}
              title={tt("Выйти из полноэкранного режима (Esc)")}
            >
              <MinimizeIcon className="h-4 w-4" />
            </button>
          )}
          {/* масштаб превью */}
          <div className="absolute bottom-2.5 right-2.5 flex items-center gap-0.5 rounded-lg border border-white/10 bg-black/65 px-1.5 py-1 text-xs text-white/80 shadow-md backdrop-blur-md">
            <button
              className="rounded p-1 transition-colors hover:bg-white/10 hover:text-white"
              onClick={() => setVScale((s) => Math.max(0.2, +(s - 0.1).toFixed(2)))}
              title={tt("Уменьшить превью")}
            >
              <ZoomOutIcon className="h-3.5 w-3.5" />
            </button>
            <button
              className="w-11 text-center font-mono text-[11px] tabular-nums hover:text-white"
              onClick={() => setVScale(0.8)}
              title={tt("Клик — сбросить масштаб превью (80%)")}
            >
              {Math.round(vScale * 100)}%
            </button>
            <button
              className="rounded p-1 transition-colors hover:bg-white/10 hover:text-white"
              onClick={() => setVScale((s) => Math.min(1, +(s + 0.1).toFixed(2)))}
              title={tt("Увеличить превью")}
            >
              <ZoomInIcon className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* граница между превью и таймлайном — тянем вверх/вниз */}
        <div
          className="group flex h-2 shrink-0 cursor-ns-resize items-center justify-center border-t border-border bg-[var(--surface-1)] transition-colors hover:bg-mode/15"
          onPointerDown={startTlResize}
          title={tt("Потяните вверх/вниз — высота панели таймлайна (дорожки не растягиваются). Ctrl+колесо на таймлайне — высота всех дорожек")}
        >
          <div className="h-0.5 w-10 rounded-full bg-border transition-colors group-hover:bg-mode/15" />
        </div>

        {/* (правка 861) транспорт + настройки таймлайна: прямо над самим таймлайном */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border bg-[var(--surface-1)] px-3 py-1.5">
          {/* слева: история, разрез, магнит, дорожки, очистка таймлайна */}
          <div className="flex flex-wrap items-center gap-1.5">
            <div className="flex items-center rounded-lg border border-border bg-[var(--surface-2)] p-0.5">
              <button
                className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-[var(--surface-3)] hover:text-foreground disabled:pointer-events-none disabled:opacity-35"
                onClick={undo}
                disabled={!canUndo}
                title={tt("Отменить (Ctrl+Z)")}
              >
                <Undo2Icon className="h-3.5 w-3.5" />
              </button>
              <button
                className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-[var(--surface-3)] hover:text-foreground disabled:pointer-events-none disabled:opacity-35"
                onClick={redo}
                disabled={!canRedo}
                title={tt("Повторить (Ctrl+Shift+Z или Ctrl+Y)")}
              >
                <Redo2Icon className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="flex items-center rounded-lg border border-border bg-[var(--surface-2)] p-0.5">
              <button
                className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-[var(--surface-3)] hover:text-foreground disabled:pointer-events-none disabled:opacity-35"
                onClick={splitAtPlayhead}
                disabled={tlEnd <= 0}
                title={tt("Разрезать клип на плейхеде (S): режет все дорожки под плейхедом")}
              >
                <ScissorsIcon className="h-3.5 w-3.5" />
              </button>
              <button
                className={cn(
                  'rounded-md p-1.5 transition-colors',
                  snap
                    ? 'bg-mode/20 text-mode'
                    : 'text-muted-foreground hover:bg-[var(--surface-3)] hover:text-foreground',
                )}
                onClick={() => setSnap((v) => !v)}
                title={tt("Магнит: прилипание к краям клипов и плейхеду")}
              >
                <MagnetIcon className="h-3.5 w-3.5" />
              </button>
            </div>

            {/* (правка 874, 883) создание и удаление видеодорожек (V+ / V−) и аудиодорожек (A+ / A−) */}
            <div className="flex items-center rounded-lg border border-border bg-[var(--surface-2)] p-0.5">
              <button
                className="rounded-md px-1.5 py-1 text-muted-foreground transition-colors hover:bg-[var(--surface-3)] hover:text-foreground"
                onClick={() => {
                  const rowsNow = Math.max(layerTracks, layers.reduce((m, l) => Math.max(m, l.track), 0))
                  if (rowsNow >= MAX_TRACKS) {
                    showToast(`Не более ${MAX_TRACKS} видеодорожек`, 'error')
                    return
                  }
                  pushHistory()
                  setLayerTracks(rowsNow + 1)
                  showToast(`Добавлена видеодорожка V${rowsNow + 2} — перетащите файл из галереи на неё`)
                }}
                title={tt("Добавить видеодорожку (V2, V3…)")}
              >
                <span className="font-mono text-[11px] font-semibold">V+</span>
              </button>
              <button
                className="rounded-md px-1.5 py-1 text-muted-foreground transition-colors hover:bg-destructive/15 hover:text-destructive disabled:pointer-events-none disabled:opacity-35"
                disabled={layerRows.length === 0}
                onClick={() => {
                  if (layerRows.length > 0) removeVideoTrack(layerRows[0])
                }}
                title={layerRows.length > 0 ? tt("Удалить верхнюю видеодорожку V{{p1}}", { p1: layerRows[0] + 1 }) : tt("Нет дополнительных видеодорожек для удаления")}
              >
                <span className="font-mono text-[11px] font-semibold">V−</span>
              </button>
              <div className="mx-0.5 h-3.5 w-px bg-border" />
              <button
                className="rounded-md px-1.5 py-1 text-muted-foreground transition-colors hover:bg-[var(--surface-3)] hover:text-foreground"
                onClick={() => {
                  // (правка 880) новая аудиодорожка: A2, A3… — верхняя существующая + 1
                  const rowsNow = Math.max(audioTracks, audios.reduce((m, a) => Math.max(m, a.track), 0))
                  if (rowsNow >= MAX_TRACKS) {
                    showToast(`Не более ${MAX_TRACKS} аудиодорожек`, 'error')
                    return
                  }
                  pushHistory()
                  setAudioTracks(rowsNow + 1)
                  showToast(`Добавлена аудиодорожка A${rowsNow + 1} — перетащите аудиофайл на неё`)
                }}
                title={tt("Добавить аудиодорожку (A1, A2…)")}
              >
                <span className="font-mono text-[11px] font-semibold">A+</span>
              </button>
              <button
                className="rounded-md px-1.5 py-1 text-muted-foreground transition-colors hover:bg-destructive/15 hover:text-destructive disabled:pointer-events-none disabled:opacity-35"
                disabled={audioRows.length === 0}
                onClick={() => {
                  if (audioRows.length > 0) removeAudioTrack(audioRows[audioRows.length - 1])
                }}
                title={audioRows.length > 0 ? tt("Удалить аудиодорожку A{{p1}}", { p1: audioRows[audioRows.length - 1] }) : tt("Нет аудиодорожек для удаления")}
              >
                <span className="font-mono text-[11px] font-semibold">A−</span>
              </button>
              <button
                className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-[var(--surface-3)] hover:text-success"
                onClick={() => audioFileInputRef.current?.click()}
                title={tt("Импорт аудиофайла с диска на аудиодорожку (встаёт по плейхеду)")}
              >
                <MusicIcon className="h-3.5 w-3.5" />
              </button>
            </div>
            <input
              ref={audioFileInputRef}
              type="file"
              accept="audio/*,.mp3,.wav,.m4a,.aac,.ogg,.flac,.opus"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0]
                e.target.value = ''
                if (f) void importAndAddAudio(f)
              }}
            />
            {(shots.length > 0 || layers.length > 0 || audios.length > 0 || layerRows.length > 0 || audioRows.length > 0) && (
              <button
                className="inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-[var(--surface-2)] px-2.5 text-xs text-muted-foreground transition-colors hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive"
                onClick={() => {
                  // (правка 880) очищаем все дорожки одинаково: видеоряды и аудиоряды
                  pushHistory()
                  // (правка 1406) resetHead=true: плейхед и таймкод встают в ноль,
                  // иначе после очистки оставался «0:10.0 / 0:17.0» от прошлой позиции
                  stopSeq(true)
                  setShots([])
                  setLayers([])
                  setAudios([])
                  setLayerTracks(0)
                  setAudioTracks(0)
                  setSelectedKey(null)
                  setSelectedLayerKey(null)
                  setSelectedAudioKey(null)
                  setResult(null)
                }}
                title={tt("Очистить все дорожки таймлайна")}
              >
                <TrashIcon className="h-3 w-3" />
                <span>{tt("Очистить")}</span>
              </button>
            )}
          </div>

          {/* по центру: транспорт воспроизведения и общая громкость */}
          <div className="flex items-center gap-2">
            <div className="flex items-center gap-1 rounded-lg border border-border bg-[var(--surface-2)] p-0.5">
              <button
                className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-[var(--surface-3)] hover:text-foreground disabled:pointer-events-none disabled:opacity-35"
                onClick={() => seekTo(0)}
                disabled={tlEnd <= 0}
                title={tt("В начало")}
              >
                <SkipBackIcon className="h-3.5 w-3.5" />
              </button>
              <button
                className="flex h-7 w-8 items-center justify-center rounded-md bg-[var(--primary)] text-primary-foreground shadow-sm transition-colors hover:brightness-95 disabled:pointer-events-none disabled:opacity-40"
                onClick={togglePlay}
                disabled={tlEnd <= 0}
                title={tt("Играть / пауза (пробел)")}
              >
                {playing ? <PauseIcon className="h-3.5 w-3.5" /> : <PlayIcon className="h-3.5 w-3.5 fill-current" />}
              </button>
              <button
                className={cn(
                  'rounded-md p-1.5 transition-colors',
                  loop
                    ? 'bg-mode/20 text-mode'
                    : 'text-muted-foreground hover:bg-[var(--surface-3)] hover:text-foreground',
                )}
                onClick={() => setLoop((v) => !v)}
                title={tt("Повтор всей последовательности (луп)")}
              >
                <RepeatIcon className="h-3.5 w-3.5" />
              </button>
              <button
                className={cn(
                  'rounded-md p-1.5 transition-colors',
                  loopClip
                    ? 'bg-mode/20 text-mode'
                    : 'text-muted-foreground hover:bg-[var(--surface-3)] hover:text-foreground',
                )}
                onClick={() => setLoopClip((v) => !v)}
                title={tt("Повторять текущий клип (не переходя дальше по таймлайну)")}
              >
                <Repeat1Icon className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="flex h-8 items-center gap-2 rounded-lg border border-border bg-[var(--surface-2)] px-2">
              <button
                className={cn(
                  'rounded p-1 transition-colors hover:bg-[var(--surface-3)]',
                  muted ? 'text-muted-foreground/50' : 'text-muted-foreground hover:text-foreground',
                )}
                onClick={() => setMuted((v) => !v)}
                title={muted ? tt("Включить звук превью") : tt("Выключить звук превью")}
              >
                {muted ? <VolumeXIcon className="h-3.5 w-3.5" /> : <Volume2Icon className="h-3.5 w-3.5" />}
              </button>
              <div
                className="w-20"
                title={tt("Громкость превью — только для прослушивания, на готовое видео не влияет")}
              >
                <Slider
                  min={0}
                  max={100}
                  step={1}
                  value={[Math.round(masterVol * 100)]}
                  onValueChange={([v]) => setMasterVol(v / 100)}
                />
              </div>
              <span className="w-8 text-right font-mono text-[10px] tabular-nums text-muted-foreground">
                {Math.round(masterVol * 100)}%
              </span>
            </div>

            <span
              ref={timecodeRef}
              className="rounded-lg border border-border bg-[var(--surface-2)] px-2.5 py-1 font-mono text-xs tabular-nums text-foreground/90"
            >
              {/* (правка 1406) текст таймкода пишут только ref-спаны и
                  syncPlayheadDOM — React больше не патчит текстовые узлы,
                  которые им подменили (зависавший таймкод после скраба) */}
              <span ref={tcCurRef} />
              {' / '}
              <span ref={tcTotRef} />
            </span>
          </div>

          {/* справа: масштаб таймлайна + полный экран */}
          <div className="flex items-center gap-1.5 text-xs">
            <div className="flex items-center rounded-lg border border-border bg-[var(--surface-2)] p-0.5">
              <button
                className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-[var(--surface-3)] hover:text-foreground"
                onClick={() => setPps((p) => Math.max(8, Math.round(p / 1.5)))}
                title={tt("Уменьшить масштаб таймлайна")}
              >
                <ZoomOutIcon className="h-3.5 w-3.5" />
              </button>
              <span
                className="w-14 text-center font-mono text-[11px] tabular-nums text-muted-foreground"
                title={tt("Колесо мыши над таймлайном — тот же масштаб")}
              >
                {pps} {' '}{tt("px/с")}
              </span>
              <button
                className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-[var(--surface-3)] hover:text-foreground"
                onClick={() => setPps((p) => Math.min(240, Math.round(p * 1.5)))}
                title={tt("Увеличить масштаб таймлайна")}
              >
                <ZoomInIcon className="h-3.5 w-3.5" />
              </button>
              <button
                className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-[var(--surface-3)] hover:text-foreground disabled:pointer-events-none disabled:opacity-35"
                onClick={fitZoom}
                disabled={tlEnd <= 0}
                title={tt("Вписать весь таймлайн в окно")}
              >
                <FrameIcon className="h-3.5 w-3.5" />
              </button>
            </div>
            <button
              className="rounded-lg border border-border bg-[var(--surface-2)] p-1.5 text-muted-foreground transition-colors hover:bg-[var(--surface-3)] hover:text-foreground"
              onClick={toggleFullscreen}
              title={isFs ? tt("Выйти из полноэкранного режима (F)") : tt("Просмотр на весь экран (F)")}
            >
              {isFs ? <MinimizeIcon className="h-3.5 w-3.5" /> : <MaximizeIcon className="h-3.5 w-3.5" />}
            </button>
          </div>
        </div>

        {/* таймлайн: линейка + дорожка + плейхед.
            (правка 881) раньше ряды дорожек (shrink-0 + overflow-y-hidden) переполняли
            окно при большой высоте дорожек — превью сминалось и обрезалось. Теперь
            контейнер может сжиматься и листается по вертикали. */}
        <div
          ref={scrollerRef}
          className="min-h-0 shrink-0 overflow-x-auto overflow-y-auto border-t border-border bg-[var(--surface-0)] px-3 py-2.5"
          style={{ height: tlH, maxHeight: 'max(96px, calc(100% - 250px))' }}
          onContextMenu={onTimelineContextMenu}
          onDragOver={(e) => {
            const el = e.target as HTMLElement | null
            const aRow = el?.closest('[data-audio-row]')
            const lRow = el?.closest('[data-layer-row]')
            const d = dragRef.current
            // (правка 874) над аудиорядом принимаем и файлы из проводника (dragRef пуст)
            if (aRow) {
              if (d || Array.from(e.dataTransfer.types || []).includes('Files')) {
                e.preventDefault()
                e.dataTransfer.dropEffect = 'copy'
                setDropIdx(null)
              }
              return
            }
            if (lRow) {
              if (d?.kind === 'gallery') {
                e.preventDefault()
                e.dataTransfer.dropEffect = 'copy'
                setDropIdx(null)
              }
              return
            }
            if (!d) return
            e.preventDefault()
            e.dataTransfer.dropEffect = d.kind === 'gallery' ? 'copy' : 'move'
            setDropIdx(computeDropIdx(e.clientX))
          }}
          onDragLeave={() => setDropIdx(null)}
          onDrop={onTimelineDrop}
        >
          <div className="relative" style={{ width: `${Math.max(400, (tlEnd + 5) * pps)}px` }}>
            {/* линейка времени — (правка 1406) посекундная разметка: мелкие
                штрихи на каждую секунду, средние на rulerStep/5, крупные с
                подписью. Sticky: при прокрутке вниз по дорожкам шкала остаётся
                перед глазами. Фон — три слоя repeating-линейных градиентов
                с разной высотой и прибитыми к низу. */}
            <div
              className="sticky top-0 z-30 mb-1 h-5 cursor-pointer select-none rounded-t border-b border-border/60 bg-[var(--surface-0)]"
              onPointerDown={startScrub}
              title={tt("Клик или тяните — перемотка")}
              style={{
                backgroundImage: [
                  'linear-gradient(to right, color-mix(in srgb, var(--muted-foreground) 55%, transparent) 0 1px, transparent 1px)',
                  'linear-gradient(to right, color-mix(in srgb, var(--muted-foreground) 80%, transparent) 0 1px, transparent 1px)',
                  'linear-gradient(to right, color-mix(in srgb, var(--foreground) 55%, transparent) 0 1px, transparent 1px)',
                ].join(', '),
                backgroundSize: `${pps}px 5px, ${(rulerStep / 5) * pps}px 9px, ${rulerStep * pps}px 100%`,
                backgroundPosition: '0 100%, 0 100%, 0 0',
                backgroundRepeat: 'repeat-x, repeat-x, repeat-y',
              }}
            >
              {rulerLabels}
            </div>
            {/* (правка 874) ряды видео-слоёв V2+ над базой: верхний ряд перекрывает нижние */}
            {layerRows.map((t) => {
              // (правка 879) все дорожки одинаковые: та же высота и оформление, что у V1
              const h = trackH
              const clips = layers.filter((l) => l.track === t)
              return (
                <div
                  key={`layer-${t}`}
                  data-layer-row={t}
                  className="relative mb-1 overflow-hidden rounded-lg border border-border bg-[var(--surface-1)] shadow-inner"
                  style={{ height: h }}
                  onPointerDown={(e) => {
                    if ((e.target as HTMLElement | null) === e.currentTarget) startScrub(e)
                  }}
                  title={tt("Дорожка V{{p1}}: перетащите сюда файл из галереи", { p1: t + 1 })}
                >
                  <div className="absolute left-1.5 top-1 z-20 flex items-center gap-0.5 rounded-md border border-border/60 bg-[var(--surface-2)]/90 px-1.5 py-0.5 shadow-sm backdrop-blur-sm">
                    <span className="pointer-events-none font-mono text-[9px] font-semibold text-muted-foreground">
                      V{t + 1}
                    </span>
                    <button
                      type="button"
                      data-remove-video-track={t}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation()
                        removeVideoTrack(t)
                      }}
                      className="rounded px-0.5 font-mono text-[10px] leading-none text-muted-foreground hover:bg-destructive/30 hover:text-destructive"
                      title={tt("Удалить дорожку V{{p1}}", { p1: t + 1 })}
                    >
                      ×
                    </button>
                  </div>
                  {clips.map((l) => {
                    const w = Math.max(14, layerLen(l) * pps)
                    // (правка 876) кинополоса на чипе слоя — как у базовой дорожки;
                    // пока строится новая — показываем предыдущую с cover-кропом
                    const { w: sw, h: sh, r: sr } = layerStripReq(l)
                    const exactStrip = strips[stripKey(l.url, sr, sw, sh)]
                    const strip = exactStrip || lastStripByLayerRef.current[l.key]
                    const isSel = isClipSelected('layer', l.key)
                    return (
                      <div
                        key={l.key}
                        data-layer-key={l.key}
                        onPointerDown={(e) => startFreeClipDrag(e, 'layer', l)}
                        onContextMenu={onClipContextMenu}
                        className={cn(
                          'group absolute inset-y-0 cursor-grab select-none overflow-hidden rounded-md border bg-[var(--surface-2)] transition-shadow active:cursor-grabbing',
                          isSel
                            ? 'z-10 border-mode/40 ring-2 ring-mode/40 shadow-[0_0_14px_rgba(167,139,250,0.28)]'
                            : 'border-border/80 hover:border-mode/50',
                          l.hidden && 'opacity-40',
                        )}
                        style={{
                          left: `${l.at * pps}px`,
                          width: `${w}px`,
                          backgroundImage: strip ? `url(${strip})` : undefined,
                          backgroundSize: exactStrip ? '100% 100%' : 'cover',
                          backgroundPosition: 'center',
                          backgroundRepeat: 'no-repeat',
                        }}
                        title={tt("{{p1}} · дорожка V{{p2}} · старт {{p3}} с · длина {{p4}} с{{p5}}", { p1: l.name, p2: t + 1, p3: l.at.toFixed(2), p4: layerLen(l).toFixed(1), p5: l.audioClipKey ? ' · звук на A-дорожке' : l.muted ? ' · звук удалён' : ` · громкость ${Math.round((l.vol ?? 1) * 100)}%` })}
                      >
                        {!strip && (
                          <img
                            src={`${l.url}${l.url.includes('?') ? '&' : '?'}width=160`}
                            alt=""
                            draggable={false}
                            loading="lazy"
                            className="h-full w-full object-cover opacity-70"
                            onError={(e) => { (e.target as HTMLImageElement).style.display = 'none' }}
                          />
                        )}
                        {/* (правка 878) маркер: клип слоя ждёт чистовик из Refine */}
                        {pendingReturn[l.key] && (
                          <span
                            className="absolute left-1.5 top-1 flex items-center gap-0.5 rounded bg-[var(--primary)]/90 px-1.5 py-0.5 text-[9px] font-semibold text-primary-foreground shadow animate-pulse"
                            title={tt("Отправлен в Refine — придёт и заменит этот клип")}
                          >
                            <Wand2Icon className="h-2.5 w-2.5" />
                            Refine
                          </span>
                        )}
                        {/* (правка 876) маркер активных эффектов на слое */}
                        {!pendingReturn[l.key] && hasFx(l.fx) && (
                          <span
                            className="pointer-events-none absolute left-1.5 top-1 rounded bg-[var(--primary)]/90 px-1.5 py-0.5 text-[9px] font-semibold text-primary-foreground shadow"
                            title={tt("На клипе применены эффекты")}
                          >
                            FX
                          </span>
                        )}
                        <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-between gap-1 bg-gradient-to-t from-black/85 via-black/55 to-transparent px-1.5 pb-0.5 pt-2 text-[10px] leading-4 text-white">
                          <span className="truncate font-medium">{l.name}</span>
                          <span className="shrink-0 font-mono text-[9px] text-white/80 tabular-nums">
                            {layerLen(l).toFixed(1)}{tt("с")}{l.hidden ? tt("· скрыт") : ''}{l.audioClipKey ? tt("· звук на A") : l.muted ? tt("· без звука") : ''}
                          </span>
                        </div>
                        <div
                          data-trim-handle="start"
                          onPointerDown={(e) => startFreeTrimDrag(e, 'layer', l, 'start')}
                          className="absolute inset-y-0 left-0 flex w-2.5 cursor-ew-resize items-center justify-center bg-[var(--primary)]/0 transition-colors group-hover:bg-[var(--primary)]/70"
                          title={tt("Подрезать начало")}
                        >
                          <span className="h-3 w-0.5 rounded-full bg-white/0 group-hover:bg-white/90" />
                        </div>
                        <div
                          data-trim-handle="end"
                          onPointerDown={(e) => startFreeTrimDrag(e, 'layer', l, 'end')}
                          className="absolute inset-y-0 right-0 flex w-2.5 cursor-ew-resize items-center justify-center bg-[var(--primary)]/0 transition-colors group-hover:bg-[var(--primary)]/70"
                          title={tt("Подрезать конец")}
                        >
                          <span className="h-3 w-0.5 rounded-full bg-white/0 group-hover:bg-white/90" />
                        </div>
                        <button
                          onClick={(e) => { e.stopPropagation(); sendLayerToRefine(l) }}
                          className="absolute right-6 top-1 hidden rounded-md bg-black/70 p-1 text-primary-foreground/80 backdrop-blur-sm transition-colors hover:bg-[var(--primary)] hover:text-primary-foreground group-hover:block"
                          title={tt("В Refine (исходник слоя целиком)")}
                        >
                          <Wand2Icon className="h-2.5 w-2.5" />
                        </button>
                        <button
                          onClick={(e) => { e.stopPropagation(); removeLayerClip(l.key) }}
                          className="absolute right-1 top-1 hidden rounded-md bg-black/70 p-1 text-white/80 backdrop-blur-sm transition-colors hover:bg-destructive hover:text-white group-hover:block"
                          title={tt("Убрать клип")}
                        >
                          <XIcon className="h-2.5 w-2.5" />
                        </button>
                      </div>
                    )
                  })}
                </div>
              )
            })}
            {/* дорожка с клипами (правка 860: клипы позиционируются по offset и двигаются свободно с паузами gap) */}
            <div
              ref={trackRef}
              data-base-row="1"
              className="relative mb-1 overflow-hidden rounded-lg border border-border bg-[var(--surface-1)] shadow-inner"
              style={{
                height: trackH,
                backgroundImage:
                  seq.length > 0
                    ? 'repeating-linear-gradient(-45deg, rgba(167,139,250,0.035) 0 6px, transparent 6px 12px)'
                    : undefined,
              }}
              onPointerDown={(e) => {
                if ((e.target as HTMLElement | null) === e.currentTarget) startScrub(e)
              }}
            >
              <div className="absolute left-1.5 top-1 z-20 flex items-center gap-0.5 rounded-md border border-border/60 bg-[var(--surface-2)]/90 px-1.5 py-0.5 shadow-sm backdrop-blur-sm">
                <span className="pointer-events-none font-mono text-[9px] font-semibold text-muted-foreground">V1</span>
                {(layerRows.length > 0 || shots.length > 0) && (
                  <button
                    type="button"
                    data-remove-video-track={0}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation()
                      removeVideoTrack(0)
                    }}
                    className="rounded px-0.5 font-mono text-[10px] leading-none text-muted-foreground hover:bg-destructive/30 hover:text-destructive"
                    title={layerRows.length > 0 ? tt("Удалить дорожку V1") : tt("Очистить дорожку V1")}
                  >
                    ×
                  </button>
                )}
              </div>
              {seq.map((row) => {
                const w = Math.max(16, row.len * pps)
                const exactStrip = strips[stripKey(row.shot.url, row.r, w, Math.max(24, trackH))]
                // (правка 860) пока при растягивании панели таймлайна вверх/вниз новая
                // полоса ещё строится, показываем предыдущую полосу клипа с cover-кадрированием,
                // а сама makeStrip рисует каждую ячейку с cover-кропом — кадры никогда не растягиваются
                const strip = exactStrip || lastStripByShotRef.current[row.shot.key]
                const isSel = isClipSelected('shot', row.shot.key)
                return (
                  <div
                    key={row.shot.key}
                    data-clip={row.shot.key}
                    onPointerDown={(e) => startClipDrag(e, row)}
                    onContextMenu={onClipContextMenu}
                    className={cn(
                      'group absolute inset-y-0 cursor-grab select-none overflow-hidden rounded-md border bg-[var(--surface-2)] transition-shadow active:cursor-grabbing',
                      isSel
                        ? 'z-10 border-mode/40 ring-2 ring-mode/40 shadow-[0_0_14px_rgba(167,139,250,0.28)]'
                        : 'border-border/80 hover:border-mode/50',
                    )}
                    style={{
                      left: `${row.offset * pps}px`,
                      width: `${w}px`,
                      backgroundImage: strip ? `url(${strip})` : undefined,
                      backgroundSize: exactStrip ? '100% 100%' : 'cover',
                      backgroundPosition: 'center',
                      backgroundRepeat: 'no-repeat',
                    }}
                    title={`${tt("{{p1}} · старт {{p2}} с · длина {{p3}} с{{p4}}", { p1: row.shot.name, p2: row.offset.toFixed(2), p3: row.len.toFixed(1), p4: row.gap >= 0.02 ? tt(" · пауза перед клипом {{p1}} с", { p1: row.gap.toFixed(2) }) : '' })}${row.shot.muted ? tt(' · звук отделён на аудиодорожку') : ''}`}
                  >
                    {!strip && (
                      <img
                        src={`${row.shot.url}${row.shot.url.includes('?') ? '&' : '?'}width=160`}
                        alt=""
                        draggable={false}
                        loading="lazy"
                        className="h-full w-full object-cover opacity-70"
                        onError={(e) => { (e.target as HTMLImageElement).style.display = 'none' }}
                      />
                    )}
                    <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-between gap-1 bg-gradient-to-t from-black/85 via-black/55 to-transparent px-1.5 pb-0.5 pt-2 text-[10px] leading-4 text-white">
                      <span className="truncate font-medium">{row.shot.name}</span>
                      <span className="flex shrink-0 items-center gap-1 font-mono text-[9px] text-white/80 tabular-nums">
                        {/* (правка 1064) звук ушёл на аудиодорожку */}
                        {row.shot.muted && <VolumeXIcon className="h-2.5 w-2.5 text-white/75" />}
                        <span>
                          {row.len.toFixed(1)}{tt("с")}{!row.shot.muted && row.shot.vol != null && row.shot.vol !== 1 ? ` · ${Math.round(row.shot.vol * 100)}%` : ''}
                        </span>
                      </span>
                    </div>
                    <div
                      data-trim-handle="start"
                      onPointerDown={(e) => startTrimDrag(e, row.shot, 'start')}
                      className="absolute inset-y-0 left-0 flex w-2.5 cursor-ew-resize items-center justify-center bg-[var(--primary)]/0 transition-colors group-hover:bg-[var(--primary)]/70"
                      title={tt("Подрезать начало")}
                    >
                      <span className="h-3 w-0.5 rounded-full bg-white/0 group-hover:bg-white/90" />
                    </div>
                    <div
                      data-trim-handle="end"
                      onPointerDown={(e) => startTrimDrag(e, row.shot, 'end')}
                      className="absolute inset-y-0 right-0 flex w-2.5 cursor-ew-resize items-center justify-center bg-[var(--primary)]/0 transition-colors group-hover:bg-[var(--primary)]/70"
                      title={tt("Подрезать конец")}
                    >
                      <span className="h-3 w-0.5 rounded-full bg-white/0 group-hover:bg-white/90" />
                    </div>
                    {/* (правка 857) маркер: клип ждёт чистовик из Refine */}
                    {pendingReturn[row.shot.key] && (
                      <span
                        className="absolute left-1.5 top-1 flex items-center gap-0.5 rounded bg-[var(--primary)]/90 px-1.5 py-0.5 text-[9px] font-semibold text-primary-foreground shadow animate-pulse"
                        title={tt("Отправлен в Refine — придёт и заменит этот клип")}
                      >
                        <Wand2Icon className="h-2.5 w-2.5" />
                        Refine
                      </span>
                    )}
                    {/* (правка 859) маркер активных эффектов на клипе */}
                    {!pendingReturn[row.shot.key] && hasFx(row.shot.fx) && (
                      <span
                        className="pointer-events-none absolute left-1.5 top-1 rounded bg-[var(--primary)]/90 px-1.5 py-0.5 text-[9px] font-semibold text-primary-foreground shadow"
                        title={tt("На клипе применены эффекты")}
                      >
                        FX
                      </span>
                    )}
                    {/* (правка 856) отправить исходник клипа во вкладку «Refine» */}
                    <button
                      onClick={(e) => { e.stopPropagation(); sendShotToRefine(row.shot) }}
                      className="absolute right-6 top-1 hidden rounded-md bg-black/70 p-1 text-primary-foreground/80 backdrop-blur-sm transition-colors hover:bg-[var(--primary)] hover:text-primary-foreground group-hover:block"
                      title={tt("В Refine (исходник целиком, без подрезки)")}
                    >
                      <Wand2Icon className="h-3 w-3" />
                    </button>
                    <button
                      onClick={(e) => { e.stopPropagation(); removeShot(row.shot.key) }}
                      className="absolute right-1 top-1 hidden rounded-md bg-black/70 p-1 text-white/80 backdrop-blur-sm transition-colors hover:bg-destructive hover:text-white group-hover:block"
                      title={tt("Убрать шот")}
                    >
                      <XIcon className="h-3 w-3" />
                    </button>
                  </div>
                )
              })}
              {/* маркер вставки */}
              {dropIdx != null && (
                <div
                  className="pointer-events-none absolute inset-y-0 z-10 w-0.5 bg-mode/15"
                  style={{
                    left: `${dropIdx < seq.length ? seq[dropIdx].offset * pps : tlEnd * pps}px`,
                  }}
                />
              )}
            </div>
            {/* (правка 874) аудиоряды A1+ под базой: клипы со звуком с диска */}
            {audioRows.map((t) => {
              const h = Math.max(24, Math.round(trackH * 0.45))
              const clips = audios.filter((a) => a.track === t)
              return (
                <div
                  key={`audio-${t}`}
                  data-audio-row={t}
                  className="relative mb-1 rounded-lg border border-success/25 bg-success/5 shadow-inner"
                  style={{ height: h }}
                  onPointerDown={(e) => {
                    if ((e.target as HTMLElement | null) === e.currentTarget) startScrub(e)
                  }}
                  title={tt("Аудиодорожка A{{p1}}: перетащите сюда аудиофайл из проводника", { p1: t })}
                >
                  <div className="absolute left-1.5 top-1 z-20 flex items-center gap-0.5 rounded-md border border-success/30 bg-[var(--surface-2)]/90 px-1.5 py-0.5 shadow-sm backdrop-blur-sm">
                    <span className="pointer-events-none font-mono text-[9px] font-semibold text-success">
                      A{t}
                    </span>
                    <button
                      type="button"
                      data-remove-audio-track={t}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation()
                        removeAudioTrack(t)
                      }}
                      className="rounded px-0.5 font-mono text-[10px] leading-none text-success/70 hover:bg-destructive/30 hover:text-destructive"
                      title={tt("Удалить аудиодорожку A{{p1}}", { p1: t })}
                    >
                      ×
                    </button>
                  </div>
                  {clips.map((a) => {
                    const w = Math.max(12, audioLen(a) * pps)
                    const isSel = isClipSelected('audio', a.key)
                    return (
                      <div
                        key={a.key}
                        data-audio-key={a.key}
                        onPointerDown={(e) => startFreeClipDrag(e, 'audio', a)}
                        onContextMenu={onClipContextMenu}
                        className={cn(
                          'group absolute inset-y-0.5 cursor-grab select-none overflow-hidden rounded-md border bg-success/25 transition-shadow active:cursor-grabbing',
                          isSel
                            ? 'z-10 border-success ring-2 ring-success/40 shadow-[0_0_12px_rgba(52,211,153,0.28)]'
                            : 'border-success/40 hover:border-success/70',
                          a.muted && 'opacity-40',
                        )}
                        style={{ left: `${a.at * pps}px`, width: `${w}px` }}
                        title={tt("{{p1}} · дорожка A{{p2}} · старт {{p3}} с · длина {{p4}} с · {{p5}}%", { p1: a.name, p2: t, p3: a.at.toFixed(2), p4: audioLen(a).toFixed(1), p5: Math.round(a.vol) })}
                      >
                        <div className="pointer-events-none absolute inset-0 flex items-center px-2 opacity-25">
                          <MusicIcon className="h-3 w-3 shrink-0 text-success" />
                        </div>
                        <div className="pointer-events-none absolute inset-x-0 bottom-0 truncate bg-black/60 px-1.5 text-[9px] leading-3 text-white">
                          {a.name} · {audioLen(a).toFixed(1)}{tt("с ·")}{' '} {Math.round(a.vol)}%{a.muted ? tt("· нем") : ''}
                        </div>
                        <div
                          data-trim-handle="start"
                          onPointerDown={(e) => startFreeTrimDrag(e, 'audio', a, 'start')}
                          className="absolute inset-y-0 left-0 w-2 cursor-ew-resize bg-success/0 transition-colors group-hover:bg-success/60"
                          title={tt("Подрезать начало")}
                        />
                        <div
                          data-trim-handle="end"
                          onPointerDown={(e) => startFreeTrimDrag(e, 'audio', a, 'end')}
                          className="absolute inset-y-0 right-0 w-2 cursor-ew-resize bg-success/0 transition-colors group-hover:bg-success/60"
                          title={tt("Подрезать конец")}
                        />
                        <button
                          onClick={(e) => { e.stopPropagation(); removeAudioClip(a.key) }}
                          className="absolute right-0.5 top-0.5 hidden rounded bg-black/70 p-0.5 text-white/80 hover:bg-destructive hover:text-white group-hover:block"
                          title={tt("Убрать аудио")}
                        >
                          <XIcon className="h-2.5 w-2.5" />
                        </button>
                      </div>
                    )
                  })}
                </div>
              )
            })}
            {/* плейхед: линия + головка-флажок (тяните — перемотка).
                (правка 1406) z выше sticky-линейки, чтобы флажок и линия
                оставались видимыми при прокрутке дорожек. */}
            {tlEnd > 0 && (
              <div ref={playheadRef} className="pointer-events-none absolute inset-y-0 z-40" style={{ left: `${playT * pps}px` }}>
                <div className="absolute inset-y-0 w-0.5 -translate-x-1/2 bg-destructive shadow-[0_0_8px_rgba(244,63,94,0.7)]" />
                <div
                  onPointerDown={startScrub}
                  className="pointer-events-auto absolute -left-1.5 top-0 h-3 w-3 rotate-45 cursor-ew-resize rounded-[2px] border border-white/40 bg-destructive shadow"
                  title={tt("Тяните — перемотка")}
                />
              </div>
            )}
          </div>
        </div>
      </section>

      {/* (правка 859) правая панель: 3 вкладки — Галерея | Свойства | Эффекты */}
      <aside className="flex w-[390px] shrink-0 flex-col border-l border-border bg-[var(--surface-1)] text-foreground">
        {/* переключатель вкладок */}
        <div className="border-b border-border p-2">
          <div className="grid grid-cols-3 gap-0.5 rounded-lg border border-border bg-[var(--surface-2)] p-0.5">
            {([
              ['gallery', 'Галерея', FilmIcon],
              ['props', 'Свойства', SlidersHorizontalIcon],
              ['fx', 'Эффекты', SparklesIcon],
            ] as const).map(([id, label, Icon]) => (
              <button
                key={id}
                onClick={() => setRightTab(id)}
                className={cn(
                  'relative inline-flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-[11px] font-medium transition-colors',
                  rightTab === id
                    ? 'bg-[var(--primary)] text-primary-foreground shadow-sm'
                    : 'text-muted-foreground hover:bg-[var(--surface-3)] hover:text-foreground',
                )}
              >
                <Icon className="h-3.5 w-3.5 shrink-0" />
                {tt(label)}
                {id === 'fx' && fxTarget && hasFx(fxTarget.fx) && (
                  <span className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-success" />
                )}
              </button>
            ))}
          </div>
        </div>

        {/* ВКЛАДКА 1: ГАЛЕРЕЯ */}
        {rightTab === 'gallery' && (
          <>
            <div className="space-y-2 border-b border-border p-2.5">
              <div className="flex items-center gap-1.5">
                <div className="relative min-w-0 flex-1">
                  <FolderOpenIcon className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                  <Select
                    value={folderFilter === '' ? '__root__' : folderFilter}
                    onValueChange={(v) => setFolderFilter(v === '__root__' ? '' : v)}
                  >
                    <SelectTrigger
                      className="h-8 w-full pl-7 pr-6 text-xs"
                      title={tt("Папка галереи")}
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__all__">{tt("Все видео")}</SelectItem>
                      <SelectItem value="__root__">{tt("Общая")}</SelectItem>
                      {folders.map((f) => (
                        <SelectItem key={f} value={f}>{f}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="relative min-w-0 flex-1">
                  <SearchIcon className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                  <input
                    className="h-8 w-full rounded-lg border border-border bg-[var(--surface-2)] pl-7 pr-7 text-xs text-foreground outline-none transition-colors placeholder:text-muted-foreground focus:border-mode/40"
                    value={search}
                    placeholder={tt("Поиск…")}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                  {search && (
                    <button
                      className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:bg-[var(--surface-3)] hover:text-foreground"
                      onClick={() => setSearch('')}
                      title={tt("Очистить поиск")}
                    >
                      <XIcon className="h-3 w-3" />
                    </button>
                  )}
                </div>
              </div>
              <div className="text-[10.5px] leading-snug text-muted-foreground">
                {tt("Перетащите карточку на таймлайн; клик — добавить в конец,")}{' '} <span className="font-medium text-foreground/80">+</span> {' '}{tt("— на плейхед")}
              </div>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-2">
              {loading && (
                <div className="grid grid-cols-2 gap-2">
                  {Array.from({ length: 6 }).map((_, i) => (
                    <div key={i} className="overflow-hidden rounded-lg border border-border bg-[var(--surface-2)]">
                      <div className="aspect-video animate-pulse bg-[var(--surface-3)]" />
                      <div className="mx-1.5 my-1.5 h-2.5 w-2/3 animate-pulse rounded bg-[var(--surface-3)]" />
                    </div>
                  ))}
                </div>
              )}
              {!loading && videoFiles.length === 0 && (
                <div className="flex flex-col items-center gap-2 px-4 py-10 text-center text-muted-foreground">
                  <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-border bg-[var(--surface-2)]">
                    <FilmIcon className="h-5 w-5 opacity-60" />
                  </div>
                  <div className="text-xs">{tt("Видео не найдены")}</div>
                  <div className="text-[11px] opacity-70">{tt("Измените папку или поисковый запрос")}</div>
                </div>
              )}
              <div className="grid grid-cols-2 gap-2">
                {videoFiles.map((f) => (
                  <div
                    key={`${f.subfolder}/${f.filename}`}
                    draggable
                    onDragStart={(e) => {
                      dragRef.current = { kind: 'gallery', file: f }
                      e.dataTransfer.effectAllowed = 'copy'
                    }}
                    onDragEnd={() => { dragRef.current = null; setDropIdx(null) }}
                    onClick={() => addShot(f)}
                    className="group cursor-grab overflow-hidden rounded-lg border border-border bg-[var(--surface-2)] transition-all hover:-translate-y-0.5 hover:border-mode/70 hover:shadow-[0_4px_14px_rgba(0,0,0,0.25)] active:cursor-grabbing"
                    title={tt("{{p1}} — перетащите на таймлайн", { p1: f.filename })}
                  >
                    <div className="relative aspect-video overflow-hidden bg-black">
                      <img
                        src={`${f.url}${f.url.includes('?') ? '&' : '?'}width=600`}
                        alt=""
                        draggable={false}
                        loading="lazy"
                        className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
                        onError={(e) => { (e.target as HTMLImageElement).style.display = 'none' }}
                      />
                      <div className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-black/70 to-transparent opacity-0 transition-opacity group-hover:opacity-100" />
                      <button
                        onClick={(e) => { e.stopPropagation(); addShot(f, insertAtPlayheadIdx()) }}
                        className="absolute right-1.5 top-1.5 hidden rounded-md bg-black/75 p-1 text-primary-foreground/90 backdrop-blur-sm transition-colors hover:bg-[var(--primary)] hover:text-primary-foreground group-hover:block"
                        title={tt("Вставить в таймлайн на месте плейхеда")}
                      >
                        <PlusIcon className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    <div className="truncate px-2 py-1.5 text-[11px] text-foreground/90" title={f.filename}>
                      {f.filename.replace(/\.[^.]+$/, '')}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </>
        )}

        {/* ВКЛАДКА 2: СВОЙСТВА КЛИПА (правка 874: плюс свойства слоёв и аудио) */}
        {rightTab === 'props' && (
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3 text-xs">
            {selectedLayer ? (
              <div className="space-y-3">
                <div className="rounded-lg border border-[var(--primary)]/40 bg-[var(--surface-2)] p-2.5">
                  <div className="flex items-center gap-1.5">
                    <LayersIcon className="h-3.5 w-3.5 shrink-0 text-mode" />
                    <span className="truncate font-medium text-foreground" title={selectedLayer.filename}>{selectedLayer.name}</span>
                  </div>
                  <div className="mt-1 flex items-center justify-between text-[11px] text-muted-foreground">
                    <span>{tt("В кадре:")}{' '} <strong className="text-foreground/90">{layerLen(selectedLayer).toFixed(2)} {' '}{tt("с")}</strong></span>
                    <span>{tt("Исходник:")}{' '} {selectedLayer.duration ? tt("{{p1}} с", { p1: selectedLayer.duration.toFixed(2) }) : '…'}</span>
                  </div>
                  <div className="mt-1.5 rounded bg-[var(--surface-3)] px-2 py-1 text-[10px] text-muted-foreground">
                    {tt("Слой V")}{selectedLayer.track + 1} {' '}{tt("лежит над базовой дорожкой; его звук микшируется с базой. Тяните клип по ряду или между рядами, за края — подрезка.")}
                  </div>
                  {/* (правка 878) паритет с базой: слой тоже можно отправить в Refine */}
                  <button
                    onClick={() => sendLayerToRefine(selectedLayer)}
                    className="mt-2 flex w-full items-center justify-center gap-1.5 rounded border border-[var(--primary)]/50 bg-[var(--primary)]/15 px-2 py-1.5 text-[11px] text-mode/80 hover:bg-[var(--primary)]/25"
                    title={tt("Отправить исходник слоя в Refine целиком (без подрезки)")}
                  >
                    <Wand2Icon className="h-3 w-3" />
                    {' '}{tt("В Refine (исходник целиком)")}
                  </button>
                  {pendingReturn[selectedLayer.key] && (
                    <div className="mt-1 flex items-center gap-1 text-[10px] text-mode">
                      <Wand2Icon className="h-2.5 w-2.5 animate-pulse" />
                      {' '}{tt("Ждём чистовик из Refine — он заменит файл слоя")}
                    </div>
                  )}
                </div>
                <div className="space-y-1.5 rounded-lg border border-border bg-[var(--surface-2)] p-2.5">
                  <div className="text-[11px] font-medium text-foreground/80">{tt("Позиция на шкале, с")}</div>
                  <input
                    key={`at-${selectedLayer.key}-${selectedLayer.at}`}
                    type="text"
                    inputMode="decimal"
                    defaultValue={selectedLayer.at.toFixed(2)}
                    onFocus={pushHistory}
                    onBlur={(e) => {
                      const v = parseSec(e.target.value)
                      if (v != null && Math.abs(v - selectedLayer.at) > 0.001) patchLayer(selectedLayer.key, { at: +v.toFixed(3) })
                    }}
                    onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
                    className="w-full rounded border border-border bg-[var(--surface-1)] px-2 py-1 font-mono text-xs text-foreground/90 focus:border-mode/40 focus:outline-none"
                  />
                </div>
                <div className="space-y-2 rounded-lg border border-border bg-[var(--surface-2)] p-2.5">
                  <div className="text-[11px] font-medium text-foreground/80">{tt("Вписывание в кадр")}</div>
                  <div className="grid grid-cols-4 gap-1">
                    {([
                      ['stretch', 'Растянуть'],
                      ['cover', 'Заполнить'],
                      ['contain', 'Вписать'],
                      ['blur', 'Подложка'],
                    ] as const).map(([f, lab]) => (
                      <button
                        key={f}
                        onClick={() => { pushHistory(); patchLayer(selectedLayer.key, { fit: f }) }}
                        className={cn(
                          'rounded border px-1 py-1.5 text-[10px] transition-colors',
                          selectedLayer.fit === f
                            ? 'border-mode/40 bg-[var(--primary)]/30 text-primary-foreground'
                            : 'border-border bg-[var(--surface-1)] text-muted-foreground hover:text-foreground/90',
                        )}
                      >
                        {lab}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="space-y-2 rounded-lg border border-border bg-[var(--surface-2)] p-2.5">
                  <div className="text-[11px] font-medium text-foreground/80">{tt("Скорость воспроизведения")}</div>
                  <div className="grid grid-cols-6 gap-1">
                    {SPEED_STEPS.map((v) => (
                      <button
                        key={v}
                        onClick={() => { pushHistory(); patchLayer(selectedLayer.key, { speed: v }) }}
                        className={cn(
                          'rounded border py-1 text-[11px] font-mono transition-colors',
                          Math.abs((selectedLayer.speed || 1) - v) < 0.01
                            ? 'border-mode/40 bg-[var(--primary)]/30 text-primary-foreground'
                            : 'border-border bg-[var(--surface-1)] text-muted-foreground hover:text-foreground/90',
                        )}
                      >
                        {v}×
                      </button>
                    ))}
                  </div>
                </div>
                {/* (правка 1166) У клипа слоя настроек аудио нет: его звук —
                    такой же отдельный клип на A-дорожке, и громкость, фейды и
                    mute настраиваются у него. Здесь только объяснение и кнопка
                    «Отделить аудио» для слоёв, у которых звук ещё не вынесен
                    (старый проект) или был удалён с дорожки. У слоя без
                    звуковой дорожки блока нет вовсе. */}
                {selectedLayer.audioClipKey || selectedLayer.hasAudio === false ? null : (
                  <div className="space-y-1.5 rounded-lg border border-border bg-[var(--surface-2)] p-2.5">
                    <div className="text-[11px] font-medium text-foreground/80">{tt("Звук")}</div>
                    <p className="text-[10px] leading-snug text-muted-foreground">
                      {selectedLayer.muted
                        ? tt("Собственный звук клипа выключен: звук теперь на A-дорожке. Если аудиоклип там удалён, верните звук кнопкой ниже.")
                        : tt("Громкость и фейды настраиваются у аудиоклипа на A-дорожке. Здесь звук видео можно только вынести туда.")}
                    </p>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        onClick={() => void detachLayerAudio(selectedLayer.key)}
                        disabled={(selectedLayer.speed || 1) !== 1}
                        className={cn(
                          'rounded border px-2 py-1 text-[11px] transition-colors',
                          (selectedLayer.speed || 1) !== 1
                            ? 'cursor-not-allowed border-border text-muted-foreground/50'
                            : 'border-mode/50 bg-[var(--primary)]/20 text-primary-foreground hover:bg-[var(--primary)]/30',
                        )}
                      >
                        {tt("Отделить аудио")}
                      </button>
                      {(selectedLayer.speed || 1) !== 1 && (
                        <span className="text-[10px] leading-snug text-muted-foreground">
                          {tt("При скорости {{p1}}× звук на аудиодорожку не выносится — верните 1×.", { p1: selectedLayer.speed || 1 })}
                        </span>
                      )}
                    </div>
                  </div>
                )}
                {/* (правка 876) отражения слоя — как у клипа базовой дорожки */}
                <div className="space-y-2 rounded-lg border border-border bg-[var(--surface-2)] p-2.5">
                  <div className="text-[11px] font-medium text-foreground/80">{tt("Отражение кадра")}</div>
                  <div className="grid grid-cols-2 gap-1.5">
                    {([
                      ['flipH', '↔ По горизонтали'],
                      ['flipV', '↕ По вертикали'],
                    ] as const).map(([k, label]) => (
                      <button
                        key={k}
                        onClick={() => {
                          pushHistory()
                          updateSelectedFx((cur) => ({ ...cur, [k]: !cur[k] }))
                        }}
                        className={cn(
                          'rounded border px-2 py-1.5 text-[11px] transition-colors',
                          selectedLayer.fx?.[k]
                            ? 'border-mode/40 bg-[var(--primary)]/30 text-primary-foreground'
                            : 'border-border bg-[var(--surface-1)] text-muted-foreground hover:text-foreground/90',
                        )}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="grid grid-cols-3 gap-1.5 pt-1">
                  {/* (правка 1166) кнопки mute слоя нет: звук слоя живёт отдельным
                      клипом на A-дорожке, там и глушится/настраивается */}
                  <button
                    onClick={() => { pushHistory(); patchLayer(selectedLayer.key, { hidden: !selectedLayer.hidden }) }}
                    className={cn(
                      'rounded border border-border bg-[var(--surface-2)] py-1.5 text-[11px] hover:border-mode/40',
                      selectedLayer.hidden ? 'text-mode' : 'text-foreground/80',
                    )}
                    title={tt("Скрывать слой в превью и сборке")}
                  >
                    {selectedLayer.hidden ? tt("Показать") : tt("Скрыть")}
                  </button>
                  <button
                    onClick={() => duplicateLayerClip(selectedLayer.key)}
                    className="flex items-center justify-center gap-1 rounded border border-border bg-[var(--surface-2)] py-1.5 text-foreground/80 hover:border-mode/40 hover:text-mode"
                    title={tt("Дублировать слой (D)")}
                  >
                    <CopyIcon className="h-3.5 w-3.5" />
                    {' '}{tt("Дубликат")}
                  </button>
                  <button
                    onClick={() => removeLayerClip(selectedLayer.key)}
                    className="flex items-center justify-center gap-1 rounded border border-border bg-[var(--surface-2)] py-1.5 text-foreground/80 hover:border-destructive/60 hover:text-destructive"
                    title={tt("Удалить слой (Del)")}
                  >
                    <TrashIcon className="h-3.5 w-3.5" />
                    {' '}{tt("Удалить")}
                  </button>
                </div>
              </div>
            ) : selectedAudio ? (
              <div className="space-y-3">
                <div className="rounded-lg border border-success/40 bg-[var(--surface-2)] p-2.5">
                  <div className="flex items-center gap-1.5">
                    <MusicIcon className="h-3.5 w-3.5 shrink-0 text-success" />
                    <span className="truncate font-medium text-foreground" title={selectedAudio.name}>{selectedAudio.name}</span>
                  </div>
                  <div className="mt-1 flex items-center justify-between text-[11px] text-muted-foreground">
                    <span>{tt("В сборке:")}{' '} <strong className="text-foreground/90">{audioLen(selectedAudio).toFixed(2)} {' '}{tt("с")}</strong></span>
                    <span>{tt("Файл:")}{' '} {selectedAudio.duration ? tt("{{p1}} с", { p1: selectedAudio.duration.toFixed(2) }) : '…'}</span>
                  </div>
                  <div className="mt-1.5 rounded bg-[var(--surface-3)] px-2 py-1 text-[10px] text-muted-foreground">
                    {tt("Звук дорожки A")}{selectedAudio.track} {' '}{tt("микшируется с базой без нормализации.")}
                  </div>
                  {/* (правка 1064) это звук, отделённый от видеоклипа: он главный для
                      этого видео, но связь только на таймлайне — её можно вернуть */}
                  {(() => {
                    const ownerShot = selectedAudio.fromShotKey
                      ? shots.find((s) => s.key === selectedAudio.fromShotKey) || null
                      : null
                    // (правка 1166) хозяин звука — и клип видео-слоя V2+
                    const ownerLayer = !ownerShot && selectedAudio.fromLayerKey
                      ? layers.find((l) => l.key === selectedAudio.fromLayerKey) || null
                      : null
                    const owner = ownerShot || ownerLayer
                    if (!owner) return null
                    return (
                      <div className="mt-1.5 flex items-center justify-between gap-2 rounded border border-border bg-[var(--surface-1)] px-2 py-1.5">
                        <span className="truncate text-[10px] text-muted-foreground" title={owner.name}>
                          {tt("звук клипа")} «{owner.name}»
                          {ownerLayer ? ` · V${(ownerLayer.track ?? 0) + 1}` : ''}
                        </span>
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedAudioKey(null)
                              if (ownerLayer) {
                                setSelectedKey(null)
                                setSelectedLayerKey(ownerLayer.key)
                              } else {
                                setSelectedLayerKey(null)
                                setSelectedKey(owner.key)
                              }
                            }}
                            className="rounded border border-border bg-[var(--surface-2)] px-1.5 py-0.5 text-[10px] text-foreground/85 transition-colors hover:border-mode/40 hover:text-mode"
                            title={tt("Выделить видеоклип на таймлайне")}
                          >
                            {tt("Его видео")}
                          </button>
                        </div>
                      </div>
                    )
                  })()}
                </div>
                <div className="space-y-2.5 rounded-lg border border-border bg-[var(--surface-2)] p-2.5">
                  <div className="space-y-1.5">
                    <div className="text-[11px] font-medium text-foreground/80">{tt("Позиция на шкале, с")}</div>
                    <input
                      key={`aat-${selectedAudio.key}-${selectedAudio.at}`}
                      type="text"
                      inputMode="decimal"
                      defaultValue={selectedAudio.at.toFixed(2)}
                      onFocus={pushHistory}
                      onBlur={(e) => {
                        const v = parseSec(e.target.value)
                        if (v != null && Math.abs(v - selectedAudio.at) > 0.001) patchAudio(selectedAudio.key, { at: +v.toFixed(3) })
                      }}
                      onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
                      className="w-full rounded border border-border bg-[var(--surface-1)] px-2 py-1 font-mono text-xs text-foreground/90 focus:border-mode/40 focus:outline-none"
                    />
                  </div>
                  <div className="space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-medium text-foreground/80">{tt("Громкость клипа")}</span>
                      <button
                        onClick={() => { pushHistory(); patchAudio(selectedAudio.key, { vol: 100 }) }}
                        className="font-mono text-[11px] text-mode hover:underline"
                        title={tt("Клик — сбросить в 100%")}
                      >
                        {Math.round(selectedAudio.vol)}%
                      </button>
                    </div>
                    <Slider
                      min={0}
                      max={200}
                      step={1}
                      value={[Math.round(selectedAudio.vol)]}
                      onPointerDown={pushHistory}
                      onValueChange={([v]) => patchAudio(selectedAudio.key, { vol: v })}
                    />
                  </div>
                  <div className="space-y-1 pt-0.5">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-muted-foreground">{tt("Плавный вход звука (↑)")}</span>
                      <button
                        onClick={() => { pushHistory(); patchAudio(selectedAudio.key, { fadeIn: 0 }) }}
                        className="font-mono text-mode hover:underline"
                        title={tt("Клик — выключить плавный вход")}
                      >
                        {(selectedAudio.fadeIn || 0).toFixed(1)} {' '}{tt("с")}
                      </button>
                    </div>
                    <Slider
                      min={0}
                      max={Math.max(1, Math.min(10, +audioLen(selectedAudio).toFixed(1)))}
                      step={0.1}
                      value={[Math.min(10, selectedAudio.fadeIn || 0)]}
                      onPointerDown={pushHistory}
                      onValueChange={([v]) => patchAudio(selectedAudio.key, { fadeIn: Math.max(0, Math.min(30, v || 0)) })}
                    />
                  </div>
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-muted-foreground">{tt("Затухание звука в конце (↓)")}</span>
                      <button
                        onClick={() => { pushHistory(); patchAudio(selectedAudio.key, { fadeOut: 0 }) }}
                        className="font-mono text-mode hover:underline"
                        title={tt("Клик — выключить затухание")}
                      >
                        {(selectedAudio.fadeOut || 0).toFixed(1)} {' '}{tt("с")}
                      </button>
                    </div>
                    <Slider
                      min={0}
                      max={Math.max(1, Math.min(10, +audioLen(selectedAudio).toFixed(1)))}
                      step={0.1}
                      value={[Math.min(10, selectedAudio.fadeOut || 0)]}
                      onPointerDown={pushHistory}
                      onValueChange={([v]) => patchAudio(selectedAudio.key, { fadeOut: Math.max(0, Math.min(30, v || 0)) })}
                    />
                  </div>
                </div>
                <div className="grid grid-cols-3 gap-1.5 pt-1">
                  <button
                    onClick={() => { pushHistory(); patchAudio(selectedAudio.key, { muted: !selectedAudio.muted }) }}
                    className={cn(
                      'rounded border border-border bg-[var(--surface-2)] py-1.5 text-[11px] hover:border-mode/40',
                      selectedAudio.muted ? 'text-mode' : 'text-foreground/80',
                    )}
                    title={tt("Выключить этот звук в превью и сборке")}
                  >
                    {selectedAudio.muted ? tt("Включить звук") : tt("Заглушить")}
                  </button>
                  <button
                    onClick={() => duplicateAudioClip(selectedAudio.key)}
                    className="flex items-center justify-center gap-1 rounded border border-border bg-[var(--surface-2)] py-1.5 text-foreground/80 hover:border-mode/40 hover:text-mode"
                    title={tt("Дублировать аудио (D)")}
                  >
                    <CopyIcon className="h-3.5 w-3.5" />
                    {' '}{tt("Дубликат")}
                  </button>
                  <button
                    onClick={() => removeAudioClip(selectedAudio.key)}
                    className="flex items-center justify-center gap-1 rounded border border-border bg-[var(--surface-2)] py-1.5 text-foreground/80 hover:border-destructive/60 hover:text-destructive"
                    title={tt("Удалить аудио (Del)")}
                  >
                    <TrashIcon className="h-3.5 w-3.5" />
                    {' '}{tt("Удалить")}
                  </button>
                </div>
              </div>
            ) : !selected ? (
              <div className="rounded-lg border border-dashed border-border p-4 text-center text-muted-foreground">
                <div>{tt("Кликните по клипу на таймлайне, чтобы настроить его свойства")}</div>
                {shots.length > 0 && (
                  <button
                    onClick={() => selectClip('shot', shots[0].key)}
                    className="mt-2 rounded border border-border bg-[var(--surface-2)] px-2.5 py-1 text-foreground/80 hover:border-mode/40"
                  >
                    {tt("Выбрать 1-й клип")}
                  </button>
                )}
              </div>
            ) : (
              <>
                {/* карточка клипа */}
                <div className="overflow-hidden rounded-lg border border-border bg-[var(--surface-2)]">
                  <div className="relative aspect-video bg-black">
                    <img
                      src={`${selected.url}${selected.url.includes('?') ? '&' : '?'}width=480`}
                      alt=""
                      draggable={false}
                      className="h-full w-full object-cover"
                      onError={(e) => { (e.target as HTMLImageElement).style.display = 'none' }}
                    />
                    <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 via-black/55 to-transparent px-2.5 pb-1.5 pt-6">
                      <div className="truncate text-[11px] font-medium text-white" title={selected.filename}>
                        {selected.name}
                      </div>
                      <div className="flex items-center justify-between font-mono text-[10px] text-white/70">
                        <span>
                          {((effRange(selected).end - effRange(selected).start) / shotSpeed(selected)).toFixed(2)} {' '}{tt("с")}
                        </span>
                        <span>{selected.duration ? tt("{{p1}} с", { p1: selected.duration.toFixed(2) }) : '…'}</span>
                      </div>
                    </div>
                  </div>
                  <div className="space-y-1.5 p-2.5">
                    <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                      <span>
                        {tt("На таймлайне:")}{' '}
                        <strong className="text-foreground/90">
                          {((effRange(selected).end - effRange(selected).start) / shotSpeed(selected)).toFixed(2)} {' '}{tt("с")}
                        </strong>
                      </span>
                      <span>{tt("Исходник:")}{' '} {selected.duration ? tt("{{p1}} с", { p1: selected.duration.toFixed(2) }) : '…'}</span>
                    </div>
                    {(selected.gap ?? 0) >= 0.02 && (
                      <div className="flex items-center justify-between rounded bg-[var(--primary)]/15 px-2 py-1 text-[11px] text-mode">
                        <span>{tt("Пауза перед клипом:")}{' '} {(selected.gap ?? 0).toFixed(2)} {' '}{tt("с")}</span>
                        <button
                          onClick={() => {
                            pushHistory()
                            setShots((prev) => prev.map((x) => (x.key === selected.key ? { ...x, gap: undefined } : x)))
                          }}
                          className="rounded border border-mode/40 px-1.5 py-0.5 text-[10px] text-primary-foreground hover:bg-[var(--primary)]/40"
                        >
                          {tt("Прижать встык")}
                        </button>
                      </div>
                    )}
                    <div className="rounded bg-[var(--surface-3)] px-2 py-1 text-[10px] leading-snug text-muted-foreground">
                      {tt("Тяните сам клип по дорожке для свободного сдвига, за края — для подрезки; разрез на плейхеде —")}{' '} <kbd className="rounded border border-border px-1">S</kbd>
                    </div>
                  </div>
                </div>

                {/* (правка 1064, 1165) Настроек аудио у видеоклипа НЕТ. Звук
                    импортированного видео лежит отдельным клипом на A-дорожке,
                    и все ручки — громкость, фейды, mute — у того клипа. Здесь
                    только подсказка, где звук, и кнопка «Отделить аудио» для
                    клипов, у которых звук ещё не вынесен (старый проект), или
                    если аудиоклип удалили с дорожки. У видео без звуковой
                    дорожки блока нет вовсе. */}
                {selected.audioClipKey || selected.hasAudio === false ? null : (
                  <div className="space-y-1.5 rounded-lg border border-border bg-[var(--surface-2)] p-2.5">
                    <div className="text-[11px] font-medium text-foreground/80">{tt("Звук")}</div>
                    <p className="text-[10px] leading-snug text-muted-foreground">
                      {selected.muted
                        ? tt("Собственный звук клипа выключен: звук теперь на A-дорожке. Если аудиоклип там удалён, верните звук кнопкой ниже.")
                        : tt("Громкость и фейды настраиваются у аудиоклипа на A-дорожке. Здесь звук видео можно только вынести туда.")}
                    </p>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        onClick={() => void detachAudio(selected.key)}
                        disabled={shotSpeed(selected) !== 1}
                        className={cn(
                          'rounded border px-2 py-1 text-[11px] transition-colors',
                          shotSpeed(selected) !== 1
                            ? 'cursor-not-allowed border-border text-muted-foreground/50'
                            : 'border-mode/50 bg-[var(--primary)]/20 text-primary-foreground hover:bg-[var(--primary)]/30',
                        )}
                      >
                        {tt("Отделить аудио")}
                      </button>
                      {shotSpeed(selected) !== 1 && (
                        <span className="text-[10px] leading-snug text-muted-foreground">
                          {tt("При скорости {{p1}}× звук на аудиодорожку не выносится — верните 1×.", { p1: shotSpeed(selected) })}
                        </span>
                      )}
                    </div>
                  </div>
                )}

                {/* скорость */}
                <div className="space-y-2 rounded-lg border border-border bg-[var(--surface-2)] p-2.5">
                  <div className="text-[11px] font-medium text-foreground/80">{tt("Скорость воспроизведения")}</div>
                  <div className="grid grid-cols-6 gap-1">
                    {SPEED_STEPS.map((v) => {
                      const active = Math.abs(shotSpeed(selected) - v) < 0.01
                      return (
                        <button
                          key={v}
                          onClick={() => {
                            pushHistory()
                            setShots((prev) =>
                              prev.map((x) => (x.key === selected.key ? { ...x, speed: v === 1 ? undefined : v } : x)),
                            )
                          }}
                          className={cn(
                            'rounded border py-1 text-[11px] font-mono transition-colors',
                            active
                              ? 'border-mode/40 bg-[var(--primary)]/30 text-primary-foreground'
                              : 'border-border bg-[var(--surface-1)] text-muted-foreground hover:text-foreground/90',
                          )}
                        >
                          {v}×
                        </button>
                      )
                    })}
                  </div>
                </div>

                {/* отражение */}
                <div className="space-y-2 rounded-lg border border-border bg-[var(--surface-2)] p-2.5">
                  <div className="text-[11px] font-medium text-foreground/80">{tt("Отражение кадра")}</div>
                  <div className="grid grid-cols-2 gap-1.5">
                    {([
                      ['flipH', '↔ По горизонтали'],
                      ['flipV', '↕ По вертикали'],
                    ] as const).map(([k, label]) => (
                      <button
                        key={k}
                        onClick={() => {
                          pushHistory()
                          updateSelectedFx((cur) => ({ ...cur, [k]: !cur[k] }))
                        }}
                        className={cn(
                          'rounded border px-2 py-1.5 text-[11px] transition-colors',
                          selected.fx?.[k]
                            ? 'border-mode/40 bg-[var(--primary)]/30 text-primary-foreground'
                            : 'border-border bg-[var(--surface-1)] text-muted-foreground hover:text-foreground/90',
                        )}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* действия с клипом */}
                <div className="grid grid-cols-3 gap-1.5 pt-1">
                  <button
                    onClick={() => sendShotToRefine(selected)}
                    className="flex items-center justify-center gap-1 rounded border border-border bg-[var(--surface-2)] py-1.5 text-foreground/80 hover:border-mode/40 hover:text-mode"
                    title={tt("Отправить исходник в Refine (результат вернётся и заменит этот клип)")}
                  >
                    <Wand2Icon className="h-3.5 w-3.5" />
                    {' '}{tt("В Refine")}
                  </button>
                  <button
                    onClick={() => duplicateShot(selected.key)}
                    className="flex items-center justify-center gap-1 rounded border border-border bg-[var(--surface-2)] py-1.5 text-foreground/80 hover:border-mode/40 hover:text-mode"
                    title={tt("Дублировать клип (D)")}
                  >
                    <CopyIcon className="h-3.5 w-3.5" />
                    {' '}{tt("Дубликат")}
                  </button>
                  <button
                    onClick={() => removeShot(selected.key)}
                    className="flex items-center justify-center gap-1 rounded border border-border bg-[var(--surface-2)] py-1.5 text-foreground/80 hover:border-destructive/60 hover:text-destructive"
                    title={tt("Удалить клип (Del)")}
                  >
                    <TrashIcon className="h-3.5 w-3.5" />
                    {' '}{tt("Удалить")}
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        {/* ВКЛАДКА 3: ЭФФЕКТЫ (Кривые цвета, Насыщенность, Яркость, Контраст, Дисперсия, Киношный шум + Копирование) */}
        {rightTab === 'fx' && (
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3 text-xs">
            {!fxTarget ? (
              <div className="rounded-lg border border-dashed border-border p-4 text-center text-muted-foreground">
                <div>{tt("Выберите клип на базовой дорожке или слой V2+, чтобы настроить его эффекты")}</div>
                {shots.length > 0 && (
                  <button
                    onClick={() => selectClip('shot', shots[0].key)}
                    className="mt-2 rounded border border-border bg-[var(--surface-2)] px-2.5 py-1 text-foreground/80 hover:border-mode/40"
                  >
                    {tt("Выбрать 1-й клип")}
                  </button>
                )}
              </div>
            ) : (
              <>
                {/* (правка 884) шапка выбранного клипа + общий байпас (До/После) + сброс */}
                {(() => {
                  const isAllBypassed = !!fxTarget.fx?.bypass
                  const isByp = (k: FxBypassKey) => !!fxTarget.fx?.bypassed?.[k]
                  const toggleOneBypass = (k: FxBypassKey) => {
                    pushHistory()
                    updateSelectedFx((cur) => {
                      const nextMap = { ...(cur.bypassed || {}) }
                      if (nextMap[k]) delete nextMap[k]
                      else nextMap[k] = true
                      return {
                        ...cur,
                        bypassed: Object.keys(nextMap).length ? nextMap : undefined,
                      }
                    })
                  }
                  const renderBypassBtn = (k: FxBypassKey, titleLabel: string) => {
                    const off = isAllBypassed || isByp(k)
                    return (
                      <button
                        type="button"
                        data-fx-bypass={k}
                        onClick={() => toggleOneBypass(k)}
                        className={cn(
                          'inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium transition-colors',
                          isByp(k)
                            ? 'border-warning/50 bg-warning/15 text-warning'
                            : off
                              ? 'border-border bg-[var(--surface-1)] text-muted-foreground'
                              : 'border-mode/40 bg-[var(--primary)]/20 text-foreground/90 hover:border-mode/40',
                        )}
                        title={
                          isByp(k)
                            ? tt("Включить эффект «{{p1}}» (сейчас в байпасе — До)", { p1: titleLabel })
                            : tt("Байпас эффекта «{{p1}}» (сравнить До/После)", { p1: titleLabel })
                        }
                      >
                        {isByp(k) ? <EyeOffIcon className="h-3 w-3" /> : <EyeIcon className="h-3 w-3" />}
                        <span>{isByp(k) ? tt("До") : tt("Вкл")}</span>
                      </button>
                    )
                  }
                  return (
                    <>
                      <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-[var(--surface-2)] px-2.5 py-2">
                        <div className="min-w-0">
                          <div className="truncate font-medium text-foreground">
                            {fxTarget.name}
                            {/* (правка 876) подпись дорожки: слой V2+ или базовая V1 */}
                            {'track' in fxTarget ? (
                              <span className="ml-1.5 font-mono text-[10px] text-mode">{tt("слой V")}{fxTarget.track + 1}</span>
                            ) : null}
                          </div>
                          <div className="text-[10px] text-muted-foreground">
                            {!hasFx(fxTarget.fx)
                              ? tt("Без эффектов")
                              : isAllBypassed
                                ? tt("Общий байпас включён — показан исходник (До)")
                                : hasActiveFx(fxTarget.fx)
                                  ? tt("Эффекты активны (После)")
                                  : tt("Все настроенные эффекты в байпасе (До)")}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            data-fx-bypass="all"
                            onClick={() => {
                              pushHistory()
                              updateSelectedFx((cur) => ({ ...cur, bypass: !cur.bypass }))
                            }}
                            className={cn(
                              'inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] font-medium transition-colors',
                              isAllBypassed
                                ? 'border-warning/60 bg-warning/20 text-warning'
                                : 'border-mode/50 bg-[var(--primary)]/25 text-primary-foreground hover:bg-[var(--primary)]/40',
                            )}
                            title={tt("Общий байпас всех эффектов клипа: сравнить До / После одним кликом")}
                          >
                            {isAllBypassed ? <EyeOffIcon className="h-3.5 w-3.5" /> : <EyeIcon className="h-3.5 w-3.5" />}
                            <span>{isAllBypassed ? tt("До (Байпас)") : tt("До / После")}</span>
                          </button>
                          {hasFx(fxTarget.fx) && (
                            <button
                              onClick={resetSelectedFx}
                              className="shrink-0 rounded border border-border bg-[var(--surface-1)] px-2 py-1 text-[11px] text-foreground/80 hover:border-destructive/50 hover:text-destructive"
                            >
                              {tt("Сбросить")}
                            </button>
                          )}
                        </div>
                      </div>

                      {/* 1. КРИВЫЕ ЦВЕТА (RGB Curves, правка 861: 5 узлов [x,y] с 2D-перетаскиванием как в DaVinci Resolve) */}
                      {(() => {
                        const curCurves = fxTarget.fx?.curves || {}
                        const activePts: CurvePts = normalizeCurvePts(curCurves[curveCh])
                        const strokeColor =
                          curveCh === 'r' ? '#f87171' : curveCh === 'g' ? '#4ade80' : curveCh === 'b' ? '#60a5fa' : '#A78BFA'
                        const setChannelPts = (pts: CurvePts | undefined) => {
                          updateSelectedFx((cur) => {
                            const nextCurves: ShotCurves = { ...(cur.curves || {}) }
                            if (!pts || !isCurveActive(pts)) delete nextCurves[curveCh]
                            else nextCurves[curveCh] = pts
                            return { ...cur, curves: hasCurves(nextCurves) ? nextCurves : undefined }
                          })
                        }
                        // (правка 1124) координаты курсора → нормированные 0..1 через CTM
                        const VIEW_W = 200
                        const VIEW_H = 140
                        const toNorm = (clientX: number, clientY: number): [number, number] => {
                          const svg = curveSvgRef.current
                          if (!svg) return [0.5, 0.5]
                          const m = svg.getScreenCTM()
                          if (!m) return [0.5, 0.5]
                          const p = new DOMPoint(clientX, clientY).matrixTransform(m.inverse())
                          return [
                            Math.max(0, Math.min(1, p.x / VIEW_W)),
                            Math.max(0, Math.min(1, 1 - p.y / VIEW_H)),
                          ]
                        }
                        /** (правка 1124) ЛКМ по пустому месту графика — добавить точку */
                        const addPointAt = (ev: React.PointerEvent) => {
                          if (ev.button !== 0) return
                          const target = ev.target as Element | null
                          if (target?.closest('[data-curve-handle]')) return
                          ev.preventDefault()
                          ev.stopPropagation()
                          const [nx, ny] = toNorm(ev.clientX, ev.clientY)
                          // не плодим точки ближе 2% по X друг к другу
                          if (activePts.some(([x]) => Math.abs(x - nx) < 0.02)) return
                          pushHistory()
                          const next = [...activePts, [+nx.toFixed(3), +ny.toFixed(3)] as CurveNode]
                            .sort((a, b) => a[0] - b[0])
                          setChannelPts(next)
                        }
                        const startPointDrag = (idx: number, ev: React.PointerEvent) => {
                          ev.preventDefault()
                          ev.stopPropagation()
                          pushHistory()
                          const basePts = activePts.map(([x, y]) => [x, y] as CurveNode) as CurvePts
                          const start = toNorm(ev.clientX, ev.clientY)
                          const startNode = basePts[idx]
                          if (!startNode) return
                          const minX = idx === 0 ? 0 : +(basePts[idx - 1][0] + 0.03).toFixed(3)
                          const maxX = idx === basePts.length - 1 ? 1 : +(basePts[idx + 1][0] - 0.03).toFixed(3)
                          const onMove = (me: PointerEvent) => {
                            const cur = toNorm(me.clientX, me.clientY)
                            // тянем ОТНОСИТЕЛЬНО точки захвата: клик по ручке не сдвигает её рывком
                            const nx = Math.max(minX, Math.min(maxX, startNode[0] + (cur[0] - start[0])))
                            const ny = Math.max(0, Math.min(1, startNode[1] + (cur[1] - start[1])))
                            const next = basePts.map(([x, y], i) =>
                              i === idx ? ([+nx.toFixed(3), +ny.toFixed(3)] as CurveNode) : ([x, y] as CurveNode),
                            ) as CurvePts
                            setChannelPts(next)
                          }
                          const onUp = () => {
                            window.removeEventListener('pointermove', onMove)
                            window.removeEventListener('pointerup', onUp)
                          }
                          window.addEventListener('pointermove', onMove)
                          window.addEventListener('pointerup', onUp)
                        }
                        return (
                          <div className={cn('space-y-2 rounded-lg border border-border bg-[var(--surface-2)] p-2.5', (isAllBypassed || isByp('curves')) && 'opacity-65')}>
                            <div className="flex items-center justify-between gap-1">
                              <div className="flex items-center gap-1.5">
                                {renderBypassBtn('curves', 'Кривые цвета')}
                                <span className="text-[11px] font-medium text-foreground/90">{tt("Кривые цвета")}</span>
                              </div>
                              <button
                                onClick={() => { pushHistory(); setChannelPts(undefined) }}
                                className="text-[10px] text-muted-foreground hover:text-mode"
                                title={tt("Сбросить выбранный канал кривой")}
                              >
                                {tt("Сброс канала")}
                              </button>
                            </div>
                            {/* переключатель канала RGB / R / G / B */}
                            <div className="grid grid-cols-4 gap-1">
                              {([
                                ['master', 'RGB', 'text-foreground/90'],
                                ['r', 'R (Красн)', 'text-destructive'],
                                ['g', 'G (Зел)', 'text-success'],
                                ['b', 'B (Син)', 'text-mode'],
                              ] as const).map(([ch, label, col]) => (
                                <button
                                  key={ch}
                                  onClick={() => setCurveCh(ch)}
                                  className={cn(
                                    'rounded border py-1 text-[10px] font-medium transition-colors',
                                    curveCh === ch
                                      ? 'border-mode/40 bg-[var(--primary)]/25 ' + col
                                      : 'border-border bg-[var(--surface-1)] text-muted-foreground hover:text-foreground/90',
                                  )}
                                >
                                  {label}
                                  {isCurveActive(curCurves[ch]) && ' •'}
                                </button>
                              ))}
                            </div>
                            {/* интерактивный график 2D-кривой (5 узлов двигаются в любые стороны) */}
                            <div className="relative overflow-hidden rounded border border-border bg-black/70">
                              <svg
                                ref={curveSvgRef}
                                viewBox="0 0 200 140"
                                className="block h-[140px] w-full select-none"
                                onPointerDown={addPointAt}
                              >
                                {/* сетка 4x4 */}
                                {[1, 2, 3].map((g) => (
                                  <g key={g} stroke="rgba(255,255,255,0.08)" strokeWidth="1">
                                    <line x1={g * 50} y1={0} x2={g * 50} y2={140} />
                                    <line x1={0} y1={g * 35} x2={200} y2={g * 35} />
                                  </g>
                                ))}
                                {/* базовая диагональ */}
                                <line x1={0} y1={140} x2={200} y2={0} stroke="rgba(255,255,255,0.18)" strokeDasharray="3 3" strokeWidth="1" />
                                {/* фоновые неактивные каналы */}
                                {(['master', 'r', 'g', 'b'] as const).map((ch) => {
                                  if (ch === curveCh || !isCurveActive(curCurves[ch])) return null
                                  const c = ch === 'r' ? '#f87171' : ch === 'g' ? '#4ade80' : ch === 'b' ? '#60a5fa' : '#a78bfa'
                                  return (
                                    <path
                                      key={ch}
                                      d={buildCurveSvgPath(normalizeCurvePts(curCurves[ch]), 200, 140)}
                                      fill="none"
                                      stroke={c}
                                      strokeOpacity={0.35}
                                      strokeWidth="1.5"
                                    />
                                  )
                                })}
                                {/* активная кривая */}
                                <path
                                  d={buildCurveSvgPath(activePts, 200, 140)}
                                  fill="none"
                                  stroke={strokeColor}
                                  strokeWidth="2.2"
                                />
                                {/* (правка 1124) точки кривой: ЛКМ по графику добавляет,
                                    ПКМ по точке — удаляет; сами точки перетаскиваются */}
                                {activePts.map(([pxNorm, pyNorm], idx) => {
                                  const cx = Math.max(5, Math.min(195, pxNorm * 200))
                                  const cy = Math.max(5, Math.min(135, (1 - pyNorm) * 140))
                                  return (
                                    <circle
                                      key={idx}
                                      data-curve-handle={idx}
                                      cx={cx}
                                      cy={cy}
                                      r={5.2}
                                      fill="#18181b"
                                      stroke={strokeColor}
                                      strokeWidth="2.2"
                                      className="cursor-move"
                                      onPointerDown={(ev) => startPointDrag(idx, ev)}
                                      onContextMenu={(ev) => {
                                        ev.preventDefault()
                                        ev.stopPropagation()
                                        pushHistory()
                                        setChannelPts(activePts.filter((_, i) => i !== idx))
                                      }}
                                    >
                                      <title>{tt("X={{p1}}%, Y={{p2}}% — тяните, ПКМ — удалить точку", { p1: Math.round(pxNorm * 100), p2: Math.round(pyNorm * 100) })}</title>
                                    </circle>
                                  )
                                })}
                              </svg>
                              <div className="pointer-events-none px-1.5 pb-1 text-[9px] text-muted-foreground">
                                {activePts.length === 0
                                  ? tt("Прямая. ЛКМ по графику — добавить точку, ПКМ по точке — удалить")
                                  : tt("{{p1}} точ. · ЛКМ — добавить, ПКМ по точке — удалить", { p1: activePts.length })}
                              </div>
                            </div>
                            {/* пресеты кривых */}
                            <div className="flex flex-wrap gap-1 pt-0.5">
                              {([
                                [
                                  'S-контраст',
                                  { master: [[0, 0], [0.25, 0.18], [0.5, 0.5], [0.75, 0.82], [1, 1]] as CurvePts },
                                ],
                                [
                                  'Мягкие тени',
                                  { master: [[0, 0.06], [0.25, 0.3], [0.5, 0.52], [0.75, 0.76], [1, 0.96]] as CurvePts },
                                ],
                                [
                                  'Тёплое кино',
                                  {
                                    master: [[0, 0.02], [0.25, 0.22], [0.5, 0.5], [0.75, 0.8], [1, 0.98]] as CurvePts,
                                    r: [[0, 0], [0.25, 0.27], [0.5, 0.54], [0.75, 0.79], [1, 1]] as CurvePts,
                                    b: [[0, 0.03], [0.25, 0.22], [0.5, 0.46], [0.75, 0.71], [1, 0.94]] as CurvePts,
                                  },
                                ],
                                [
                                  'Холодный циан',
                                  {
                                    master: [[0, 0], [0.25, 0.21], [0.5, 0.5], [0.75, 0.81], [1, 1]] as CurvePts,
                                    r: [[0, 0], [0.25, 0.21], [0.5, 0.46], [0.75, 0.72], [1, 0.95]] as CurvePts,
                                    b: [[0, 0.03], [0.25, 0.28], [0.5, 0.54], [0.75, 0.8], [1, 1]] as CurvePts,
                                  },
                                ],
                              ] as const).map(([name, preset]) => (
                                <button
                                  key={name}
                                  onClick={() => {
                                    pushHistory()
                                    updateSelectedFx((cur) => ({ ...cur, curves: preset }))
                                  }}
                                  className="rounded border border-border bg-[var(--surface-1)] px-2 py-0.5 text-[10px] text-foreground/80 hover:border-mode/40 hover:text-white"
                                >
                                  {name}
                                </button>
                              ))}
                            </div>
                          </div>
                        )
                      })()}

                      {/* 2. ЦВЕТ И ТОН: ТЕМПЕРАТУРА, ОТТЕНОК (HUE), ЯРКОСТЬ, КОНТРАСТ, НАСЫЩЕННОСТЬ + ИНДИВИДУАЛЬНЫЙ БАЙПАС */}
                      <div className="space-y-2.5 rounded-lg border border-border bg-[var(--surface-2)] p-2.5">
                        <div className="flex items-center justify-between">
                          <span className="text-[11px] font-medium text-foreground/90">{tt("Цвет и тон")}</span>
                          <button
                            onClick={() => {
                              pushHistory()
                              updateSelectedFx({
                                temp: undefined,
                                hue: undefined,
                                bright: undefined,
                                contrast: undefined,
                                sat: undefined,
                              })
                            }}
                            className="text-[10px] text-muted-foreground hover:text-mode"
                            title={tt("Сбросить температуру, оттенок, яркость, контраст и насыщенность")}
                          >
                            {tt("Сброс")}
                          </button>
                        </div>
                        {/* Температура (-100 .. +100) */}
                        <div className={cn('space-y-1', (isAllBypassed || isByp('temp')) && 'opacity-65')}>
                          <div className="flex items-center justify-between text-[11px]">
                            <div className="flex items-center gap-1.5">
                              {renderBypassBtn('temp', 'Температура')}
                              <span className="text-foreground/80" title={tt("Цветовая температура: влево — холоднее (синий), вправо — теплее (янтарный)")}>
                                {tt("Температура")}
                              </span>
                            </div>
                            <button
                              onClick={() => { pushHistory(); updateSelectedFx({ temp: undefined }) }}
                              className="font-mono text-mode hover:underline"
                              title={tt("Клик — сбросить в 0")}
                            >
                              {Math.round(fxTarget.fx?.temp ?? 0) > 0 ? `+${Math.round(fxTarget.fx?.temp ?? 0)}` : `${Math.round(fxTarget.fx?.temp ?? 0)}`}
                            </button>
                          </div>
                          <Slider
                            min={-100}
                            max={100}
                            step={1}
                            value={[Math.round(fxTarget.fx?.temp ?? 0)]}
                            onPointerDown={pushHistory}
                            onValueChange={([v]) => {
                              updateSelectedFx({ temp: Math.abs(v) < 1 ? undefined : v })
                            }}
                          />
                        </div>
                        {/* Оттенок / HUE (-180° .. +180°) */}
                        <div className={cn('space-y-1', (isAllBypassed || isByp('hue')) && 'opacity-65')}>
                          <div className="flex items-center justify-between text-[11px]">
                            <div className="flex items-center gap-1.5">
                              {renderBypassBtn('hue', 'Оттенок (HUE)')}
                              <span className="text-foreground/80" title={tt("Сдвиг цветового тона по кругу (HUE)")}>
                                {tt("Оттенок (HUE)")}
                              </span>
                            </div>
                            <button
                              onClick={() => { pushHistory(); updateSelectedFx({ hue: undefined }) }}
                              className="font-mono text-mode hover:underline"
                              title={tt("Клик — сбросить в 0°")}
                            >
                              {Math.round(fxTarget.fx?.hue ?? 0) > 0 ? `+${Math.round(fxTarget.fx?.hue ?? 0)}°` : `${Math.round(fxTarget.fx?.hue ?? 0)}°`}
                            </button>
                          </div>
                          <Slider
                            min={-180}
                            max={180}
                            step={1}
                            value={[Math.round(fxTarget.fx?.hue ?? 0)]}
                            onPointerDown={pushHistory}
                            onValueChange={([v]) => {
                              updateSelectedFx({ hue: Math.abs(v) < 1 ? undefined : v })
                            }}
                          />
                        </div>
                        {/* Яркость */}
                        <div className={cn('space-y-1', (isAllBypassed || isByp('bright')) && 'opacity-65')}>
                          <div className="flex items-center justify-between text-[11px]">
                            <div className="flex items-center gap-1.5">
                              {renderBypassBtn('bright', 'Яркость')}
                              <span className="text-foreground/80">{tt("Яркость")}</span>
                            </div>
                            <button
                              onClick={() => { pushHistory(); updateSelectedFx({ bright: undefined }) }}
                              className="font-mono text-mode hover:underline"
                              title={tt("Клик — сбросить в 0")}
                            >
                              {Math.round((fxTarget.fx?.bright ?? 0) * 100) > 0 ? `+${Math.round((fxTarget.fx?.bright ?? 0) * 100)}%` : `${Math.round((fxTarget.fx?.bright ?? 0) * 100)}%`}
                            </button>
                          </div>
                          <Slider
                            min={-50}
                            max={50}
                            step={1}
                            value={[Math.round((fxTarget.fx?.bright ?? 0) * 100)]}
                            onPointerDown={pushHistory}
                            onValueChange={([v]) => {
                              const val = v / 100
                              updateSelectedFx({ bright: Math.abs(val) < 0.005 ? undefined : val })
                            }}
                          />
                        </div>
                        {/* Контраст */}
                        <div className={cn('space-y-1', (isAllBypassed || isByp('contrast')) && 'opacity-65')}>
                          <div className="flex items-center justify-between text-[11px]">
                            <div className="flex items-center gap-1.5">
                              {renderBypassBtn('contrast', 'Контраст')}
                              <span className="text-foreground/80">{tt("Контраст")}</span>
                            </div>
                            <button
                              onClick={() => { pushHistory(); updateSelectedFx({ contrast: undefined }) }}
                              className="font-mono text-mode hover:underline"
                              title={tt("Клик — сбросить в 0")}
                            >
                              {Math.round((fxTarget.fx?.contrast ?? 0) * 100) > 0 ? `+${Math.round((fxTarget.fx?.contrast ?? 0) * 100)}%` : `${Math.round((fxTarget.fx?.contrast ?? 0) * 100)}%`}
                            </button>
                          </div>
                          <Slider
                            min={-50}
                            max={50}
                            step={1}
                            value={[Math.round((fxTarget.fx?.contrast ?? 0) * 100)]}
                            onPointerDown={pushHistory}
                            onValueChange={([v]) => {
                              const val = v / 100
                              updateSelectedFx({ contrast: Math.abs(val) < 0.005 ? undefined : val })
                            }}
                          />
                        </div>
                        {/* Насыщенность */}
                        <div className={cn('space-y-1', (isAllBypassed || isByp('sat')) && 'opacity-65')}>
                          <div className="flex items-center justify-between text-[11px]">
                            <div className="flex items-center gap-1.5">
                              {renderBypassBtn('sat', 'Насыщенность')}
                              <span className="text-foreground/80">{tt("Насыщенность")}</span>
                            </div>
                            <button
                              onClick={() => { pushHistory(); updateSelectedFx({ sat: undefined }) }}
                              className="font-mono text-mode hover:underline"
                              title={tt("Клик — сбросить в 100%")}
                            >
                              {Math.round((fxTarget.fx?.sat ?? 1) * 100)}%
                            </button>
                          </div>
                          <Slider
                            min={0}
                            max={200}
                            step={1}
                            value={[Math.round((fxTarget.fx?.sat ?? 1) * 100)]}
                            onPointerDown={pushHistory}
                            onValueChange={([v]) => {
                              const sat = v / 100
                              updateSelectedFx({ sat: Math.abs(sat - 1) < 0.005 ? undefined : sat })
                            }}
                          />
                        </div>
                      </div>

                      {/* 3. ОПТИКА И ПЛЁНКА: РАДИАЛЬНАЯ ДИСПЕРСИЯ + МАСКА ЦЕНТРА + КИНОШНЫЙ ШУМ */}
                      <div className="space-y-2.5 rounded-lg border border-border bg-[var(--surface-2)] p-2.5">
                        <div className="flex items-center justify-between">
                          <span className="text-[11px] font-medium text-foreground/90">{tt("Оптика и плёнка")}</span>
                          <button
                            onClick={() => {
                              pushHistory()
                              updateSelectedFx({ dispersion: undefined, dispersionMask: undefined, grain: undefined })
                            }}
                            className="text-[10px] text-muted-foreground hover:text-mode"
                            title={tt("Сбросить дисперсию, радиальную маску и киношный шум")}
                          >
                            {tt("Сброс")}
                          </button>
                        </div>
                        {/* Дисперсия (радиальная: центр чистый, к краям нарастает) + радиальная маска центра */}
                        <div className={cn('space-y-2', (isAllBypassed || isByp('dispersion')) && 'opacity-65')}>
                          <div className="space-y-1">
                            <div className="flex items-center justify-between text-[11px]">
                              <div className="flex items-center gap-1.5">
                                {renderBypassBtn('dispersion', 'Дисперсия')}
                                <span className="text-foreground/80" title={tt("Линзовая дисперсия как в DaVinci Resolve: центр кадра остаётся резким, а к краям и углам расходится спектр RGB")}>
                                  {tt("Дисперсия (к краям)")}
                                </span>
                              </div>
                              <button
                                onClick={() => { pushHistory(); updateSelectedFx({ dispersion: undefined }) }}
                                className="font-mono text-mode hover:underline"
                                title={tt("Клик — выключить дисперсию")}
                              >
                                {fxTarget.fx?.dispersion ?? 0} {' '}{tt("пикс")}
                              </button>
                            </div>
                            <Slider
                              min={0}
                              max={20}
                              step={1}
                              value={[fxTarget.fx?.dispersion ?? 0]}
                              onPointerDown={pushHistory}
                              onValueChange={([v]) => {
                                updateSelectedFx({ dispersion: v <= 0 ? undefined : v })
                              }}
                            />
                          </div>
                          {/* (правка 884) Радиальная маска центра для дисперсии (0..90%, по умолчанию 35%) */}
                          <div className="space-y-1 rounded border border-border/60 bg-[var(--surface-3)]/70 p-2">
                            <div className="flex items-center justify-between text-[11px]">
                              <span
                                className="text-muted-foreground"
                                title={tt("Радиус чистой зоны в центре кадра: 0% — дисперсия максимальной силы по всему кадру, 90% — эффект сильно приглушён и остаётся у самых краёв. Считается одинаково в превью и в финальном рендере")}
                              >
                                {tt("Радиальная маска центра")}
                              </span>
                              <button
                                onClick={() => { pushHistory(); updateSelectedFx({ dispersionMask: undefined }) }}
                                className="font-mono text-mode hover:underline"
                                title={tt("Клик — сбросить маску центра в 35%")}
                              >
                                {Math.round(fxTarget.fx?.dispersionMask ?? 35)}%
                              </button>
                            </div>
                            <Slider
                              data-dispersion-mask="1"
                              min={0}
                              max={90}
                              step={1}
                              value={[Math.round(fxTarget.fx?.dispersionMask ?? 35)]}
                              onPointerDown={pushHistory}
                              onValueChange={([v]) => {
                                updateSelectedFx({ dispersionMask: Math.abs(v - 35) < 1 ? undefined : v })
                              }}
                            />
                          </div>
                        </div>
                        {/* Киношный анимированный шум */}
                        <div className={cn('space-y-1', (isAllBypassed || isByp('grain')) && 'opacity-65')}>
                          <div className="flex items-center justify-between text-[11px]">
                            <div className="flex items-center gap-1.5">
                              {renderBypassBtn('grain', 'Киношный шум')}
                              <span className="text-foreground/80" title={tt("Живое анимированное зерно 35mm: в файле накладывается на кадр ПОСЛЕ подгонки под размер секвенции и только по яркости — как в превью")}>
                                {tt("Киношный анимированный шум")}
                              </span>
                            </div>
                            <button
                              onClick={() => { pushHistory(); updateSelectedFx({ grain: undefined }) }}
                              className="font-mono text-mode hover:underline"
                              title={tt("Клик — выключить шум")}
                            >
                              {fxTarget.fx?.grain ?? 0}%
                            </button>
                          </div>
                          <Slider
                            min={0}
                            max={100}
                            step={1}
                            value={[fxTarget.fx?.grain ?? 0]}
                            onPointerDown={pushHistory}
                            onValueChange={([v]) => {
                              updateSelectedFx({ grain: v <= 0 ? undefined : v })
                            }}
                          />
                        </div>
                      </div>
                    </>
                  )
                })()}

                {/* 4. КОПИРОВАНИЕ ЭФФЕКТОВ НА ДРУГИЕ КЛИПЫ */}
                <div className="space-y-2 rounded-lg border border-border bg-[var(--surface-2)] p-2.5">
                  <div className="text-[11px] font-medium text-foreground/90">{tt("Перенос эффектов на другие клипы")}</div>
                  <div className="grid grid-cols-2 gap-1.5">
                    <button
                      onClick={() => {
                        setCopiedFx(cloneFx(fxTarget.fx))
                        showToast('Эффекты клипа скопированы в буфер')
                      }}
                      className="flex items-center justify-center gap-1 rounded border border-border bg-[var(--surface-1)] py-1.5 text-[11px] text-foreground/90 hover:border-mode/40"
                    >
                      <CopyIcon className="h-3 w-3" />
                      {' '}{tt("Скопировать")}
                    </button>
                    <button
                      disabled={!copiedFx}
                      onClick={() => {
                        if (!copiedFx) return
                        applyFxToTargets(copiedFx, [fxTarget.key], `Эффекты вставлены в «${fxTarget.name}»`)
                      }}
                      className="rounded border border-border bg-[var(--surface-1)] py-1.5 text-[11px] text-foreground/90 hover:border-mode/40 disabled:opacity-40"
                    >
                      {tt("Вставить сюда")}
                    </button>
                  </div>
                  {shots.length + layers.length > 1 && (
                    <button
                      onClick={() =>
                        applyFxToTargets(
                          fxTarget.fx,
                          [
                            ...shots.filter((s) => s.key !== fxTarget.key).map((s) => s.key),
                            // (правка 876) «на все клипы» теперь захватывает и слои V2+
                            ...layers.filter((l) => l.key !== fxTarget.key).map((l) => l.key),
                          ],
                          `Эффекты применены ко всем клипам и слоям (${shots.length + layers.length})`,
                        )
                      }
                      className="w-full rounded bg-[var(--primary)] py-1.5 text-[11px] font-medium text-primary-foreground hover:brightness-95"
                    >
                      {tt("Скопировать на все клипы и слои (")}{shots.length + layers.length - 1})
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
        )}
      </aside>

      {/* (правка 1064) контекстное меню клипа (ПКМ на таймлайне). Портал в body:
          у fixed-оверлея внутри панели transform-предки стали бы «окном», и меню
          уехало бы за видимую область (эффект «ПКМ ничего не делает»).
          (правка 1094) вместо полноэкранного «поддонока» меню закрывается
          слушателем на document: оверлей съедал следующий right-click (панораму)
          и вообще перехватывал все события над таймлайном. */}
      {ctxMenu && typeof document !== 'undefined' && createPortal(
        <div
          data-clip-ctx-menu
          className="fixed z-[10060] min-w-[252px] overflow-hidden rounded-xl border border-border bg-[var(--surface-1)] py-1 shadow-2xl ring-1 ring-black/40"
          style={{ left: ctxMenu.x, top: ctxMenu.y }}
          onPointerDown={(e) => e.stopPropagation()}
          onContextMenu={(e) => { e.preventDefault(); setCtxMenu(null) }}
        >
            {ctxMenu.items.map((it) => (
              <button
                key={it.id}
                type="button"
                disabled={it.disabled}
                onClick={() => { setCtxMenu(null); it.run() }}
                className={cn(
                  'flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-xs transition-colors disabled:pointer-events-none disabled:opacity-40',
                  it.danger ? 'text-destructive hover:bg-destructive/15' : 'text-foreground hover:bg-[var(--surface-3)]',
                )}
              >
                <span className="whitespace-nowrap font-medium">{it.label}</span>
                {it.hint && <span className="shrink-0 truncate text-[10px] text-muted-foreground">{it.hint}</span>}
              </button>
            ))}
        </div>,
        document.body,
      )}

      {/* (правка 720 v11) подсказка новой длительности при тяге за край клипа */}
      {trimBadge && (
        <div
          className="pointer-events-none fixed z-[10000] rounded border border-mode/40 bg-black/80 px-1.5 py-0.5 font-mono text-[11px] text-white"
          style={{ left: trimBadge.x + 14, top: trimBadge.y + 14 }}
        >
          {tt(trimBadge.text)}
        </div>
      )}
    </div>
  )
}

function inFolder(subfolder: string, folder: string): boolean {
  if (folder === '') return subfolder === ''
  return subfolder === folder || subfolder.startsWith(folder + '/')
}
