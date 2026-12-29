/**
 * Оценка пика и бюджета H3. Выбор параметров для генерации с правки 1446
 * находится в h3-generation-plan.ts. Старый planH3Vram нужен для сравнения
 * с исходной матрицей в scripts/attention-autotune-test.mjs.
 *
 * Временные буферы attention и FFN зависят от длины последовательности.
 * K/V хранятся целиком даже при дроблении. Для временных окон решение
 * проверяется отдельно и только при явном разрешении пользователя.
 *
 * Веса не входят в прогноз: DynamicVRAM стримит их с диска и вытесняет под
 * давлением, поэтому бюджет активаций = VRAM − reserve − headroom − буфер
 * стриминга/каста − стоимость LoRA-патчей (правка 1171: патч поверх
 * квантованных весов выводит часть слоёв из-под вытеснения, и это уже не
 * «просто стриминг»). Сами коэффициенты — оценка, а не измерение; при
 * расхождении с логом VRAMReset правится здесь.
 */
import {
  autoChunkFFChunks,
  autoHeadChunks,
  boundedTokenChunk,
  framesForDuration,
  h3TransientGB,
  h3WindowGeometry,
} from './minimax-h3-template'

const HIDDEN = 5376
const INNER = 56 * 128
const GIB = 1024 ** 3

/** Буферы стриминга весов, cast/prefetch DynamicVRAM и прочая служебная VRAM. */
const STREAM_OVERHEAD_GB = 1.0
/**
 * (правка 1171) Сколько стоит ОДНА применённая LoRA поверх квантованных весов.
 *
 * Ядро патчит слой так: деквантует его в compute dtype, добавляет low-rank
 * поправку и кладёт результат обратно (`patch_weight_to_device`, оценка памяти
 * в том же `model_patcher.py` — `numel × dtype_size`, коэффициент 2 у
 * `low_vram_patch_estimate_vram`). Пока веса не квантованы, слой и так в
 * compute dtype и дополнительных копий нет; на int8-модели H3 (~20 ГБ весов)
 * патч делает часть слоёв плотными bf16, и стриминг их уже не вытесняет.
 *
 * Сколько слоёв реально остаётся резидентными — зависит от aimdo, точной
 * формулы нет. 0.8 ГБ на лору — нижняя оценка для H3 int8: с ней 1–3 лоры
 * сдвигают выбор окна, но не ломают то, что и раньше влезало. При расхождении
 * с логом VRAMReset править здесь.
 */
export const LORA_PATCH_GB_PER_LORA = 0.8
/** Старое ограничение для режимов без строгой проверки перед запуском. */
const LORA_PATCH_COUNT_CAP = 8
/** x + промежуточный norm/mod + residual: не меньше двух копий [S, hidden]. */
const RESID_FACTOR = 2.0
/** Рабочая область SDPA/ядер attention и мелкие временные. */
const ATTN_WORKSPACE_GB = 0.5
/** Только для прежнего алгоритма. В генерации остаток может быть нулевым. */
const MIN_BUDGET_GB = 2.5
/** Запас на неточность оценки: 2% бюджета. На 12 ГБ это ~0.2 ГБ — ровно та
 *  разница, при которой «влезает по расчёту» ещё не значит «влезает на деле». */
export const FIT_RATIO = 0.98
/** Окна короче 2 с H3 почти не держит (меньше 56 кадров — вне обучения). */
const MIN_WINDOW_SECONDS = 2
/** Длиннее 8 с окно перестаёт экономить: на 8–12 ГБ пик уже за бюджетом. */
const MAX_WINDOW_SECONDS = 8

export interface H3PeakEstimate {
  seq: number
  kvGb: number
  residGb: number
  attnProjectionGb: number
  outProjGb: number
  ffnGb: number
  peakGb: number
}

export interface H3WindowChoice {
  seconds: number
  length: number
  overlap: number
}

