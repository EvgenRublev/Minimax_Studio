/**
 * (правка 1459) Сетка раскадровки «Доски».
 *
 * Раскадровка — это порядок media-карточек, а не отдельный документ. Здесь
 * живут настройки сетки и чистая функция раскладки: без React,zustand и DOM,
 * поэтому её можно проверять отдельным тестом и использовать и в UI.
 */
import type { BoardMediaItem } from './board-store'

export interface BoardStorySettings {
  columns: number
  cardWidth: number
  cardHeight: number
  gapX: number
  gapY: number
  showCaptions: boolean
  showNumbers: boolean
}

export const DEFAULT_STORY_SETTINGS: BoardStorySettings = {
  columns: 3,
  cardWidth: 320,
  cardHeight: 180,
  gapX: 24,
  gapY: 24,
  showCaptions: true,
  showNumbers: true,
}

/** Место под подпись под кадром в world-px; в раскладке учитывается в шаге ряда. */
export const STORY_CAPTION_SPACE = 56

const num = (value: unknown, fallback: number, lo: number, hi: number, integer = false): number => {
  const n = value == null ? fallback : typeof value === 'number' || typeof value === 'string' ? Number(value) : fallback
  if (!Number.isFinite(n)) return fallback
  const clamped = Math.max(lo, Math.min(hi, n))
  return integer ? Math.round(clamped) : clamped
}

export function normalizeStorySettings(raw: unknown): BoardStorySettings {
  const s = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
  return {
    columns: num(s.columns, DEFAULT_STORY_SETTINGS.columns, 1, 12, true),
    cardWidth: num(s.cardWidth, DEFAULT_STORY_SETTINGS.cardWidth, 120, 1000, true),
    cardHeight: num(s.cardHeight, DEFAULT_STORY_SETTINGS.cardHeight, 80, 800, true),
    gapX: num(s.gapX, DEFAULT_STORY_SETTINGS.gapX, 0, 200, true),
    gapY: num(s.gapY, DEFAULT_STORY_SETTINGS.gapY, 0, 200, true),
    showCaptions: s.showCaptions !== false,
    showNumbers: s.showNumbers !== false,
  }
}

/**
 * Строит равномерную сетку кадров. Кадры получают одинаковые габариты; изображение
 * внутри карточки остаётся object-fit: contain, поэтому пропорция файла не искажается.
 * Подпись рисуется под карточкой и занимает STORY_CAPTION_SPACE в шаге ряда.
 */
export function layoutStoryboard(frames: BoardMediaItem[], rawSettings: unknown): BoardMediaItem[] {
  if (!frames.length) return []
  const settings = normalizeStorySettings(rawSettings)
  const originX = Math.min(...frames.map((frame) => frame.x))
  const originY = Math.min(...frames.map((frame) => frame.y))
  const captionSpace = settings.showCaptions || settings.showNumbers ? STORY_CAPTION_SPACE : 0
  const rowStep = settings.cardHeight + captionSpace + settings.gapY

  return frames.map((frame, index) => ({
    ...frame,
    x: originX + (index % settings.columns) * (settings.cardWidth + settings.gapX),
    y: originY + Math.floor(index / settings.columns) * rowStep,
    width: settings.cardWidth,
    height: settings.cardHeight,
    order: index + 1,
    duration: frame.duration || 5,
  }))
}
