/**
 * (правка 1221) Геометрия «Доски» — чистые функции, без React и без DOM.
 *
 * Всё, что считает положение: world-координаты элементов, viewport (pan/zoom),
 * отсечение невидимого (culling), точки стрелок на границе карточек и вписывание
 * содержимого в окно. Модуль без импортов нарочно: его проверяет
 * `scripts/check-comfy-sync.mjs` на тех же числах, на которых рисует браузер,
 * и та же математика не разъедется, если вкладку перерисуют.
 *
 * Два правила, за которыми следит этот файл:
 *  • ЭКРАННЫЕ координаты берутся ТОЛЬКО из `getBoundingClientRect()` и
 *    `clientX/clientY`. `clientWidth/offsetWidth` (layout-пиксели) в той же
 *    формуле — ошибка: приложение рисует UI с масштабом (`src/lib/ui-scale.ts`,
 *    по умолчанию 80 %), и смешав две системы, получим съехавшую рамку
 *    выделения и кривой зум к курсору.
 *  • world-координаты элементов не зависят от окна: экран =
 *    `world * zoom + viewport.{x,y}`. Поэтому пан/зум не переписывают items.
 */

/** Состояние окна: сдвиг в экранных CSS-px и масштаб. */
export interface BoardViewport {
  x: number
  y: number
  zoom: number
}

export interface BoardPoint {
  x: number
  y: number
}

export interface BoardRect {
  x: number
  y: number
  w: number
  h: number
}

/** Границы масштаба: 10 % — осмотреть большую доску, 400 % — править деталь. */
export const BOARD_MIN_ZOOM = 0.1
export const BOARD_MAX_ZOOM = 4

/**
 * За 1/60 секунды проходим 32 % остатка до цели. Скорость не должна
 * зависеть от того, сколько кадров успевает нарисовать большая доска.
 */
export const BOARD_ZOOM_LERP = 0.32

/** Допустимый остаток движения в CSS-пикселях на краях холста. */
export const BOARD_ZOOM_EPS = 0.25

/** Запас culling: элемент монтируется, ещё не дойдя до края окна. */
export const BOARD_CULL_MARGIN = 64

/** Поля при вписывании содержимого в окно. */
export const BOARD_FIT_PAD = 48

/** Отступ точки стрелки от границы карточки, world-px. */
export const BOARD_ARROW_PAD = 10

/** Шаг точечной сетки фона в world-px. */
export const BOARD_GRID_STEP = 24

export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1
  return Math.min(BOARD_MAX_ZOOM, Math.max(BOARD_MIN_ZOOM, zoom))
}

/** world → экран (экранные CSS-px относительно левого верха канваса). */
export function worldToScreen(p: BoardPoint, vp: BoardViewport): BoardPoint {
  return { x: p.x * vp.zoom + vp.x, y: p.y * vp.zoom + vp.y }
}

/** экран → world. Обратное преобразование того же viewport'а. */
export function screenToWorld(p: BoardPoint, vp: BoardViewport): BoardPoint {
  if (!(vp.zoom > 0)) return { x: p.x, y: p.y }
  return { x: (p.x - vp.x) / vp.zoom, y: (p.y - vp.y) / vp.zoom }
}

/**
 * Зум к точке: мировая точка под `center` обязана остаться под `center`,
 * иначе колесо мыши «убегает» от курсора и работать с доской невозможно.
 */
export function zoomAt(vp: BoardViewport, nextZoom: number, center: BoardPoint): BoardViewport {
  const zoom = clampZoom(nextZoom)
  const world = screenToWorld(center, vp)
  return { zoom, x: center.x - world.x * zoom, y: center.y - world.y * zoom }
}

export function panBy(vp: BoardViewport, dx: number, dy: number): BoardViewport {
  return { ...vp, x: vp.x + dx, y: vp.y + dy }
}

/** (1457) Одна и та же доля для x/y и zoom сохраняет точку под курсором.
 * Оцениваем сдвиг видимых границ, а не смещение далёкого начала координат. */
