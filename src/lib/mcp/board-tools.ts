/**
 * (правка 1430) MCP-инструменты «Доски»: референсы и все операции над холстом.
 *
 * Документ живёт в data/state/board.json (state-store.ts) — глобальная
 * синхронизация (board-sync.ts) доезжает до вкладки даже при закрытой доске.
 * Медиа-карточки ссылаются на файлы как «Отправить на Доску» из галерей:
 * `{filename, subfolder, source}`; стартовый размер — тот же boardStartSize,
 * что у приёма карточек в UI. Операции — чистые board-ops.ts (без стора).
 */
import type { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import {
  addBoardItem,
  arrowEndpoints,
  boardSummary,
  clearBoardDoc,
  duplicateBoardItems,
  moveBoardItems,
  nextBoardSpot,
  orderBoardItems,
  patchBoardItem,
  removeBoardItems,
  selectBoardItems,
  setBoardView,
} from '../board-ops'
import { boardStartSize } from '../board-start-size'
import { isLocked, moveSet } from '../board-rules'
import type { BoardItemInput, BoardMediaRef, BoardTone } from '../board-store'
import { imageDimensions, resolveGalleryFile, resolveReference, uploadReference } from './media'
import { normalizeBoardDoc, type BoardDoc } from '../board-doc'
import { probeVideoFile } from '../video-probe'
import { recordMcpActivity } from './jobs'
import { loadState, mutateState } from './state-access'
import {
  DESTRUCTIVE_ANNOTATIONS,
  READ_ANNOTATIONS,
  WRITE_ANNOTATIONS,
  jsonResult,
  runTool,
  type Payload,
} from './tool-utils'

/**
 * Сервер не знает размер окна пользователя: вид (fit/зум к центру) считается
 * от типичного окна. Реальная доска применит результат как есть.
 */
const SERVER_VIEW = { w: 1440, h: 900 }

/* Значения дублируют board-canvas/board-store намеренно: серверный маршрут
   не должен тянуть zustand-стор, а тон-палитра та же, что у стора. */
const TONE_VALUES = ['accent', 'a', 'b', 'c', 'd', 'e', 'gray', 'white'] as [BoardTone, ...BoardTone[]]

/* Значения дублируют board-canvas намеренно: серверный маршрут не монтирует
   канвас, поэтому контейнер = разумная ширина (~1200 world-px), как при
   ещё не смонтированной доске. */
const NOTE_W = 384
const NOTE_H = 253
const TEXT_W = 504
const TEXT_FONT_SIZE = 28
const TEXT_H = 39
const SHAPE_W = 320
const SHAPE_H = 240

interface BoardMediaSource {
  media: BoardMediaRef
  absPath: string
  kind: 'image' | 'video'
}

/**
 * Медиа-ссылка для карточки: item_id галереи (output) или файл с диска —
 * грузится в ComfyUI input/ штатной загрузкой, как drop из Проводника.
 */
async function resolveBoardMedia(args: { item_id?: string; file?: string }): Promise<BoardMediaSource> {
  if (args.item_id) {
    const info = resolveGalleryFile(args.item_id)
    if (info.kind !== 'image' && info.kind !== 'video') {
      throw new Error(`«${info.filename}» не картинка и не видео — на доску кладут png/jpg/webp/gif и mp4/mov/webm/…`)
    }
    return {
      media: {
        filename: info.filename,
        subfolder: info.subfolder,
        source: 'output',
        mtime: Math.floor(info.mtimeMs / 1000),
      },
      absPath: info.absPath,
      kind: info.kind,
    }
  }
  if (args.file) {
    const ref = resolveReference(args.file)
    if (ref.kind !== 'image' && ref.kind !== 'video') {
      throw new Error(`«${ref.filename}» не картинка и не видео — на доску кладут png/jpg/webp/gif и mp4/mov/webm/…`)
    }
    const uploaded = await uploadReference(ref)
    return {
      media: { filename: uploaded.name, subfolder: '', source: 'input' },
      absPath: ref.absPath,
      kind: ref.kind,
    }
  }
  throw new Error('Укажите item_id работы галереи или file — абсолютный путь (file://…) к файлу на диске')
}

/** Пропорция height/width файла для стартового размера карточки. */
async function mediaRatio(source: BoardMediaSource): Promise<number> {
  try {
    if (source.kind === 'image') {
      const dims = await imageDimensions(source.absPath)
      if (dims && dims.width > 0 && dims.height > 0) return dims.height / dims.width
    } else {
      const pr = await probeVideoFile(source.absPath)
      if (Number.isFinite(pr.width) && pr.width > 0 && Number.isFinite(pr.height) && pr.height > 0) {
        return pr.height / pr.width
      }
    }
  } catch {
    /* ffprobe/sharp недоступны — разумный фолбэк ниже */
  }
  return source.kind === 'video' ? 9 / 16 : 1
}

/** Позиция boxed-элемента: явные x/y или каскад от центра контента. */
function placeBoxed(
  doc: BoardDoc,
  x: number | undefined,
  y: number | undefined,
  width: number,
  height: number,
): { x: number; y: number } {
  if (x !== undefined && y !== undefined) return { x, y }
  return nextBoardSpot(doc, width, height)
}

/* ── Регистрация ── */

export function registerBoardTools(server: McpServer): void {
  server.registerTool(
    'studio_get_board',
    {
      title: 'Состояние доски',
      description:
        'Что лежит на «Доске»: карточки (медиа, заметки, надписи, фигуры, стрелки) с id, типом, порядком (z) и габаритами, выделение, вид и настройки. id нужны для update/remove/move/duplicate/order/select. Начните с него.',
      inputSchema: z.object({}),
      annotations: READ_ANNOTATIONS,
    },
    async () =>
      runTool(() => {
        const loaded = loadState('board', normalizeBoardDoc)
        return jsonResult({ ...boardSummary(loaded.data), revision: loaded.revision, updated_at: loaded.updated_at })
      }),
  )

  server.registerTool(
    'studio_add_board_item',
    {
      title: 'Добавить на доску',
      description:
        'Новый элемент: карточка медиа (item_id галереи или файл с диска — грузится в input/), заметка, надпись, фигура или стрелка. Позиция x/y и размер — по умолчанию каскад от центра уже лежащего контента; медиа берёт пропорцию файла. Возвращает id элемента.',
      inputSchema: z.object({
        kind: z.enum(['note', 'text', 'shape', 'arrow']).optional().describe('Тип без медиа; при item_id/file — картинка/видео'),
        item_id: z.string().optional().describe('item_id картинки/видео из studio_list_gallery'),
        file: z.string().optional().describe('Абсолютный путь (или file://…) к файлу на диске'),
        x: z.number().optional().describe('Позиция по X (world-px); без x/y — каскад'),
        y: z.number().optional().describe('Позиция по Y (world-px)'),
        width: z.number().min(8).max(20000).optional().describe('Ширина карточки/фигуры; по умолчанию — от пропорции файла'),
        height: z.number().min(8).max(20000).optional().describe('Высота карточки/фигуры'),
        label: z.string().max(300).optional().describe('Подпись медиа-карточки; по умолчанию — имя файла'),
        text: z.string().max(5000).optional().describe('Текст заметки/надписи'),
        tone: z.enum(TONE_VALUES).optional().describe('Тон: accent, a…e, gray, white'),
        align: z.enum(['left', 'center', 'right']).optional().describe('Выравнивание надписи'),
        fontSize: z.number().min(8).max(400).optional().describe('Размер шрифта надписи'),
        autoSize: z.boolean().optional().describe('Авторазмер надписи по содержимому'),
        shape: z.enum(['rect', 'rounded', 'ellipse']).optional().describe('Вид фигуры'),
        strokeWidth: z.number().min(1).max(12).optional().describe('Толщина линии фигуры/стрелки'),
        filled: z.boolean().optional().describe('Залитая фигура'),
        opacity: z.number().min(0).max(100).optional().describe('Непрозрачность фигуры 0–100 (100 — полностью видимая)'),
        dashed: z.boolean().optional().describe('Пунктирная стрелка'),
        head: z.boolean().optional().describe('Наставник у стрелки'),
        fromId: z.string().optional().describe('Стрелка от элемента (id)'),
        toId: z.string().optional().describe('Стрелка к элементу (id)'),
        x1: z.number().optional().describe('Начало стрелки X (если без fromId/toId)'),
        y1: z.number().optional().describe('Начало стрелки Y'),
        x2: z.number().optional().describe('Конец стрелки X'),
        y2: z.number().optional().describe('Конец стрелки Y'),
      }),
      annotations: WRITE_ANNOTATIONS,
    },
    async (args) =>
      runTool(async () => {
        // Медиа разбирается и меряется ДО записи документа (загрузка + probe).
        let media: BoardMediaSource | null = null
        let mediaSize = { width: 600, height: 338 }
        if (args.item_id || args.file) {
          media = await resolveBoardMedia(args)
          mediaSize = boardStartSize({ containerW: 0, ratio: await mediaRatio(media) })
        }
        const outcome = await mutateState<BoardDoc, Payload>('board', normalizeBoardDoc, (doc) => {
          if (media) {
            const width = Math.round(args.width ?? mediaSize.width)
            const height = Math.round(args.height ?? mediaSize.height)
            const pos = placeBoxed(doc, args.x, args.y, width, height)
            const input: BoardItemInput = {
              type: media.kind,
              media: media.media,
              x: pos.x,
              y: pos.y,
              width,
              height,
              label: args.label ?? media.media.filename.replace(/\.[a-z0-9]+$/i, ''),
            }
            const added = addBoardItem(doc, input)
            return { data: added.doc, result: { id: added.id, type: media.kind } }
          }
          const kind = args.kind
          if (!kind) throw new Error('Укажите kind (note/text/shape/arrow) либо item_id/file медиа-карточки')
          if (kind === 'note') {
            const width = Math.round(args.width ?? NOTE_W)
            const height = Math.round(args.height ?? NOTE_H)
            const pos = placeBoxed(doc, args.x, args.y, width, height)
            const input: BoardItemInput = {
              type: 'note',
              x: pos.x,
              y: pos.y,
              width,
              height,
              text: args.text ?? '',
              tone: args.tone ?? 'a',
            }
            const added = addBoardItem(doc, input)
            return { data: added.doc, result: { id: added.id, type: kind } }
          }
          if (kind === 'text') {
            const fontSize = Math.round(args.fontSize ?? TEXT_FONT_SIZE)
            const width = Math.round(args.width ?? TEXT_W)
            const height = Math.round(args.height ?? TEXT_H)
            const pos = placeBoxed(doc, args.x, args.y, width, height)
            const input: BoardItemInput = {
              type: 'text',
              x: pos.x,
              y: pos.y,
              width,
              height,
              text: args.text ?? '',
              tone: args.tone ?? 'white',
              align: args.align ?? 'left',
              fontSize,
              ...(args.autoSize === false ? { autoSize: false } : {}),
            }
            const added = addBoardItem(doc, input)
            return { data: added.doc, result: { id: added.id, type: kind } }
          }
          if (kind === 'shape') {
            const width = Math.round(args.width ?? SHAPE_W)
            const height = Math.round(args.height ?? SHAPE_H)
            const pos = placeBoxed(doc, args.x, args.y, width, height)
            const input: BoardItemInput = {
              type: 'shape',
              x: pos.x,
              y: pos.y,
              width,
              height,
              shape: args.shape ?? 'rect',
              tone: args.tone ?? doc.shapeTone,
              strokeWidth: args.strokeWidth ?? doc.lineWidth,
              filled: args.filled === true,
              opacity: args.opacity ?? 100,
            }
            const added = addBoardItem(doc, input)
            return { data: added.doc, result: { id: added.id, type: kind } }
          }
          // arrow
          const ends = args.fromId && args.toId ? arrowEndpoints(doc.items, args.fromId, args.toId) : null
          if ((args.fromId || args.toId) && !ends) {
            throw new Error('Элементы fromId/toId не найдены — сверьтесь со studio_get_board')
          }
          if (!ends && (args.x1 === undefined || args.y1 === undefined || args.x2 === undefined || args.y2 === undefined)) {
            throw new Error('Свободная стрелка требует x1, y1, x2, y2 (либо пару fromId/toId)')
          }
          const input: BoardItemInput = {
            type: 'arrow',
            x1: ends ? ends.x1 : (args.x1 as number),
            y1: ends ? ends.y1 : (args.y1 as number),
            x2: ends ? ends.x2 : (args.x2 as number),
            y2: ends ? ends.y2 : (args.y2 as number),
            fromId: args.fromId ?? null,
            toId: args.toId ?? null,
            tone: args.tone ?? 'accent',
            strokeWidth: args.strokeWidth ?? doc.lineWidth,
            dashed: args.dashed === true,
            head: args.head !== false,
          }
          const added = addBoardItem(doc, input)
          return { data: added.doc, result: { id: added.id, type: kind } }
        })
        recordMcpActivity({
          message: `Доска: добавлен ${media ? (media.kind === 'image' ? 'картинка' : 'видео') : (args.kind ?? 'элемент')}`,
          tab: 'board',
        })
        return jsonResult({ ...outcome.result, revision: outcome.revision })
      }),
  )

  server.registerTool(
    'studio_update_board_item',
    {
      title: 'Изменить элемент доски',
      description:
        'Правка элемента по id: текст/тон/выравнивание/шрифт, тон/линия/заливка/прозрачность фигуры, подпись медиа, позиция x/y и размер, концы стрелки. Переданные поля заменяются, остальные не трогаются.',
      inputSchema: z.object({
        id: z.string().min(1).describe('id элемента из studio_get_board'),
        x: z.number().optional().describe('Позиция X (world-px)'),
        y: z.number().optional().describe('Позиция Y (world-px)'),
        width: z.number().min(8).max(20000).optional().describe('Ширина'),
        height: z.number().min(8).max(20000).optional().describe('Высота'),
        label: z.string().max(300).optional().describe('Подпись медиа-карточки'),
        text: z.string().max(5000).optional().describe('Текст заметки/надписи'),
        tone: z.enum(TONE_VALUES).optional().describe('Тон'),
        align: z.enum(['left', 'center', 'right']).optional().describe('Выравнивание надписи'),
        fontSize: z.number().min(8).max(400).optional().describe('Размер шрифта надписи'),
        autoSize: z.boolean().optional().describe('Авторазмер надписи по содержимому'),
        shape: z.enum(['rect', 'rounded', 'ellipse']).optional().describe('Вид фигуры'),
        strokeWidth: z.number().min(1).max(12).optional().describe('Толщина линии'),
        filled: z.boolean().optional().describe('Залитая фигура'),
        opacity: z.number().min(0).max(100).optional().describe('Непрозрачность фигуры 0–100 (100 — полностью видимая)'),
        dashed: z.boolean().optional().describe('Пунктирная стрелка'),
        head: z.boolean().optional().describe('Наставник у стрелки'),
        fromId: z.string().nullable().optional().describe('Стрелка от элемента; null — открепить'),
        toId: z.string().nullable().optional().describe('Стрелка к элементу; null — открепить'),
        x1: z.number().optional().describe('Начало стрелки X'),
        y1: z.number().optional().describe('Начало стрелки Y'),
        x2: z.number().optional().describe('Конец стрелки X'),
        y2: z.number().optional().describe('Конец стрелки Y'),
      }),
      annotations: WRITE_ANNOTATIONS,
    },
    async (args) =>
      runTool(async () => {
        const patch: Record<string, unknown> = {}
        const copy = (key: string, value: unknown) => { if (value !== undefined) patch[key] = value }
        copy('x', args.x)
        copy('y', args.y)
        copy('width', args.width)
        copy('height', args.height)
        copy('label', args.label)
        copy('text', args.text)
        copy('tone', args.tone)
        copy('align', args.align)
        copy('fontSize', args.fontSize)
        copy('autoSize', args.autoSize)
        copy('shape', args.shape)
        copy('strokeWidth', args.strokeWidth)
        copy('filled', args.filled)
        copy('opacity', args.opacity)
        copy('dashed', args.dashed)
        copy('head', args.head)
        copy('fromId', args.fromId === null ? null : args.fromId)
        copy('toId', args.toId === null ? null : args.toId)
        copy('x1', args.x1)
        copy('y1', args.y1)
        copy('x2', args.x2)
        copy('y2', args.y2)
        if (!Object.keys(patch).length) throw new Error('Не передано ни одного поля для изменения')
        const outcome = await mutateState<BoardDoc, Payload>('board', normalizeBoardDoc, (doc) => {
          const next = patchBoardItem(doc, args.id, patch)
          if (!next) throw new Error(`Элемент «${args.id}» не найден — сверьтесь со studio_get_board`)
          return { data: next, result: { id: args.id } }
        })
        recordMcpActivity({ message: `Доска: элемент «${args.id}» изменён`, tab: 'board' })
        return jsonResult({ id: args.id, revision: outcome.revision })
      }),
  )

  server.registerTool(
    'studio_remove_board_items',
    {
      title: 'Удалить элементы доски',
      description: 'Убрать один или несколько элементов по id. Стрелки, привязанные к удалённым карточкам, теряют конец (и исчезают, если концов не осталось).',
      inputSchema: z.object({
        ids: z.array(z.string().min(1)).min(1).max(500).describe('id элементов из studio_get_board'),
      }),
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    async (args) =>
      runTool(async () => {
        const outcome = await mutateState<BoardDoc, { removed: string[] }>('board', normalizeBoardDoc, (doc) => {
          const res = removeBoardItems(doc, args.ids)
          if (!res.removed.length) throw new Error('Объекты не найдены или закреплены на доске')
          return { data: res.doc, result: { removed: res.removed } }
        })
        recordMcpActivity({ message: `Доска: удалено элементов: ${outcome.result.removed.length}`, tab: 'board' })
        return jsonResult({ removed: outcome.result.removed, revision: outcome.revision })
      }),
  )

  server.registerTool(
    'studio_duplicate_board_items',
    {
      title: 'Дублировать элементы',
      description: 'Создать копии элементов по id со сдвигом dx/dy (по умолчанию 24/24). Копии выбираются на доске.',
      inputSchema: z.object({
        ids: z.array(z.string().min(1)).min(1).max(200).describe('id элементов из studio_get_board'),
        dx: z.number().optional().describe('Сдвиг копии по X'),
        dy: z.number().optional().describe('Сдвиг копии по Y'),
      }),
      annotations: WRITE_ANNOTATIONS,
    },
    async (args) =>
      runTool(async () => {
        const outcome = await mutateState<BoardDoc, { created: string[] }>('board', normalizeBoardDoc, (doc) => {
          const res = duplicateBoardItems(doc, args.ids, args.dx ?? 24, args.dy ?? 24)
          if (!res.created.length) throw new Error('Ни один из id не найден на доске')
          return { data: res.doc, result: { created: res.created } }
        })
        recordMcpActivity({ message: `Доска: продублировано элементов: ${outcome.result.created.length}`, tab: 'board' })
        return jsonResult({ created: outcome.result.created, revision: outcome.revision })
      }),
  )

  server.registerTool(
    'studio_move_board_items',
    {
      title: 'Сдвинуть элементы',
      description: 'Передать один или несколько элементов на dx/dy (world-px). Привязанные стрелки пересчитываются следом.',
      inputSchema: z.object({
        ids: z.array(z.string().min(1)).min(1).max(500).describe('id элементов из studio_get_board'),
        dx: z.number().describe('Сдвиг по X'),
        dy: z.number().describe('Сдвиг по Y'),
      }),
      annotations: WRITE_ANNOTATIONS,
    },
    async (args) =>
      runTool(async () => {
        const outcome = await mutateState<BoardDoc, {ids:string[];dx:number;dy:number}>('board', normalizeBoardDoc, (doc) => {
          const ids=[...moveSet(args.ids,doc.items)]
          if(!ids.length)throw new Error('Объекты не найдены или закреплены на доске')
          const next = moveBoardItems(doc, args.ids, args.dx, args.dy)
          return { data: next, result: { ids, dx: args.dx, dy: args.dy } }
        })
        recordMcpActivity({ message: `Доска: сдвинуто элементов: ${outcome.result.ids.length}`, tab: 'board' })
        return jsonResult({ ...outcome.result, revision: outcome.revision })
      }),
  )

  server.registerTool(
    'studio_order_board_items',
    {
      title: 'Порядок наложения',
      description: 'Поднять (raise) или опустить (lower) незакреплённые элементы, сохранив их взаимный порядок. Области остаются под карточками.',
      inputSchema: z.object({
        ids: z.array(z.string().min(1)).min(1).max(500).describe('id элементов из studio_get_board'),
        action: z.enum(['raise', 'lower']).describe('Наверх или вниз'),
      }),
      annotations: WRITE_ANNOTATIONS,
    },
    async (args) =>
      runTool(async () => {
        const outcome = await mutateState<BoardDoc, Payload>('board', normalizeBoardDoc, (doc) => {
          const ids=args.ids.filter(id=>doc.items[id] && !doc.items[id].area && !isLocked(doc.items[id],doc.items))
          if(!ids.length)throw new Error('Нет доступных для перестановки элементов')
          const next = orderBoardItems(doc, ids, args.action)
          return { data: next, result: { ids, action: args.action } }
        })
        recordMcpActivity({ message: `Доска: порядок элементов (${args.action})`, tab: 'board' })
        return jsonResult({ ...outcome.result, revision: outcome.revision })
      }),
  )

  server.registerTool(
    'studio_select_board_items',
    {
      title: 'Выделение на доске',
      description: 'Выделить элементы по id (остальные снимаются); all=true — выделить всё; пустой ids без all — снять выделение.',
      inputSchema: z.object({
        ids: z.array(z.string().min(1)).max(500).optional().describe('id элементов из studio_get_board'),
        all: z.boolean().optional().describe('Выделить всё содержимое доски'),
      }),
      annotations: WRITE_ANNOTATIONS,
    },
    async (args) =>
      runTool(async () => {
        const outcome = await mutateState<BoardDoc, Payload>('board', normalizeBoardDoc, (doc) => {
          const ids = args.all === true ? Object.keys(doc.items) : (args.ids ?? [])
          const next = selectBoardItems(doc, ids)
          return { data: next, result: { selected: next.selected } }
        })
        recordMcpActivity({
          message: args.all === true ? 'Доска: выделено всё' : `Доска: выделено элементов: ${outcome.data.selected.length}`,
          tab: 'board',
        })
        return jsonResult({ selected: outcome.result.selected, revision: outcome.revision })
      }),
  )

  server.registerTool(
    'studio_set_board_view',
    {
      title: 'Вид доски',
      description:
        'Двигать/зумировать холст: action fit (вписать всё), reset (100% в начало), zoom_in/zoom_out; либо точный zoom, панорама pan_x/pan_y и center_x/center_y (мировые координаты в центр экрана). Fit и зум к центру считаются от типичного окна 1440×900.',
      inputSchema: z.object({
        action: z.enum(['fit', 'reset', 'zoom_in', 'zoom_out']).optional().describe('Готовая операция вида'),
        zoom: z.number().min(0.1).max(4).optional().describe('Точный зум (к центру экрана)'),
        panX: z.number().optional().describe('Панорама по X, экран-px'),
        panY: z.number().optional().describe('Панорама по Y, экран-px'),
        centerX: z.number().optional().describe('Мировая точка в центр по X (вместе с centerY)'),
        centerY: z.number().optional().describe('Мировая точка в центр по Y (вместе с centerX)'),
      }),
      annotations: WRITE_ANNOTATIONS,
    },
    async (args) =>
      runTool(async () => {
        const outcome = await mutateState<BoardDoc, Payload>('board', normalizeBoardDoc, (doc) => {
          const next = setBoardView(doc, args, SERVER_VIEW)
          return { data: next, result: { viewport: next.viewport } }
        })
        recordMcpActivity({ message: 'Доска: вид изменён', tab: 'board' })
        return jsonResult({ viewport: outcome.result.viewport, revision: outcome.revision })
      }),
  )

  server.registerTool(
    'studio_set_board_settings',
    {
      title: 'Настройки доски',
      description:
        'Настройки холста и рейки «Источники»: сетка, тон фигур по умолчанию, толщина линий, вид рейки (открыта, ширина 292–584, сортировка folder/date, выбранная папка). Только переданные поля меняются.',
      inputSchema: z.object({
        showGrid: z.boolean().optional().describe('Сетка на холсте'),
        shapeTone: z.enum(TONE_VALUES).optional().describe('Тон фигур, нарисованных мышью'),
        lineWidth: z.number().min(1).max(12).optional().describe('Толщина линий по умолчанию'),
        railOpen: z.boolean().optional().describe('Рейка «Источники» открыта'),
        railWidth: z.number().min(292).max(584).optional().describe('Ширина рейки'),
        railSort: z.enum(['folder', 'date']).optional().describe('Порядок работ в рейке'),
        railFolder: z.string().max(300).optional().describe('Выбранная папка рейки; "" — корень'),
      }),
      annotations: WRITE_ANNOTATIONS,
    },
    async (args) =>
      runTool(async () => {
        const outcome = await mutateState<BoardDoc, Payload>('board', normalizeBoardDoc, (doc) => {
          const next: BoardDoc = { ...doc }
          if (args.showGrid !== undefined) next.showGrid = args.showGrid
          if (args.shapeTone !== undefined) next.shapeTone = args.shapeTone
          if (args.lineWidth !== undefined) next.lineWidth = args.lineWidth
          if (args.railOpen !== undefined) next.railOpen = args.railOpen
          if (args.railWidth !== undefined) next.railWidth = args.railWidth
          if (args.railSort !== undefined) next.railSort = args.railSort
          if (args.railFolder !== undefined) next.railFolder = args.railFolder
          return { data: next, result: { settings: boardSummary(next).settings } }
        })
        recordMcpActivity({ message: 'Доска: настройки изменены', tab: 'board' })
        return jsonResult({ settings: outcome.result.settings, revision: outcome.revision })
      }),
  )

  server.registerTool(
    'studio_clear_board',
    {
      title: 'Очистить доску',
      description: 'Убрать все элементы, сохранив вид и настройки. Выделение сбрасывается.',
      inputSchema: z.object({}),
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    async () =>
      runTool(async () => {
        const outcome = await mutateState<BoardDoc, Payload>('board', normalizeBoardDoc, (doc) => {
          const count = Object.keys(doc.items).length
          const next = clearBoardDoc(doc)
          return { data: next, result: { cleared: count } }
        })
        recordMcpActivity({ message: `Доска: очищена (${outcome.result.cleared} элементов)`, tab: 'board' })
        return jsonResult({ cleared: outcome.result.cleared, revision: outcome.revision })
      }),
  )
}
