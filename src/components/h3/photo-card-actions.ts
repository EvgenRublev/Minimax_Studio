'use client'

/**
 * (правка 1289) Действия карточки галереи картинок — ОБЩИЕ для «Изображения →
 * Генерация» и «Изображения → Refine».
 *
 * Причина: «Править», «Добавить референсом в „Генерацию“» и перенос картинки в
 * input/ были написаны внутри photo-view.tsx, поэтому в галерее Refine этих
 * кнопок просто не было — галереи одного раздела снова стали разными. Тот же
 * принцип, что у правки 1279 (один грид) и 1281 (одна панель настроек): код и
 * поведение — общие, различаются только хосты.
 */
import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from '@/lib/toast'

import { usePhotoStore, PHOTO_MAX_REFS, type PhotoFile } from '@/lib/photo-store'
import { beginReferenceUpload } from '@/lib/assistant-ref-uploads'
import { REF_LIMITS } from '@/lib/assistant-refs'
import { normalizeMetaMods, useRefModSelection } from '@/lib/refmod-selection-store'
import { usePromptHistory } from '@/lib/prompt-history-store'
import { useGenStore } from '@/lib/gen-store'

/** id референса: прежний префикс `p` — такие id пишутся в сайдкары прогонов. */
export function newPhotoRefId(): string {
  return `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`
}

export function usePhotoCardActions() {
  const { t: tt } = useTranslation()

  /** (правка 1198) Картинка из галереи, перетащенная в зону референсов: тот же
   *  перенос файла в input/, но промпт и ассеты НЕ трогаем — жест означает
   *  «добавить референс», а не «продолжить эту картинку». */
  const addPhotoAsRef = useCallback(async (f: PhotoFile) => {
    const finish = beginReferenceUpload('photo')
    let added = false
    try {
      const res = await fetch('/api/comfy/photo-to-ref', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: `${f.subfolder ? f.subfolder + '/' : ''}${f.filename}` }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data?.error || `Ошибка ${res.status}`)
      const name = String(data.name || '')
      if (!name) throw new Error(tt('Не удалось добавить картинку в референсы'))
      if (usePhotoStore.getState().refs.length >= PHOTO_MAX_REFS) throw new Error(tt('Достигнут лимит референсов'))
      usePhotoStore.getState().addRef({ id: newPhotoRefId(), name, path: name })
      usePhotoStore.getState().setMode('ref')
      added = true
      toast.success(tt('Картинка добавлена в референсы'))
    } catch (e) {
      toast.error(e instanceof Error ? e.message : tt('Не удалось взять картинку'))
    } finally {
      finish(added)
    }
  }, [tt])

  /**
   * «Править» из сетки: PNG результата → input/ ComfyUI → обычный референс,
   * а промпт и ассеты берём из сайдкара картинки, чтобы правка продолжала
   * оригинал. `toGenerate` — не в «Изображения», а картинка референсом видео
   * во вкладку «Генерация» (правка 1181).
   */
  const editPhoto = useCallback(async (f: PhotoFile, toGenerate = false) => {
    const finish = beginReferenceUpload(toGenerate ? 'generate' : 'photo')
    let added = false
    try {
      const res = await fetch('/api/comfy/photo-to-ref', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: `${f.subfolder ? f.subfolder + '/' : ''}${f.filename}` }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data?.error || `Ошибка ${res.status}`)
      const name = String(data.name || '')
      if (!name) throw new Error(tt('Не удалось добавить картинку в референсы'))

      if (toGenerate) {
        // та же картинка — но референсом видео во вкладке «Генерация»
        const gen = useGenStore.getState()
        if (gen.video.refs.length >= REF_LIMITS.total || gen.video.refs.filter(r => r.kind === 'image').length >= REF_LIMITS.image) {
          throw new Error(tt('Достигнут лимит референсов'))
        }
        gen.addVideoRefs([{
          id: newPhotoRefId(),
          kind: 'image',
          path: name,
          name,
          previewUrl: '',
          role: '',
          imageIntent: 'identity',
          includeAudio: false,
        }])
        gen.patchVideo({ mode: 'ref' })
        added = true
        toast.success(tt('Картинка добавлена в референсы «Генерации»'))
        window.dispatchEvent(new CustomEvent('h3:goto-generate'))
        return
      }

      if (usePhotoStore.getState().refs.length >= PHOTO_MAX_REFS) throw new Error(tt('Достигнут лимит референсов'))
      const prev = usePhotoStore.getState().prompt
      if (prev.trim()) usePromptHistory.getState().add(prev)
      const metaPrompt = typeof data.meta?.prompt === 'string' ? data.meta.prompt : ''
      if (metaPrompt) usePhotoStore.getState().setPrompt(metaPrompt)
      usePhotoStore.getState().addRef({ id: newPhotoRefId(), name, path: name })
      usePhotoStore.getState().setMode('ref')
      // внешность оригинала часто держат ассеты RefMod — их берём вместе с промптом
      const mods = normalizeMetaMods(data.meta?.applied_refmods)
      if (mods.length) useRefModSelection.getState().applyInherited('photo', mods)
      added = true
      toast.success(tt('Картинка взята в референсы'), {
        description: metaPrompt ? tt('Промпт подставлен из оригинала') : f.filename,
      })
    } catch (e) {
      toast.error(e instanceof Error ? e.message : tt('Не удалось взять картинку'))
    } finally {
      finish(added)
    }
  }, [tt])

  return { addPhotoAsRef, editPhoto }
}
