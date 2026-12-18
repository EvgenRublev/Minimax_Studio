/**
 * Ссылки на исходники для MCP-инструментов (правка 1410).
 *
 * Агент передаёт либо item_id из studio_list_gallery (относительный путь
 * внутри output/), либо абсолютный путь к локальному файлу. И то и другое
 * проверяется до чтения; для галереи дополнительно запрещён выход за output/.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import { getAppConfig } from '../app-config'
import { uploadInputFile, type ComfyUploadResult } from './internal-api'

export type MediaKind = 'image' | 'video' | 'audio'

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif'])
const VIDEO_EXT = new Set([
  '.mp4', '.webm', '.mov', '.avi', '.mkv', '.m4v', '.m2ts', '.mts', '.mxf',
  '.vob', '.wmv', '.flv', '.mpg', '.mpeg', '.ogv',
])
const AUDIO_EXT = new Set(['.wav', '.mp3', '.flac', '.ogg', '.m4a', '.aac', '.opus'])

export function mediaKind(filename: string): MediaKind | null {
  const ext = path.extname(filename).toLowerCase()
  if (IMAGE_EXT.has(ext)) return 'image'
  if (VIDEO_EXT.has(ext)) return 'video'
  if (AUDIO_EXT.has(ext)) return 'audio'
  return null
}

/** item_id = относительный путь внутри output/ с прямыми слэшами. */
export function makeGalleryItemId(subfolder: string, filename: string): string {
  const folder = String(subfolder || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  return folder ? `${folder}/${filename}` : filename
}

export interface GalleryFileInfo {
  itemId: string
  filename: string
  subfolder: string
  absPath: string
  kind: MediaKind | null
  size: number
  mtimeMs: number
}

function invalidItemId(reason: string): Error {
  return new Error(`Некорректный item_id (${reason}). Возьмите item_id из studio_list_gallery.`)
}

/** Проверить item_id и вернуть абсолютный путь. Бросает понятную ошибку. */
export function resolveGalleryFile(itemId: string): GalleryFileInfo {
  const raw = String(itemId || '').trim().replace(/\\/g, '/')
  if (!raw) throw invalidItemId('пусто')
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) throw invalidItemId('путь должен быть относительным')
  const parts = raw.split('/')
  if (parts.some((p) => !p || p === '.' || p === '..')) throw invalidItemId('недопустимый сегмент пути')

  const root = path.resolve(getAppConfig().outputDir)
  const absPath = path.resolve(root, ...parts)
  if (!absPath.startsWith(root + path.sep)) throw invalidItemId('выход за пределы output')

  let stat: fs.Stats
  try {
    stat = fs.statSync(absPath)
  } catch {
    throw new Error(`Работа не найдена в галерее: ${parts.join('/')}`)
  }
  if (!stat.isFile()) throw new Error(`Работа не найдена в галерее: ${parts.join('/')}`)

  return {
    itemId: parts.join('/'),
    filename: parts[parts.length - 1],
    subfolder: parts.slice(0, -1).join('/'),
    absPath,
    kind: mediaKind(parts[parts.length - 1]),
    size: stat.size,
    mtimeMs: stat.mtimeMs,
  }
}

export interface ReferenceFile {
  absPath: string
  filename: string
  kind: MediaKind
  fromGallery: boolean
  itemId?: string
}

/**
 * Разбор строки references: item_id галереи, gallery:<item_id>, file:///… или
 * абсолютный путь. Относительные пути к произвольным файлам не принимаются:
 * их легко спутать с item_id галереи.
 */
export function resolveReference(ref: string): ReferenceFile {
  let value = String(ref || '').trim()
  if (!value) throw new Error('Пустая ссылка на референс')
  if (value.startsWith('gallery:')) value = value.slice('gallery:'.length).trim()

  let abs: string | null = null
  if (value.startsWith('file:')) {
    try {
      abs = fileURLToPath(value)
    } catch {
      throw new Error(`Некорректная file-ссылка: ${ref}`)
    }
  } else if (path.isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')) {
    abs = value
  }

  if (abs) {
    let stat: fs.Stats
    try {
      stat = fs.statSync(abs)
    } catch {
      throw new Error(`Файл не найден: ${value}`)
    }
    if (!stat.isFile()) throw new Error(`Это не файл: ${value}`)
    const filename = path.basename(abs)
    const kind = mediaKind(filename)
    if (!kind) {
      throw new Error(`Неподдерживаемый тип файла «${filename}». Нужна картинка, видео или аудио.`)
    }
    return { absPath: abs, filename, kind, fromGallery: false }
  }

  let info: GalleryFileInfo
  try {
    info = resolveGalleryFile(value)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    throw new Error(`${msg} Если это файл на диске, укажите абсолютный путь.`)
  }
  if (!info.kind) {
    throw new Error(`Файл «${info.filename}» не является картинкой, видео или аудио.`)
  }
  return { absPath: info.absPath, filename: info.filename, kind: info.kind, fromGallery: true, itemId: info.itemId }
}

export async function uploadReference(ref: ReferenceFile): Promise<ComfyUploadResult> {
  return uploadInputFile(ref.absPath, ref.filename)
}

export async function imageDimensions(filePath: string): Promise<{ width: number; height: number } | null> {
  try {
    const meta = await sharp(filePath).metadata()
    if (meta.width && meta.height) return { width: meta.width, height: meta.height }
    return null
  } catch {
    return null
  }
}
