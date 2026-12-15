/**
 * (правка 567) Типы preload-моста Electron (window.h3desktop из
 * electron/preload.js). В браузерном фолбэке моста нет — все поля optional.
 */
/** (правка 588) Операция консоли: 'a' — дописать текст, 'r' — записать text
 *  с начала последней строки (эмуляция \r: прогресс-бары ComfyUI/tqdm). */
export type ConsoleOp = ['a' | 'r', string]

export interface H3DesktopBridge {
  /** (правка 1003) Нативный масштаб всего интерфейса (Chromium webFrame). */
  setZoom?: (factor: number) => void
  minimize: () => void
  maximizeToggle: () => void
  close: () => void
  /** (правка 790) «Перезапустить и установить»: запуск apply_update.ps1 и выход. */
  applyUpdate?: () => Promise<{ ok: boolean; error?: string }>
  /** (правка 868) полноэкранный режим окна (просмотр «Монтажа», F). */
  fullscreen?: (on: boolean) => void
  /** (правка 868) подписка на смену фулскрина (внешний вход/выход); отписка в return. */
  onFullscreenChange?: (cb: (on: boolean) => void) => () => void
  /** (правка 950) «Перезапустить ComfyUI» из «Консоли» (только Electron). */
  comfy?: {
    restart: () => Promise<{ ok: boolean; error?: string }>
    /** (правка 1080) смена поколения ядра: 'rollback' (0.33.x) | 'current' (0.44+). */
    switchCore?: (to: 'rollback' | 'current') => Promise<{ ok: boolean; error?: string; version?: string }>
  }
  /** (правка 1178) «Сохранить стоп-кадр» из плеера: JPEG (data URL) → нативный
   *  диалог «Сохранить как», файл уходит туда, куда выбрал пользователь. */
  saveImage?: (payload: { dataUrl: string; name?: string }) =>
    Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }>
  /** (правка 1265) Ctrl+C в просмотрщике: PNG (data URL) → СИСТЕМНЫЙ буфер
   *  обмена (clipboard.writeImage). В браузерном фолбэке моста нет — там
   *  хелпер идёт через navigator.clipboard.write. */
  copyImage?: (payload: { dataUrl: string }) =>
    Promise<{ ok: boolean; width?: number; height?: number; error?: string; code?: string }>
  console: {
    /** Полный накопленный лог (кольцевой буфер ~2 МБ). */
    get: () => Promise<string>
    /** Подписка на батч операций; возвращает функцию отписки. */
    onAppend: (cb: (ops: ConsoleOp[]) => void) => () => void
    /** Нативный диалог «Сохранить как» → .txt. */
    save: (text: string) => Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }>
  }
}

declare global {
  interface Window {
    h3desktop?: H3DesktopBridge
  }
}
