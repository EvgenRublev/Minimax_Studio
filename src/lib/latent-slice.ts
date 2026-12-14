/**
 * latent-slice (правка 1300) — срезка AV-латента H3 под обрезку видео.
 *
 * Зачем: trim-роут (правка 722) всегда выбрасывал latent_file из сайдкара
 * обрезанного клипа — латент описывал ПОЛНУЮ длину исходника, и lossless-
 * рефайн обрезка молча уходил в VAE-перекодирование mp4. Здесь: если обрезку
 * можно привести к сетке латента, режем сам .latent (байты тензоров, без
 * torch) и обрезанный клип остаётся lossless.
 *
 * Структура видео-латента H3 (comfy/ldm/minimax/model.py, сверено с ядром):
 *   FRAME_PER_TOKEN = (1,4,4,4,4) — 5 токено-шагов покрывают 17 кадров,
 *   фаза повторяется каждые 5 токенов. Токенов T ⇔ кадров F(T):
 *     T = 5M+2  ⇔  F = 17M+5   (grid-проверка resolveSourceLatent, правка 1101)
 *   Кадр, которому соответствует НАЧАЛО токена t (для t>0): 4t−3.
 *
 * Ключевое: срез [t0, t0+T') остаётся ВАЛИДНЫМ латентом ровно тогда, когда
 * t0 ≡ 0 (mod 5): тогда и в исходнике, и в срезе фазы токенов совпадают, и
 * покрытие среза — кадры [17·(t0/5), 17·(t0/5) + 17m+5) — то, что закодирует
 * mp4, обрезанный по тем же кадрам. Любой другой t0 даёт рассинхрон фазы
 * (первый токен среза «обещает» 1 кадр, а нёс 4) — это тот класс дефектов,
 * против которого стоят гейты 1101/1146. Поэтому границы обрезки СНАПЯТСЯ
 * на сетку: старт кратно 17 кадров, длина 17m+5.
 *
 * Аудио-стрим: шаг ≈ 5/3 кадра (FRAME_RESCALE=40/с при 24 fps); режем
 * шаги [round(a·5/3), round(b·5/3)) — ту же арифметику использует узел
 * цикла (audio_span = round(17k·40/24)).
 *
 * Формат .latent — safetensors (см. latent-file.ts): режем сырые байты
 * тензоров video_samples (ось −3) и audio_samples (ось −1) и пишем новый
 * файл с пересчитанной шапкой. Функции ЧИСТЫЕ (никаких импортов проекта),
 * чтобы их исполнял офлайн-тест scripts/latent-slice-test.mjs.
 */
import fs from 'fs'

/** Кадров на i-м токене видео-латента (цикл 5), см. FRAME_PER_TOKEN ядра. */
export const FRAME_PER_TOKEN = [1, 4, 4, 4, 4] as const

/** Аудио-шагов на кадр видео (FRAME_RESCALE = 40 Гц латента / 24 fps). */
export const AUDIO_STEPS_PER_FRAME = 5 / 3

/** Потолок снапа границ: не сдвигаем точку больше, чем на полтакта (8 кадров). */
export const TRIM_SNAP_MAX_SHIFT_FRAMES = 9

/** Кадров, которые покрывает grid-латент из T токенов; −1 = не на сетке. */
export function latentFramesFor(tokens: number): number {
  if (!Number.isFinite(tokens) || tokens < 2 || (tokens - 2) % 5 !== 0) return -1
  return 5 + 17 * ((tokens - 2) / 5)
}

/** Число токенов для F кадров (зеркало video_latent_t из патча ядра). */
export function videoLatentT(frames: number): number {
  if (frames <= 5) return 2
  return Math.floor((frames - 5) / 17) * 5 + 2
}

