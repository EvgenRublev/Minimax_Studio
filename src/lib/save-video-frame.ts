/**
 * (правка 1178) Стоп-кадр из <video> — наружу, в файл на ПК пользователя.
 *
 * Сценарий: открыл ролик в плеере, поставил паузу на нужном кадре, нажал
 * «Сохранить стоп-кадр» → окно выбора места → JPEG на диске. Это именно кадр,
 * а не скачанный ролик: файл может быть недоступен (ролик ещё дописывается) или
 * нужный момент лежит внутри другого контейнера.
 *
 * Как снимается: кадр берём НЕ из экрана, а из самого декодера —
 * `drawImage(video)` в canvas размером `videoWidth × videoHeight`, то есть в
 * родном разрешении ролика (1920×1080 из окна 600 px шириной даст полноценный
 * FullHD jpg, а не мыло). `toDataURL('image/jpeg', .92)` — качество ближе к
 * максимальному, но без экзотических размеров.
 *
 * Куда пишем:
 *  • Electron — preload-мост `h3desktop.saveImage`: main-процесс показывает
 *    нативный «Сохранить как» (диалог, а не автоматическая папка загрузок).
 *  • Браузер — File System Access API (`showSaveFilePicker`), он тоже даёт
 *    системный диалог выбора места.
 *  • Если и его нет (Firefox/Safari) — обычная ссылка download: сохранение
 *    уйдёт в папку загрузок, выбора места не будет — об этом говорит тост.
 *
 * Про безопасность canvas: `drawImage` «отравит» canvas, если видео пришло с
 * другого origin без CORS. Все плееры студии берут ролик через
 * `/api/comfy/file?...` — тот же origin, поэтому `toDataURL` разрешён. Если
 * вдруг кадр окажется отравлен, браузер кинет SecurityError — его мы
 * превращаем в понятную ошибку, а не в тихую пустоту.
 */

export interface SaveFrameResult {
  ok: boolean
  /** Пользователь закрыл диалог — ошибка не нужна. */
  canceled?: boolean
  /** Куда лег файл (Electron/FS Access возвращают полный путь или имя). */
  path?: string
  error?: string
}

