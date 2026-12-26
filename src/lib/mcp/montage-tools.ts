/**
 * (правка 1430) MCP-инструменты «Монтажа»: полный таймлайн для сборки агентом.
 *
 * Документ живёт в data/state/montage.json (state-store.ts) — тот же файл, что
 * читает и пишет вкладка «Монтаж» через синхронизацию, поэтому правки агента
 * видны пользователю в реальном времени. Источники клипов — item_id галереи
 * (output) или файлы с диска: видео импортируется через /api/montage/video,
 * звук — через /api/montage/audio (multipart либо из видео шота/слоя).
 * Сборка — синхронный POST /api/montage/render с долгим таймаутом.
 */
import type { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import path from 'node:path'
import { openAsBlob } from 'node:fs'
import { getAppConfig } from '../app-config'
import {
  MONTAGE_LIMITS,
  audioTimelineLen,
  buildMontageRenderBody,
  clamp01,
  hasMontageContent,
  hasMontageFx,
  layerTimelineLen,
  montageAudioUrl,
  montageDurationSec,
  montageFileUrl,
  newMontageKey,
  normalizeMontageDoc,
  normalizeMontageFx,
  normalizeMontageSeq,
  shotEffRange,
  shotTimelineLen,
  type MontageAudioClip,
  type MontageDoc,
  type MontageFx,
  type MontageLayerClip,
  type MontageSeq,
  type MontageShot,
} from '../montage-model'
import { probeHasAudio, probeVideoFile } from '../video-probe'
import { getStudioBaseUrl } from './config'
import { fetchStudioBinary, studioPost, studioUpload } from './internal-api'
import { recordMcpActivity } from './jobs'
import { makeGalleryItemId, resolveGalleryFile, resolveReference } from './media'
import { loadState, mutateState } from './state-access'
import {
  DESTRUCTIVE_ANNOTATIONS,
  READ_ANNOTATIONS,
  WRITE_ANNOTATIONS,
  jsonResult,
  runTool,
  sec3,
  type Payload,
  type ToolImage,
} from './tool-utils'

/* ── Источники файлов ── */

interface VideoSource {
  filename: string
  subfolder: string
  url: string
  absPath: string | null
  hasAudio: boolean | null
  item_id: string | null
}

/** Длительность видео для полей клипа; 0, если ffprobe не справился. */
async function probeDurationSec(absPath: string): Promise<number> {
  try {
    const pr = await probeVideoFile(absPath)
    return Number.isFinite(pr.durationSec) && pr.durationSec > 0 ? pr.durationSec : 0
  } catch {
    return 0
  }
}

/**
 * Разобрать источник видео: item_id галереи (файл уже в output) или файл с
 * диска (копируется в output через /api/montage/video, как импорт UI).
 */
async function resolveVideoSource(input: { item_id?: string; file?: string }): Promise<VideoSource> {
  if (input.item_id) {
    const info = resolveGalleryFile(input.item_id)
    if (info.kind !== 'video') {
      throw new Error(`«${info.filename}» не видео — на таймлайн нужен видеофайл (mp4, mov, webm, mkv, …)`)
    }
    return {
      filename: info.filename,
      subfolder: info.subfolder,
      url: montageFileUrl(info.filename, info.subfolder),
      absPath: info.absPath,
      hasAudio: await probeHasAudio(info.absPath),
      item_id: info.itemId,
    }
  }
  if (input.file) {
    const ref = resolveReference(input.file)
    if (ref.kind !== 'video') {
      throw new Error(`«${ref.filename}» не видео — на таймлайн нужен видеофайл (mp4, mov, webm, mkv, …)`)
    }
    const blob = await openAsBlob(ref.absPath)
    const form = new FormData()
    form.append('file', blob, ref.filename)
    const res = await studioUpload<{ filename?: string; subfolder?: string; url?: string; hasAudio?: boolean | null }>(
      '/api/montage/video',
      form,
      10 * 60_000,
    )
    const filename = typeof res?.filename === 'string' ? res.filename : ''
    if (!filename) throw new Error('Импорт видео не вернул имя файла')
    const subfolder = typeof res.subfolder === 'string' ? res.subfolder : ''
    const outputDir = path.resolve(getAppConfig().outputDir)
    return {
      filename,
      subfolder,
      url: typeof res.url === 'string' ? res.url : montageFileUrl(filename, subfolder),
      absPath: path.join(outputDir, ...(subfolder ? subfolder.split('/').filter(Boolean) : []), filename),
      hasAudio: res.hasAudio === true ? true : res.hasAudio === false ? false : null,
      item_id: makeGalleryItemId(subfolder, filename),
    }
  }
  throw new Error('Укажите item_id работы галереи или file — абсолютный путь (file://…) к видео на диске')
}

interface ImportedAudio {
  file: string
  name: string
  duration: number
  url: string
}

/** Аудиофайл с диска → /api/montage/audio (копируется в .montage-audio). */
async function importAudioFile(file: string): Promise<ImportedAudio> {
  const ref = resolveReference(file)
  if (ref.kind !== 'audio') {
    throw new Error(`«${ref.filename}» не аудио — нужны wav, mp3, flac, ogg, m4a, aac, opus`)
  }
  const blob = await openAsBlob(ref.absPath)
  const form = new FormData()
  form.append('file', blob, ref.filename)
  const res = await studioUpload<{ file?: string; name?: string; duration?: number; url?: string }>(
    '/api/montage/audio',
    form,
    10 * 60_000,
  )
  const imported = typeof res?.file === 'string' ? res.file : ''
  if (!imported) throw new Error('Импорт аудио не вернул имя файла')
  return {
    file: imported,
    name: typeof res.name === 'string' ? res.name : ref.filename.replace(/\.[^.]+$/, ''),
    duration: Number.isFinite(Number(res.duration)) ? Math.max(0, Number(res.duration)) : 0,
    url: typeof res.url === 'string' ? res.url : montageAudioUrl(imported),
  }
}

/** Звук из видео шота/слоя → /api/montage/audio {fromVideo} (как Detach Audio). */
async function extractAudioFromVideo(name: string, subfolder: string): Promise<ImportedAudio> {
  const res = await studioPost<{ file?: string; name?: string; duration?: number; url?: string }>(
    '/api/montage/audio',
    { fromVideo: { name, subfolder: subfolder || undefined } },
    5 * 60_000,
  )
  const file = typeof res?.file === 'string' ? res.file : ''
  if (!file) throw new Error('Не удалось отделить звук от видео')
  return {
    file,
    name: typeof res.name === 'string' ? res.name : name.replace(/\.[^.]+$/, ''),
    duration: Number.isFinite(Number(res.duration)) ? Math.max(0, Number(res.duration)) : 0,
    url: typeof res.url === 'string' ? res.url : montageAudioUrl(file),
  }
}

/** Позиция клипа на основной дорожке после `idx` шотов (как offset в seq UI). */
function baseTimelineAt(doc: MontageDoc, idx: number): number {
  let acc = 0
  for (let i = 0; i < idx && i < doc.shots.length; i += 1) {
    const s = doc.shots[i]
    acc += (typeof s.gap === 'number' && Number.isFinite(s.gap) ? Math.max(0, s.gap) : 0) + shotTimelineLen(s)
  }
  return Math.round(acc * 1000) / 1000
}

/* ── Схемы общих полей клипов ── */

const fxSchema = z.object({
  flip_h: z.boolean().optional().describe('Отразить по горизонтали'),
  flip_v: z.boolean().optional().describe('Отразить по вертикали'),
  bright: z.number().min(-0.5).max(0.5).optional().describe('Яркость, −0.5…0.5'),
  contrast: z.number().min(-0.5).max(0.5).optional().describe('Контраст, −0.5…0.5'),
  sat: z.number().min(0).max(2).optional().describe('Насыщенность, 0…2 (1 — как есть)'),
  temp: z.number().min(-100).max(100).optional().describe('Температура, −100…100'),
  hue: z.number().min(-180).max(180).optional().describe('Оттенок, −180…180'),
  dispersion: z.number().min(0).max(20).optional().describe('Дисперсия (хроматическое расхождение)'),
  dispersion_mask: z.number().min(0).max(90).optional().describe('Маска дисперсии, 0…90'),
  grain: z.number().min(0).max(100).optional().describe('Зерно, 0…100'),
  curves: z
    .union([
      z.array(z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)])),
      z.array(z.number().min(0).max(1)).length(3),
    ])
    .optional()
    .describe('Кривые: точки [x,y] либо тройка [r,g,b] для общей кривой'),
  bypass: z.boolean().optional().describe('Обойти все эффекты'),
})