export interface H3VramPlan {
  /** Полная VRAM карты; null — не определилась (считаем как 8 ГБ). */
  vramGb: number | null
  /**
   * Сколько остаётся под активации: VRAM − reserve − headroom − стриминг
   * − стоимость LoRA-патчей (правка 1171).
   */
  budgetGb: number
  /** (правка 1171) Гигабайты, которые съедают патчи применённых LoRA. */
  loraPatchGb: number
  /** Кадров в клипе (сетка 17n+5). */
  frames: number
  /** Прогноз пика одним проходом, без окон. */
  full: H3PeakEstimate
  /** Окно, если одного прохода не хватает; null — окна не нужны. */
  window: H3WindowChoice | null
  /** Пик внутри окна (или full.peakGb, если окна нет). */
  peakGb: number
  headChunks: number
  tokenChunk: number
  ffChunks: number
  /** Человекочитаемые причины/предупреждения для лога и UI. */
  notes: string[]
  /** true — даже минимальное окно не влезает: нужен тайловый маршрут. */
  overBudget: boolean
}

function seqFor(width: number, height: number, frames: number): number {
  return h3TransientGB(width, height, frames).seq
}

/**
 * (правка 1312) Бюджет активаций в одном месте: и для плана, и для авторешения
 * «дробить ли DiT». reserve и headroom вычитаются по-разному (правка 1131):
 * простой бюджет aimdo получает только reserve, headroom уходит per-device,
 * но для оценки «сколько осталось под активации» они складываются — так же,
 * как это делает шаблон.
 */
export function h3ActivationsBudgetGb(input: {
  vramGb: number | null
  reserveGb?: number
  headroomGb?: number
  loraPatches?: number
  /** В проверке до запуска не завышаем остаток при большом резерве/числе LoRA. */
  strict?: boolean
}): number {
  const vramGb = typeof input.vramGb === 'number' && input.vramGb > 0 ? input.vramGb : 8
  const reserveGb = Math.max(0, Number(input.reserveGb) || 0)
  const headroomGb = Math.max(0, Number(input.headroomGb) || 0)
  const count = Math.max(0, Math.round(Number(input.loraPatches) || 0))
  const loraPatches = input.strict ? count : Math.min(LORA_PATCH_COUNT_CAP, count)
  return Math.max(
    input.strict ? 0 : MIN_BUDGET_GB,
    vramGb - reserveGb - headroomGb - STREAM_OVERHEAD_GB - loraPatches * LORA_PATCH_GB_PER_LORA,
  )
}

/**
 * (правка 1419) Общий критерий «прогноз влезает в бюджет» (с запасом FIT_RATIO):
 * его используют и подбор окна в плане, и решение роута «Pass 1 без окон».
 */
export function h3FitsBudget(peakGb: number, budgetGb: number): boolean {
  return peakGb <= budgetGb * FIT_RATIO
}

/** (правка 1312) Тот же прогноз пика, что использует план — для внешних решений. */
export function estimateH3Peak(
  seq: number,
  bounded: boolean,
  tokenChunk: number,
  ffChunks: number,
  headChunks?: number,
): H3PeakEstimate {
  return estimatePeak(seq, bounded, tokenChunk, ffChunks, headChunks)
}

/** Пик активаций pass 2 для последовательности из `seq` токенов. */
function estimatePeak(
  seq: number,
  bounded: boolean,
  tokenChunk: number,
  ffChunks: number,
  headChunks = 4,
): H3PeakEstimate {
  const kvGb = (2 * seq * INNER * 2) / GIB
  const residGb = (seq * HIDDEN * 2 * RESID_FACTOR) / GIB
  // Без bounded материализуется весь QKV [S, 3·inner]; с bounded — только Q-блок.
  const attnProjectionGb = bounded
    ? (tokenChunk * 3 * INNER * 2) / GIB
    : (seq * 3 * INNER * 2) / GIB
  // mini-FFN SwiGLU: [S, 2·ffn] fp16, порезанный на чанки.
  const ffnRawGb = (seq * 2 * 14336 * 2) / GIB
  const ffnGb = ffnRawGb / Math.max(1, ffChunks)
  // bounded пишет out_proj сразу в [S, inner] — буфер нужен в обоих режимах.
  const outProjGb = (seq * INNER * 2) / GIB
  // KJ делит только временные буферы ядра по самой большой группе из 56 голов.
  // Эвристика: половина прежних 0.5 ГиБ фиксирована, половина — на 14 голов.
  // Bounded вызывает SDPA сам, без группировки LowVRAM. QKV и K/V не делим.
  const workspace = bounded ? ATTN_WORKSPACE_GB
    : ATTN_WORKSPACE_GB * (1 + Math.ceil(56 / Math.max(1, headChunks)) / 14) / 2
  return {
    seq,
    kvGb,
    residGb,
    attnProjectionGb,
    outProjGb,
    ffnGb,
    peakGb: kvGb + residGb + attnProjectionGb + outProjGb + ffnGb + workspace,
  }
}

