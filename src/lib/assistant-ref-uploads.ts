import type { AssistantChatMode } from './assistant-refs'
import { t } from '@/lib/i18n'

// (правка 1443) Один барьер на всю операцию, включая обработку файлов и запись
// в стор. Запрос ждёт и параллельные загрузки той же вкладки, и их завершение
// после размонтирования формы. Остановка ассистента саму загрузку не отменяет.
const pending = new Map<Promise<boolean>, AssistantChatMode>()
const failures = new Map<AssistantChatMode, number>()

export function referenceUploadFailures(mode: AssistantChatMode): number {
  return failures.get(mode) ?? 0
}

export function beginReferenceUpload(mode: AssistantChatMode) {
  let complete!: (ok: boolean) => void
  const done = new Promise<boolean>(resolve => { complete = resolve })
  pending.set(done, mode)
  return (ok: boolean) => {
    if (!pending.delete(done)) return
    if (!ok) failures.set(mode, referenceUploadFailures(mode) + 1)
    complete(ok)
  }
}

// Один исходник на слот. Медленный ответ предыдущей загрузки не должен
// вернуть удалённый ролик или перезаписать более поздний выбор. Храним вне
// компонента, поскольку при переходе на другую вкладку форма размонтируется.
type SourceSlot = 'extend' | 'controlnet' | 'start' | 'end'
const sources = new Map<SourceSlot, (ok: boolean) => void>()

export function discardSourceUpload(slot: SourceSlot) {
  sources.get(slot)?.(true)
  sources.delete(slot)
}

export function beginSourceUpload(slot: SourceSlot) {
  discardSourceUpload(slot)
  const done = beginReferenceUpload(slot === 'start' || slot === 'end' ? 'generate' : slot)
  sources.set(slot, done)
  const current = () => sources.get(slot) === done
  return {
    current,
    finish(ok: boolean) {
      if (!current()) return
      sources.delete(slot)
      done(ok)
    },
  }
}

export async function waitForReferenceUploads(
  mode: AssistantChatMode, signal: AbortSignal, initialFailures = referenceUploadFailures(mode),
): Promise<void> {
  let cancel!: () => void
  const aborted = new Promise<never>((_, reject) => { cancel = () => reject(signal.reason) })
  signal.addEventListener('abort', cancel, { once: true })
  try {
    for (;;) {
      signal.throwIfAborted()
      if (referenceUploadFailures(mode) !== initialFailures) {
        throw new Error(t('Не удалось загрузить референс. Проверьте выбранные файлы и отправьте сообщение ещё раз.'))
      }
      const batch = Array.from(pending).filter(([, tab]) => tab === mode).map(([task]) => task)
      if (!batch.length) return
      await Promise.race([Promise.all(batch), aborted])
    }
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}
