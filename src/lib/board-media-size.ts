/**
 * (правка 1316) Сколько пикселей просить у сервера для карточки медиа на «Доске».
 *
 * Импорт-фри нарочно: арифметику исполняет офлайн-тест
 * `scripts/board-media-size-test.mjs`. Раньше она была зашита прямо в компонент,
 * и её правили дважды (правка 1292 — считать в РЕАЛЬНЫХ пикселях экрана, а не
 * `width × 1.5`; правка 1308 — опустить порог «брать оригинал» с 860 до 480), но
 * каждый раз глазами: без теста формула снова уезжала, и юзер видел
 * «как будто сжатую» картинку при приближении.
 *
 * Что здесь чинится конкретно:
 *  • карточка просила превью шириной до 1920 px, даже если у файла от роду 854:
 *    сервер для видео апскейлит кадр (`scale=1920:-2` — проверено на ffmpeg из
 *    runtime/: 854×480 превращается в 1920×1080), браузер затем ужимает под
 *    размер карточки. Два ресемпла поверх lossy-кодирования = та самая «сжатость»;
 *  • для картинок не было смысла перекодировать PNG в JPEG, если запрашиваемая
 *    ширина не меньше ширины самого файла: брали lossy-копию 1-в-1 там, где
 *    можно взять оригинал.
 */

export type BoardMediaKind = 'image' | 'video'

export interface MediaNaturalSize {
  width: number
  height: number
}

/**
 * Порог «картинка показывается достаточно крупно — берём оригинал файла»
 * (правка 1308). Считается в device-пикселях карточки на экране.
 */
export const BOARD_ORIGINAL_MIN_PX = 480

/** Запас по ширине запроса: превью берём с 2× oversampling, чтобы не мыло. */
export const BOARD_THUMB_OVERSAMPLE = 2

/** Клиентские пределы запроса; серверный потолок тот же (route /api/comfy/file). */
export const BOARD_THUMB_MIN_W = 320
export const BOARD_THUMB_MAX_W = 1920

/**
 * (1457) Минимальная экранная ширина карточки видео (CSS-px), при которой
 * монтируется плеер и запускается поток. В отдалённом обзоре сотен карточек
 * остаётся постер: сотни одновременных декодеров вешали панораму и зум.
 */
export const BOARD_VIDEO_PLAY_MIN_PX = 128

/** Ключ медиа-ссылки для кэша настоящих размеров файла. */
export function mediaSizeKey(m: { filename: string; subfolder?: string; source?: string }): string {
  return `${m.source || 'output'}|${m.subfolder || ''}|${m.filename}`
}

/**
 * Настоящие размеры файла известны не сразу: их даёт первый же загруженный
 * кадр (probe у видео и onLoad у картинки). Кэшируем на модуль, чтобы каждая
 * карточка не платила первый «неверный» запрос после перерисовки.
 * Возвращает true, если размер новый или изменился — вызывающий перерисует.
 *
 * (правка 1316) ЗАПИСЫВАЕМ ТОЛЬКО ТОЧНЫЕ размеры. Если просили ширину
 * `requestedWidth`, а кадр вернулся ровно такой же ширины — файл может быть и
 * шире (сервер просто уменьшил), поэтому запись заморозила бы потолок: качество
 * застряло бы на первом запросе. Точная ширина известна в двух случаях:
 *  • просили ОРИГИНАЛ (requestedWidth = 0) — naturalWidth это и есть файл;
 *  • просили N, а пришло M < N — сервер не enlarg-ит, значит у файла ровно M.
 */
const sizes = new Map<string, MediaNaturalSize>()

export function getMediaSize(key: string): MediaNaturalSize | null {
  return sizes.get(key) ?? null
}

export function noteMediaSize(
  key: string,
  width: number,
  height: number,
  requestedWidth: number,
): boolean {
  if (!(width > 0) || !(height > 0)) return false
  const req = Math.max(0, Math.round(requestedWidth || 0))
  if (req > 0 && Math.round(width) >= req) return false
  const prev = sizes.get(key)
  const w = Math.round(width)
  const h = Math.round(height)
  if (prev && prev.width === w && prev.height === h) return false
  sizes.set(key, { width: w, height: h })
  return true
}

export interface BoardMediaInput {
  kind: BoardMediaKind
  /** Ширина карточки в world-пикселях (до зума доски). */
  worldWidth: number
  /** Зум доски (0.1 … 4). */
  zoom: number
  /** devicePixelRatio окна. */
  dpr: number
  /** Фактор интерфейса: CSS-`zoom` в веб-превью (0.8), в Electron — 1. */
  uiScale: number
  /** Настоящий размер файла, если уже известен. */
  natural: MediaNaturalSize | null
}

export interface BoardMediaSource {
  /** true — брать файл целиком, без серверного перекодирования. */
  original: boolean
  /** Ширина запроса для превью (when !original). */
  width: number
  /** Сколько device-пикселей реально занимает карточка — для логов и теста. */
  onScreenPx: number
}

/**
 * Выбор источника. Порядок правил важен: сначала «оригинал», потом размеры
 * превью, и уже у превью — потолок по реальной ширине файла.
 */
export function pickBoardMediaSource(input: BoardMediaInput): BoardMediaSource {
  const zoom = Number.isFinite(input.zoom) && input.zoom > 0 ? input.zoom : 1
  const dpr = Number.isFinite(input.dpr) && input.dpr > 0 ? input.dpr : 1
  const ui = Number.isFinite(input.uiScale) && input.uiScale > 0 ? input.uiScale : 1
  const world = Number.isFinite(input.worldWidth) && input.worldWidth > 0 ? input.worldWidth : 320
  // Карточка занимает на экране: world-px × зум мира × фактор интерфейса × dpr.
  const onScreenPx = world * Math.max(0.1, zoom) * ui * dpr
  const natural = input.natural && input.natural.width > 0 ? input.natural : null

  if (input.kind === 'image') {
    // Оригиналы на доске дешёвые (раздача локальная, сетевой цены нет), поэтому
    // берём их и когда карточка крупная, и когда превью всё равно не было бы
    // меньше файла — перекодировать PNG в JPEG «1-в-1» смысла нет.
    const want = Math.round(onScreenPx * BOARD_THUMB_OVERSAMPLE)
    const bigEnough = onScreenPx >= BOARD_ORIGINAL_MIN_PX
    const noGain = natural !== null && want >= natural.width
    if (bigEnough || noGain) return { original: true, width: 0, onScreenPx }
    const width = Math.min(
      BOARD_THUMB_MAX_W,
      Math.max(BOARD_THUMB_MIN_W, want),
      // просить больше, чем в файле, бессмысленно: сервер вернёт файл его же
      // ширины, но уже lossy-копией
      ...(natural ? [natural.width] : []),
    )
    return { original: false, width, onScreenPx }
  }

  // Видео: кадр-постер всегда берётся с сервера (поток у видеоплеера свой),
  // но ширину просим не выше реальной ширины файла.
  const width = Math.min(
    BOARD_THUMB_MAX_W,
    Math.max(BOARD_THUMB_MIN_W, Math.round(onScreenPx * BOARD_THUMB_OVERSAMPLE)),
    ...(natural ? [natural.width] : []),
  )
  return { original: false, width, onScreenPx }
}
