/**
 * Upload a reference file via /api/comfy/upload.
 * Returns the server-side filename. When ComfyUI is unreachable the file
 * is staged locally and `staged: true` is returned — it will be
 * transferred to ComfyUI automatically at generation time.
 */

/** (правка 1337) Копия картинки, влезющая в потолок загрузки: JPEG-лестница
 *  по качеству и уменьшением длинной стороны. Старые ядра ComfyUI жёстко
 *  режут тело на 10 МиБ — фото на 20-40 МБ без такой копии не проходят. */
async function compressImageFile(file: File, maxBytes: number): Promise<File | null> {
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(file)
  } catch {
    return null
  }
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    bitmap.close()
    return null
  }
  let best: Blob | null = null
  for (let scale = 1; scale >= 0.25 && !best; scale *= 0.75) {
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    for (const q of [0.9, 0.7, 0.5]) {
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', q))
      if (blob && blob.size <= maxBytes) {
        best = blob
        break
      }
    }
  }
  bitmap.close()
  if (!best) return null
  return new File([best], `${file.name.replace(/\.[^.]+$/, '')}.jpg`, { type: 'image/jpeg' })
}

async function postUpload(file: File): Promise<Response> {
  const form = new FormData()
  form.append('image', file)
  return fetch('/api/comfy/upload', { method: 'POST', body: form })
}

/** Текст ошибки роута: { error: … } разбираем — сырой JSON в тост не leakage. */
async function uploadError(res: Response): Promise<Error> {
  const text = await res.text().catch(() => '')
  let detail = text
  try {
    const parsed = JSON.parse(text) as { error?: string }
    if (typeof parsed.error === 'string' && parsed.error) detail = parsed.error
  } catch { /* открытый текст — как есть */ }
  return new Error(`Upload failed (${res.status}): ${detail.slice(0, 200)}`)
}

export async function uploadInputFile(
  file: File,
): Promise<{ path: string; staged?: boolean; durationSec?: number; hasAudio?: boolean; compressed?: boolean }> {
  let res = await postUpload(file)
  // (правка 1337) 413 = ядро на месте, но файл выше его потолка загрузки.
  // Картинку жмём и пробуем ещё раз: референс проходит сам, без действий
  // юзера (на ядрах 0.33+ потолок теперь 1 ГиБ — ветка почти не живая).
  let compressed = false
  if (res.status === 413 && file.type.startsWith('image/')) {
    const small = await compressImageFile(file, 9 * 1024 * 1024)
    if (small) {
      res = await postUpload(small)
      compressed = res.ok
    }
  }
  if (!res.ok) throw await uploadError(res)
  const data = await res.json()
  // Server returns { name: "filename", staged?: boolean, durationSec?: number,
  // hasAudio?: boolean } (правка 783 — hasAudio для видео-референсов)
  return {
    path: data.name as string,
    staged: data.staged === true,
    ...(typeof data.durationSec === 'number' ? { durationSec: data.durationSec } : {}),
    ...(typeof data.hasAudio === 'boolean' ? { hasAudio: data.hasAudio } : {}),
    ...(compressed ? { compressed: true } : {}),
  }
}

/**
 * (правка 108) Загрузка вложения чата ассистента в ИЗОЛИРОВАННОЕ хранилище
 * (data/chat-attachments/), а НЕ в ComfyUI/input/.
 * Файл существует только в чате и используется только для LLM-анализа —
 * в референсы генерации/галерею/upscale он не попадает.
 */
export async function uploadChatAttachment(file: File): Promise<{ path: string }> {
  const form = new FormData()
  form.append('file', file)
  const res = await fetch('/api/assistant/attachment', { method: 'POST', body: form })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`Загрузка вложения не удалась (${res.status}): ${text.slice(0, 200)}`)
  }
  const data = await res.json()
  return { path: data.name as string }
}
