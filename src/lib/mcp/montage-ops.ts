/** (правка 1453) Операции над рабочей копией документа внутри mutateState.
 * Время at — от начала монтажа; trimEnd у V1 — точка выхода, у V2+/A — хвост. */
import {
  MONTAGE_LIMITS, audioTimelineLen, layerTimelineLen, newMontageKey, normalizeMontageDoc,
  shotEffRange, shotTimelineLen, type MontageAudioClip, type MontageDoc, type MontageLayerClip, type MontageShot,
} from '../montage-model'

type Video = MontageShot | MontageLayerClip
type Clip = Video | MontageAudioClip
type Destination = { position?: number; at?: number; track?: number }
const ms = (n: number) => Math.round(n * 1000) / 1000

export function shotStart(doc: MontageDoc, index: number) {
  let t = 0
  for (let i = 0; i < index; i++) t += (doc.shots[i].gap || 0) + shotTimelineLen(doc.shots[i])
  return ms(t + (doc.shots[index]?.gap || 0))
}

export function videoRange(doc: MontageDoc, src: Video) {
  if ('at' in src) return { at: src.at, trimStart: src.trimStart, trimEnd: src.trimEnd }
  const range = shotEffRange(src)
  return { at: shotStart(doc, doc.shots.indexOf(src)), trimStart: range.start, trimEnd: ms(Math.max(0, src.duration - range.end)) }
}

export function checkDetach(src: { speed?: number | null; hasAudio?: boolean | null; audioClipKey?: string }) {
  if (src.audioClipKey) throw new Error('Звук уже на отдельной дорожке')
  if (src.hasAudio === false) throw new Error('В видео нет звуковой дорожки')
  if ((src.speed ?? 1) !== 1) throw new Error('Отделять звук можно только при скорости 1×. При другой скорости оставьте встроенный звук.')
}

export function audioTrack(doc: MontageDoc, at: number, duration: number) {
  for (let track = 1; track <= MONTAGE_LIMITS.tracks; track++) {
    if (!doc.audios.some(a => a.track === track && a.at < at + duration - 0.001 && a.at + audioTimelineLen(a) > at + 0.001)) return track
  }
  throw new Error('Нет свободной аудиодорожки для этого интервала')
}

export function ownerOf(doc: MontageDoc, key: string) {
  return doc.shots.find(s => s.audioClipKey === key) ?? doc.layers.find(l => l.audioClipKey === key)
}

export function linkedAudio(doc: MontageDoc, video: Video) {
  return video.audioClipKey ? doc.audios.find(a => a.key === video.audioClipKey) : undefined
}

function link(video: Video, audio: MontageAudioClip) {
  video.audioClipKey = audio.key
  video.muted = true
  delete audio.fromLayerKey
  delete audio.fromShotKey
  if ('at' in video) audio.fromLayerKey = video.key
  else audio.fromShotKey = video.key
}

export function unlinkAudio(doc: MontageDoc, audio: MontageAudioClip) {
  const owner = ownerOf(doc, audio.key)
  if (owner) delete owner.audioClipKey // встроенный звук остаётся выключенным
  delete audio.fromShotKey
  delete audio.fromLayerKey
}

export function attachAudio(doc: MontageDoc, video: Video, audio: MontageAudioClip) {
  checkDetach(video)
  if (!video.duration) throw new Error('Не удалось определить длительность видео')
  video.hasAudio = true
  link(video, audio)
  Object.assign(audio, videoRange(doc, video))
}

/** Повторяем синхронизацию вкладки и при закрытой монтажке. Не двигаем
 * независимый звук, даже если в старом документе сохранился fromShotKey. */
export function syncMontage(doc: MontageDoc): MontageDoc {
  // Старый keep_source_audio записывал from* и у независимых копий. Вкладка
  // использует эти поля для группового удаления, поэтому убираем ложную связь.
  for (const audio of doc.audios) {
    if ((audio.fromShotKey || audio.fromLayerKey) && !ownerOf(doc, audio.key)) {
      delete audio.fromShotKey
      delete audio.fromLayerKey
    }
  }
  for (const video of [...doc.shots, ...doc.layers]) {
    const audio = linkedAudio(doc, video)
    if (!audio || !video.duration || (video.speed ?? 1) !== 1) continue
    link(video, audio)
    Object.assign(audio, videoRange(doc, video))
  }
  doc.audioTracks = Math.min(MONTAGE_LIMITS.tracks, Math.max(doc.audioTracks, ...doc.audios.map(a => a.track)))
  doc.layerTracks = Math.min(MONTAGE_LIMITS.tracks, Math.max(doc.layerTracks, ...doc.layers.map(l => l.track)))
  return doc
}

export const loadMontage = (raw: unknown) => syncMontage(normalizeMontageDoc(raw))

export function updateLinkedSound(doc: MontageDoc, video: Video, patch: {
  muted?: boolean | null; vol?: number | null; fade_in?: number | null; fade_out?: number | null
}) {
  const audio = linkedAudio(doc, video)
  if (!audio) return
  if ((video.speed ?? 1) !== 1) throw new Error('Сначала удалите связанный аудиоклип, чтобы вернуть встроенный звук, или отвяжите через unlink=true')
  if (patch.muted !== undefined) audio.muted = patch.muted === true
  if (patch.vol !== undefined) audio.vol = (patch.vol ?? 1) * 100
  if (patch.fade_in !== undefined) audio.fadeIn = patch.fade_in ?? 0
  if (patch.fade_out !== undefined) audio.fadeOut = patch.fade_out ?? 0
  video.muted = true
}

