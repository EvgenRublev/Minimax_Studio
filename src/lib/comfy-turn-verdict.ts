/**
 * (правка 1315) Решение о залипшем держателе хода в FIFO-шлюзе ComfyUI
 * (см. src/lib/comfy-turn.ts).
 *
 * Почему вынесено в отдельный импорт-фри модуль: решение — это таблица, и её
 * обязан исполнять офлайн-тест (`scripts/comfy-turn-verdict-test.mjs`), а не
 * перечитываться глазами в гейте. Сам шлюз — клиентский модуль на zustand-сторе
 * с подписками и localStorage, таскать его в тест ради трёх веток нельзя.
 *
 * Класс бага, из-за которого это понадобилось (жалоба юзера): «после окончания
 * генерации нажимаю генерацию опять, через 2 секунды срабатывает сигнал
 * окончания и ничего не происходит — так до полной перезагрузки студии».
 * Причина: элемент очереди, чей поллер умер (вкладка размонтировалась посреди
 * прогона, ComfyUI перезапустился, задача пришла из localStorage прошлого
 * запуска), остаётся не-терминальным и держит ход. Все новые прогоны любого
 * режима висят «В очереди», а POST в ComfyUI вообще не уходит. Единственный
 * прежний выход — сторож «нет прогресса», а это 3 часа (правка 962), поэтому
 * пользователь и шёл перезапускать студию.
 *
 * Правила здесь жёстко консервативные: снимать ход разрешено только по ответу
 * самого ComfyUI. Признак живой задачи — она стоит в `queue_running` или
 * `queue_pending`; поэтому живой прогон (даже молчащий полчаса на одном узле)
 * снят быть не может в принципе.
 */

export type ComfyActiveVerdict =
  /** задача стоит в очереди ComfyUI (running или pending) — трогать нельзя */
  | 'alive'
  /** в очереди её нет, но есть в истории: ComfyUI её уже завершил */
  | 'done'
  /** нет ни в очереди, ни в истории — ComfyUI про такую задачу не знает */
  | 'gone'
  /** ComfyUI не ответил — сверять нельзя */
  | 'unknown'

export type HolderAction =
  | 'none'
  /** отпустить ход; статус элемента не трогать (у него свой поллер) */
  | 'release'
  /** снять ход и пометить элемент ошибкой */
  | 'error'

export interface HolderFacts {
  /** У элемента есть prompt_id: без него задача ещё не поставлена в ComfyUI. */
  hasPromptId: boolean
  /** Сколько времени признаки жизни элемента (прогресс/сообщение) не меняются. */
  stalledMs: number
  /** Элемент создан до открытия этой страницы — пришёл из прошлого запуска. */
  fromPreviousSession: boolean
}

/**
 * Порог «задача молчит» для задач ТЕКУЩЕЙ сессии. Взят с запасом: нормальный
 * прогон отдаёт progress/preview почти каждую секунду, а пауза в 2 минуты — это
 * либо легитимная точка без прогресса (VAE-декод, конкат, загрузка весов), либо
 * мёртвый поллер. Второй фильтр (вердикт ComfyUI) не даёт снять ход в первом
 * случае, поэтому порог здесь — только способ не дёргать ComfyUI лишний раз.
 */
export const HOLDER_VERIFY_STALL_MS = 120_000

/** Как часто можно спрашивать ComfyUI про одного и того же держателя. */
export const HOLDER_VERIFY_RETRY_MS = 30_000

/**
 * Отдельный, БОЛЕЕ СТРОГИЙ порог для случая «ComfyUI её уже завершил».
 * Multi-прогонные режимы (Refine «Частями», временные окна) идут несколькими
 * prompt_id подряд: между окном, которое только что закончилось, и следующим,
 * которое ещё не поставлено, хранимый prompt_id действительно «в истории, но не
 * в очереди». Чтобы не выдать такое окно за мёртвую задачу, «done» отпускает
 * ход только когда элемент молчит по-настоящему долго.
 */
export const HOLDER_DONE_RELEASE_MS = 5 * 60_000

/** Сколько ещё ждать до первой проверки держателя (0 — проверять сейчас). */
export function holderVerifyDelayMs(facts: HolderFacts, nowMs: number, lastCheckMs: number): number {
  if (!facts.hasPromptId) return Infinity
  // Задача из прошлого запуска: её прогресс заморожен навечно, порог по времени
  // бессмысленен — проверяем сразу (так было и раньше).
  const need = facts.fromPreviousSession ? 0 : HOLDER_VERIFY_STALL_MS - facts.stalledMs
  const sinceCheck = nowMs - lastCheckMs
  return Math.max(need, sinceCheck < 0 ? HOLDER_VERIFY_RETRY_MS : HOLDER_VERIFY_RETRY_MS - sinceCheck)
}

/** Пора ли спрашивать ComfyUI про держателя прямо сейчас. */
export function shouldVerifyHolder(facts: HolderFacts, nowMs: number, lastCheckMs: number): boolean {
  return holderVerifyDelayMs(facts, nowMs, lastCheckMs) <= 0
}

/**
 * Вердикт: что делать с держателем по ответу ComfyUI. `alive` и `unknown`
 * никогда ничего не снимают — решение принимается только по фактам от самого
 * бэкенда, а не по таймерам на нашей стороне.
 *
 * `stalledMs` — молчание элемента; нужно для случая `done` (см.
 * HOLDER_DONE_RELEASE_MS): у многопрогонных режимов промежуток между окнами
 * выглядит как «в истории, но не в очереди».
 */
export function decideHolderAction(
  verdict: ComfyActiveVerdict,
  stalledMs: number,
): { action: HolderAction; reason: string } {
  switch (verdict) {
    case 'gone':
      return {
        action: 'error',
        reason: 'такой задачи нет ни в очереди ComfyUI, ни в его истории — процесс перезапустился или постановка не дошла',
      }
    case 'done':
      if (stalledMs < HOLDER_DONE_RELEASE_MS) {
        return {
          action: 'none',
          reason: `ComfyUI завершил этот prompt, но элемент молчит всего ${Math.round(stalledMs / 1000)} с — похоже на паузу между окнами многопрогонного режима`,
        }
      }
      return {
        action: 'release',
        reason: 'ComfyUI уже завершил эту задачу: её поллер не дожил, а ход она продолжала держать',
      }
    case 'alive':
      return { action: 'none', reason: 'ComfyUI подтвердил: задача в очереди' }
    default:
      return { action: 'none', reason: 'ComfyUI не ответил — сверять нельзя' }
  }
}
