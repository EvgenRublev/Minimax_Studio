import { createHash } from 'node:crypto'
import { createReadStream, promises as fs, type Stats } from 'fs'

/** (правка 1443) Читаем все байты, в том числе между прежними пробами.
 * Остановка чата прерывает чтение большого видео. */
export async function contentTag(filePath: string, size: number, signal?: AbortSignal): Promise<string> {
  const h = createHash('sha256')
  h.update(`size:${size}\0`)
  let bytes = 0
  for await (const chunk of createReadStream(filePath, { highWaterMark: 512 * 1024, signal })) {
    h.update(chunk)
    bytes += chunk.length
  }
  if (bytes !== size) throw new Error('reference changed while reading')
  return h.digest('hex')
}

export async function unchanged(filePath: string, before: Stats): Promise<boolean> {
  const now = await fs.stat(filePath).catch(() => null)
  return !!now && now.dev === before.dev && now.ino === before.ino && now.size === before.size &&
    now.ctimeMs === before.ctimeMs && now.mtimeMs === before.mtimeMs
}

/** Если содержимое подтвердить не удалось, совпадение имени ничего не доказывает. */
export async function referenceContentTag(filePath: string, signal?: AbortSignal): Promise<string | null> {
  try {
    const before = await fs.stat(filePath)
    if (!before.isFile()) return null
    const tag = await contentTag(filePath, before.size, signal)
    return await unchanged(filePath, before) ? tag : null
  } catch {
    return null
  }
}
