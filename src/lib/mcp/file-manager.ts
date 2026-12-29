/** (правка 1452) Операции с проектами. Путь всегда относительно одного из
 * разрешённых каталогов. Никакой подстановки basename или обрезки пути. */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { getAppConfig } from '../app-config'
import { sanitizeFolderPath } from '../gallery-folders'
import { normalizeFolderPath, readAssetIndexStrict, refmodsDir, sanitizeAssetName,
  saveAssetIndexStrict, type IndexEntry } from '../refmod-config'
import { buildingAlive } from '../refmod-purge'
import { deleteThumbsFor } from '../thumb'
import { checkedExternalFolder, readMcpSettings } from './config'
import { updateGalleryLinks } from './file-links'
import type { McpFileChanges } from './jobs'

const TRASH = '.h3-mcp-trash'
const SIDE = '.meta.json'
const ASSET = '.safetensors'
const GALLERY_FILE = /\.(mp4|webm|mov|avi|mkv|m4v|png|jpe?g|webp|bmp|gif)$/i
const invalid = /[\x00-\x1f<>:"|?*\\/]|[. ]$|^\.|^ |^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i
const lower = (s: string) => s.toLowerCase()
const join = (folder: string, name: string) => folder ? `${folder}/${name}` : name
const parent = (p: string) => p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : ''
const leaf = (p: string) => p.slice(p.lastIndexOf('/') + 1)

export function fileRoots() {
  return [
    { id: 'gallery', path: getAppConfig().outputDir },
    { id: 'assets', path: refmodsDir() },
    ...(readMcpSettings().folders ?? []),
  ]
}

function rootPath(id: string) {
  const root = fileRoots().find((r) => r.id === id)?.path
  if (!root || !path.isAbsolute(root)) throw new Error('Папка недоступна. Проверьте studio_list_file_roots.')
  if ((id === 'assets' || id === 'gallery') && !fs.existsSync(root)) return root
  if (id !== 'gallery' && id !== 'assets' && checkedExternalFolder(root) !== root) {
    throw new Error('Папка изменилась. Нужен повторный выбор в настройках MCP.')
  }
  return fs.realpathSync.native(root)
}

function stat(file: string) {
  const s = fs.lstatSync(file, { throwIfNoEntry: false })
  if (s?.isSymbolicLink() || (s && !s.isDirectory() && !s.isFile())) throw new Error('Ссылки и специальные файлы не поддерживаются')
  return s
}

function validate(root: string, rel: string, folder: boolean) {
  if (!rel && folder) return
  const parts = rel.split('/')
  if (parts.some((s) => !s || invalid.test(s) || s.length > 255)) throw new Error('Нужен относительный путь через / без точек, служебных имён и пустых сегментов')
  const dir = folder ? rel : parent(rel)
  if (root === 'gallery') {
    if (sanitizeFolderPath(dir) !== dir || dir.split('/').some((s) => lower(s) === 'latents')) throw new Error('Некорректный путь галереи (до 5 уровней)')
    if (!folder && !GALLERY_FILE.test(rel)) throw new Error('В галерее доступны изображения и видео')
  }
  if (root === 'assets') {
    if (normalizeFolderPath(dir) !== dir || dir.split('/').some((s) => ['graph_presets', '__pycache__'].includes(lower(s))) || rel.includes('..')) {
      throw new Error('Некорректный путь ассетов (до 4 уровней)')
    }
    if (!folder && (sanitizeAssetName(leaf(rel)) !== leaf(rel) || lower(rel).endsWith(ASSET))) throw new Error('Укажите id ассета без .safetensors')
  }
}

// Проверяем каждый существующий компонент, включая junction в Windows.
function locate(root: string, rel: string, folder: boolean) {
  validate(root, rel, folder)
  let file = rootPath(root)
  if (rel) {
    const disk = root === 'assets' && !folder ? rel + ASSET : rel
    for (const part of disk.split('/')) {
      file = path.join(file, part)
      if (stat(file) && fs.realpathSync.native(file) !== file) throw new Error('Используйте точное имя и регистр из списка файлов')
    }
  }
  return file
}

function checkSource(file: string, folder: boolean) {
  const s = stat(file)
  if (!s || s.isDirectory() !== folder) throw new Error(folder ? 'Папка не найдена' : 'Файл не найден')
  return s
}

function vacant(file: string) {
  if (stat(file)) throw new Error(`Уже существует: ${path.basename(file)}. Выберите другое имя.`)
}

export async function listFiles(root: string, folder: string, query: string, offset: number, limit: number) {
  const dir = locate(root, folder, true)
  const items: Array<{ path: string; kind: string; name: string; filename: string }> = []
  if (!folder && !stat(dir)) return { root, folder, items: [], total: 0, next_offset: null }
  for (const e of await fs.promises.readdir(dir, { withFileTypes: true })) {
    if (e.isSymbolicLink() || (!e.isFile() && !e.isDirectory()) || !lower(e.name).includes(lower(query))) continue
    const isDir = e.isDirectory()
    if (root === 'assets' && !isDir && !lower(e.name).endsWith(ASSET)) continue
    const name = root === 'assets' && !isDir ? e.name.slice(0, -ASSET.length) : e.name
    const rel = join(folder, name)
    try { validate(root, rel, isDir) } catch { continue }
    items.push({ path: rel, kind: isDir ? 'folder' : 'file', name, filename: e.name })
  }
  items.sort((a, b) => b.kind.localeCompare(a.kind) || a.name.localeCompare(b.name, 'ru', { numeric: true }))
  const page = items.slice(offset, offset + limit).map((entry) => {
    const info = stat(path.join(dir, entry.filename))
    return { ...entry, size_bytes: info?.isFile() ? info.size : null, modified_at: info?.mtime.toISOString() }
  })
  return { root, folder, items: page, total: items.length, next_offset: offset + limit < items.length ? offset + limit : null }
}

export type FileAction = 'create_folder' | 'move' | 'rename' | 'copy' | 'favorite' | 'trash' | 'restore' | 'purge'
export interface FileOp {
  action: FileAction
  root: string
  path: string
  kind: 'file' | 'folder'
  to?: string
  to_root?: string
  favorite?: boolean
  recursive?: boolean
}

interface TrashRecord {
  id: string
  path: string
  folder: boolean
  deleted_at: string
  entries?: IndexEntry[]
}

function trashDir(root: string, id: string) {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('Укажите идентификатор из studio_list_trash')
  const base = path.join(rootPath(root), TRASH)
  const dir = path.join(base, id)
  stat(base)
  stat(dir)
  return dir
}

function trashRecord(root: string, id: string): TrashRecord {
  const dir = trashDir(root, id)
  const manifest = path.join(dir, 'record.json')
  checkSource(manifest, false)
  const r = JSON.parse(fs.readFileSync(manifest, 'utf8')) as TrashRecord
  if (r.id !== id || typeof r.path !== 'string' || !r.path || typeof r.folder !== 'boolean' || typeof r.deleted_at !== 'string') throw new Error('Повреждена запись корзины')
  validate(root, r.path, r.folder)
  checkSource(path.join(dir, 'item'), r.folder)
  return r
}

export function listTrash(root: string) {
  const dir = path.join(rootPath(root), TRASH)
  const items: Array<{ trash_id: string; path: string; kind: string; deleted_at: string }> = []
  if (stat(dir)) for (const id of fs.readdirSync(dir)) {
    try {
      const r = trashRecord(root, id)
      items.push({ trash_id: id, path: r.path, kind: r.folder ? 'folder' : 'file', deleted_at: r.deleted_at })
    } catch { /* незавершённая запись или посторонний файл */ }
  }
  return { root, items: items.sort((a, b) => b.deleted_at.localeCompare(a.deleted_at)) }
}

// При переносе между корнями сравниваем каждый объект при двух штатных
// обходах: до копирования и перед отправкой оригинала в корзину. У папки
// mtime не отражает изменения файлов внутри неё.
type Inspect = (file: string, info: fs.Stats) => void
function moveGuard() {
  const stamps = new Map<string, string>()
  const stamp = (s: fs.Stats) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`
  const changed = () => { throw new Error('Исходник изменился во время копирования') }
  const remember: Inspect = (file, info) => { stamps.set(file, stamp(info)) }
  const verify: Inspect = (file, info) => {
    if (stamps.get(file) !== stamp(info)) changed()
    stamps.delete(file)
  }
  return { remember, verify, finish: () => { if (stamps.size) changed() } }
}

// Проверяем вложенность назначения и ссылки также в поддереве. Скрытые
// служебные папки нельзя переносить вместе с родителем.
async function checkTree(dir: string, root: string, destination: string, inspect?: Inspect) {
  for (const e of await fs.promises.readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, e.name)
    if (e.isSymbolicLink() || invalid.test(e.name) || (!e.isFile() && !e.isDirectory())) throw new Error(`В папке есть служебный объект: ${e.name}`)
    inspect?.(file, checkSource(file, e.isDirectory()))
    const rel = join(destination, e.name)
    if (e.isDirectory()) {
      validate(root, rel, true)
      await checkTree(file, root, rel, inspect)
    } else if (root === 'assets') {
      if (!lower(rel).endsWith(ASSET)) throw new Error(`Посторонний файл в папке ассетов: ${e.name}`)
      validate(root, rel.slice(0, -ASSET.length), false)
    } else if (root === 'gallery') {
      validate(root, rel.endsWith(SIDE) ? rel.slice(0, -SIDE.length) : rel, false)
    }
  }
}

function setFavorite(file: string, liked: boolean, dryRun: boolean) {
  const meta = file + SIDE
  const info = stat(meta)
  if (!info && !liked) return
  const data = info ? JSON.parse(fs.readFileSync(meta, 'utf8')) : {}
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Не удалось прочитать метаданные')
  if (dryRun) return
  if (liked) data.liked = true
  else delete data.liked
  const tmp = `${meta}.${randomUUID()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { flag: 'wx' })
  try { fs.renameSync(tmp, meta) } finally { fs.rmSync(tmp, { force: true }) }
}

function indexChange(from: string, to: string, folder: boolean, action: FileAction, record?: TrashRecord) {
  const index = readAssetIndexStrict()
  const matches = (id: string, prefix: string) => folder ? id.startsWith(prefix + '/') : id === prefix
  const affected = record ? record.entries ?? [] : index.filter((e) => matches(e.id, from))
  for (const entry of affected) {
    if (!matches(entry.id, from)) throw new Error('Некорректная запись корзины ассетов')
    validate('assets', entry.id, false)
    if (!record && entry.building && buildingAlive(entry.buildingAt ?? entry.createdAt)
      && !stat(path.join(refmodsDir(), entry.id + ASSET))) throw new Error(`Ассет «${entry.id}» ещё создаётся`)
  }
  if (action !== 'trash' && index.some((e) => matches(lower(e.id), lower(to)))) throw new Error('Это имя уже занято в индексе ассетов')
  const next = action === 'copy' || record ? [...index] : index.filter((e) => !matches(e.id, from))
  if (action !== 'trash') {
    for (const entry of affected) {
      next.push({ ...entry, id: to + entry.id.slice(from.length), building: false,
        ...(!folder && leaf(to) !== leaf(from) ? { title: leaf(to) } : {}) })
    }
    if (!folder && !affected.length && leaf(to) !== leaf(from)) next.push({ id: to, title: leaf(to) })
  }
  return { affected, next }
}

function invalidate(rel: string) {
  return deleteThumbsFor(`output_${parent(rel) ? parent(rel) + '_' : ''}${leaf(rel)}`).catch(() => {})
}

/** Все изменения в одном процессе сериализуются, в том числе разные MCP-клиенты. */
let tail = Promise.resolve()
export function serializeFiles<T>(fn: () => Promise<T>) {
  const result = tail.then(fn)
  tail = result.then(() => {}, () => {})
  return result
}

export async function manageFile(op: FileOp, dryRun: boolean, changes: McpFileChanges,
  guard?: ReturnType<typeof moveGuard>): Promise<Record<string, unknown> & { path: string }> {
  const { action, root } = op
  const restore = action === 'restore'
  const trash = action === 'trash'
  const copy = action === 'copy'
  const record = restore || action === 'purge' ? trashRecord(root, op.path) : undefined
  const from = record?.path ?? op.path
  const folder = record?.folder ?? (action === 'create_folder' || op.kind === 'folder')
  const targetRoot = op.to_root ?? root
  if (targetRoot !== root && (root === 'assets' || targetRoot === 'assets')) {
    throw new Error('Работайте с ассетами внутри библиотеки assets, чтобы сохранить индекс')
  }
  if (targetRoot !== root && action === 'move') {
    const remove: FileOp = { root, path: from, action: 'trash', kind: op.kind, recursive: true }
    const source = dryRun ? undefined : moveGuard()
    await manageFile(remove, true, changes, source)
    const copied = await manageFile({ ...op, action: 'copy' }, dryRun, changes)
    if (dryRun) return copied
    try {
      const original = await manageFile(remove, false, changes, source)
      return { ...copied, source_trash_id: original.trash_id }
    } catch (err) {
      return { ...copied, source_retained: true, warning: `Копия создана, исходник остался на месте: ${err instanceof Error ? err.message : String(err)}` }
    }
  }
  if (action === 'purge') {
    if (!dryRun) await fs.promises.rm(trashDir(root, op.path), { recursive: true })
    return { path: from, purged: op.path }
  }
  const src = record ? path.join(trashDir(root, op.path), 'item') : locate(root, from, folder)
  if (action === 'create_folder') {
    vacant(src)
    if (!dryRun) fs.mkdirSync(src, { recursive: true })
    return { path: from }
  }
  const inspect = dryRun ? guard?.remember : guard?.verify
  const sourceInfo = checkSource(src, folder)
  inspect?.(src, sourceInfo)
  if (action === 'favorite') {
    if (root !== 'gallery' || folder || typeof op.favorite !== 'boolean') throw new Error('Для файла галереи укажите favorite: true или false')
    setFavorite(src, op.favorite, dryRun)
    return { path: from, favorite: op.favorite }
  }
  if (action === 'rename' && (!op.to || op.to.includes('/'))) throw new Error('Для rename укажите новое имя без пути')
  const to = action === 'rename' ? join(parent(from), op.to!) : op.to ?? (restore ? from : '')
  if (!trash && !to) throw new Error('Укажите полный путь назначения to, включая имя')
  if (!trash && !folder && root !== 'assets' && lower(path.extname(to)) !== lower(path.extname(from))) throw new Error('Сохраните расширение файла')
  if (root === targetRoot && !restore && !trash && folder && lower(to).startsWith(lower(from) + '/')) throw new Error('Нельзя вложить папку в саму себя')
  const id = trash ? randomUUID() : undefined
  const bin = id ? trashDir(root, id) : null
  const dst = bin ? path.join(bin, 'item') : locate(targetRoot, to, folder)
  vacant(dst)
  if (folder) {
    if (trash && !op.recursive && fs.readdirSync(src).length) throw new Error('Папка не пуста. Для удаления со всем содержимым требуется recursive=true')
    await checkTree(src, root === 'gallery' ? root : targetRoot, trash ? from : to, inspect)
  }
  // Экспорт из галереи и обратный импорт должны сохранять пару медиа + мета.
  const withMeta = !folder && root !== 'assets' && GALLERY_FILE.test(from)
  const sidecar = withMeta && stat(src + SIDE)
  if (sidecar && !sidecar.isFile()) throw new Error('Некорректный файл метаданных')
  if (sidecar) inspect?.(src + SIDE, sidecar)
  if (!dryRun) guard?.finish()
  if (withMeta) vacant(dst + SIDE)
  if (root === 'gallery' && !copy && !restore) await updateGalleryLinks(from, trash ? null : to, folder, true)
  if (root === 'assets') indexChange(from, to, folder, action, record)
  if (dryRun) return { path: from, to: trash ? null : to }

  // Копирование может быть долгим. До публикации держим копию в скрытой
  // папке, чтобы интерфейс не увидел недописанный файл или ассет.
  const verifyPaths = () => {
    const currentSrc = record ? path.join(trashDir(root, op.path), 'item') : locate(root, from, folder)
    const currentDst = id ? path.join(trashDir(root, id), 'item') : locate(targetRoot, to, folder)
    if (currentSrc !== src || currentDst !== dst) throw new Error('Путь изменился во время операции')
    checkSource(src, folder)
  }
  verifyPaths()
  fs.mkdirSync(path.dirname(dst), { recursive: true })
  const stage = copy ? fs.mkdtempSync(path.join(path.dirname(dst), '.mcp-copy-')) : null
  const staged = stage ? path.join(stage, 'item') : src
  let moved = false, movedMeta = false
  let undoLinks: (() => Promise<void>) | undefined
  try {
    if (copy) {
      await fs.promises.cp(src, staged, { recursive: folder, preserveTimestamps: true, force: false, errorOnExist: true, filter: (file) => {
        if (!stat(file)) throw new Error('Файл исчез во время копирования')
        return true
      } })
      if (sidecar) await fs.promises.copyFile(src + SIDE, staged + SIDE, fs.constants.COPYFILE_EXCL)
      if (folder) await checkTree(staged, targetRoot, to)
    }
    if (root === 'gallery' && !copy && !restore && !trash) undoLinks = await updateGalleryLinks(from, to, folder, false)
    // Разрешение могли отозвать, пока копировался большой файл.
    verifyPaths()
    const index = root === 'assets' ? indexChange(from, to, folder, action, record) : undefined
    if (bin) {
      const item: TrashRecord = { id: id!, path: from, folder, deleted_at: new Date().toISOString(), entries: index?.affected }
      fs.writeFileSync(path.join(bin, 'record.json'), JSON.stringify(item), { flag: 'wx' })
    }
    vacant(dst)
    if (withMeta) vacant(dst + SIDE)
    fs.renameSync(staged, dst)
    moved = true
    if (sidecar) {
      fs.renameSync(staged + SIDE, dst + SIDE)
      movedMeta = true
    }
    if (index) saveAssetIndexStrict(index.next)
  } catch (err) {
    if (movedMeta) fs.renameSync(dst + SIDE, staged + SIDE)
    if (moved) fs.renameSync(dst, staged)
    if (undoLinks) await undoLinks()
    if (bin) await fs.promises.rm(bin, { recursive: true, force: true })
    throw err
  } finally {
    if (stage) await fs.promises.rm(stage, { recursive: true, force: true }).catch(() => {})
  }
  if (record) await fs.promises.rm(path.dirname(src), { recursive: true, force: true }).catch(() => {})
  if (root === 'assets' && !copy && !restore) (changes.assetIds ??= []).push([from, trash ? '' : to, folder ? 'folder' : 'file'])
  if (!folder && root === 'gallery' && !copy && !restore) await invalidate(from)
  if (!folder && targetRoot === 'gallery' && !trash) await invalidate(to)
  return { path: from, ...(trash ? { trash_id: id } : { to, to_root: targetRoot }) }
}