/** snake_case-набор инструмента → внутренняя fx-модуль. clear — «снять эффекты». */
function mapFx(raw: z.infer<typeof fxSchema> | null | undefined): { value?: MontageFx; clear?: boolean } {
  if (raw === undefined) return {}
  if (raw === null) return { clear: true }
  const r: Record<string, unknown> = {}
  if (raw.flip_h !== undefined) r.flipH = raw.flip_h
  if (raw.flip_v !== undefined) r.flipV = raw.flip_v
  if (raw.bright !== undefined) r.bright = raw.bright
  if (raw.contrast !== undefined) r.contrast = raw.contrast
  if (raw.sat !== undefined) r.sat = raw.sat
  if (raw.temp !== undefined) r.temp = raw.temp
  if (raw.hue !== undefined) r.hue = raw.hue
  if (raw.dispersion !== undefined) r.dispersion = raw.dispersion
  if (raw.dispersion_mask !== undefined) r.dispersionMask = raw.dispersion_mask
  if (raw.grain !== undefined) r.grain = raw.grain
  if (raw.curves !== undefined) r.curves = raw.curves
  if (raw.bypass !== undefined) r.bypass = raw.bypass
  return { value: normalizeMontageFx(r) }
}

const trimSchema = z
  .union([z.number().min(0), z.string().max(20)])
  .nullable()
  .optional()
  .describe('Секунды подрезки (число или строка); null/"" — снять; без параметра — не менять')

function trimValue(raw: z.infer<typeof trimSchema>): string | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return ''
  return String(raw).trim()
}

/** Числовой параметр «не менять / снять / задать». */
const numOpt = (lo: number, hi: number, describe: string) =>
  z.number().min(lo).max(hi).nullable().optional().describe(describe)

const FIT_VALUES = ['stretch', 'cover', 'contain', 'blur'] as const

/* ── Сводка документа ── */

function shotSummary(s: MontageShot): Payload {
  const r = shotEffRange(s)
  const out: Payload = {
    key: s.key,
    name: s.name,
    filename: s.filename,
    subfolder: s.subfolder || null,
    item_id: makeGalleryItemId(s.subfolder, s.filename),
    duration: sec3(s.duration),
    trim_start: s.trimStart || null,
    trim_end: s.trimEnd || null,
    eff_start: sec3(r.start),
    eff_end: sec3(r.end),
    timeline_len: sec3(shotTimelineLen(s)),
    speed: s.speed ?? 1,
    gap: s.gap ?? 0,
    vol: s.vol ?? 1,
    muted: s.muted === true,
    has_audio: s.hasAudio ?? null,
    audio_clip_key: s.audioClipKey ?? null,
    url: `${getStudioBaseUrl()}${s.url}`,
  }
  if (hasMontageFx(s.fx)) out.fx = s.fx
  return out
}

