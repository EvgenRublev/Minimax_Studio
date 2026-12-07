/**
 * (правка 722) Старт сервера.
 *
 * Переписываем ComfyUI/extra_model_paths.yaml до запуска бэкенда: в нём студия
 * регистрирует свою папку детекторов Face Refine (models/ultralytics → категория
 * `ultralytics`). ComfyUI читает файл при импорте, поэтому к моменту сборки
 * /object_info категория уже есть — и в комбо H3FaceTrackCrop появляется
 * модель человека для fallback_detector.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return
  try {
    const { syncExtraModelPathsYaml } = await import('./lib/extra-model-paths')
    syncExtraModelPathsYaml()
  } catch (e) {
    console.error('[startup] extra_model_paths.yaml:', e instanceof Error ? e.message : e)
  }
  // (правка 1230) Полный сброс не смог удалить RefMod-файлы, которые держал
  // загруженный ComfyUI. Сейчас ядро ещё не поднято — самое время дозачистить
  // очередь, иначе во вкладке «Ассеты» снова встанут пустые карточки.
  try {
    const { retryPendingRefModPurge } = await import('./lib/refmod-config')
    const r = retryPendingRefModPurge()
    if (r.deleted || r.left) {
      console.log(`[startup] refmods purge: удалено ${r.deleted}, занято ещё ${r.left}`)
    }
  } catch (e) {
    console.error('[startup] refmods purge:', e instanceof Error ? e.message : e)
  }
}