export interface LatentTrimPlan {
  /** Кадровая граница начала в исходнике (кратно 17). */
  startFrame: number
  /** Кадров в обрезанном клипе (= 17m+5). */
  frames: number
  /** Конечный кадр (exclusive): startFrame + frames. */
  endFrame: number
  /** Токен начала среза (кратно 5) и длина в токенах (5m+2). */
  tokenStart: number
  tokens: number
  /** Шаг аудио начала/длины: [audioStart, audioStart+audioLen). */
  audioStart: number
  audioLen: number
  /** FPS, в которых считан снап (для честных секунд у ffmpeg). */
  fps: number
  /** Истинно: границы подвинули к сетке (файл чуть другой, чем просили). */
  snapped: boolean
}

/**
 * Спланировать срез латента под обрезку [startSec, endSec] исходника.
 * srcFrames — ФАКТИЧЕСКИЕ кадры mp4 (проба), latentTokens/audioSteps — из
 * шапки .latent. Возвращает null, если сетка не сходится (потом — обычный
 * trim без латента, как до правки).
 */
export function planLatentTrim(input: {
  srcFrames: number
  latentTokens: number
  audioSteps: number
  fps: number
  startSec: number
  endSec: number
}): LatentTrimPlan | null {
  const { srcFrames, latentTokens, audioSteps, fps } = input
  if (!(fps > 0) || !(srcFrames > 0) || !(audioSteps > 0)) return null
  const latentFrames = latentFramesFor(latentTokens)
  // Латент обязан описывать ровно этот mp4 (тот же инвариант, что 722/1101).
  if (latentFrames !== srcFrames) return null
  const M = (latentTokens - 2) / 5 // тактов по 17 кадров в исходнике

  const a0 = Math.max(0, Math.round(input.startSec * fps))
  const b0 = Math.min(srcFrames, Math.round(input.endSec * fps))
  if (b0 - a0 < 5) return null

  // Старт — ближайший кратный 17 (такт), но не дальше потолка сдвига.
  let j = Math.max(0, Math.min(M - 1, Math.round(a0 / 17)))
  if (Math.abs(17 * j - a0) > TRIM_SNAP_MAX_SHIFT_FRAMES) j = Math.max(0, j - 1)
  if (Math.abs(17 * j - a0) > TRIM_SNAP_MAX_SHIFT_FRAMES) j = Math.min(M - 1, j + 1)
  if (Math.abs(17 * j - a0) > TRIM_SNAP_MAX_SHIFT_FRAMES) return null

  // Длина — ближайшее 17m+5, влезает в остаток исходника.
  let m = Math.max(1, Math.min(M - j, Math.round((b0 - 17 * j - 5) / 17)))
  if (m < 1) return null
  // Если конец уехал дальше потолка — попробовать m−1 (не уходя за 1 такт).
  while (m > 1 && Math.abs(17 * (j + m) + 5 - b0) > TRIM_SNAP_MAX_SHIFT_FRAMES) m -= 1
  if (Math.abs(17 * (j + m) + 5 - b0) > TRIM_SNAP_MAX_SHIFT_FRAMES) return null

  const startFrame = 17 * j
  const frames = 17 * m + 5
  const endFrame = startFrame + frames
  if (endFrame > srcFrames) return null

  const audioStart = Math.round(startFrame * AUDIO_STEPS_PER_FRAME)
  const audioEnd = Math.round(endFrame * AUDIO_STEPS_PER_FRAME)
  if (audioEnd > audioSteps) return null

  return {
    startFrame,
    frames,
    endFrame,
    tokenStart: 5 * j,
    tokens: 5 * m + 2,
    audioStart,
    audioLen: audioEnd - audioStart,
    fps,
    snapped: startFrame !== a0 || endFrame !== b0,
  }
}

const DTYPE_BYTES: Record<string, number> = {
  F64: 8, F32: 4, F16: 2, BF16: 2,
  I64: 8, I32: 4, I16: 2, I8: 1, U8: 1, U16: 2, U32: 4, U64: 8, BOOL: 1,
}

interface StTensor {
  dtype?: string
  shape?: number[]
  data_offsets?: [number, number]
}

function prodFrom(shape: number[], from: number, to: number = shape.length): number {
  let p = 1
  for (let i = from; i < to; i++) p *= shape[i]
  return p
}

