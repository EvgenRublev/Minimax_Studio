/**
 * (правка 1239) «Отправить на Доску» из любого места студии.
 *
 * Логика та же, что у приёма на самой доске (drop из галерей, клик по рейке):
 * карточка только ССЫЛАЕТСЯ на файл `{filename, subfolder, source}`; стартовый
 * размер считается от вида доски, картинка берёт настоящую пропорцию из стора
 * галереи картинок, а несколько отправлений подряд расходятся каскадом.
 *
 * Вынесено из board-view.addMedia в модуль, потому что точек вызова теперь
 * несколько (меню карточки видеогалереи, карточка «Изображений», просмотр
 * видео, просмотр картинки, диалог метаданных), а доска в момент вызова может
 * быть вообще не открыта — стор у неё персистный, добавить элемент можно и
 * без смонтированного канваса.
 *
 * Расширения файлов проверяются здесь свои (тот же список, что у
 * board-media.mediaKindOf): тянуть в lib компонентный модуль нельзя — он
 * импортирует галереи, а галереи будут импортировать этот хелпер (цикл).
 */
import { toast } from 'sonner'
import { t } from '@/lib/i18n'
import { itemBounds, useBoardStore, type BoardMediaRef } from './board-store'
import type { BoardPoint } from './board-geometry'
import { unionBounds } from './board-geometry'
import { usePhotoGallery } from './photo-store'

const IMAGE_EXT = /\.(png|jpe?g|webp|bmp|gif)$/i
const VIDEO_EXT = /\.(mp4|webm|mov|m4v|mkv|avi)$/i

/** Стартовый размер карточки — ОТ ВИДА (42 % ширины холста с поправкой на зум,
 *  границы 320–1100 world-px). Те же константы, что у drop'а на канвасе. */
const START_MIN_W = 320
const START_MAX_W = 1100
const START_SHARE = 0.42

export interface SendToBoardOptions {
  /** без тоста (сама доска: drop и рейка уже показывают результат глазами) */
  silent?: boolean
}

/**
 * Кладёт карточку файла в центр текущего вида доски (или в точку `at`).
 * Возвращает id созданного элемента или null (файл не картинка/видео).
 */
export function addMediaToBoard(
  media: BoardMediaRef,
  at?: BoardPoint,
  opts: SendToBoardOptions = {},
): string | null {
  const kind = IMAGE_EXT.test(media.filename) ? 'image' : (VIDEO_EXT.test(media.filename) ? 'video' : null)
  if (!kind) return null

  const st = useBoardStore.getState()
  const zoom = st.viewport.zoom > 0 ? st.viewport.zoom : 1
  let ratio = kind === 'video' ? 9 / 16 : 1
  if (kind === 'image') {
    const ph = usePhotoGallery
      .getState()
      .photos.find((p) => p.filename === media.filename && (p.subfolder || '') === (media.subfolder || ''))
    if (ph && ph.width && ph.height) ratio = ph.height / ph.width
  }
  // доска могла ещё не монтироваться в этой сессии (container = 0) — берём
  // разумную ширину; пропорцию всё равно поправит MediaBody при загрузке кадра
  const base = st.container.w > 0 ? st.container.w * START_SHARE : 600
  const w = Math.round(Math.min(START_MAX_W, Math.max(START_MIN_W, base / zoom)))
  const size = { width: w, height: Math.round(w * ratio) }
  const cascade = (Object.keys(st.items).length % 4) * 28
  let pos: BoardPoint
  if (at) {
    pos = { x: Math.round(at.x - size.width / 2), y: Math.round(at.y - size.height / 2) }
  } else if (st.container.w > 0) {
    // доска открыта: центр текущего вида — поведение рейки и drop'а
    pos = {
      x: Math.round((st.container.w / 2 - st.viewport.x) / zoom - size.width / 2 + cascade),
      y: Math.round((st.container.h / 2 - st.viewport.y) / zoom - size.height / 2 + cascade),
    }
  } else {
    /* (правка 1239) доска сейчас НЕ открыта (отправка из галерей) — центр вида
       посчитать не от чего. Ставим карточку к центру уже лежащего на доске
       контента: тогда «Показать» приводит к группе карточек, а не в пустоту;
       пустая доска — мировая (0,0), откуда BoardView сам всё впишет. */
    const b = Object.keys(st.items).length
      ? unionBounds(Object.values(st.items).map(itemBounds))
      : null
    const cx = b ? b.x + b.w / 2 : 0
    const cy = b ? b.y + b.h / 2 : 0
    pos = { x: Math.round(cx - size.width / 2 + cascade), y: Math.round(cy - size.height / 2 + cascade) }
  }
  const id = st.addItem({
    type: kind,
    media,
    x: pos.x,
    y: pos.y,
    width: size.width,
    height: size.height,
    label: media.filename.replace(/\.[a-z0-9]+$/i, ''),
  })
  if (!opts.silent) {
    toast.success(t('Отправлено на «Доску»'), {
      action: {
        label: t('Показать'),
        onClick: () => window.dispatchEvent(new Event('h3:goto-board')),
      },
    })
  }
  return id
}
