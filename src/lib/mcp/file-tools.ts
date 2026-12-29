/** (правка 1452) Управление файлами галереи, ассетов и разрешённых папок. */
import type { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { fileRoots, listFiles, listTrash, manageFile, serializeFiles, type FileOp } from './file-manager'
import { recordMcpActivity, type McpFileChanges } from './jobs'
import { DESTRUCTIVE_ANNOTATIONS, READ_ANNOTATIONS, WRITE_ANNOTATIONS, errorText, jsonResult, runTool } from './tool-utils'

const root = z.string().min(1).max(64).describe('gallery, assets либо id разрешённой папки из studio_list_file_roots')
const rel = z.string().min(1).max(1024).describe('Относительный путь через /: item_id галереи, id ассета без .safetensors или путь в разрешённой папке')
const kind = z.enum(['file', 'folder']).default('file')
const dry_run = z.boolean().optional().describe('true — проверить операцию без записи; пути проверяются по текущему состоянию диска')
const target = { root, path: rel, kind }
const location = { ...target, to: rel.describe('Полный относительный путь назначения вместе с именем. Папки создаются автоматически, замена запрещена') }
const edit = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('create_folder'), root, path: rel }),
  z.strictObject({ action: z.literal('rename'), ...target, to: rel.describe('Только новое имя, включая расширение файла') }),
  z.strictObject({ action: z.literal('move'), ...location, to_root: root.optional() }),
  z.strictObject({ action: z.literal('copy'), ...location, to_root: root.optional() }),
  z.strictObject({ action: z.literal('favorite'), root: z.literal('gallery'), path: rel, favorite: z.boolean() }),
])
const trashId = z.string().uuid().describe('trash_id из studio_list_trash')
const actions = {
  create_folder: 'Новая папка', rename: 'Переименование', move: 'Перенос', copy: 'Копирование',
  favorite: 'Избранное', trash: 'В корзину', restore: 'Восстановление', purge: 'Удаление навсегда',
}

function batch(ops: FileOp[], dryRun = false) {
  return serializeFiles(async () => {
    const changes: McpFileChanges = {}
    const results: Record<string, unknown>[] = []
    const descriptions: string[] = []
    for (const op of ops) {
      const { root, action } = op
      try {
        const value = await manageFile(op, dryRun, changes)
        results.push({ root, action, ok: true, ...value })
        if (root === 'gallery' || op.to_root === 'gallery') changes.gallery = true
        if (root === 'assets') changes.assets = true
        const target = op.to ? ` → ${op.to_root ? op.to_root + '/' : ''}${op.to}` : ''
        const flag = action === 'favorite' ? op.favorite ? ' +' : ' −' : ''
        const warning = value.warning ? ` · ${value.warning}` : ''
        descriptions.push(`${actions[action]} · ${root}/${value.path}${target}${flag}${warning}`)
      } catch (err) {
        results.push({ root, action, path: op.path, ok: false, error: errorText(err) })
      }
    }
    const succeeded = descriptions.length
    if (!dryRun && succeeded) recordMcpActivity({
      message: `MCP · Файлы: выполнено ${succeeded} из ${ops.length}`,
      description: descriptions.join('\n'), files: changes, ...(changes.assets ? { tab: 'assets' } : {}),
    })
    const result = jsonResult({ dry_run: dryRun, succeeded, failed: results.length - succeeded, results })
    return succeeded ? result : { ...result, isError: true }
  })
}

export function registerFileTools(server: McpServer) {
  server.registerTool('studio_list_file_roots', {
    title: 'Доступные папки', description: 'Корни файловых операций: галерея, ассеты и внешние папки, разрешённые владельцем в настройках MCP. Используйте id как root.',
    inputSchema: z.object({}), annotations: READ_ANNOTATIONS,
  }, async () => runTool(() => jsonResult({ roots: fileRoots() })))

  server.registerTool('studio_list_files', {
    title: 'Файлы и папки', description: 'Содержимое одного каталога, включая пустые папки. Путь folder относительно root. Для ассетов поле path — id без расширения.',
    inputSchema: z.strictObject({ root, folder: z.string().default(''), query: z.string().default(''),
      offset: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(200).default(100) }),
    annotations: READ_ANNOTATIONS,
  }, async (a) => runTool(async () => jsonResult(await listFiles(a.root, a.folder, a.query, a.offset, a.limit))))

  server.registerTool('studio_manage_files', {
    title: 'Изменить файлы и папки',
    description: 'До 100 действий по порядку: create_folder, rename, move, copy, favorite. Для папок kind=folder. Путь to для move/copy включает имя, для rename — только имя. Без замены. Для переноса и копирования между внешними папками и галереей укажите to_root. Проверяйте results и warning: неудача одного действия не отменяет остальные.',
    inputSchema: z.strictObject({ operations: z.array(edit).min(1).max(100), dry_run }),
    annotations: { ...WRITE_ANNOTATIONS, destructiveHint: true },
  }, async (a) => runTool(() => batch(a.operations.map((op) => ({ ...op, kind: 'kind' in op ? op.kind : op.action === 'create_folder' ? 'folder' : 'file' })), a.dry_run)))

  server.registerTool('studio_trash_files', {
    title: 'Переместить в корзину', description: 'Только по просьбе пользователя. Перемещает файлы и папки в корзину MCP с возможностью восстановления. Для непустых папок требуется recursive=true. Вернёт trash_id для каждого объекта.',
    inputSchema: z.strictObject({ items: z.array(z.strictObject({ ...target, recursive: z.boolean().optional() })).min(1).max(100), dry_run }),
    annotations: DESTRUCTIVE_ANNOTATIONS,
  }, async (a) => runTool(() => batch(a.items.map((item) => ({ ...item, action: 'trash' })), a.dry_run)))

  server.registerTool('studio_list_trash', {
    title: 'Корзина MCP', description: 'Список удалённых через MCP файлов и папок с исходными путями и trash_id.',
    inputSchema: z.strictObject({ root }), annotations: READ_ANNOTATIONS,
  }, async (a) => runTool(() => jsonResult(listTrash(a.root))))

  server.registerTool('studio_restore_files', {
    title: 'Восстановить из корзины', description: 'Возвращает файлы или папки на место вместе с метаданными. При конфликте укажите новый полный относительный путь to.',
    inputSchema: z.strictObject({ root, items: z.array(z.strictObject({ trash_id: trashId, to: rel.optional() })).min(1).max(100), dry_run }),
    annotations: WRITE_ANNOTATIONS,
  }, async (a) => runTool(() => batch(a.items.map((item) => ({ action: 'restore', root: a.root, path: item.trash_id, kind: 'file', to: item.to })), a.dry_run)))

  server.registerTool('studio_purge_trash', {
    title: 'Удалить из корзины навсегда', description: 'Необратимо удалить только перечисленные записи корзины. Требуется отдельное явное согласие пользователя на окончательное удаление.',
    inputSchema: z.strictObject({ root, trash_ids: z.array(trashId).min(1).max(100), confirm_permanent_delete: z.literal(true) }),
    annotations: DESTRUCTIVE_ANNOTATIONS,
  }, async (a) => runTool(() => batch(a.trash_ids.map((id) => ({ action: 'purge', root: a.root, path: id, kind: 'file' })))))
}
