'use client'

import { useRef } from 'react'
import { PlusIcon, XIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Label } from '@/components/ui/label'
import { AUDIO_REF_FILE, AUDIO_SAMPLERS, type AudioMode } from '@/lib/comfy/audio-refine'
import { useRefineTarget } from '@/lib/refine-target-store'
import { toast } from '@/lib/toast'
import { uploadInputFile } from '@/lib/upload'
import { Segmented } from './kit/view'
import { SettingSlider } from './setting-slider'

export function AudioRefineSettings({ uploading, setUploading }: {
  uploading: boolean
  setUploading: (busy: boolean) => void
}) {
  const { t } = useTranslation()
  const audio = useRefineTarget(s => s.audio)
  const patch = useRefineTarget(s => s.patchAudio)
  const input = useRef<HTMLInputElement>(null)
  const fix = audio.mode === 'fix'
  const addRefs = async (files: File[]) => {
    if (!files.length || uploading) return
    if (files.length + audio.refs.length > 3 || files.some(f => !AUDIO_REF_FILE.test(f.name))) {
      toast.error(t('Выберите до трёх доступных аудиофайлов.'))
      return
    }
    setUploading(true)
    try {
      for (const file of files) {
        const { path } = await uploadInputFile(file)
        const refs = useRefineTarget.getState().audio.refs
        if (refs.length < 3) patch({ refs: [...refs, { path, name: file.name }] })
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setUploading(false)
    }
  }

  return <>
    <div className="space-y-2">
      <Segmented<AudioMode> label={t('Режим звука')} value={audio.mode} mode="refine"
        onChange={mode => patch({ mode })} options={[
          { value: 'fix', label: t('Улучшить звук') },
          { value: 'voice-over', label: t('Новая озвучка') },
        ]} />
      <p className="text-xs leading-relaxed text-muted-foreground">
        {fix ? t('H3 переработает исходный звук. Чем выше глубина, тем сильнее могут измениться голос и слова.')
          : t('H3 создаст дорожку по видео и описанию. Исходный звук не используется.')}
      </p>
      {fix && <SettingSlider label={t('Глубина перезаписи')} min={10} max={95} step={5}
        value={Math.round(audio.denoise * 100)} formatValue={v => `${v}%`} onChange={v => patch({ denoise: v / 100 })} />}
    </div>
    <div className="space-y-2">
      <Label htmlFor="refine-sound-prompt" className="text-xs font-medium text-muted-foreground">
        {fix ? t('Промпт для звука (необязательно)') : t('Промпт для звука (обязательно)')}
      </Label>
      <textarea id="refine-sound-prompt" required={!fix} rows={3} value={audio.prompt}
        onChange={e => patch({ prompt: e.target.value })}
        placeholder={fix ? t('Например: сохранить голос, приглушить шум ветра') : t('Например: хруст снега под ногами, вдали лает собака')}
        className="block w-full resize-y min-h-20 rounded-lg border border-border bg-[var(--surface-2)] px-3 py-2 text-sm placeholder:text-muted-foreground focus-visible:outline-mode" />
      <div className="flex flex-wrap items-center justify-between gap-2" onDragOver={e => e.preventDefault()}
        onDrop={e => { e.preventDefault(); void addRefs(Array.from(e.dataTransfer.files)) }}>
        <span className="text-xs text-muted-foreground">{t('Аудиореференсы')} · {audio.refs.length}/3</span>
        <button type="button" disabled={uploading || audio.refs.length >= 3} onClick={() => input.current?.click()}
          className="inline-flex items-center gap-1 text-xs font-medium text-mode disabled:opacity-50 hover:underline">
          <PlusIcon className="size-3.5" />{uploading ? t('загрузка…') : t('Добавить аудио')}
        </button>
        <input type="file" ref={input} className="hidden" multiple accept=".mp3,.wav,.ogg,.m4a,.flac,.opus,.aac"
          onChange={e => { void addRefs(Array.from(e.target.files ?? [])); e.target.value = '' }} />
      </div>
      {audio.refs.map((ref, i) => (
        <div key={`${i}:${ref.path}`} className="space-y-1.5 rounded-lg bg-[var(--surface-2)] p-2">
          <div className="flex items-center gap-2 text-xs">
            <span className="shrink-0 text-mode">{`<Audio ${i + 1}>`}</span>
            <span className="flex-1 truncate" title={ref.name}>{ref.name}</span>
            <button type="button" className="p-1 text-muted-foreground hover:text-foreground" aria-label={`${t('Убрать')}: ${ref.name}`}
              onClick={() => patch({ refs: audio.refs.filter((_, idx) => idx !== i) })}><XIcon className="size-4" /></button>
          </div>
          <audio controls preload="metadata" aria-label={ref.name} className="h-8 w-full" src={`/api/comfy/file?type=input&filename=${encodeURIComponent(ref.path)}`} />
        </div>
      ))}
    </div>
    <div className="space-y-3">
      <SettingSlider label={t('Шаги')} min={2} max={30} step={1} value={audio.steps} onChange={steps => patch({ steps })}
        labelTitle={t('Начните с 6 шагов. Чем больше шагов, тем дольше обрабатывается звук.')} />
      <div className="space-y-1.5">
        <Label className="text-xs text-muted-foreground" title={t('Способ расчёта звука. Для первого раза оставьте Euler. Heun обычно работает дольше.')}>{t('Сэмплер')}</Label>
        <Segmented mode="refine" label={t('Сэмплер')} value={audio.sampler} onChange={sampler => patch({ sampler })}
          options={AUDIO_SAMPLERS.map(value => ({ value, label: { euler: 'Euler', heun: 'Heun', res_multistep: 'Res multistep' }[value] }))} />
      </div>
      <label className="flex items-center gap-2 text-xs cursor-pointer">
        <input type="checkbox" className="size-4 accent-mode" checked={audio.cache} onChange={e => patch({ cache: e.target.checked })} />
        {t('Кэш видео в ОЗУ (экспериментально)')}
      </label>
      {audio.cache && <p className="text-xs leading-relaxed text-muted-foreground">
        {t('Кэш может ускорить обработку и изменить звучание. При нехватке памяти и с Veda, Sol-Attn или Bounded Attention он пропускается.')}
      </p>}
      <p className="text-xs leading-relaxed text-muted-foreground">{t('Результат — отдельный MP4. Кадры и частота кадров сохранятся.')}</p>
    </div>
  </>
}