function layerSummary(l: MontageLayerClip): Payload {
  const out: Payload = {
    key: l.key,
    name: l.name,
    filename: l.filename,
    subfolder: l.subfolder || null,
    item_id: makeGalleryItemId(l.subfolder || '', l.filename),
    at: sec3(l.at),
    track: l.track,
    duration: sec3(l.duration),
    timeline_len: sec3(layerTimelineLen(l)),
    trim_start: l.trimStart,
    trim_end: l.trimEnd,
    speed: l.speed,
    fit: l.fit,
    hidden: l.hidden === true,
    vol: l.vol ?? 1,
    muted: l.muted === true,
    audio_clip_key: l.audioClipKey ?? null,
    url: `${getStudioBaseUrl()}${l.url}`,
  }
  if (hasMontageFx(l.fx)) out.fx = l.fx
  return out
}

function audioSummary(a: MontageAudioClip): Payload {
  return {
    key: a.key,
    name: a.name,
    file: a.file,
    at: sec3(a.at),
    track: a.track,
    duration: sec3(a.duration),
    timeline_len: sec3(audioTimelineLen(a)),
    trim_start: a.trimStart,
    trim_end: a.trimEnd,
    vol: a.vol,
    fade_in: a.fadeIn,
    fade_out: a.fadeOut,
    muted: a.muted === true,
    from_shot_key: a.fromShotKey ?? null,
    from_layer_key: a.fromLayerKey ?? null,
    url: `${getStudioBaseUrl()}${a.url}`,
  }
}

function montageSummary(doc: MontageDoc, revision: number, updatedAt: number | null): Payload {
  return {
    revision,
    updated_at: updatedAt,
    counts: {
      shots: doc.shots.length,
      layers: doc.layers.length,
      audios: doc.audios.length,
      layer_tracks: doc.layerTracks,
      audio_tracks: doc.audioTracks,
    },
    duration_sec: montageDurationSec(doc),
    sequence: doc.seq,
    selected_key: doc.selectedKey,
    master_volume: doc.masterVol,
    muted: doc.muted,
    loop: doc.loop,
    limits: MONTAGE_LIMITS,
    shots: doc.shots.map(shotSummary),
    layers: doc.layers.map(layerSummary),
    audios: doc.audios.map(audioSummary),
  }
}

/* ── Регистрация ── */