export function stepViewport(
  cur: BoardViewport, target: BoardViewport, elapsedMs = 1000 / 60,
  box: { w: number; h: number } = { w: 0, h: 0 },
): { vp: BoardViewport; done: boolean } {
  const dt = elapsedMs > 0 ? Math.min(64, elapsedMs) : 1000 / 60
  const k = 1 - (1 - BOARD_ZOOM_LERP) ** (dt * 60 / 1000)
  const x = cur.x + (target.x - cur.x) * k
  const y = cur.y + (target.y - cur.y) * k
  const zoom = cur.zoom + (target.zoom - cur.zoom) * k
  const ratio = target.zoom / zoom
  const dx = target.x - x * ratio
  const dy = target.y - y * ratio
  const done = Math.max(Math.abs(dx), Math.abs(dy),
    Math.abs(dx + (ratio - 1) * (box.w || 1200)),
    Math.abs(dy + (ratio - 1) * (box.h || 800))) < BOARD_ZOOM_EPS
  return { vp: done ? target : { x, y, zoom }, done }
}

/** Прямоугольник видимости в world-координатах (для culling). */
export function visibleWorldRect(container: { w: number; h: number }, vp: BoardViewport, margin = BOARD_CULL_MARGIN): BoardRect {
  const tl = screenToWorld({ x: -margin, y: -margin }, vp)
  const br = screenToWorld({ x: container.w + margin, y: container.h + margin }, vp)
  return { x: tl.x, y: tl.y, w: br.x - tl.x, h: br.y - tl.y }
}

export function intersects(a: BoardRect, b: BoardRect): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y
}

/** Монтировать ли элемент: попал в вид (с запасом) или нет. */
export function isItemVisible(item: BoardRect, view: BoardRect): boolean {
  return intersects(item, view)
}

/** Габариты набора элементов (по пустому списку — нулевой прямоугольник). */
export function unionBounds(items: BoardRect[]): BoardRect {
  if (items.length === 0) return { x: 0, y: 0, w: 0, h: 0 }
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const it of items) {
    minX = Math.min(minX, it.x)
    minY = Math.min(minY, it.y)
    maxX = Math.max(maxX, it.x + it.w)
    maxY = Math.max(maxY, it.y + it.h)
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
}

/** Вписать содержимое в окно: масштаб + центрирование. */
export function fitViewport(content: BoardRect, container: { w: number; h: number }): BoardViewport {
  if (!(container.w > 0) || !(container.h > 0)) return { x: 0, y: 0, zoom: 1 }
  if (!(content.w > 0) || !(content.h > 0)) return { x: container.w / 2, y: container.h / 2, zoom: 1 }
  const zoom = clampZoom(
    Math.min(
      // вписываем, но НЕ приближаем выше 100 %: иначе одна карточка на пустой
      // доске растягивается на весь экран и добавленная картинка выглядит
      // плакатом на всю страницу (правка 1221)
      1,
      (container.w - BOARD_FIT_PAD * 2) / content.w,
      (container.h - BOARD_FIT_PAD * 2) / content.h,
    ),
  )
  return {
    zoom,
    x: container.w / 2 - (content.x + content.w / 2) * zoom,
    y: container.h / 2 - (content.y + content.h / 2) * zoom,
  }
}

/**
 * Точка на ГРАНИЦЕ прямоугольника в сторону другой точки (world-px).
 * Стрелка упирается в рамку карточки, а не прячется под неё: центр здесь —
 * только отправная точка луча, а не результат. `pad` отводит конец наружу,
 * чтобы остриё не сливалось с рамкой.
 */
export function edgePoint(box: BoardRect, towardsX: number, towardsY: number, pad = BOARD_ARROW_PAD): BoardPoint {
  const cx = box.x + box.w / 2
  const cy = box.y + box.h / 2
  let dx = towardsX - cx
  let dy = towardsY - cy
  if (dx === 0 && dy === 0) return { x: cx, y: cy }
  const hw = Math.max(box.w / 2, 1)
  const hh = Math.max(box.h / 2, 1)
  // какой край пересекает луч — вертикальный или горизонтальный
  const scaleX = dx !== 0 ? hw / Math.abs(dx) : Infinity
  const scaleY = dy !== 0 ? hh / Math.abs(dy) : Infinity
  const s = Math.min(scaleX, scaleY)
  dx *= s
  dy *= s
  const len = Math.hypot(dx, dy) || 1
  return { x: cx + dx + (dx / len) * pad, y: cy + dy + (dy / len) * pad }
}