function find(doc: MontageDoc, key: string): Clip {
  const clip = [...doc.shots, ...doc.layers, ...doc.audios].find(c => c.key === key)
  if (!clip) throw new Error(`Клип «${key}» не найден. Сверьтесь с studio_get_montage`)
  return clip
}

function room(doc: MontageDoc, list: 'shots' | 'layers' | 'audios') {
  if (doc[list].length >= MONTAGE_LIMITS[list]) throw new Error(`Достигнут лимит ${list}: ${MONTAGE_LIMITS[list]}`)
}

function newAudio(doc: MontageDoc, src: MontageAudioClip) {
  room(doc, 'audios')
  const a = { ...src, key: newMontageKey('aud') }
  delete a.fromLayerKey
  delete a.fromShotKey
  doc.audios.push(a)
  return a
}

function cloneClip(doc: MontageDoc, src: Clip): Clip {
  if ('file' in src) return newAudio(doc, src)
  let copy: Video
  if ('at' in src) {
    room(doc, 'layers')
    copy = { ...src, key: newMontageKey('lay') }
    doc.layers.push(copy)
  } else {
    room(doc, 'shots')
    copy = { ...src, key: newMontageKey('shot'), gap: 0 }
    doc.shots.splice(doc.shots.indexOf(src) + 1, 0, copy)
  }
  const audio = linkedAudio(doc, src)
  if (audio) link(copy, newAudio(doc, audio))
  return copy
}

/** Отдельное редактирование позиции связанного звука только после явного unlink. */
export function requireFreeAudio(doc: MontageDoc, key: string) {
  if (ownerOf(doc, key)) throw new Error('Звук связан с видео. Измените видеоклип или сначала вызовите studio_update_montage_audio с unlink=true.')
}

export function placeClip(doc: MontageDoc, key: string, dest: Destination, duplicate: boolean) {
  const src = find(doc, key)
  const target = duplicate ? cloneClip(doc, src) : src
  if (!('at' in target)) {
    if (dest.track != null || dest.at != null || (!duplicate && dest.position == null)) throw new Error('Для V1 укажите position — индекс с нуля')
    const index = doc.shots.indexOf(target)
    const pos = dest.position ?? index
    if (pos < 0 || pos >= doc.shots.length) throw new Error(`position: от 0 до ${doc.shots.length - 1}`)
    doc.shots.splice(index, 1)
    doc.shots.splice(pos, 0, target)
    return { key: target.key, position: pos, at: shotStart(doc, pos), audio_key: target.audioClipKey ?? null }
  }
  if (dest.position != null || (!duplicate && dest.track == null && dest.at == null)) throw new Error('Для слоя или звука укажите at и/или track')
  if ('file' in target && dest.at != null) requireFreeAudio(doc, target.key)
  const length = 'file' in target ? audioTimelineLen(target) : layerTimelineLen(target)
  target.at = dest.at ?? (duplicate ? ms(target.at + length) : target.at)
  if (target.at > 36_000) throw new Error('Позиция клипа превышает 36 000 секунд')
  target.track = dest.track ?? target.track
  return { key: target.key, at: target.at, track: target.track, audio_key: 'file' in target ? null : target.audioClipKey ?? null }
}

export function splitClip(doc: MontageDoc, key: string, at: number) {
  let left = find(doc, key)
  // Разрез по любому ключу пары даёт две независимые пары.
  if ('file' in left) left = ownerOf(doc, left.key) ?? left
  if (!left.duration) throw new Error('Длительность исходника неизвестна')
  const speed = 'file' in left ? 1 : left.speed ?? 1
  const start = 'at' in left ? left.at : shotStart(doc, doc.shots.indexOf(left))
  if ('at' in left && at > 36_000) throw new Error('Позиция правой части превышает 36 000 секунд')
  const range = 'at' in left ? { start: left.trimStart, end: left.duration - left.trimEnd } : shotEffRange(left)
  const cut = ms(range.start + (at - start) * speed)
  // Не допускаем неявное срабатывание ограничителей shotEffRange и FFmpeg.
  if (cut - range.start < 0.05 * Math.max(1, speed) || range.end - cut < 0.05 * Math.max(1, speed) || cut >= left.duration - 0.05
    || (!('at' in left) && cut > left.duration - 0.1)) throw new Error('Таймкод разреза должен быть внутри клипа, не на краю')
  const right = cloneClip(doc, left)
  if ('at' in left && 'at' in right) {
    left.trimEnd = ms(left.duration - cut)
    right.trimStart = cut
    right.at = ms(at)
  } else if (!('at' in left) && !('at' in right)) {
    left.trimEnd = String(cut)
    right.trimStart = String(cut)
  }
  // Фейды оставляем только на внешних краях, на склейке — без провала звука.
  left.fadeOut = 0
  right.fadeIn = 0
  const a = 'file' in left ? undefined : linkedAudio(doc, left)
  const b = 'file' in right ? undefined : linkedAudio(doc, right)
  if (a && b) { a.fadeOut = 0; b.fadeIn = 0 }
  return { at: ms(at), left_key: left.key, right_key: right.key, left_audio_key: a?.key ?? null, right_audio_key: b?.key ?? null }
}