export interface H3VramPlanInput {
  width: number
  height: number
  seconds: number
  vramGb: number | null
  reserveGb?: number
  headroomGb?: number
  /** Bounded attention уже решён роутом (resolveBoundedAttention). */
  bounded: boolean
  /** Ручные значения из настроек; 0/undefined — авто. */
  headChunks?: number
  tokenChunk?: number
  ffChunks?: number
  /**
   * (правка 1171) Сколько LoRA реально сядет в граф (пользовательские +
   * refiner, если сила > 0). Каждая стоит LORA_PATCH_GB_PER_LORA из бюджета:
   * патч поверх квантованных весов делает часть слоёв плотными bf16, и это
   * не вытесняется стримингом.
   */
  loraPatches?: number
  /**
   * (правка 1175) Сколько токенов в упакованную последовательность кладут
   * ассеты (RefMod). RefMod едет по родной референс-цепочке H3, то есть его
   * токены живут в последовательности В КАЖДОМ блоке DiT — как у обычной
   * reference-картинки. До этой правки план считал sequence только по нашему
   * клипу и про референсы вообще не знал (открытый пункт аудита VRAM-бюджетов),
   * поэтому «рефайн частями» на 12 ГБ с кучей ассетов мог упираться в OOM там,
   * где план обещал запас.
   */
  refTokens?: number
  /** true — предлагать временные окна (настройка пользователя; default false). */
  autoWindow?: boolean
  /** (правка 1313) «не дробить ничего»: окна не предлагаются даже авто. */
  noSplitting?: boolean
  /**
   * (правка 1312) Задача влезает без поблочного attention (вердикт
   * autotuneH3Chunks) — тогда группы голов не размножаем, а FFN режем по
   * цели 1.4 ГБ, а не по цели слабой карты.
   */
  fitsFull?: boolean
}

/**
 * Считает бюджет и подбирает окно. Ничего не мутирует и не знает про ComfyUI —
 * роут применяет результат к параметрам шаблона.
 */
