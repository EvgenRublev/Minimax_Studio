'use client'

/**
 * (правка 1221) Тулбар «Доски».
 *
 * Плавающий поверх канваса по центру — как в демо, но одет в студийный слой:
 * `_tool`-кнопки берут подсветку из `--mode` (цвет вкладки), а не из своего
 * акцента, и никакой своей палитры у тулбара нет (правило правки 1197).
 *
 * Инструменты ОДНОРАЗОВЫЕ (правка 1223 — по просьбе пользователя): выбрали
 * «Прямоугольник», кликнули по холсту — фигура создана, и доска сразу
 * возвращается в режим выделения. Раньше инструмент оставался активным, и
 * следующий клик рисовал ещё одну фигуру там, где человек хотел просто
 * выделить карточку. Ручной режим выделения — первая кнопка тулбара
 * (курсор, клавиша V), она же активна по умолчанию.
 */
import { useTranslation } from 'react-i18next'
import {
  ArrowRightIcon,
  CircleIcon,
  Grid3X3Icon,
  ImagePlusIcon,
  MaximizeIcon,
  MousePointer2Icon,
  RotateCcwIcon,
  SquareIcon,
  SquareRoundCornerIcon,
  StickyNoteIcon,
  Trash2Icon,
  TypeIcon,
  VideoIcon,
  ZoomOutIcon,
  ZoomInIcon,
} from 'lucide-react'
import { clampZoom } from '@/lib/board-geometry'
import { useBoardStore, type BoardTool } from '@/lib/board-store'
import { cn } from '@/lib/utils'

const TOOLS: Array<{ tool: BoardTool; icon: typeof StickyNoteIcon; label: string; key: string }> = [
  { tool: 'note', icon: StickyNoteIcon, label: 'Заметка', key: 'N' },
  { tool: 'text', icon: TypeIcon, label: 'Текст', key: 'T' },
  { tool: 'rect', icon: SquareIcon, label: 'Прямоугольник', key: 'R' },
  { tool: 'rounded', icon: SquareRoundCornerIcon, label: 'Со скруглением', key: '' },
  { tool: 'ellipse', icon: CircleIcon, label: 'Эллипс', key: 'O' },
  { tool: 'arrow', icon: ArrowRightIcon, label: 'Стрелка', key: 'A' },
]

export function BoardToolbar({
  onPickFiles,
}: {
  onPickFiles: (kind: 'image' | 'video') => void
}) {
  const { t: tt } = useTranslation()
  const hasItems = useBoardStore((s) => {
    for (const id in s.items) if (Object.hasOwn(s.items, id)) return true
    return false
  })
  const drawTool = useBoardStore((s) => s.drawTool)
  const arrowFromId = useBoardStore((s) => s.arrowFromId)
  const zoom = useBoardStore((s) => s.targetViewport.zoom)
  const setDrawTool = useBoardStore((s) => s.setDrawTool)
  const zoomStep = useBoardStore((s) => s.zoomStep)
  const fitToContent = useBoardStore((s) => s.fitToContent)
  const resetView = useBoardStore((s) => s.resetView)
  // (правка 1229) точки фона — переключаются кнопкой (и клавишей G)
  const showGrid = useBoardStore((s) => s.showGrid)
  const toggleGrid = useBoardStore((s) => s.toggleGrid)
  const clearBoard = useBoardStore((s) => s.clearBoard)

  return (
    <><div className="board-toolbar" role="toolbar" aria-label={tt('Инструменты доски')}>
      {/* режим выделения: он же состояние по умолчанию. Без него человек не
          мог понять, как вернуться к курсору после инструмента (правка 1223) */}
      <button
        type="button"
        className="board-tool"
        aria-pressed={drawTool === null && !arrowFromId}
        title={`${tt('Выделение')} (V)`}
        onClick={() => {
          setDrawTool(null)
          if (arrowFromId) useBoardStore.getState().cancelArrow()
        }}
      >
        <MousePointer2Icon className="h-4 w-4" />
      </button>

      <span className="board-toolbar__sep" aria-hidden="true" />

      {TOOLS.map(({ tool, icon: Icon, label, key }) => (
        <button
          key={tool}
          type="button"
          className="board-tool"
          aria-pressed={drawTool === tool}
          title={`${tt(label)}${key ? ` (${key})` : ''}`}
          onClick={() => setDrawTool(drawTool === tool ? null : tool)}
        >
          <Icon className="h-4 w-4" />
        </button>
      ))}

      <span className="board-toolbar__sep" aria-hidden="true" />

      <button
        type="button"
        className="board-tool"
        title={tt('Добавить картинку с ПК')}
        onClick={() => onPickFiles('image')}
      >
        <ImagePlusIcon className="h-4 w-4" />
      </button>
      <button
        type="button"
        className="board-tool"
        title={tt('Добавить видео с ПК')}
        onClick={() => onPickFiles('video')}
      >
      <VideoIcon className="h-4 w-4" />
      </button>
      </div>
      <div className="bw-zoom">

      <button
        type="button"
        className="board-tool"
        title={tt('Отдалить') + ' (−)'}
        onClick={() => zoomStep(1 / 1.2)}
      >
        <ZoomOutIcon className="h-4 w-4" />
      </button>
      <span className="ui-num min-w-[42px] text-center text-xs text-muted-foreground">
        {Math.round(clampZoom(zoom) * 100)}%
      </span>
      <button type="button" className="board-tool" title={tt('Приблизить') + ' (+)'} onClick={() => zoomStep(1.2)}>
        <ZoomInIcon className="h-4 w-4" />
      </button>
      <button type="button" className="board-tool" title={tt('Вписать содержимое') + ' (F)'} onClick={() => fitToContent()}>
        <MaximizeIcon className="h-4 w-4" />
      </button>
      <button type="button" className="board-tool" title={tt('Сбросить вид') + ' (0)'} onClick={resetView}>
        <RotateCcwIcon className="h-4 w-4" />
      </button>
      {/* (правка 1229) точки фона по кнопке (клавиша G): на чужом кадре или
          скриншоте они мешаются, а раньше выключить их было нечем */}
      <button
        type="button"
        className="board-tool"
        aria-pressed={showGrid}
        title={`${tt('Точки фона')} (G)`}
        onClick={toggleGrid}
      >
        <Grid3X3Icon className="h-4 w-4" />
      </button>

      <span className="board-toolbar__sep" aria-hidden="true" />

      <button
        type="button"
        className={cn('board-tool board-tool--danger')}
        title={hasItems ? tt('Очистить доску') : tt('Доска уже пуста')}
        disabled={!hasItems}
        onClick={()=>{if(window.confirm(tt('Очистить доску')+'?'))clearBoard()}}
      >
        <Trash2Icon className="h-4 w-4" />
      </button>

      {(drawTool || arrowFromId) && (
        <span className="pl-1 text-xs text-muted-foreground">
          {arrowFromId ? tt('кликните по второму элементу') : drawTool==='arrow'?tt('Выберите первый объект'):drawTool==='note'||drawTool==='text'?tt('Нажмите на холст'):tt('протяните рамку')}
        </span>
      )}
    </div></>
  )
}