export function registerMontageTools(server: McpServer): void {
  server.registerTool(
    'studio_get_montage',
    {
      title: 'Состояние монтажа',
      description:
        'Текущий таймлайн «Монтажа»: шоты, видео-слои и аудиоклипы с ключами (key), длительностями и позициями, параметры сборки и общая длина шкалы. key нужен для update/remove. Начните с него, прежде чем менять монтаж.',
      inputSchema: z.object({}),
      annotations: READ_ANNOTATIONS,
    },
    async () =>
      runTool(() => {
        const loaded = loadState('montage', normalizeMontageDoc)
        return jsonResult(montageSummary(loaded.data, loaded.revision, loaded.updated_at))
      }),
  )

  server.registerTool(
    'studio_add_montage_shot',
    {
      title: 'Добавить шот',
      description:
        'Клип на основную дорожку (V1). Источник — item_id галереи или видеофайл с диска (копируется в output). Подрезка, скорость, пауза перед клипом, громкость, фейды и эффекты — как на вкладке. detach_audio=true отделит звук на аудиодорожку (как Detach Audio у Resolve). Возвращает key клипа.',
      inputSchema: z.object({
        item_id: z.string().optional().describe('item_id видео из studio_list_gallery'),
        file: z.string().optional().describe('Абсолютный путь (или file://…) к видео на диске'),
        position: z.number().int().min(0).optional().describe('Индекс вставки; по умолчанию — в конец'),
        name: z.string().max(200).optional().describe('Отображаемое имя клипа'),
        trim_start: z.number().min(0).optional().describe('Подрезка начала, сек'),
        trim_end: z.number().min(0).optional().describe('Подрезка конца, сек'),
        speed: numOpt(0.25, 4, 'Скорость 0.25…4'),
        gap: numOpt(0, 60, 'Пауза перед клипом, сек'),
        vol: numOpt(0, 1, 'Громкость клипа 0…1'),
        fade_in: numOpt(0, 30, 'Плавный вход, сек'),
        fade_out: numOpt(0, 30, 'Плавный выход, сек'),
        muted: z.boolean().optional().describe('Без звука'),
        fx: fxSchema.nullable().optional().describe('Эффекты клипа; null — снять'),
        detach_audio: z.boolean().optional().describe('Отделить звук на отдельную аудиодорожку'),
      }),
      annotations: WRITE_ANNOTATIONS,
    },
    async (args) =>
      runTool(async () => {
        const source = await resolveVideoSource(args)
        const duration = source.absPath ? sec3(await probeDurationSec(source.absPath)) : 0
        // Отделение звука — до записи документа: тот же /api/montage/audio, что у UI.
        let detached: ImportedAudio | null = null
        if (args.detach_audio === true && source.hasAudio !== false) {
          detached = await extractAudioFromVideo(source.filename, source.subfolder)
        }
        const key = newMontageKey('shot')
        const audioKey = detached ? newMontageKey('aud') : null
        const outcome = await mutateState<MontageDoc, Payload>('montage', normalizeMontageDoc, (doc) => {
          if (doc.shots.length >= MONTAGE_LIMITS.shots) {
            throw new Error(`Максимум ${MONTAGE_LIMITS.shots} шотов на таймлайне`)
          }
          const shot: MontageShot = {
            key,
            filename: source.filename,
            subfolder: source.subfolder,
            url: source.url,
            name: args.name || source.filename.replace(/\.[^.]+$/, ''),
            trimStart: args.trim_start != null ? String(args.trim_start) : '',
            trimEnd: args.trim_end != null ? String(args.trim_end) : '',
            duration,
          }
          if (args.speed != null) shot.speed = args.speed
          if (args.gap != null) shot.gap = Math.max(0, args.gap)
          if (args.vol != null) shot.vol = args.vol
          if (args.fade_in != null) shot.fadeIn = args.fade_in
          if (args.fade_out != null) shot.fadeOut = args.fade_out
          if (args.muted === true) shot.muted = true
          if (source.hasAudio !== null) shot.hasAudio = source.hasAudio
          const fx = mapFx(args.fx)
          if (fx.value) shot.fx = fx.value

          const idx = args.position == null ? doc.shots.length : Math.max(0, Math.min(args.position, doc.shots.length))
          const shots = [...doc.shots]
          shots.splice(idx, 0, shot)

          let audios = doc.audios
          if (detached && audioKey) {
            const clip: MontageAudioClip = {
              key: audioKey,
              file: detached.file,
              name: detached.name,
              url: detached.url,
              at: baseTimelineAt(doc, idx),
              track: doc.audioTracks,
              trimStart: 0,
              trimEnd: 0,
              vol: 100,
              fadeIn: 0,
              fadeOut: 0,
              duration: detached.duration,
              fromShotKey: key,
            }
            audios = [...audios, clip]
            shot.muted = true
            shot.audioClipKey = audioKey
            shot.hasAudio = true
          }
          return {
            data: { ...doc, shots, audios, selectedKey: key },
            result: { key, audio_key: audioKey, position: idx, duration_sec: duration },
          }
        })
        recordMcpActivity({
          message: `Монтаж: шот «${args.name || source.filename}» добавлен`,
          description: detached
            ? `Звук отделён на дорожку A${outcome.data.audios[outcome.data.audios.length - 1]?.track ?? 1}`
            : undefined,
          tab: 'montage',
        })
        return jsonResult({ ...outcome.result, revision: outcome.revision })
      }),
  )

  server.registerTool(
    'studio_update_montage_shot',
    {
      title: 'Изменить шот',
      description:
        'Правка клипа основной дорожки по key (studio_get_montage): имя, подрезка, скорость, пауза, громкость, фейды, mute и эффекты. Переданные поля заменяются, остальные не трогаются; null у числового поля — снять значение.',
      inputSchema: z.object({
        key: z.string().min(1).describe('key шота из studio_get_montage'),
        name: z.string().max(200).optional().describe('Отображаемое имя клипа'),
        trim_start: trimSchema,
        trim_end: trimSchema,
        speed: numOpt(0.25, 4, 'Скорость 0.25…4; null — 1×'),
        gap: numOpt(0, 60, 'Пауза перед клипом, сек'),
        vol: numOpt(0, 1, 'Громкость клипа 0…1'),
        fade_in: numOpt(0, 30, 'Плавный вход, сек'),
        fade_out: numOpt(0, 30, 'Плавный выход, сек'),
        muted: z.boolean().nullable().optional().describe('Без звука; null — вернуть звук'),
        fx: fxSchema.nullable().optional().describe('Эффекты; null — снять'),
      }),
      annotations: WRITE_ANNOTATIONS,
    },
    async (args) =>
      runTool(async () => {
        const outcome = await mutateState<MontageDoc, Payload>('montage', normalizeMontageDoc, (doc) => {
          const idx = doc.shots.findIndex((s) => s.key === args.key)
          if (idx < 0) throw new Error(`Шот «${args.key}» не найден — сверьтесь со studio_get_montage`)
          const next: MontageShot = { ...doc.shots[idx] }
          if (args.name !== undefined) next.name = args.name
          const ts = trimValue(args.trim_start)
          if (ts !== undefined) next.trimStart = ts
          const te = trimValue(args.trim_end)
          if (te !== undefined) next.trimEnd = te
          if (args.speed !== undefined) { if (args.speed === null) delete next.speed; else next.speed = args.speed }
          if (args.gap !== undefined) { if (args.gap === null) delete next.gap; else next.gap = Math.max(0, args.gap) }
          if (args.vol !== undefined) { if (args.vol === null) delete next.vol; else next.vol = args.vol }
          if (args.fade_in !== undefined) { if (args.fade_in === null) delete next.fadeIn; else next.fadeIn = args.fade_in }
          if (args.fade_out !== undefined) { if (args.fade_out === null) delete next.fadeOut; else next.fadeOut = args.fade_out }
          if (args.muted !== undefined) { if (args.muted === null || args.muted === false) next.muted = false; else next.muted = true }
          if (args.fx !== undefined) {
            const fx = mapFx(args.fx)
            if (fx.clear) delete next.fx
            else if (fx.value) next.fx = fx.value
          }
          const shots = [...doc.shots]
          shots[idx] = next
          return { data: { ...doc, shots }, result: { key: args.key } }
        })
        const updated = outcome.data.shots.find((s) => s.key === args.key)
        recordMcpActivity({ message: `Монтаж: шот «${updated?.name ?? args.key}» изменён`, tab: 'montage' })
        return jsonResult({ key: args.key, revision: outcome.revision, shot: updated ? shotSummary(updated) : null })
      }),
  )

  server.registerTool(
    'studio_add_montage_layer',
    {
      title: 'Добавить видео-слой',
      description:
        'Наложение (V2+) поверх основной дорожки: позиция на шкале (сек), дорожка, подрезка, скорость и вписывание (fit: stretch/cover/contain/blur, по умолчанию contain — без обрезки). Источник — item_id галереи или видео с диска.',
      inputSchema: z.object({
        item_id: z.string().optional().describe('item_id видео из studio_list_gallery'),
        file: z.string().optional().describe('Абсолютный путь (или file://…) к видео на диске'),
        at: numOpt(0, 36_000, 'Позиция начала на шкале, сек; по умолчанию 0'),
        track: z.number().int().min(1).max(MONTAGE_LIMITS.tracks).optional().describe('Номер дорожки V; по умолчанию — текущее число дорожек'),
        name: z.string().max(200).optional().describe('Отображаемое имя клипа'),
        trim_start: z.number().min(0).optional().describe('Подрезка начала, сек'),
        trim_end: z.number().min(0).optional().describe('Подрезка конца, сек'),
        speed: numOpt(0.25, 4, 'Скорость 0.25…4'),
        fit: z.enum(FIT_VALUES).optional().describe('Вписывание кадра; по умолчанию contain'),
        hidden: z.boolean().optional().describe('Скрыть слой (в сборку не попадёт)'),
        vol: numOpt(0, 1, 'Громкость звука слоя 0…1'),
        fade_in: numOpt(0, 30, 'Плавный вход, сек'),
        fade_out: numOpt(0, 30, 'Плавный выход, сек'),
        muted: z.boolean().optional().describe('Без звука'),
        fx: fxSchema.nullable().optional().describe('Эффекты клипа; null — снять'),
      }),
      annotations: WRITE_ANNOTATIONS,
    },
    async (args) =>
      runTool(async () => {
        const source = await resolveVideoSource(args)
        const duration = source.absPath ? sec3(await probeDurationSec(source.absPath)) : 0
        const key = newMontageKey('lay')
        const outcome = await mutateState<MontageDoc, Payload>('montage', normalizeMontageDoc, (doc) => {
          if (doc.layers.length >= MONTAGE_LIMITS.layers) {
            throw new Error(`Не более ${MONTAGE_LIMITS.layers} клипов видео-слоёв`)
          }
          const track = args.track ?? Math.max(1, doc.layerTracks || 1)
          const clip: MontageLayerClip = {
            key,
            filename: source.filename,
            subfolder: source.subfolder,
            name: args.name || source.filename.replace(/\.[^.]+$/, ''),
            url: source.url,
            at: Math.max(0, args.at ?? 0),
            track,
            trimStart: args.trim_start ?? 0,
            trimEnd: args.trim_end ?? 0,
            speed: args.speed ?? 1,
            fit: args.fit ?? 'contain',
            duration,
          }
          if (args.hidden === true) clip.hidden = true
          if (args.vol != null) clip.vol = args.vol
          if (args.fade_in != null) clip.fadeIn = args.fade_in
          if (args.fade_out != null) clip.fadeOut = args.fade_out
          if (args.muted === true) clip.muted = true
          if (source.hasAudio !== null) clip.hasAudio = source.hasAudio
          const fx = mapFx(args.fx)
          if (fx.value) clip.fx = fx.value
          return {
            data: {
              ...doc,
              layers: [...doc.layers, clip],
              layerTracks: Math.max(doc.layerTracks, track),
              selectedKey: key,
            },
            result: { key, at: sec3(clip.at), track, duration_sec: duration },
          }
        })
        recordMcpActivity({
          message: `Монтаж: видео-слой «${args.name || source.filename}» добавлен`,
          tab: 'montage',
        })
        return jsonResult({ ...outcome.result, revision: outcome.revision })
      }),
  )

  server.registerTool(
    'studio_update_montage_layer',
    {
      title: 'Изменить видео-слой',
      description:
        'Правка клипа видео-слоя по key (studio_get_montage): позиция, дорожка, подрезка, скорость, fit, скрытость, громкость, фейды, mute и эффекты. Переданные поля заменяются, остальные не трогаются.',
      inputSchema: z.object({
        key: z.string().min(1).describe('key слоя из studio_get_montage'),
        at: numOpt(0, 36_000, 'Позиция начала на шкале, сек'),
        track: z.number().int().min(1).max(MONTAGE_LIMITS.tracks).optional().describe('Номер дорожки V'),
        name: z.string().max(200).optional().describe('Отображаемое имя клипа'),
        trim_start: z.number().min(0).nullable().optional().describe('Подрезка начала, сек; null — 0'),
        trim_end: z.number().min(0).nullable().optional().describe('Подрезка конца, сек; null — 0'),
        speed: numOpt(0.25, 4, 'Скорость 0.25…4; null — 1×'),
        fit: z.enum(FIT_VALUES).optional().describe('Вписывание кадра'),
        hidden: z.boolean().nullable().optional().describe('Скрыть/показать слой'),
        vol: numOpt(0, 1, 'Громкость звука слоя 0…1'),
        fade_in: numOpt(0, 30, 'Плавный вход, сек'),
        fade_out: numOpt(0, 30, 'Плавный выход, сек'),
        muted: z.boolean().nullable().optional().describe('Без звука; null — вернуть звук'),
        fx: fxSchema.nullable().optional().describe('Эффекты; null — снять'),
      }),
      annotations: WRITE_ANNOTATIONS,
    },
    async (args) =>
      runTool(async () => {
        const outcome = await mutateState<MontageDoc, Payload>('montage', normalizeMontageDoc, (doc) => {
          const idx = doc.layers.findIndex((l) => l.key === args.key)
          if (idx < 0) throw new Error(`Видео-слой «${args.key}» не найден — сверьтесь со studio_get_montage`)
          const next: MontageLayerClip = { ...doc.layers[idx] }
          if (args.at !== undefined && args.at !== null) next.at = Math.max(0, args.at)
          if (args.track !== undefined) next.track = args.track
          if (args.name !== undefined) next.name = args.name
          if (args.trim_start !== undefined) next.trimStart = args.trim_start ?? 0
          if (args.trim_end !== undefined) next.trimEnd = args.trim_end ?? 0
          if (args.speed !== undefined) { if (args.speed === null) next.speed = 1; else next.speed = args.speed }
          if (args.fit !== undefined) next.fit = args.fit
          if (args.hidden !== undefined) { if (args.hidden === null || args.hidden === false) next.hidden = false; else next.hidden = true }
          if (args.vol !== undefined) { if (args.vol === null) delete next.vol; else next.vol = args.vol }
          if (args.fade_in !== undefined) { if (args.fade_in === null) delete next.fadeIn; else next.fadeIn = args.fade_in }
          if (args.fade_out !== undefined) { if (args.fade_out === null) delete next.fadeOut; else next.fadeOut = args.fade_out }
          if (args.muted !== undefined) { if (args.muted === null || args.muted === false) next.muted = false; else next.muted = true }
          if (args.fx !== undefined) {
            const fx = mapFx(args.fx)
            if (fx.clear) delete next.fx
            else if (fx.value) next.fx = fx.value
          }
          const layers = [...doc.layers]
          layers[idx] = next
          return { data: { ...doc, layers }, result: { key: args.key } }
        })
        const updated = outcome.data.layers.find((l) => l.key === args.key)
        recordMcpActivity({ message: `Монтаж: видео-слой «${updated?.name ?? args.key}» изменён`, tab: 'montage' })
        return jsonResult({ key: args.key, revision: outcome.revision, layer: updated ? layerSummary(updated) : null })
      }),
  )

  server.registerTool(
    'studio_add_montage_audio',
    {
      title: 'Добавить звук',
      description:
        'Аудиоклип на A-дорожку. Ровно один источник: file (аудиофайл с диска — импортируется) либо from_shot_key / from_layer_key (отделить звук видео клипа). По умолчанию источник глушится и связывается с дорожкой (Detach Audio); keep_source_audio=true оставляет звук у клипа. Возвращает key клипа.',
      inputSchema: z.object({
        file: z.string().optional().describe('Абсолютный путь (или file://…) к аудио на диске'),
        from_shot_key: z.string().optional().describe('key шота, из видео которого берётся звук'),
        from_layer_key: z.string().optional().describe('key видео-слоя, из видео которого берётся звук'),
        keep_source_audio: z.boolean().optional().describe('Не глушить источник (звук останется у клипа)'),
        at: numOpt(0, 36_000, 'Позиция начала на шкале, сек; по умолчанию — 0 либо позиция клипа-источника'),
        track: z.number().int().min(1).max(MONTAGE_LIMITS.tracks).optional().describe('Номер A-дорожки'),
        name: z.string().max(200).optional().describe('Отображаемое имя клипа'),
        trim_start: z.number().min(0).optional().describe('Подрезка начала, сек'),
        trim_end: z.number().min(0).optional().describe('Подрезка конца, сек'),
        vol: numOpt(0, 200, 'Громкость в % (100 — как есть)'),
        fade_in: numOpt(0, 30, 'Плавный вход, сек'),
        fade_out: numOpt(0, 30, 'Плавный выход, сек'),
        muted: z.boolean().optional().describe('Без звука'),
      }),
      annotations: WRITE_ANNOTATIONS,
    },
    async (args) =>
      runTool(async () => {
        const sources = [args.file ? 1 : 0, args.from_shot_key ? 1 : 0, args.from_layer_key ? 1 : 0].reduce((a, b) => a + b, 0)
        if (sources !== 1) {
          throw new Error('Укажите ровно один источник: file, from_shot_key или from_layer_key')
        }
        const key = newMontageKey('aud')
        let imported: ImportedAudio
        let sourceInfo: { kind: 'shot' | 'layer'; key: string; filename: string; subfolder: string } | null = null
        if (args.from_shot_key || args.from_layer_key) {
          const loaded = loadState('montage', normalizeMontageDoc)
          const shot = args.from_shot_key ? loaded.data.shots.find((s) => s.key === args.from_shot_key) : null
          const layer = args.from_layer_key ? loaded.data.layers.find((l) => l.key === args.from_layer_key) : null
          const src = shot ?? layer
          if (!src) throw new Error(`Клип-источник «${args.from_shot_key ?? args.from_layer_key}» не найден — сверьтесь со studio_get_montage`)
          if (src.audioClipKey) throw new Error(`Звук клипа «${src.name}» уже на отдельной дорожке`)
          if (src.hasAudio === false) throw new Error(`В видео «${src.name}» нет звуковой дорожки`)
          sourceInfo = { kind: shot ? 'shot' : 'layer', key: src.key, filename: src.filename, subfolder: src.subfolder ?? '' }
          imported = await extractAudioFromVideo(src.filename, src.subfolder ?? '')
        } else {
          imported = await importAudioFile(String(args.file))
        }
        const outcome = await mutateState<MontageDoc, Payload>('montage', normalizeMontageDoc, (doc) => {
          if (doc.audios.length >= MONTAGE_LIMITS.audios) {
            throw new Error(`Не более ${MONTAGE_LIMITS.audios} аудиоклипов`)
          }
          let at = 0
          if (args.at != null) {
            at = Math.max(0, args.at)
          } else if (sourceInfo) {
            const info = sourceInfo
            if (info.kind === 'shot') {
              const i = doc.shots.findIndex((s) => s.key === info.key)
              at = i >= 0 ? baseTimelineAt(doc, i) : 0
            } else {
              at = Math.max(0, doc.layers.find((l) => l.key === info.key)?.at ?? 0)
            }
          }
          const clip: MontageAudioClip = {
            key,
            file: imported.file,
            name: args.name || imported.name,
            url: imported.url,
            at,
            track: args.track ?? doc.audioTracks,
            trimStart: args.trim_start ?? 0,
            trimEnd: args.trim_end ?? 0,
            vol: args.vol ?? 100,
            fadeIn: args.fade_in ?? 0,
            fadeOut: args.fade_out ?? 0,
            duration: imported.duration,
            ...(sourceInfo ? (sourceInfo.kind === 'shot' ? { fromShotKey: sourceInfo.key } : { fromLayerKey: sourceInfo.key }) : {}),
          }
          const audios = [...doc.audios, clip]
          let shots = doc.shots
          let layers = doc.layers
          if (sourceInfo && args.keep_source_audio !== true) {
            if (sourceInfo.kind === 'shot') {
              shots = shots.map((s) =>
                s.key === sourceInfo!.key ? { ...s, muted: true, audioClipKey: key, hasAudio: true } : s,
              )
            } else {
              layers = layers.map((l) =>
                l.key === sourceInfo!.key ? { ...l, muted: true, audioClipKey: key, hasAudio: true } : l,
              )
            }
          }
          return {
            data: { ...doc, shots, layers, audios },
            result: { key, at: sec3(clip.at), track: clip.track, duration_sec: sec3(clip.duration) },
          }
        })
        recordMcpActivity({
          message: `Монтаж: звук «${args.name || imported.name}» добавлен`,
          tab: 'montage',
        })
        return jsonResult({ ...outcome.result, revision: outcome.revision })
      }),
  )

  server.registerTool(
    'studio_update_montage_audio',
    {
      title: 'Изменить звук',
      description:
        'Правка аудиоклипа по key (studio_get_montage): позиция, дорожка, подрезка, громкость (%), фейды, mute. Переданные поля заменяются, остальные не трогаются.',
      inputSchema: z.object({
        key: z.string().min(1).describe('key аудиоклипа из studio_get_montage'),
        at: numOpt(0, 36_000, 'Позиция начала на шкале, сек'),
        track: z.number().int().min(1).max(MONTAGE_LIMITS.tracks).optional().describe('Номер A-дорожки'),
        name: z.string().max(200).optional().describe('Отображаемое имя клипа'),
        trim_start: z.number().min(0).nullable().optional().describe('Подрезка начала, сек; null — 0'),
        trim_end: z.number().min(0).nullable().optional().describe('Подрезка конца, сек; null — 0'),
        vol: numOpt(0, 200, 'Громкость в %; null — 100'),
        fade_in: numOpt(0, 30, 'Плавный вход, сек'),
        fade_out: numOpt(0, 30, 'Плавный выход, сек'),
        muted: z.boolean().nullable().optional().describe('Без звука; null — вернуть звук'),
      }),
      annotations: WRITE_ANNOTATIONS,
    },
    async (args) =>
      runTool(async () => {
        const outcome = await mutateState<MontageDoc, Payload>('montage', normalizeMontageDoc, (doc) => {
          const idx = doc.audios.findIndex((a) => a.key === args.key)
          if (idx < 0) throw new Error(`Аудиоклип «${args.key}» не найден — сверьтесь со studio_get_montage`)
          const next: MontageAudioClip = { ...doc.audios[idx] }
          if (args.at !== undefined && args.at !== null) next.at = Math.max(0, args.at)
          if (args.track !== undefined) next.track = args.track
          if (args.name !== undefined) next.name = args.name
          if (args.trim_start !== undefined) next.trimStart = args.trim_start ?? 0
          if (args.trim_end !== undefined) next.trimEnd = args.trim_end ?? 0
          if (args.vol !== undefined) next.vol = args.vol ?? 100
          if (args.fade_in !== undefined) next.fadeIn = args.fade_in ?? 0
          if (args.fade_out !== undefined) next.fadeOut = args.fade_out ?? 0
          if (args.muted !== undefined) { if (args.muted === null || args.muted === false) next.muted = false; else next.muted = true }
          const audios = [...doc.audios]
          audios[idx] = next
          return { data: { ...doc, audios }, result: { key: args.key } }
        })
        const updated = outcome.data.audios.find((a) => a.key === args.key)
        recordMcpActivity({ message: `Монтаж: звук «${updated?.name ?? args.key}» изменён`, tab: 'montage' })
        return jsonResult({ key: args.key, revision: outcome.revision, audio: updated ? audioSummary(updated) : null })
      }),
  )

  server.registerTool(
    'studio_remove_montage_clip',
    {
      title: 'Удалить клип',
      description:
        'Убрать шот, видео-слой или аудиоклип по key (ищется во всех трёх списках). Клеймо-связи чистятся: удаление шота/слоя забирает приклеенный звук, удаление звука возвращает клипу его собственный звук.',
      inputSchema: z.object({
        key: z.string().min(1).describe('key клипа из studio_get_montage'),
      }),
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    async (args) =>
      runTool(async () => {
        const outcome = await mutateState<MontageDoc, Payload>('montage', normalizeMontageDoc, (doc) => {
          const shotIdx = doc.shots.findIndex((s) => s.key === args.key)
          const layerIdx = doc.layers.findIndex((l) => l.key === args.key)
          const audIdx = doc.audios.findIndex((a) => a.key === args.key)
          if (shotIdx < 0 && layerIdx < 0 && audIdx < 0) {
            throw new Error(`Клип «${args.key}» не найден — сверьтесь со studio_get_montage`)
          }
          let shots = doc.shots
          let layers = doc.layers
          let audios = doc.audios
          const removed: { shots: string[]; layers: string[]; audios: string[] } = { shots: [], layers: [], audios: [] }
          if (shotIdx >= 0) {
            const linked = doc.shots[shotIdx].audioClipKey
            shots = shots.filter((_, i) => i !== shotIdx)
            removed.shots.push(args.key)
            if (linked) {
              audios = audios.filter((a) => a.key !== linked)
              removed.audios.push(linked)
            }
          } else if (layerIdx >= 0) {
            const linked = doc.layers[layerIdx].audioClipKey
            layers = layers.filter((_, i) => i !== layerIdx)
            removed.layers.push(args.key)
            if (linked) {
              audios = audios.filter((a) => a.key !== linked)
              removed.audios.push(linked)
            }
          } else {
            audios = audios.filter((_, i) => i !== audIdx)
            removed.audios.push(args.key)
            // Отделённый звук был частью клипа — возвращаем клипу его звук.
            shots = shots.map((s) => {
              if (s.audioClipKey !== args.key) return s
              const copy = { ...s }
              delete copy.audioClipKey
              copy.muted = false
              return copy
            })
            layers = layers.map((l) => {
              if (l.audioClipKey !== args.key) return l
              const copy = { ...l }
              delete copy.audioClipKey
              copy.muted = false
              return copy
            })
          }
          const selectedKey =
            doc.selectedKey && [removed.shots, removed.layers, removed.audios].some((list) => list.includes(doc.selectedKey!))
              ? null
              : doc.selectedKey
          return { data: { ...doc, shots, layers, audios, selectedKey }, result: removed }
        })
        recordMcpActivity({ message: `Монтаж: клип «${args.key}» удалён`, tab: 'montage' })
        return jsonResult({ removed: outcome.result, revision: outcome.revision })
      }),
  )

  server.registerTool(
    'studio_set_montage_sequence',
    {
      title: 'Параметры сборки',
      description:
        'Настройки выходной последовательности и общих флагов: разрешение (0 — авто из клипов), fps (0 — авто), fit, качество и кодек; master_volume, mute и loop предпросмотра. Только переданные поля меняются.',
      inputSchema: z.object({
        width: z.number().min(0).max(7680).optional().describe('Ширина кадра; 0 — авто'),
        height: z.number().min(0).max(4320).optional().describe('Высота кадра; 0 — авто'),
        fps: z.number().min(0).max(120).optional().describe('Кадров/сек; 0 — авто'),
        fit: z.enum(FIT_VALUES).optional().describe('Вписывание клипов разных размеров'),
        quality: z.enum(['high', 'standard', 'fast']).optional().describe('Качество кодирования'),
        codec: z.enum(['auto', 'cpu', 'gpu']).optional().describe('Кодек: авто / CPU (x264) / GPU (NVENC)'),
        master_volume: z.number().min(0).max(1).optional().describe('Общая громкость 0…1'),
        muted: z.boolean().optional().describe('Тишина предпросмотра'),
        loop: z.boolean().optional().describe('Зациклить предпросмотр'),
      }),
      annotations: WRITE_ANNOTATIONS,
    },
    async (args) =>
      runTool(async () => {
        const outcome = await mutateState<MontageDoc, Payload>('montage', normalizeMontageDoc, (doc) => {
          const seq: MontageSeq = normalizeMontageSeq({
            w: args.width ?? doc.seq.w,
            h: args.height ?? doc.seq.h,
            fps: args.fps ?? doc.seq.fps,
            fit: args.fit ?? doc.seq.fit,
            quality: args.quality ?? doc.seq.quality,
            codec: args.codec ?? doc.seq.codec,
          })
          const next: MontageDoc = { ...doc, seq }
          if (args.master_volume !== undefined) next.masterVol = clamp01(args.master_volume)
          if (args.muted !== undefined) next.muted = args.muted === true
          if (args.loop !== undefined) next.loop = args.loop === true
          return { data: next, result: { sequence: seq } }
        })
        recordMcpActivity({ message: 'Монтаж: параметры сборки изменены', tab: 'montage' })
        return jsonResult({ sequence: outcome.result.sequence, revision: outcome.revision })
      }),
  )

  server.registerTool(
    'studio_render_montage',
    {
      title: 'Собрать результат',
      description:
        'Собрать таймлайн в готовый видеофайл (ffmpeg, как кнопка «Собрать» на вкладке): вырезка, скорости, эффекты, слои, звук. Вызов ждёт завершения — до ~15 минут; пока идёт другая сборка, возвращается отказ 409. Результат — файл в output (item_id) плюс превью-кадр.',
      inputSchema: z.object({
        out_folder: z.string().max(300).optional().describe('Подпапка output для результата; по умолчанию — корень'),
      }),
      annotations: WRITE_ANNOTATIONS,
    },
    async (args) =>
      runTool(async () => {
        const loaded = loadState('montage', normalizeMontageDoc)
        if (!hasMontageContent(loaded.data)) {
          throw new Error('Таймлайн пуст — добавьте шоты через studio_add_montage_shot')
        }
        recordMcpActivity({
          message: 'Монтаж: сборка результата',
          description:
            `Шотов ${loaded.data.shots.length}, слоёв ${loaded.data.layers.length}, аудио ${loaded.data.audios.length}` +
            (args.out_folder ? `, папка «${args.out_folder}»` : ''),
          tab: 'montage',
        })
        const res = await studioPost<{ filename?: string; subfolder?: string; url?: string }>(
          '/api/montage/render',
          buildMontageRenderBody(loaded.data, args.out_folder),
          15 * 60_000,
        )
        const filename = typeof res?.filename === 'string' ? res.filename : ''
        if (!filename) throw new Error('Сборка не вернула имя файла')
        const subfolder = typeof res.subfolder === 'string' ? res.subfolder : ''
        const url = typeof res.url === 'string' ? res.url : montageFileUrl(filename, subfolder)
        const data: Payload = {
          filename,
          subfolder: subfolder || null,
          url: `${getStudioBaseUrl()}${url}`,
          item_id: makeGalleryItemId(subfolder, filename),
        }
        const images: ToolImage[] = []
        const params = new URLSearchParams({ filename, subfolder, type: 'output', width: '640' })
        const preview = await fetchStudioBinary(`/api/comfy/file?${params.toString()}`)
        if (preview) images.push({ data: Buffer.from(preview.bytes).toString('base64'), mimeType: preview.type })
        return jsonResult(data, images)
      }),
  )
}