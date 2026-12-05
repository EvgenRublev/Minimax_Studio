/**
 * (правка 1191) «Пиксел в пиксел» для просмотрщиков студии.
 *
 * Жалоба та же, что была у видеоплеера (правка 702): «1080p в просмотрщике
 * меньше, чем тот же файл в плеере Windows». Причина — масштаб UI (по
 * умолчанию 80%, правка 579) применяется нативным зумом Chromium и делит ВСЁ:
 * картинка в 1920 CSS px при 0.8 даёт 1536 физических пикселей вместо 1920, а
 * `max-w-full` ещё и вписывает большое изображение в окно.
 *
 * Правильный размер считаем от ФИЗИЧЕСКИХ пикселей экрана: 1 пиксел медиа = 1
 * пиксел экрана, ужимаем только когда медиа не влезает в область. Chromium
 * включает зум страницы в `window.devicePixelRatio`, т.е. 1 CSS px =
 * devicePixelRatio физических px, поэтому «пиксел в пиксел» — это `1 / dpr` в
 * CSS-единицах.
 *
 * Возвращает размеры в CSS-пикселях (их можно ставить в style). Нули — если
 * размеры медиа или области ещё неизвестны: вызывающий код в этом случае
 * оставляет прежнее вписывание, чтобы картинка не прыгала до загрузки.
 */
export function pixelFitSize(
  mediaW: number,
  mediaH: number,
  areaW: number,
  areaH: number,
  dpr: number = (typeof window !== 'undefined' && window.devicePixelRatio) || 1,
): { w: number; h: number; scale: number } {
  if (!mediaW || !mediaH || !areaW || !areaH) return { w: 0, h: 0, scale: 0 }
  const ratio = dpr > 0 ? dpr : 1
  const s = Math.min(1 / ratio, areaW / mediaW, areaH / mediaH)
  return {
    w: Math.max(1, Math.round(mediaW * s)),
    h: Math.max(1, Math.round(mediaH * s)),
    scale: s,
  }
}
