/**
 * (правка 1377) Честный итог загрузки модели/LoRA без ложного «успеха».
 *
 * ЗАЧЕМ: правка 1374 решала итог «есть ли имя в списке на диске». Но если
 * файл с этим именем уже лежал раньше, а сервер ответил 409 и разрушил
 * недогруженное тело (браузер мог увидеть onerror, status = 0), старый файл
 * засчитывался как только что загруженный. Поэтому:
 *   1. до старта POST панель спрашивает у сервера, есть ли ЛОКАЛЬНЫЙ файл с
 *      таким именем (`?check=<имя>`), и при наличии не начинает загрузку;
 *   2. после ошибки итог решает функция pickUploadOutcome с учётом того,
 *      существовал ли файл ДО попытки;
 *   3. «успех» — только если файла не было до попытки и он появился после
 *      (обрыв ответа после записи, status 0/5xx). 409 — всегда «уже есть»,
 *      явный 4xx-отказ сервера — всегда ошибка.
 *
 * Модуль без Node-зависимостей: тот же код работает в браузере и в тестах.
 */

export type UploadOutcome = 'success' | 'exists' | 'error'

/**
 * Спросить у роута, лежит ли ЛОКАЛЬНЫЙ файл с таким именем.
 * null — проверить не удалось; тогда загрузку не блокируем, но и успех по
 * одному факту наличия файла после ошибки не объявляем (см. pickUploadOutcome).
 */
export async function checkLocalUploadExists(apiPath: string, name: string): Promise<boolean | null> {
  try {
    const r = await fetch(`${apiPath}?check=${encodeURIComponent(name)}`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    })
    if (!r.ok) return null
    const d = (await r.json()) as { exists?: unknown } | null
    return typeof d?.exists === 'boolean' ? d.exists : null
  } catch {
    return null
  }
}

export interface UploadOutcomeInput {
  /** HTTP-статус ответа сервера; 0 — сеть/обрыв без ответа. */
  status: number
  /** Наличие локального файла ДО попытки; null — проверить не удалось. */
  existedBefore: boolean | null
  /** Наличие локального файла после ошибки. */
  existsAfter: boolean
}

/**
 * Итог попытки загрузки. 409 означает «имя занято»; явный 4xx-отказ (кроме
 * 409) — ошибка, даже если файл с этим именем параллельно появился. При
 * отсутствии исходной проверки (existedBefore = null) «успех» не выдумываем:
 * файл есть — говорим «уже есть в списке», нет — ошибка.
 */
export function pickUploadOutcome(input: UploadOutcomeInput): UploadOutcome {
  if (input.status === 409) return 'exists'
  if (input.status >= 400 && input.status < 500) return 'error'
  if (!input.existsAfter) return 'error'
  return input.existedBefore === false ? 'success' : 'exists'
}