/**
 * Нарезать .latent: прочесть safetensors по srcPath, выписать в dstPath
 * новый файл с видео-токенами [t0, t0+T) и аудио-шагами [s0, s0+S).
 * Метаданные шапки (__metadata__) сохраняются как есть.
 */
export function sliceAvLatentSync(srcPath: string, dstPath: string, plan: {
  tokenStart: number
  tokens: number
  audioStart: number
  audioLen: number
}): { ok: boolean; reason?: string } {
  let buf: Buffer
  try {
    buf = fs.readFileSync(srcPath)
  } catch {
    return { ok: false, reason: 'файл латента не читается' }
  }
  if (buf.length < 8) return { ok: false, reason: 'файл латента слишком мал' }
  const headerLen = Number(buf.readBigUInt64LE(0))
  if (!Number.isFinite(headerLen) || headerLen <= 0 || 8 + headerLen > buf.length) {
    return { ok: false, reason: 'битая шапка safetensors' }
  }
  let header: { __metadata__?: Record<string, string>; video_samples?: StTensor; audio_samples?: StTensor }
  try {
    header = JSON.parse(buf.subarray(8, 8 + headerLen).toString('utf-8'))
  } catch {
    return { ok: false, reason: 'шапка safetensors не парсится' }
  }
  const v = header.video_samples
  const a = header.audio_samples
  if (!v?.shape || !a?.shape || !Array.isArray(v.data_offsets) || !Array.isArray(a.data_offsets)) {
    return { ok: false, reason: 'в файле нет пары video/audio тензоров' }
  }
  const vEs = DTYPE_BYTES[v.dtype ?? ''] ?? 0
  const aEs = DTYPE_BYTES[a.dtype ?? ''] ?? 0
  if (!vEs || !aEs) return { ok: false, reason: `неизвестный dtype (${v.dtype}/${a.dtype})` }

  const vShape = v.shape
  const aShape = a.shape
  const vOff = v.data_offsets as [number, number]
  const aOff = a.data_offsets as [number, number]
  const dataStart = 8 + headerLen
  const vBytes = vOff[1] - vOff[0]
  const aBytes = aOff[1] - aOff[0]
  if (vBytes <= 0 || aBytes <= 0 || dataStart + vOff[1] > buf.length || dataStart + aOff[1] > buf.length) {
    return { ok: false, reason: 'смещения тензоров выходят за файл' }
  }

  // video: ось −3 = токены; audio: ось −1 = шаги.
  const vTi = vShape.length - 3
  const aSi = aShape.length - 1
  if (vTi < 0 || aSi < 1) return { ok: false, reason: 'неожиданная размерность тензоров' }
  const T = vShape[vTi]
  const A = aShape[aSi]
  const { tokenStart, tokens, audioStart, audioLen } = plan
  if (tokenStart < 0 || tokens < 2 || tokenStart + tokens > T) {
    return { ok: false, reason: `видео-токены [${tokenStart},${tokenStart + tokens}) вне T=${T}` }
  }
  if (audioStart < 0 || audioLen < 1 || audioStart + audioLen > A) {
    return { ok: false, reason: `аудио-шаги [${audioStart},${audioStart + audioLen}) вне A=${A}` }
  }

  /* (правка 1325) Раскладка обоих тензоров: разрезается одна ось, остальные — это
     «плоскости» вокруг неё. У video токен на позиции len−3, значит плоскостей
     prodFrom(shape, 0, vTi) (B·C), а строка = H·W·es. У audio шаги на позиции
     len−1, то есть плоскости — dims ДО оси (B·C·T у реального AV-латента,
     например 1·32·2 = 64), а не после неё (там пусто). Раньше считалось
     prodFrom(shape, aSi+1) = 1, поэтому «ряд» выходил в 4 байта, рядов — 64, и
     в файл писалось 64×372 байт при шапке на 372: safetensors ронял загрузку
     «invalid shape, data type, or offset for tensor». */
  const vRow = prodFrom(vShape, vTi + 1) * vEs // один токен (dims ПОСЛЕ оси токенов: H·W·es)
  const vPlane = T * vRow                      // одна плоскость (B·C)
  const vPlanes = prodFrom(vShape, 0, vTi)     // сколько плоскостей (B·C)
  const aRow = aEs                              // байт на один шаг внутри одного ряда
  const aLine = A * aRow                        // байт на ряд (все шаги подряд)
  const aRows = prodFrom(aShape, 0, aSi)       // сколько независимых рядов (B·C·T)

  // Проверка, что заявленные байты = shape*dtype и что раскладка сходится (шапка не врёт).
  if (vBytes !== prodFrom(vShape, 0) * vEs || aBytes !== prodFrom(aShape, 0) * aEs) {
    return { ok: false, reason: 'размер данных не сходится с shape/dtype' }
  }
  if (vPlanes * vPlane !== vBytes || aRows * aLine !== aBytes) {
    return {
      ok: false,
      reason: `раскладка не сходится: video ${vPlanes}×${vPlane} ≠ ${vBytes}, audio ${aRows}×${aLine} ≠ ${aBytes}`,
    }
  }

  // Собираем срезы: каждая «плоскость/ряд» копируется отдельно, внутри — нужные токены/шаги.
  const chunks: Buffer[] = []
  const vOut = vPlanes * tokens * vRow
  for (let p = 0; p < vPlanes; p++) {
    const base = dataStart + vOff[0] + p * vPlane
    chunks.push(buf.subarray(base + tokenStart * vRow, base + (tokenStart + tokens) * vRow))
  }
  const vTotal = chunks.reduce((n, c) => n + c.length, 0)
  const aBegin = Math.ceil(vTotal / 8) * 8
  if (aBegin > vTotal) chunks.push(Buffer.alloc(aBegin - vTotal))
  const aOut = aRows * audioLen * aRow
  let aTotal = 0
  for (let r = 0; r < aRows; r++) {
    const base = dataStart + aOff[0] + r * aLine
    const c = buf.subarray(base + audioStart * aRow, base + (audioStart + audioLen) * aRow)
    aTotal += c.length
    chunks.push(c)
  }
  /* (правка 1325) Контроль по факту: байтов аудио в файле должно быть ровно столько,
     сколько обещано в шапке. safetensors сверяет это при загрузке и роняет прогон,
     поэтому лучше узнать об этом здесь, до записи файла. */
  if (aTotal !== aOut || vTotal !== vOut) {
    return {
      ok: false,
      reason: `срез не сошёлся с шапкой: video ${vTotal}/${vOut}, audio ${aTotal}/${aOut} байт`,
    }
  }

  const newHeader: Record<string, unknown> = {}
  if (header.__metadata__) newHeader.__metadata__ = header.__metadata__
  // Порядок ключей по возрастанию (спека safetensors), __metadata__ — первым.
  newHeader['audio_samples'] = {
    dtype: a.dtype,
    shape: [...aShape.slice(0, aSi), audioLen],
    data_offsets: [aBegin, aBegin + aOut],
  }
  newHeader['video_samples'] = {
    dtype: v.dtype,
    shape: [...vShape.slice(0, vTi), tokens, ...vShape.slice(vTi + 1)],
    data_offsets: [0, vOut],
  }
  const headJson = JSON.stringify(newHeader)
  // Выравниваем конец шапки на 8 байт пробелами (спека разрешает паддинг).
  // Считаем по БАЙТАМ, а не по символам: в метаданных может быть кириллица, и
  // тогда padding по длине строки даёт несогласованное выравнивание.
  const headRaw = Buffer.from(headJson, 'utf-8')
  const headBuf = Buffer.concat([headRaw, Buffer.alloc((8 - (headRaw.length % 8)) % 8, 0x20)])
  const out = Buffer.alloc(8 + headBuf.length)
  out.writeBigUInt64LE(BigInt(headBuf.length), 0)
  headBuf.copy(out, 8)
  fs.writeFileSync(dstPath, Buffer.concat([out, ...chunks]))
  return { ok: true }
}
