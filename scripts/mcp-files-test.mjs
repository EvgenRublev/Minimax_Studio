/** (правка 1452) Файлы через настоящий MCP. CWD, ComfyUI, state и индекс изолированы. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { rpc } from './mcp-agent.mjs'

export async function testMcpFiles({ ROOT, cache, loadTs, check, names }) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-files-'))
  const oldCwd = process.cwd(), oldFetch = globalThis.fetch
  const output = path.join(temp, 'output'), assets = path.join(temp, 'models', 'refmods')
  const external = path.join(temp, 'external')
  const ts = (name) => path.join(ROOT, 'src', `${name}.ts`)
  const load = (name) => loadTs(ts(name)).exports
  const stub = (name, exports) => cache.set(ts(name), { exports })
  try {
    for (const dir of [output, assets, external]) fs.mkdirSync(dir, { recursive: true })
    process.chdir(temp)
    cache.clear()
    const settings = { enabled: true, folders: [{ id: 'folder_0123456789abcdef', path: fs.realpathSync.native(external) }] }
    const ext = settings.folders[0].id
    stub('lib/app-config', { getAppConfig: () => ({ outputDir: output, comfyCore: temp, comfyRoot: temp }) })
    stub('lib/mcp/config', { readMcpSettings: () => settings, getStudioVersion: () => '1.0.0', checkedExternalFolder: (p) => fs.realpathSync.native(p) })
    stub('lib/i18n/server', { st: (s) => s })
    const mcp = load('app/api/mcp/route')
    globalThis.fetch = async (_url, init) => mcp.POST(new Request('http://127.0.0.1:3000/api/mcp', init))
    const tools = (await rpc('tools/list', {})).tools
    check(tools.length === names.length && names.every((n) => tools.some((t) => t.name === n)), 'MCP: список сервера и настроек совпадает')
    const call = async (name, args) => {
      const r = await rpc('tools/call', { name, arguments: args })
      return r.structuredContent ?? { error: r.content[0].text }
    }
    const edit = (...operations) => call('studio_manage_files', { operations })
    const trash = (...items) => call('studio_trash_files', { items })
    const restore = (root, trash_id, to) => call('studio_restore_files', { root, items: [{ trash_id, to }] })
    const root = 'gallery'
    const op = (action, path, to, kind) => ({ root, action, path, to, kind })
    const file = (p) => path.join(output, p)
    const read = (p) => fs.readFileSync(p, 'utf8')
    const meta = (p) => JSON.parse(read(file(p + '.meta.json')))
    const exists = (p) => fs.existsSync(file(p))
    const folders = await call('studio_list_file_roots', {})
    check(folders.roots.map((r) => r.id).join() === `gallery,assets,${ext}`, 'Файлы: разрешённые корни')
    const make = op('create_folder', 'Кино/Дубли')
    const plan = await call('studio_manage_files', { operations: [make], dry_run: true })
    check(plan.succeeded === 1 && !exists('Кино') && !load('lib/mcp/jobs').listMcpActivityEvents().length, 'Файлы: dry_run без изменений и уведомлений')
    const created = await edit(make)
    if (!created.succeeded) throw new Error(JSON.stringify(created))
    const list = await call('studio_list_files', { root, folder: 'Кино' })
    check(list.items[0]?.kind === 'folder' && list.items[0].path === 'Кино/Дубли', 'Файлы: создание и просмотр вложенной пустой папки')
    fs.writeFileSync(file('a.mp4'), 'video')
    fs.writeFileSync(file('a.mp4.meta.json'), JSON.stringify({ prompt: 'test', seed: 23 }))
    const batch = await edit({ ...op('favorite', 'a.mp4'), favorite: true }, op('move', 'a.mp4', 'Кино/Дубли/a.mp4'),
      op('rename', 'Кино/Дубли/a.mp4', '1.mp4'), op('copy', 'Кино/Дубли/1.mp4', 'b.mp4'))
    if (batch.failed) throw new Error(JSON.stringify(batch))
    check(batch.succeeded === 4 && !exists('a.mp4') && meta('b.mp4').liked && meta('Кино/Дубли/1.mp4').seed === 23,
      'Файлы: избранное, перемещение, смена имени и копия с метаданными')
    const conflict = await edit(op('move', 'b.mp4', 'Кино/Дубли/1.mp4'), { ...op('favorite', 'b.mp4'), favorite: false })
    check(conflict.failed === 1 && conflict.succeeded === 1 && !meta('b.mp4').liked && meta('Кино/Дубли/1.mp4').liked,
      'Файлы: конфликт без перезаписи, остальные действия выполняются')
    fs.writeFileSync(file('conflict.mp4.meta.json'), 'keep')
    check((await edit(op('copy', 'b.mp4', 'conflict.mp4'))).failed === 1 && !exists('conflict.mp4'), 'Файлы: учтён конфликт метаданных')
    fs.writeFileSync(file('conflict.mp4'), 'test')
    const favoritePlan = await call('studio_manage_files', { operations: [{ ...op('favorite', 'conflict.mp4'), favorite: true }], dry_run: true })
    check(favoritePlan.failed === 1 && read(file('conflict.mp4.meta.json')) === 'keep', 'Файлы: dry_run выявляет нечитаемые метаданные без перезаписи')
    const state = load('lib/state-store')
    const ref = { source: 'output', filename: '1.mp4', subfolder: 'Кино/Дубли' }
    await state.writeState('board', { items: { a: { media: ref, takes: [ref, { ...ref, source: 'input' }] } } })
    await state.writeState('montage', { shots: [ref], layers: [ref] })
    await edit(op('rename', 'Кино', 'Зима', 'folder'), op('move', 'Зима/Дубли/1.mp4', 'new.mp4'))
    const board = state.readState('board').data.items.a
    const montage = state.readState('montage').data
    check(board.media.filename === 'new.mp4' && board.takes[0].subfolder === '' && board.takes[1].filename === '1.mp4'
      && montage.layers[0].url.includes('new.mp4') && montage.shots[0].filename === 'new.mp4', 'Файлы: актуальны доска, дубли и монтаж, ссылки input не изменены')
    check((await trash({ root, path: 'new.mp4' })).failed === 1 && exists('new.mp4'), 'Файлы: удаление используемого исходника заблокировано')
    const removed = await trash({ root, path: 'b.mp4' })
    const id = removed.results[0].trash_id
    check(id && !exists('b.mp4') && !exists('b.mp4.meta.json') && (await call('studio_list_trash', { root })).items[0].trash_id === id,
      'Файлы: работа и метаданные перемещены в корзину')
    fs.writeFileSync(file('b.mp4'), 'other')
    check((await restore(root, id)).failed === 1 && (await restore(root, id, 'restored.mp4')).succeeded === 1
      && read(file('b.mp4')) === 'other' && meta('restored.mp4').prompt === 'test', 'Файлы: восстановление с другим именем без потери данных')
    const item = { root, path: 'Зима', kind: 'folder' }
    check((await trash(item)).failed === 1, 'Файлы: папка с содержимым требует recursive')
    const bin = (await trash({ ...item, recursive: true })).results[0].trash_id
    const purge = { root, trash_ids: [bin] }
    check((await call('studio_purge_trash', purge)).error && (await call('studio_list_trash', { root })).items.length === 1,
      'Файлы: окончательное удаление требует подтверждения')
    check((await call('studio_purge_trash', { ...purge, confirm_permanent_delete: true })).succeeded === 1
      && !(await call('studio_list_trash', { root })).items.length, 'Файлы: окончательное удаление по trash_id')
    const asset = load('lib/refmod-config')
    fs.writeFileSync(path.join(assets, 'hero.safetensors'), 'weights')
    asset.upsertAssetIndex('hero', { title: 'Герой', preview: 'face.jpg', recipe: { images: ['a.jpg'] } })
    const a = (action, path, to, kind) => ({ action, root: 'assets', path, to, kind })
    const changed = await edit(a('move', 'hero', 'Роли/hero'), a('copy', 'Роли', 'Копия', 'folder'), a('rename', 'Роли/hero', 'Лев'))
    if (changed.failed) throw new Error(JSON.stringify(changed))
    check(!asset.getAssetIndexEntry('hero') && asset.getAssetIndexEntry('Роли/Лев').title === 'Лев'
      && asset.getAssetIndexEntry('Копия/hero').preview === 'face.jpg', 'Ассеты: новое имя, копия дерева и индекс')
    const rename = fs.renameSync
    try {
      fs.renameSync = (from, to) => {
        if (to === path.join(temp, 'data', 'refmods.json')) throw new Error('Тест сбоя при записи индекса')
        return rename(from, to)
      }
      check((await edit(a('rename', 'Копия/hero', 'Кот'))).failed === 1 && read(path.join(assets, 'Копия/hero.safetensors')) === 'weights'
        && !fs.existsSync(path.join(assets, 'Копия/Кот.safetensors')) && asset.getAssetIndexEntry('Копия/hero').preview === 'face.jpg',
        'Ассеты: при сбое записи индекса файл и прежняя карточка остаются на месте')
    } finally { fs.renameSync = rename }
    const assetBin = (await trash({ root: 'assets', kind: 'folder', path: 'Роли', recursive: true })).results[0].trash_id
    check(!asset.getAssetIndexEntry('Роли/Лев') && (await restore('assets', assetBin)).succeeded === 1
      && asset.getAssetIndexEntry('Роли/Лев').recipe.images[0] === 'a.jpg', 'Ассеты: восстановление индекса и рецепта из корзины')
    asset.upsertAssetIndex('Роли/new', { building: true, buildingAt: Date.now() })
    check((await edit(a('rename', 'Роли', 'Сцена', 'folder'))).failed === 1 && asset.getAssetIndexEntry('Роли/new').building,
      'Ассеты: занятая сборкой папка остаётся на месте')
    const events = load('lib/mcp/jobs').listMcpActivityEvents()
    const changes = events.flatMap((e) => e.files?.assetIds ?? [])
    check(changes.some(([, to, kind]) => to === 'Роли/hero' && kind === 'file'), 'Файлы: интерфейс получает новые идентификаторы')
    const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')
    try {
      const data = new Map()
      const localStorage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) }
      Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage } })
      stub('lib/refmods-store', {})
      cache.delete(ts('lib/refmod-selection-store'))
      const sel = load('lib/refmod-selection-store').useRefModSelection
      sel.getState().add('generate', 'hero')
      sel.getState().add('generate', 'hero/Кот')
      sel.getState().applyInherited('refine', [{ id: 'Роли' }, { id: 'Роли/Лев' }])
      for (const [from, to, kind] of changes) sel.getState().renameIds({ [from]: { to, kind } })
      check(sel.getState().byMode.generate.map((m) => m.id).join() === 'hero/Кот' && sel.getState().inherited.refine.join() === 'Роли',
        'Ассеты: переезд файла и удаление одноимённой папки различаются в выборе и наследуемых ассетах')
      cache.delete(ts('lib/refmod-selection-store'))
      const reloaded = load('lib/refmod-selection-store').useRefModSelection.getState()
      check(reloaded.byMode.generate[0]?.id === 'hero/Кот' && reloaded.inherited.refine[0] === 'Роли',
        'Ассеты: выбор сохраняется при повторном открытии')
    } finally {
      if (windowDescriptor) Object.defineProperty(globalThis, 'window', windowDescriptor)
      else delete globalThis.window
    }
    const exp = await edit({ ...op('copy', 'restored.mp4', 'Export/movie.mp4'), to_root: ext })
    check(exp.succeeded === 1 && read(path.join(external, 'Export/movie.mp4')) === 'video', 'Файлы: экспорт в разрешённый каталог')
    const imp = await edit({ action: 'move', root: ext, path: 'Export/movie.mp4', to: 'Import/movie.mp4', to_root: root })
    check(imp.results[0].source_trash_id && exists('Import/movie.mp4') && !fs.existsSync(path.join(external, 'Export/movie.mp4')), 'Файлы: перенос между корнями со страховочной копией')
    check(meta('Import/movie.mp4').seed === 23 && !fs.existsSync(path.join(external, 'Export/movie.mp4.meta.json'))
      && (await restore(ext, imp.results[0].source_trash_id)).succeeded === 1 && fs.existsSync(path.join(external, 'Export/movie.mp4.meta.json')),
      'Файлы: метаданные при обратном импорте и восстановлении во внешней папке')
    const cp = fs.promises.cp
    try {
      const moveTree = { action: 'move', root: ext, kind: 'folder', path: 'Export', to: 'Смена', to_root: root }
      const changedFile = path.join(external, 'Export', 'movie.mp4')
      fs.promises.cp = async (...args) => {
        await cp(...args)
        fs.appendFileSync(changedFile, ' new')
      }
      const race = await edit(moveTree)
      check(race.results[0].source_retained && race.results[0].warning && read(changedFile) === 'video new'
        && read(file('Смена/movie.mp4')) === 'video' && !(await call('studio_list_trash', { root: ext })).items.length,
        'Файлы: изменение файла внутри папки во время переноса сохраняет исходник и выдаёт предупреждение')
      check(load('lib/mcp/jobs').listMcpActivityEvents().at(-1)?.description.includes(race.results[0].warning),
        'Файлы: пользователь видит предупреждение о сохранённом исходнике')
      fs.promises.cp = cp
      const stable = await edit({ ...moveTree, to: 'Новая смена' })
      check(stable.results[0].source_trash_id && !fs.existsSync(changedFile) && read(file('Новая смена/movie.mp4')) === 'video new',
        'Файлы: перенос неизменившегося дерева отправляет оригинал в корзину')
      fs.promises.cp = async (...args) => {
        await cp(...args)
        settings.folders = []
      }
      const revoked = await edit({ ...op('copy', 'restored.mp4', 'cancel.mp4'), to_root: ext })
      check(revoked.failed === 1 && !fs.existsSync(path.join(external, 'cancel.mp4'))
        && !fs.readdirSync(external).some((n) => n.startsWith('.mcp-copy-')), 'Файлы: отзыв во время копирования отменяет публикацию копии')
    } finally { fs.promises.cp = cp }
    check((await call('studio_list_files', { root: ext })).error, 'Файлы: отзыв доступа действует со следующего запроса')
    const invalid = ['../Кино', '.h3-mcp-trash', 'A/../B', 'A\\B', 'C:/x', 'latents', 'A/CON', 'A/B/C/D/E/F', 'A:stream']
    check((await edit(...invalid.map((p) => op('create_folder', p)))).failed === invalid.length, 'Файлы: ограничения имён, пути, служебные каталоги и глубина')
    fs.symlinkSync(external, file('Alias'), 'junction')
    check((await edit(op('create_folder', 'Alias/Test'))).failed === 1 && !fs.existsSync(path.join(external, 'Test')), 'Файлы: переходы через ссылки заблокированы')

    // Настоящий конфиг с отдельным CWD. Подставляем только ответ системного
    // диалога и пути профиля Windows: сам тест размещён в LocalAppData/Temp.
    const profile = path.join(temp, 'profile')
    fs.mkdirSync(profile)
    process.chdir(profile)
    const savedLocal = process.env.LOCALAPPDATA
    const savedRoaming = process.env.APPDATA
    try {
      process.env.LOCALAPPDATA = path.join(profile, 'local')
      process.env.APPDATA = path.join(profile, 'roaming')
      cache.clear()
      stub('lib/app-config', { getAppConfig: () => ({ outputDir: output, comfyCore: profile, comfyRoot: profile }) })
      stub('lib/i18n/server', { st: (s) => s })
      let selected = null
      stub('app/api/dialog/folder/route', { POST: async () => Response.json({ path: selected }) })
      const configRoute = load('app/api/mcp/config/route')
      const settingsAction = async (action, params = {}) => configRoute.POST(new Request('http://127.0.0.1:3000/api/mcp/config', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, ...params }),
      }))
      await settingsAction('enable')
      const cancelled = await (await settingsAction('add-folder', { path: external })).json()
      check(!cancelled.folders.length, 'Разрешения: отказ в диалоге не даёт доступа по присланному пути')
      selected = output
      check(!(await settingsAction('add-folder')).ok, 'Разрешения: каталог студии нельзя подключить как внешний')
      selected = external
      const grant = await (await settingsAction('add-folder')).json()
      const granted = grant.folders?.[0]?.id
      check(granted && grant.folders.length === 1, 'Разрешения: доступ только к выбранной папке')
      await settingsAction('rotate')
      await settingsAction('disable')
      await settingsAction('enable')
      cache.delete(ts('lib/mcp/config'))
      const realConfig = load('lib/mcp/config')
      const after = realConfig.readMcpSettings()
      check(after.enabled && after.token !== grant.token && after.folders[0]?.id === granted, 'Разрешения: смена токена, выключение и повторное чтение')
      await settingsAction('revoke-folder', { id: granted })
      check(!realConfig.readMcpSettings().folders.length, 'Разрешения: отзыв сохранён на диске')
    } finally {
      if (savedLocal === undefined) delete process.env.LOCALAPPDATA
      else process.env.LOCALAPPDATA = savedLocal
      if (savedRoaming === undefined) delete process.env.APPDATA
      else process.env.APPDATA = savedRoaming
    }
  } finally {
    globalThis.fetch = oldFetch
    process.chdir(oldCwd)
    fs.rmSync(temp, { recursive: true, force: true })
  }
}
