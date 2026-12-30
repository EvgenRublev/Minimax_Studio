/** (правка 1459) Сетка раскадровки «Доски»: настройки и чистая раскладка. */
import path from 'node:path'

export function testBoardStory({ ROOT, loadTs, check }) {
  const story = loadTs(path.join(ROOT, 'src/lib/board-story.ts')).exports
  const doc = loadTs(path.join(ROOT, 'src/lib/board-doc.ts')).exports
  const frames = Array.from({ length: 5 }, (_, i) => ({
    id: `f${i}`,
    type: 'image',
    media: { filename: `${i}.png`, subfolder: '', source: 'output' },
    x: 100 + i * 7,
    y: 50 + i * 3,
    width: 640,
    height: 360,
    z: i + 1,
    createdAt: i + 1,
  }))

  const laid = story.layoutStoryboard(frames, {
    columns: 2,
    cardWidth: 200,
    cardHeight: 100,
    gapX: 10,
    gapY: 20,
    showCaptions: true,
    showNumbers: true,
  })
  check(laid.length === 5 && laid[0].x === 100 && laid[0].y === 50 && laid[1].x === 310 && laid[1].y === 50
    && laid[2].x === 100 && laid[2].y === 226 && laid[4].order === 5,
  'Раскадровка: два столбца, одинаковые кадры, подпись и нумерация по строкам')
  check(laid.every((frame) => frame.width === 200 && frame.height === 100 && frame.duration === 5)
    && frames[0].width === 640 && frames[0].order === undefined,
  'Раскадровка: исходные карточки не мутируются, duration по умолчанию')

  const compact = story.layoutStoryboard(frames.slice(0, 3), {
    columns: 3,
    cardWidth: 200,
    cardHeight: 100,
    gapX: 0,
    gapY: 0,
    showCaptions: false,
    showNumbers: false,
  })
  check(compact[2].y === 50 && compact[2].x === 500, 'Раскадровка: без подписей шаг ряда не добавляет место')

  const normalized = doc.normalizeBoardDoc({ storySettings: { columns: 99, cardWidth: -4, showCaptions: false } })
  check(normalized.storySettings.columns === 12 && normalized.storySettings.cardWidth === 120
    && normalized.storySettings.showCaptions === false && normalized.storySettings.showNumbers === true,
  'Раскадровка: настройки нормализуются и сохраняются в BoardDoc')
}
