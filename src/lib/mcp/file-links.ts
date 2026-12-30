/** Медиассылки текущих документов. Сохраняем и незнакомые
 * поля: при переезде меняются только имена, пути и URL.
 * (правка 1458) Монтаж может иметь несколько файловых проектов, поэтому
 * обновляются ссылки во всех из них, а не только в активном. */
import { montageFileUrl } from '../montage-model'
import { readMontageProjectStates, writeMontageProjectState } from '../montage-projects'
import { readState, writeState, type StateDoc } from '../state-store'

interface MediaRef {
  filename: string
  subfolder?: string
  source?: string
  url?: string
}

function references(doc: StateDoc, data: unknown): MediaRef[] {
  if (doc === 'montage') {
    const d = data as { shots?: MediaRef[]; layers?: MediaRef[] }
    return [...(d.shots ?? []), ...(d.layers ?? [])]
  }
  const board = data as { items?: Record<string, { media?: MediaRef; takes?: MediaRef[] }> }
  return Object.values(board.items ?? {}).flatMap((item) => item.media ? [item.media, ...(item.takes ?? [])] : [])
    .filter((ref) => ref.source !== 'input')
}

function changeDocument(
  doc: StateDoc,
  data: unknown,
  from: string,
  to: string | null,
  folder: boolean,
  label: string,
): { next: unknown; changed: boolean } {
  const next = structuredClone(data)
  let changed = false
  for (const ref of references(doc, next)) {
    const id = ref.subfolder ? `${ref.subfolder}/${ref.filename}` : ref.filename
    if (!id || !(folder ? id.startsWith(from + '/') : id === from)) continue
    if (!to) throw new Error(`Файл «${id}» используется: ${label}. Сначала уберите ссылку.`)
    const target = to + id.slice(from.length)
    const slash = target.lastIndexOf('/')
    ref.subfolder = slash < 0 ? '' : target.slice(0, slash)
    ref.filename = target.slice(slash + 1)
    if (doc === 'montage') ref.url = montageFileUrl(ref.filename, ref.subfolder)
    changed = true
  }
  return { next, changed }
}

// Возвращаем отмену с проверкой ревизии: параллельные правки UI не затираем.
export async function updateGalleryLinks(from: string, to: string | null, folder: boolean, dryRun: boolean) {
  const undo: Array<() => Promise<void>> = []
  const rollback = async () => {
    for (const restore of undo.reverse()) await restore()
  }
  try {
    const board = readState('board')
    if (board) {
      const { next, changed } = changeDocument('board', board.data, from, to, folder, 'Доска')
      if (changed && !dryRun) {
        const saved = await writeState('board', next, board.rev)
        if (!saved.ok) throw new Error(`Не удалось обновить ссылки board: ${saved.reason}`)
        undo.push(async () => {
          const restored = await writeState('board', board.data, saved.snapshot.rev)
          if (!restored.ok) throw new Error('Проверьте ссылки board: документ изменён во время отката')
        })
      }
    }

    for (const project of readMontageProjectStates()) {
      const { next, changed } = changeDocument(
        'montage', project.snapshot.data, from, to, folder, `Монтаж («${project.name}»)`,
      )
      if (!changed || dryRun) continue
      const saved = await writeMontageProjectState(project.id, next, project.snapshot.rev)
      if (!saved.ok) throw new Error(`Не удалось обновить ссылки Монтаж («${project.name}»): ${saved.reason}`)
      undo.push(async () => {
        const restored = await writeMontageProjectState(project.id, project.snapshot.data, saved.snapshot.rev)
        if (!restored.ok) throw new Error(`Проверьте ссылки Монтаж («${project.name}»): документ изменён во время отката`)
      })
    }
  } catch (err) {
    await rollback()
    throw err
  }
  return rollback
}
