/** (правка 1458) Файловые проекты «Монтажа»: миграция, внешняя правка, CRUD. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export async function testMontageProjects({ ROOT, cache, loadTs, check }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'montage-projects-'))
  const legacy = fs.mkdtempSync(path.join(os.tmpdir(), 'montage-legacy-'))
  const cwd = process.cwd()
  try {
    process.chdir(tmp)
    const projects = loadTs(path.join(ROOT, 'src/lib/montage-projects.ts')).exports
    const ref = { source: 'output', filename: 'a.mp4', subfolder: 'Кино' }
    const raw = { shots: [ref], layers: [ref] }

    check(projects.readMontageState() === null, 'Проекты: чтение пустого каталога не создаёт файл')
    const first = await projects.writeMontageState(raw, 0)
    check(first.ok && first.snapshot.rev === 1, 'Проекты: первая запись создаёт файл rev1')
    let snap = projects.readMontageState()
    check(snap.data.shots[0].filename === 'a.mp4' && snap.data.layers[0].subfolder === 'Кино',
      'Проекты: сырые поля клипов не нормализуются и не теряются')

    const view = projects.montageProjectsResponse(false)
    check(view.projects.length === 1 && view.activeId && view.active.rev === 1, 'Проекты: список и активный снимок')
    const file = path.join(tmp, view.projects[0].file)
    const external = JSON.parse(fs.readFileSync(file, 'utf8'))
    external.pps = 99
    fs.writeFileSync(file, JSON.stringify(external, null, 2))
    snap = projects.readMontageState()
    check(snap.rev === 2 && snap.data.pps === 99, 'Проекты: внешняя правка файла дала новую ревизию')

    const conflict = await projects.writeMontageState(raw, 1)
    check(!conflict.ok && conflict.reason === 'conflict' && conflict.snapshot.rev === 2,
      'Проекты: старая baseRev не затирает внешнюю правку')
    const saved = await projects.writeMontageState(raw, 2)
    check(saved.ok && saved.snapshot.rev === 3, 'Проекты: запись по актуальной ревизии')

    const created = await projects.runMontageProjectAction({ action: 'create', name: 'Второй', data: raw })
    check(created.projects.length === 2 && created.active && created.activeId !== view.activeId,
      'Проекты: создание и активация нового файла')
    const firstId = view.activeId
    const selected = await projects.runMontageProjectAction({ action: 'select', id: firstId })
    check(selected.activeId === firstId, 'Проекты: выбор другого проекта из списка')
    const renamed = await projects.runMontageProjectAction({ action: 'rename', id: firstId, name: 'Переименованный' })
    check(renamed.projects.find((p) => p.id === firstId)?.name === 'Переименованный', 'Проекты: переименование')
    const duplicated = await projects.runMontageProjectAction({ action: 'duplicate', id: firstId })
    check(duplicated.projects.length === 3 && duplicated.activeId !== firstId, 'Проекты: дублирование')
    const deleted = await projects.runMontageProjectAction({ action: 'delete', id: duplicated.activeId })
    check(deleted.projects.length === 2, 'Проекты: удаление файла')

    const links = loadTs(path.join(ROOT, 'src/lib/mcp/file-links.ts')).exports
    await links.updateGalleryLinks('Кино/a.mp4', 'new.mp4', false, false)
    const allProjects = projects.readMontageProjectStates()
    check(allProjects.length === 2 && allProjects.every((p) => p.snapshot.data.shots[0].filename === 'new.mp4'
      && p.snapshot.data.layers[0].url.includes('new.mp4')),
      'Проекты: медиассылки обновляются во всех проектах, включая неактивный')

    // Отдельный cwd: старый data/state/montage.json мигрируется, но не удаляется.
    process.chdir(legacy)
    fs.mkdirSync(path.join(legacy, 'data', 'state'), { recursive: true })
    fs.writeFileSync(path.join(legacy, 'data', 'state', 'montage.json'),
      JSON.stringify({ rev: 38, updatedAt: 123, data: raw }))
    const migrated = projects.readMontageState()
    check(migrated.rev === 38 && migrated.data.shots[0].filename === 'a.mp4', 'Проекты: миграция legacy rev38')
    check(fs.existsSync(path.join(legacy, 'data', 'state', 'montage.json')), 'Проекты: legacy-файл сохранён')

    // Настоящий маршрут через изолированный Request, без запуска студии.
    cache.set(path.join(ROOT, 'src/lib/local-request-guard.ts'), { exports: { localRequestGuard: () => null } })
    cache.set(path.join(ROOT, 'src/lib/i18n/server.ts'), { exports: { st: (s) => s } })
    const route = loadTs(path.join(ROOT, 'src/app/api/montage/projects/route.ts')).exports
    const getRes = await route.GET(new Request('http://127.0.0.1:3000/api/montage/projects'))
    const getJson = await getRes.json()
    check(getRes.status === 200 && getJson.ok && getJson.projects.length === 1 && getJson.active.rev === 38,
      'Проекты: GET /api/montage/projects отдаёт мигрированный активный файл')
    const postRes = await route.POST(new Request('http://127.0.0.1:3000/api/montage/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'select', id: getJson.activeId }),
    }))
    const postJson = await postRes.json()
    check(postRes.status === 200 && postJson.ok && postJson.activeId === getJson.activeId,
      'Проекты: POST /api/montage/projects выбирает проект')
  } finally {
    process.chdir(cwd)
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 })
    fs.rmSync(legacy, { recursive: true, force: true, maxRetries: 3 })
  }
}