/** Нормализация прямоугольника после протяжки (w/h могут быть отрицательными). */
export function normalizeRect(a: BoardPoint, b: BoardPoint): BoardRect {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    w: Math.abs(a.x - b.x),
    h: Math.abs(a.y - b.y),
  }
}

/** Вписывание пропорции: вписать w×h в box, сохранив соотношение. */
export function fitAspect(w: number, h: number, maxW: number, maxH: number): { w: number; h: number } {
  if (!(w > 0) || !(h > 0)) return { w: maxW, h: maxH }
  const k = Math.min(maxW / w, maxH / h, 1)
  return { w: Math.max(1, Math.round(w * k)), h: Math.max(1, Math.round(h * k)) }
}

/**
 * (правка 1229) пределы толщины линии фигур и стрелок, world-px. Верх не
 * свободный: при 20 px прямоугольник читается уже не рамкой, а плашкой, а ниже
 * 1 px линия исчезает на отдалении.
 */
export const BOARD_LINE_MIN = 1
export const BOARD_LINE_MAX = 12

export function clampLineWidth(n: number): number {
  const v = Math.round(Number.isFinite(n) ? n : BOARD_LINE_MIN)
  return Math.min(BOARD_LINE_MAX, Math.max(BOARD_LINE_MIN, v))
}

/**
 * (правка 1227) Обратный множитель системной графики доски: на сколько умножать
 * CSS-пиксели интерфейса (рамка выделения, ручки ресайза, панель элемента),
 * чтобы на экране они остались своего размера при зуме мира `zoom`.
 *
 * Считается и от зума мира, и от `uiScale` — фактора, которым интерфейс рисует
 * превью (CSS `zoom`, см. src/lib/ui-scale.ts; в Electron он равен 1, там зум
 * делает нативный zoom). Одного 1/zoom (правка 1225) в превью не хватало:
 * Chromium берёт толщину рамки квантом 1/uiScale px (целое число пикселей
 * CSS-zoom-пространства) и округляет ВНИЗ, поэтому при z=0.665 рамка выходила
 * 0.67 экранного px — «волосная».
 *
 * Поэтому цель округляется до целого числа таких квантов: объявленная толщина
 * = N/uiScale, а на экране она даёт ровно N*zoom px, где
 * N = max(1, round(1/zoom)) — то есть всегда близко к 1 px, никогда не тоньше
 * пикселя и без провалов в 0.5 px.
 */
export function boardUiFx(zoom: number, uiScale: number, minZoom = 0.2): number {
  const z = Number.isFinite(zoom) && zoom > 0 ? Math.max(minZoom, zoom) : 1
  const u = Number.isFinite(uiScale) && uiScale > 0 ? uiScale : 1
  const steps = Math.max(1, Math.round(1 / z))
  // 1.002 — страховка от округления вниз: `steps/u` в CSS-px после умножения на
  // uiScale обязан давать НЕ чётное число квантов чуть меньше steps, иначе
  // Chromium срежет толщину на квант ниже (реальный случай: uiScale 0.80033
  // давал 2.4989 вместо 2.5 и рамка теряла половину толщины)
  return (steps / u) * 1.002
}

/**
 * (правка 1255) Толщина интерфейсной линии в world-px для ЗАДАННОЙ экранной
 * толщины. `boardUiFx` всегда целит в 1 экранный px; рамке выделения это мало:
 * на крупном масштабе карточка большая, а линия остаётся волосяной. Тут цель —
 * сколько экранных пикселей нужно (2, 3, …), и она так же квантуется до целого
 * числа квантов Chromium, чтобы линия не осела вниз.
 */
export function boardUiPx(screenPx: number, zoom: number, uiScale: number, minZoom = 0.2): number {
  const target = Number.isFinite(screenPx) && screenPx > 0 ? screenPx : 1
  const z = Number.isFinite(zoom) && zoom > 0 ? Math.max(minZoom, zoom) : 1
  const u = Number.isFinite(uiScale) && uiScale > 0 ? uiScale : 1
  // экранная толщина = steps × zoom, значит нужное число квантов — target/zoom
  const steps = Math.max(1, Math.round(target / z))
  return (steps / u) * 1.002
}