export function planH3Vram(input: H3VramPlanInput): H3VramPlan {
  const notes: string[] = []
  const vramGb = typeof input.vramGb === 'number' && input.vramGb > 0 ? input.vramGb : null
  if (vramGb === null) notes.push('VRAM карты не определилась — считаем бюджет как для 8 ГБ')

  const reserveGb = Math.max(0, Number(input.reserveGb) || 0)
  const headroomGb = Math.max(0, Number(input.headroomGb) || 0)
  // (правка 1171) LoRA дорожает бюджет: патч слоёв квантованной модели
  // материализует плотные bf16-копии, которые DynamicVRAM не вытесняет.
  const loraPatches = Math.max(0, Math.min(LORA_PATCH_COUNT_CAP, Math.round(Number(input.loraPatches) || 0)))
  const loraPatchGb = loraPatches * LORA_PATCH_GB_PER_LORA
  // (правка 1312) Формула бюджета одна на всех — h3ActivationsBudgetGb().
  const budgetGb = h3ActivationsBudgetGb({ vramGb, reserveGb, headroomGb, loraPatches })
  // (правка 1175) Токены ассетов (RefMod) прибавляются к последовательности:
  // референс живёт в упакованной секвенции в каждом блоке, как и кадры клипа.
  const refTokens = Math.max(0, Math.round(Number(input.refTokens) || 0))
  const seqWithRefs = (w: number, h: number, frames: number) => seqFor(w, h, frames) + refTokens
  if (loraPatches > 0) {
    notes.push(
      `${loraPatches} LoRA в графе снимают с бюджета ${loraPatchGb.toFixed(1)} ГБ ` +
      `(патч поверх квантованных весов, по ~${LORA_PATCH_GB_PER_LORA.toFixed(1)} ГБ на лору)`,
    )
  }

  const frames = framesForDuration(Math.max(1, Number(input.seconds) || 5))
  const fullSeq = seqWithRefs(input.width, input.height, frames)
  if (refTokens > 0) {
    notes.push(
      `ассеты (RefMod) добавляют ${refTokens} токенов референсов в последовательность каждого блока`,
    )
  }

  // Размеры кусков — те же функции, что использует шаблон (один источник истины).
  // (правка 1312) в «быстром» профиле цель по FFN-чанку крупнее, а группы голов
  // не размножаются — иначе план рисовал бы не тот профиль, что пойдёт в граф.
  const ffTarget = input.fitsFull === true ? 1.4 : undefined
  let tokenChunk = boundedTokenChunk(vramGb, fullSeq, input.tokenChunk)
  let ffChunks = autoChunkFFChunks(
    (fullSeq * 2 * 14336 * 2) / GIB,
    input.ffChunks,
    vramGb,
    ffTarget,
  )
  // Шаблон при bounded attention поднимает чанки FFN минимум до 8 — без этого
  // его пик (4.5 ГБ на 1080p/5 с) съел бы выигрыш. Для прогноза берём то же.
  const ffForPeak = input.bounded ? Math.max(8, ffChunks) : ffChunks
  const pickHead = (seq: number) => (input.headChunks && input.headChunks > 0
    ? Math.max(1, Math.min(56, Math.round(input.headChunks)))
    : autoHeadChunks(vramGb, seq, input.fitsFull))
  let headChunks = pickHead(fullSeq)
  const full = estimatePeak(fullSeq, input.bounded, tokenChunk, ffForPeak)
  // В лог и в ответ — фактическое число чанков шаблона (с полом 8 при bounded).
  if (input.bounded) ffChunks = ffForPeak

  let window: H3WindowChoice | null = null
  let peakGb = full.peakGb
  let overBudget = false
  // «Влезает» — с запасом FIT_RATIO: оценка не измерение, на границе бюджета
  // лучше лишнее окно, чем OOM через пять минут.
  const fits = (peak: number) => h3FitsBudget(peak, budgetGb)
  const safeBudgetGb = budgetGb * FIT_RATIO
  // (правка 1313) «не дробить ничего» отменяет и авто-временные окна: пользователь
  // хочет один проход без всяких ограничителей.
  const autoWindowOn = input.autoWindow === true && input.noSplitting !== true

  if (!fits(full.peakGb) && autoWindowOn) {
    // Идём от длинного окна к короткому: длинное = меньше швов и меньше
    // повторной работы (нахлёст ~31.5% окна).
    const maxSeconds = Math.min(MAX_WINDOW_SECONDS, Math.ceil(input.seconds))
    for (let sec = maxSeconds; sec >= MIN_WINDOW_SECONDS; sec--) {
      const geo = h3WindowGeometry(sec)
      if (geo.context_length >= frames) continue
      const seq = seqWithRefs(input.width, input.height, geo.context_length)
      const chunk = boundedTokenChunk(vramGb, seq, input.tokenChunk)
      const chunks = autoChunkFFChunks((seq * 2 * 14336 * 2) / GIB, input.ffChunks, vramGb, ffTarget)
      const est = estimatePeak(seq, input.bounded, chunk, input.bounded ? Math.max(8, chunks) : chunks)
      if (fits(est.peakGb)) {
        window = { seconds: sec, length: geo.context_length, overlap: geo.context_overlap }
        peakGb = est.peakGb
        // В лог и в ответ отдаём те размеры, с которыми реально пойдёт шаблон:
        // он считает их по окну, а не по всей длине клипа.
        tokenChunk = chunk
        ffChunks = input.bounded ? Math.max(8, chunks) : chunks
        headChunks = pickHead(seq)
        break
      }
    }
    if (!window) {
      // Даже минимальное окно не влезает. Ставим его всё равно: с ним шанс
      // есть (оценка пессимистична), без него — гарантированный OOM.
      const geo = h3WindowGeometry(MIN_WINDOW_SECONDS)
      if (geo.context_length < frames) {
        window = { seconds: MIN_WINDOW_SECONDS, length: geo.context_length, overlap: geo.context_overlap }
        // (правка 1386) аварийная ветка тоже обязана учитывать токены ассетов:
        // иначе при RefMod пик и размеры кусков занижены.
        const seq = seqWithRefs(input.width, input.height, geo.context_length)
        const chunk = boundedTokenChunk(vramGb, seq, input.tokenChunk)
        const chunks = autoChunkFFChunks((seq * 2 * 14336 * 2) / GIB, input.ffChunks, vramGb, ffTarget)
        const est = estimatePeak(seq, input.bounded, chunk, input.bounded ? Math.max(8, chunks) : chunks)
        peakGb = est.peakGb
        tokenChunk = chunk
        ffChunks = input.bounded ? Math.max(8, chunks) : chunks
        headChunks = pickHead(seq)
        overBudget = !fits(est.peakGb)
        notes.push(
          `даже окно ${geo.context_length} кадров (${MIN_WINDOW_SECONDS} с) не влезает: прогноз ` +
          `${est.peakGb.toFixed(1)} ГБ при безопасном бюджете ${safeBudgetGb.toFixed(1)} ГБ — ` +
          'уменьшите разрешение или идите через Tile Upscale',
        )
      } else {
        overBudget = true
        notes.push(
          `клип не влезает в безопасный бюджет ${safeBudgetGb.toFixed(1)} ГБ, а окна короче клипа ` +
          'не строятся — уменьшите разрешение или идите через Tile Upscale',
        )
      }
    } else {
      notes.push(
        `клип не влезает одним проходом: прогноз ${full.peakGb.toFixed(1)} ГБ при безопасном ` +
        `бюджете ${safeBudgetGb.toFixed(1)} ГБ — временные окна ${window.length} кадров ` +
        `(${window.seconds} с, нахлёст ${window.overlap}), прогноз ${peakGb.toFixed(1)} ГБ`,
      )
    }
  } else if (!fits(full.peakGb)) {
    overBudget = true
    notes.push(
      `прогноз ${full.peakGb.toFixed(1)} ГБ выше бюджета ${budgetGb.toFixed(1)} ГБ, ` +
      (input.noSplitting === true
        ? 'а дробление выключено вручную — возможен OOM'
        : 'а авто-окна выключены — возможен OOM'),
    )
  }

  return {
    vramGb,
    budgetGb,
    loraPatchGb,
    frames,
    full,
    window,
    peakGb,
    headChunks,
    tokenChunk,
    ffChunks,
    notes,
    overBudget,
  }
}

/** Короткая строка для лога ComfyUI-стадии: «план 5.8/6.0 ГБ, окна 124». */
export function formatH3VramPlan(plan: H3VramPlan): string {
  const head = `[vram-plan] ${plan.frames} кадров, прогноз ${plan.peakGb.toFixed(1)} из ` +
    `${plan.budgetGb.toFixed(1)} ГБ бюджета`
  const win = plan.window
    ? `, окна ${plan.window.length}/${plan.window.overlap} (${plan.window.seconds} с)`
    : ''
  const knobs = `, head_chunks ${plan.headChunks}, token_chunk ${plan.tokenChunk}, ff ${plan.ffChunks}`
  const lora = plan.loraPatchGb > 0 ? `, LoRA −${plan.loraPatchGb.toFixed(1)} ГБ` : ''
  return head + win + knobs + lora + (plan.notes.length ? `; ${plan.notes.join('; ')}` : '')
}
