// (правка 1414) Временные срезы H3 представляют 1, 4, 4, 4, 4, 1, 4 кадра.
export const PHOTO_LENGTHS = [1, 5, 9, 13, 17, 18, 22] as const
export const PHOTO_PRESETS = ['1-1', '5-5', '9-9', '22-9', '22-22'] as const
// (правка 1441) заводское «Качество изображений» — Максимальный (22→22).
// Отдельное качество Refine фото этим не меняется (ниже по-прежнему '1').
export const DEFAULT_PHOTO_QUALITY = '22-22'

// (правка 1417) У Refine один проход и свой выбор, независимо от генерации.
export const REFINE_PHOTO_PRESETS = ['1', '5', '9', '13', '22'] as const
export const DEFAULT_REFINE_PHOTO_QUALITY = '1'

export function isRefinePhotoQuality(value: unknown): value is string {
  return REFINE_PHOTO_PRESETS.some(p => p === value) || PHOTO_LENGTHS.some(n => `custom:${n}` === value)
}

export function refinePhotoFrames(value: unknown) {
  const quality = isRefinePhotoQuality(value) ? value : DEFAULT_REFINE_PHOTO_QUALITY
  return Number(quality.replace(/^custom:/, ''))
}

// Отдельная метка сохраняет ручной режим даже при совпадении с пресетом.
export function isPhotoQuality(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (PHOTO_PRESETS.some(preset => preset === value)) return true
  const match = /^custom:(\d{1,2})-(\d{1,2})$/.exec(value)
  return !!match && PHOTO_LENGTHS.some(n => String(n) === match[1])
    && PHOTO_LENGTHS.some(n => String(n) === match[2] && n <= Number(match[1]))
}

export function photoPasses(value: unknown) {
  const quality = isPhotoQuality(value) ? value : DEFAULT_PHOTO_QUALITY
  const [first, second] = quality.replace(/^custom:/, '').split('-').map(Number)
  return { first, second, custom: quality.startsWith('custom:') }
}

// (правка 1415) Refine фото режет пару AV-латентов H3; (правка 1433) в
// генерации фото аудио-поток уже пустой (MiniMaxH3DropAudio) — его не режем,
// оставляем исходную ссылку нулевой длины.
export function trimPhotoAV(
  nodes: Record<string, unknown>, id: string, frames: number,
  video: [string, number], audio: [string, number],
  audioIsEmpty = false,
) {
  const cut = (dim: 't' | 'x', samples: [string, number], amount: number) => {
    const key = `${id}_${dim}`
    nodes[key] = { class_type: 'LatentCut', inputs: { samples, dim, index: 0, amount } }
    return [key, 0]
  }
  return {
    video_latent: cut('t', video, PHOTO_LENGTHS.findIndex(n => n === frames) + 1),
    audio_latent: audioIsEmpty ? audio : cut('x', audio, Math.round(frames * 40 / 24)),
  }
}
