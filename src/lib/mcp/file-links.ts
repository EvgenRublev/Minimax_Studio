/** (правка 1452) Медиассылки текущих документов. Сохраняем и незнакомые
 * поля: при переезде меняются только имена, пути и URL. */
import { montageFileUrl } from '../montage-model'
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

// Возвращаем отмену с проверкой ревизии: параллельные правки UI не затираем.
export async function updateGalleryLinks(from: string, to: string | null, folder: boolean, dryRun: boolean) {
  const undo: Array<() => Promise<void>> = []
  const rollback = async () => {
    for (const restore of undo.reverse()) await restore()
  }
  try {
    for (const doc of ['board', 'montage'] as const) {
      const snap = readState(doc)
      if (!snap) continue
      const next = structuredClone(snap.data)
      let changed = false
      for (const ref of references(doc, next)) {
        const id = ref.subfolder ? `${ref.subfolder}/${ref.filename}` : ref.filename
        if (!id || !(folder ? id.startsWith(from + '/') : id === from)) continue
        if (!to) throw new Error(`Файл «${id}» используется: ${doc === 'board' ? 'Доска' : 'Монтаж'}. Сначала уберите ссылку.`)
        const target = to + id.slice(from.length)
        const slash = target.lastIndexOf('/')
        ref.subfolder = slash < 0 ? '' : target.slice(0, slash)
        ref.filename = target.slice(slash + 1)
        if (doc === 'montage') ref.url = montageFileUrl(ref.filename, ref.subfolder)
        changed = true
      }
      if (!changed || dryRun) continue
      const saved = await writeState(doc, next, snap.rev)
      if (!saved.ok) throw new Error(`Не удалось обновить ссылки ${doc}: ${saved.reason}`)
      undo.push(async () => {
        const restored = await writeState(doc, snap.data, saved.snapshot.rev)
        if (!restored.ok) throw new Error(`Проверьте ссылки ${doc}: документ изменён во время отката`)
      })
    }
  } catch (err) {
    await rollback()
    throw err
  }
  return rollback
}