/** Имя файла из имени ролика + позиция кадра: `show_01_00-12.jpg`. */
export function frameFileName(video: HTMLVideoElement, sourceName: string): string {
  const base = String(sourceName || '')
    .replace(/\.[A-Za-z0-9]{1,5}$/, '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
    .trim()
    .slice(0, 80) || 'frame'
  const t = Math.max(0, Math.floor(video.currentTime || 0))
  const mm = String(Math.floor(t / 60)).padStart(2, '0')
  const ss = String(t % 60).padStart(2, '0')
  return `${base}_${mm}-${ss}.jpg`
}

/** data URL JPEG'а текущего кадра или ошибка (без IPC — только снимок). */
export function captureFrameJpeg(video: HTMLVideoElement, quality = 0.92): { dataUrl?: string; error?: string } {
  const w = video.videoWidth
  const h = video.videoHeight
  if (!w || !h) return { error: 'видео ещё не загрузилось' }
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (!ctx) return { error: 'canvas недоступен' }
  // JPEG не умеет прозрачность: без подложки нечётные/пустые области стали бы
  // зелёно-чёрными артефактами.
  ctx.fillStyle = '#000'
  ctx.fillRect(0, 0, w, h)
  try {
    ctx.drawImage(video, 0, 0, w, h)
    return { dataUrl: canvas.toDataURL('image/jpeg', quality) }
  } catch (e) {
    // SecurityError = «canvas отравлен» чужим origin. В студии такого быть не
    // должно (видо отдаём со своего /api/comfy/file), но сообщение делаем явным.
    const msg = e instanceof Error ? e.message : String(e)
    return { error: /security/i.test(msg) ? 'кадр защищён политикой источника' : msg }
  }
}

/** Браузерный фолбэк: File System Access API (диалог выбора) → иначе download. */
async function saveInBrowser(dataUrl: string, name: string): Promise<SaveFrameResult> {
  const blob = await (await fetch(dataUrl)).blob()
  const w = window as unknown as {
    showSaveFilePicker?: (opts: unknown) => Promise<{
      createWritable: () => Promise<{ write: (b: Blob) => Promise<void>; close: () => Promise<void> }>
    }>
  }
  if (typeof w.showSaveFilePicker === 'function') {
    try {
      const handle = await w.showSaveFilePicker({
        suggestedName: name,
        types: [{ description: 'JPEG', accept: { 'image/jpeg': ['.jpg'] } }],
      })
      const writable = await handle.createWritable()
      await writable.write(blob)
      await writable.close()
      return { ok: true, path: name }
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') return { ok: false, canceled: true }
      // Пользователь мог выбрать «Отмена» в нативном диалоге или закрыть окно —
      // в остальных случаях пробуем обычный download.
      const msg = e instanceof Error ? e.message : String(e)
      if (!/abort/i.test(msg)) return { ok: false, error: msg }
      return { ok: false, canceled: true }
    }
  }
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  // Разговор о «папке загрузок» — в вызывающем коде (там перевод и тост).
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
  return { ok: true, path: '' }
}

/** Полный путь: снимок кадра + сохранение туда, куда выберет пользователь. */
export async function saveVideoFrame(video: HTMLVideoElement, sourceName: string): Promise<SaveFrameResult> {
  const shot = captureFrameJpeg(video)
  if (!shot.dataUrl) return { ok: false, error: shot.error || 'не удалось снять кадр' }
  const name = frameFileName(video, sourceName)
  const bridge = typeof window !== 'undefined' ? window.h3desktop : undefined
  if (bridge?.saveImage) {
    try {
      return await bridge.saveImage({ dataUrl: shot.dataUrl, name })
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  }
  return saveInBrowser(shot.dataUrl, name)
}

/* ─────────────── (правка 1265) копия в буфер обмена (Ctrl+C в просмотрщике)
 *
 * Снимок берётся из декодера/источника, а НЕ с экрана: ролик, открытый в окне
 * 600 px шириной, копируется полноразмерным 1080p, картинка — своими пикселями.
 * PNG, а не JPEG: его принимают потребители буфера на Windows, и он без потерь.
 *
 * Два пути:
 *  • Electron — мост `h3desktop.copyImage`: main-процесс кладёт образ в
 *    СИСТЕМНЫЙ буфер через `clipboard.writeImage`. Это главный путь, и он не
 *    касается разрешений браузера на запись в буфер.
 *  • Браузер — `navigator.clipboard.write([new ClipboardItem(...)])`. ClipboardItem
 *    строится ПРОМИСОМ блоба: между нажатием клавиши и записью успевает
 *    пройти декодирование data URL, а с готовым блобом активация жеста к этому
 *    моменту уже протухла бы и Chromium отказал бы в записи.
 */

export interface CopyFrameResult {
  ok: boolean
  /** Что легло в буфер — для тоста («1920×1080»). */
  width?: number
  height?: number
  error?: string
  /** Машинный код отказа (правка 1353) — для текста тоста и консоли. */
  code?: string
}

/** Родной размер содержимого: у видео — кадр декодера, у картинки — её пиксели,
 *  а НЕ размер окна. 0 = элемент ещё не готов. */
export function mediaNaturalSize(el: HTMLVideoElement | HTMLImageElement): { w: number; h: number } {
  const w = (el as HTMLVideoElement).videoWidth || (el as HTMLImageElement).naturalWidth || 0
  const h = (el as HTMLVideoElement).videoHeight || (el as HTMLImageElement).naturalHeight || 0
  return { w, h }
}

/** PNG текущего кадра/картинки в родном разрешении (или код ошибки). */
export function captureFramePng(
  el: HTMLVideoElement | HTMLImageElement,
): { dataUrl?: string; w?: number; h?: number; error?: string } {
  const { w, h } = mediaNaturalSize(el)
  if (!w || !h) return { error: 'media-not-ready' }
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (!ctx) return { error: 'canvas-unavailable' }
  try {
    ctx.drawImage(el, 0, 0, w, h)
    return { dataUrl: canvas.toDataURL('image/png'), w, h }
  } catch (e) {
    // SecurityError = «canvas отравлен» чужим origin. Вся медиа студии идёт
    // через /api/comfy/file своего origin, поэтому это сигнал о поломке пути.
    const msg = e instanceof Error ? e.message : String(e)
    return { error: /security/i.test(msg) ? 'tainted' : msg }
  }
}

/** Запись PNG data URL в буфер РЕНДЕРЕРА (navigator.clipboard). false — если
 *  буфера на запись вообще нет (старые браузеры). В Electron он живой: main
 *  выдаёт сессии permission 'clipboard-write', поэтому путь живой и фолбэком,
 *  когда системный мост отказал (правка 1353: writeImage в main могла кинуть —
 *  и Ctrl+C оставался с голым «не удалось скопировать кадр»). */
async function writeImageToClipboard(dataUrl: string): Promise<boolean> {
  const clip = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
  const CI = (globalThis as unknown as { ClipboardItem?: typeof ClipboardItem }).ClipboardItem
  if (!clip?.write || typeof CI !== 'function') return false
  await clip.write([new CI({ 'image/png': fetch(dataUrl).then((r) => r.blob()) })])
  return true
}

/** Копирование текущего кадра видео или картинки в буфер обмена. */
export async function copyFrameToClipboard(
  el: HTMLVideoElement | HTMLImageElement,
): Promise<CopyFrameResult> {
  const shot = captureFramePng(el)
  if (!shot.dataUrl) return { ok: false, error: shot.error || 'copy-failed' }
  const width = shot.w
  const height = shot.h
  const bridge = typeof window !== 'undefined' ? window.h3desktop : undefined
  if (bridge?.copyImage) {
    try {
      const r = await bridge.copyImage({ dataUrl: shot.dataUrl })
      if (r.ok) return { ok: true, width, height }
      // (правка 1353) Системный буфер отказал — пробуем буфер рендерера; если
      // и он отбил, докладываем ошибку моста с её кодом.
      const done = await writeImageToClipboard(shot.dataUrl).catch(() => false)
      if (done) return { ok: true, width, height }
      return { ok: false, error: r.error || 'copy-failed', code: r.code }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      const done = await writeImageToClipboard(shot.dataUrl).catch(() => false)
      if (done) return { ok: true, width, height }
      return { ok: false, error: msg, code: 'bridge-crashed' }
    }
  }
  try {
    const done = await writeImageToClipboard(shot.dataUrl)
    if (done) return { ok: true, width, height }
    return { ok: false, error: 'clipboard-unavailable' }
  } catch (e) {
    const name = e instanceof Error ? (e.name || e.message) : String(e)
    return { ok: false, error: /NotAllowed|Permission/i.test(name) ? 'clipboard-denied' : name }
  }
}
