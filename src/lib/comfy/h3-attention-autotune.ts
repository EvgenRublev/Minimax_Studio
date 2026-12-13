/**
 * (правка 1312) Авто-профиль дробления DiT: bounded attention, группы голов и
 * чанки FFN выбираются по бюджету КОНКРЕТНОЙ задачи, а не по объёму карты.
 *
 * Почему это чинит регресс скорости. До правки на картах 8–12 ГБ узел
 * MiniMaxStudioBoundedAttention ставился всегда, если последовательность
 * длиннее BOUNDED_ATTN_MIN_SEQ_TOKENS (правка 1131), а autoHeadChunks давал 8–16
 * групп, и при bounded шаблон поднимал чанки FFN минимум до 8 (minimax-h3-template,
 * `chunks: boundedAttn ? Math.max(8, ffChunks)`). Для 480p/6 с это стоит
 * в разы больше запусков ядер, чем экономит: прогноз пика без поблочного
 * attention там ~3.3 ГБ, то есть задача на 8 ГБ помещается почти сразу.
 * Отсюда жалоба «на 7.1.17 было 10 минут, теперь 25 и через раз ошибка».
 *
 * Теперь три ступени, от дешёвой к безопасной:
 *   1) fast      — пик без bounded влезает в бюджет: bounded НЕ ставим,
 *                  head_chunks 4, чанки FFN по цели 1.4 ГБ;
 *   2) moderate  — пик чуть выше бюджета (до ×1.25): bounded всё ещё не нужен,
 *                  но FFN режем по цели карты (0.8–0.9 ГБ) и поднимаем группы
 *                  голов; head_chunks и чанки FFN как раз те рычаги, которые
 *                  снимают транзиенты без двойного прогона qkv_proj;
 *   3) safe      — не влезает и так: прежний профиль (bounded + авто-таблица
 *                  групп/чанков), он же путь для 1080p и длинных клипов.
 *
 * Оценка пика — модель из h3-vram-plan (намеренно консервативная), поэтому
 * порог «чуть выше бюджета» взят с запасом, и решение всегда пишется в лог
 * стадии: видно, почему выбран именно этот профиль.
 */
import { autoChunkFFChunks, boundedTokenChunk } from './minimax-h3-template'
import { estimateH3Peak, h3ActivationsBudgetGb } from './h3-vram-plan'

export type H3MemoryProfile = 'fast' | 'moderate' | 'safe' | 'off'

/** Порог «влезает» для отказа от поблочного attention. строже, чем FIT_RATIO
 *  плана (0.98): здесь мы ОТКАЗЫВАЕМСЯ от защиты, а не включаем её. */
export const AUTOTUNE_FITS_RATIO = 0.98
/** Насколько пик может превышать бюджет, чтобы всё ещё обходиться без bounded. */
export const AUTOTUNE_MODERATE_RATIO = 1.25

const FFN_HIDDEN = 14336
const GIB = 1024 ** 3

export interface H3AutotuneInput {
  /** Длина упакованной последовательности прогона (с токенами ассетов). */
  seqTokens: number
  vramGb: number | null
  reserveGb?: number
  headroomGb?: number
  /** Сколько LoRA реально сядет в граф (правка 1171). */
  loraPatches?: number
  /** Ручные значения пользователя; 0/undefined — авто (не перекрывать). */
  headChunks?: number
  ffChunks?: number
  tokenChunk?: number
  /**
   * (правка 1313) Пользователь сказал «не дробить ничего» — тогда ни profile-
   * эскалация, ни узлы attention/FFN, ни окна не нужны: отдаём «off» и честный
   * прогноз, чтобы лог показал, какой пик ожидается без защиты.
   */
  noSplitting?: boolean
}

export interface H3Autotune {
  profile: H3MemoryProfile
  /** Ставить ли узел bounded attention (undefined — решить как раньше). */
  bounded: boolean
  /** Значения для шаблона; 0 = оставить авто-таблицу (пользователь не трогал). */
  headChunks: number
  ffChunks: number
  budgetGb: number
  peakGb: number
  notes: string[]
}

function ffnGbFor(seq: number): number {
  return (seq * 2 * FFN_HIDDEN * 2) / GIB
}

