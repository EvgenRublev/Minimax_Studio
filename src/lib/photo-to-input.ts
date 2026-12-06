/**
 * (правка 1214) Копия картинки из галереи программы (`output/photos/`) в
 * ComfyUI `input/`.
 *
 * Нужна потому, что и исходники ассета (RefMod), и его превью работают файлами
 * из `input/`: их берёт VAE-энкод и тот же резолвер `comfyInputUrl`. Без хелпера
 * каждая вкладка звала бы маршрут по-своему.
 *
 * Маршрут `/api/comfy/photo-to-ref` уже делает всю грязную работу: проверяет,
 * что путь не вылеза за `output/`, берёт только подпапку режима `photos`,
 * ретраит имя при коллизии и не переписывает файл, если копия совпадает по
 * размеру. Возвращает имя в `input/`.
 */
import { photoPath, type PhotoFile } from './photo-store'

export async function copyPhotoToInput(f: PhotoFile): Promise<string> {
  const res = await fetch('/api/comfy/photo-to-ref', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: photoPath(f) }),
  })
  const data = (await res.json().catch(() => null)) as { name?: string; error?: string } | null
  if (!res.ok || !data?.name) {
    throw new Error(data?.error || 'Не удалось скопировать картинку в input/')
  }
  return data.name
}