export function autotuneH3Chunks(input: H3AutotuneInput): H3Autotune {
  const seq = Math.max(1, Math.round(Number(input.seqTokens) || 0))
  const notes: string[] = []
  const budget = h3ActivationsBudgetGb({
    vramGb: input.vramGb,
    reserveGb: input.reserveGb,
    headroomGb: input.headroomGb,
    loraPatches: input.loraPatches,
  })
  const ffnGb = ffnGbFor(seq)
  const chunk = boundedTokenChunk(input.vramGb, seq, input.tokenChunk)
  const userFf = Math.round(Number(input.ffChunks) || 0)
  const userHead = Math.round(Number(input.headChunks) || 0)

  // (правка 1313) явный запрет дробления — считаем только прогноз, чтобы в логе
  // было видно, каким будет пик без защиты
  if (input.noSplitting === true) {
    const peak = estimateH3Peak(seq, false, chunk, 1).peakGb
    return {
      profile: 'off',
      bounded: false,
      headChunks: 1,
      ffChunks: 1,
      budgetGb: budget,
      peakGb: peak,
      notes: peak > budget
        ? [`дробление выключено вручную: прогноз ${peak.toFixed(2)} ГБ выше бюджета ${budget.toFixed(2)} ГБ — на этой канве возможен выход в память диска или OOM`]
        : [`дробление выключено вручную: прогноз ${peak.toFixed(2)} ГБ в бюджете ${budget.toFixed(2)} ГБ`],
    }
  }
  // 0 у пользователя означает «авто»: не подменяем его числом 2, иначе пол
  // чанков перестал бы считаться целью по чанку
  const ffUser = userFf > 0 ? userFf : undefined

  // 1) самый дешёвый профиль: один проход, FFN крупными чанками
  const ffFast = autoChunkFFChunks(ffnGb, ffUser, input.vramGb, 1.4)
  const fastPeak = estimateH3Peak(seq, false, chunk, ffFast).peakGb
  // 2) середина: те же прогоны, но FFN помельче и голов побольше
  const ffMid = autoChunkFFChunks(ffnGb, ffUser, input.vramGb)
  const midPeak = estimateH3Peak(seq, false, chunk, ffMid).peakGb

  let profile: H3MemoryProfile
  let bounded: boolean
  let headChunks: number
  let ffChunks: number
  let peakGb: number

  if (fastPeak <= budget * AUTOTUNE_FITS_RATIO) {
    profile = 'fast'
    bounded = false
    headChunks = userHead > 0 ? userHead : 4
    ffChunks = ffFast
    peakGb = fastPeak
  } else if (midPeak <= budget * AUTOTUNE_MODERATE_RATIO) {
    profile = 'moderate'
    bounded = false
    // 8 групп вместо 4: ровно тот же переход «пик выше бюджета», что раньше
    // закрывался поблочным attention, но без двойного прогона qkv_proj
    headChunks = userHead > 0 ? userHead : 8
    ffChunks = ffMid
    peakGb = midPeak
  } else {
    profile = 'safe'
    bounded = true
    headChunks = 0
    ffChunks = 0
    const safePeak = estimateH3Peak(seq, true, chunk, Math.max(8, ffMid)).peakGb
    peakGb = Math.min(midPeak, safePeak)
    notes.push(
      `без поблочного attention прогноз ${midPeak.toFixed(2)} ГБ при бюджете ${budget.toFixed(2)} ГБ ` +
      `— профиль «надёжный» (bounded + чанки по карте), прогноз ${safePeak.toFixed(2)} ГБ`,
    )
  }

  return { profile, bounded, headChunks, ffChunks, budgetGb: budget, peakGb, notes }
}

/** Строка в лог стадии, чтобы выбор было видно из лога ComfyUI. */
export function formatH3Autotune(a: H3Autotune, seq: number): string {
  if (a.profile === 'off') {
    return (
      `[vram-autotune] профиль «off» (дробление выключено вручную): узлы LowVRAM / ` +
      `Bounded / ChunkFF и авто-окна не ставятся, прогноз ${a.peakGb.toFixed(2)} из ` +
      `${a.budgetGb.toFixed(2)} ГБ (seq ${seq})`
    )
  }
  return (
    `[vram-autotune] профиль «${a.profile}»: bounded=${a.bounded ? 'вкл' : 'выкл'}, ` +
    `групп голов ${a.headChunks || 'авто'}, чанков FFN ${a.ffChunks || 'авто'}, ` +
    `прогноз ${a.peakGb.toFixed(2)} из ${a.budgetGb.toFixed(2)} ГБ (seq ${seq})`
  )
}
