/**
 * (правка 823) ЕДИНЫЙ сборщик референсов ассистента.
 *
 * Зачем: до правки списки референсов собирались в ТРЁХ независимых местах —
 *   1) buildSystemMessage/buildExtendSystemMessage/buildControlNetSystemMessage
 *      (assistant-stream.ts) — перечисляли ВСЕ рефы без лимитов;
 *   2) getReferences (assistant-stream.ts) — резал по REF_LIMITS;
 *   3) route.ts — ещё раз резал по своим REF_LIMITS.
 * Из-за расхождения (1) и (2) при >9 картинок системный промпт перечислял
 * <Picture 10..12>, файлы не прикреплялись, а модель писала в промпт метки
 * несуществующих референсов (жалоба «указывает несуществующие референсы»).
 *
 * Теперь единственный источник истины — buildReferenceSet(): и системный
 * промпт, и payload /api/llm/chat берут ОДИН И ТОТ ЖЕ список с ОДНОЙ
 * нумерацией. Модуль чистый (без React/Next/zustand) — покрыт харнессом
 * scratchpad/assistant-refs-check.mjs (уровень C плана отладки).
 */

/** Потолки по видам — ровно как у модели H3 (ref_images/ref_videos/ref_audios)
 *  и как на сервере (/api/llm/chat). Приоритет: image → video → audio. */
export const REF_LIMITS = { image: 9, video: 3, audio: 3, total: 15 } as const

export type AssistantRefKind = 'image' | 'video' | 'audio'
// (правка 1181) 'photo' — чат вкладки «Изображения». Тот же список режимов, что
// в assistant-chats-store (там же ASSISTANT_CHAT_MODES — гарды персистов).
export type AssistantChatMode = 'generate' | 'extend' | 'controlnet' | 'photo'

/** Один референс во входных данных (снимок сторов). */
export interface AssistantRefSource {
  path: string
  /** Отображаемое имя файла (для системного промпта). */
  name: string
  kind: AssistantRefKind
  /** Роль картинки (identity / style / ...) — как в форме «Генерация». */
  imageIntent?: string
  includeAudio?: boolean
}

export interface AssistantControlNetSource {
  filename: string
  inputSource?: string
  subfolder?: string
}

/** Снимок всех сторов, от которых зависят референсы. */
export interface AssistantRefInput {
  /** Режим формы «Генерация»: ref | t2v | flf | extend. */
  mode: 'ref' | 't2v' | 'flf' | 'extend'
  refs: AssistantRefSource[]
  startFrame?: { path: string; name: string } | null
  endFrame?: { path: string; name: string } | null
  /** Картинки вкладки «Продление». */
  extendImageRefs: AssistantRefSource[]
  /**
   * (правка 1100) Исходное видео вкладки «Продление» — то, которое продлеваем.
   * Ассистент должен его ВИДЕТЬ (описание/кадры), иначе промпты клипов пишутся
   * вслепую: он знал только имя файла и промпт из сайдкара.
   */
  extendSource?: { path: string; name: string; subfolder?: string | null } | null
  controlnet: {
    controlType: string
    source: AssistantControlNetSource | null
    refImages: AssistantRefSource[]
  }
  /**
   * (правка 1181) Вкладка «Изображения»: свой режим и свои картинки-референсы.
   * Правка готовой картинки идёт этим же списком (PNG результата копируется в
   * input/ и становится референсом), поэтому отдельного «исходника» здесь нет.
   */
  photo: {
    mode: 'ref' | 't2v'
    refs: AssistantRefSource[]
  }
}

/** Итоговый референс: то, что уходит на провод И перечисляется в system-промпте. */
export interface AssistantRefEntry {
  path: string
  name: string
  /** Метка ровно в том виде, в каком её пишет модель: `Picture 1`, `Video 1`,
   *  `Audio 1`, `Первый кадр`, `Последний кадр`. */
  trigger: string
  kind: AssistantRefKind
  intent?: string
  includeAudio?: boolean
}

/**
 * Собрать референсы для режима чата. Инварианты (см. харнесс):
 *  • нумерация по виду компактная 1..k без дырок;
 *  • kind/порядок = порядок формы (flf: кадры ПЕРВЫМИ, затем аудио);
 *  • ни один вид не превышает свой потолок, всего ≤ REF_LIMITS.total;
 *  • один и тот же список используется system-промптом и payload.
 */
export function buildReferenceSet(
  input: AssistantRefInput,
  chatMode: AssistantChatMode = 'generate',
): AssistantRefEntry[] {
  if (chatMode === 'controlnet') {
    const out: AssistantRefEntry[] = []
    // (правка 907) Контрольное видео идёт в референсы ассистента ВО ВСЕХ
    // режимах, а не только в direct. В графе оно всегда подаётся как
    // ref_video_0 (controlnet-template.ts: direct — сам исходник, depth/canny/
    // pose — построенная карта), и модель H3 его «видит» — значит ассистент
    // обязан понимать, ЧТО в этом ролике происходит, иначе промпт пишется
    // вслепую. Раньше при depth/canny/pose (дефолт — depth) видео в списке
    // отсутствовало вовсе, и ассистент честно сообщал «кадров не вижу».
    if (input.controlnet.source) {
      const src = input.controlnet.source
      const sourcePath = src.inputSource
        || (src.subfolder ? `${src.subfolder}/${src.filename}` : src.filename)
      out.push({
        path: sourcePath,
        name: src.filename,
        trigger: 'Video 1',
        // inputSource — файл с диска, уже лежит в input/staging; иначе это
        // галерейный output-файл, и resolver должен искать его в output.
        intent: src.inputSource ? 'control_source_input' : 'control_source',
        kind: 'video',
        includeAudio: input.controlnet.controlType === 'direct',
      })
    }
    for (const r of input.controlnet.refImages) {
      if (out.filter((e) => e.kind === 'image').length >= REF_LIMITS.image) break
      out.push({
        path: r.path,
        name: r.name,
        trigger: `Picture ${countKind(out, 'image') + 1}`,
        kind: 'image',
        intent: r.imageIntent,
      })
    }
    return out
  }

  if (chatMode === 'extend') {
    // (правка 1100) Исходное видео — ПЕРВЫМ, как <Video 1>: в графе продления
    // оно и так подаётся референсом-клипом, значит ассистент обязан понимать,
    // что в нём происходит. Для галереи тоже берём импортированную копию,
    // которую использует H3. Оригинал в output мог измениться или исчезнуть.
    const out: AssistantRefEntry[] = []
    if (input.extendSource) {
      const src = input.extendSource
      out.push({
        path: src.path,
        name: src.name,
        trigger: 'Video 1',
        intent: 'extend_source_input',
        kind: 'video',
        includeAudio: false,
      })
    }
    // Референсы вкладки «Продление» (extendImageRefs), а НЕ refs «Генерации».
    // (правка 823) Потолок картинок применяется ЗДЕСЬ — раньше система
    // перечисляла все, а сервер молча резал до 9.
    for (const r of input.extendImageRefs.slice(0, REF_LIMITS.image)) {
      out.push({
        path: r.path,
        name: r.name,
        trigger: `Picture ${countKind(out, 'image') + 1}`,
        intent: r.imageIntent || 'identity',
        kind: 'image',
      })
    }
    return out
  }

  if (chatMode === 'photo') {
    // (правка 1181) «Изображения»: только картинки-референсы, никаких видео/аудио
    // (полоса референсов принимает изображения, граф картинки аудио не создаёт).
    // Режим «Текст» — референсы в прогон не идут вовсе, значит и в контекст
    // модели их класть нельзя: иначе ассистент поставил бы <Picture N>, которого
    // нет (тот же класс бага, что правки 717/1062 закрывали для «Генерации»).
    const out: AssistantRefEntry[] = []
    if (input.photo.mode !== 'ref') return out
    for (const r of input.photo.refs) {
      if (countKind(out, 'image') >= REF_LIMITS.image) break
      out.push({
        path: r.path,
        name: r.name,
        trigger: `Picture ${countKind(out, 'image') + 1}`,
        kind: 'image',
        intent: r.imageIntent || 'identity',
      })
    }
    return out
  }

  // ── generate: ref / t2v / flf ──
  // (правка 150) В t2v/flf из рефов уходят ТОЛЬКО аудио (картинки/видео не используются нодой).
  const refs = input.mode === 'ref' ? input.refs : input.refs.filter((r) => r.kind === 'audio')
  const out: AssistantRefEntry[] = []

  // (правка 151) В flf кадры идут ПЕРВЫМИ (они главные), затем аудио.
  // (правка 717) Кадры занимают слоты <Picture N> — учитываем их в лимите
  // картинок, иначе общее число картинок могло превысить 9.
  if (input.mode === 'flf') {
    if (input.startFrame?.path && countKind(out, 'image') < REF_LIMITS.image) {
      out.push({
        path: input.startFrame.path,
        name: input.startFrame.name,
        trigger: 'Первый кадр',
        intent: 'first_frame',
        kind: 'image',
      })
    }
    if (input.endFrame?.path && countKind(out, 'image') < REF_LIMITS.image) {
      out.push({
        path: input.endFrame.path,
        name: input.endFrame.name,
        trigger: 'Последний кадр',
        intent: 'last_frame',
        kind: 'image',
      })
    }
  }

  for (const r of refs) {
    if (out.length >= REF_LIMITS.total) break
    if (r.kind === 'image') {
      if (countKind(out, 'image') >= REF_LIMITS.image) continue
      out.push({
        path: r.path,
        name: r.name,
        trigger: `Picture ${countKind(out, 'image') + 1}`,
        intent: r.imageIntent || 'identity',
        kind: 'image',
      })
    } else if (r.kind === 'video') {
      if (countKind(out, 'video') >= REF_LIMITS.video) continue
      out.push({
        path: r.path,
        name: r.name,
        trigger: `Video ${countKind(out, 'video') + 1}`,
        kind: 'video',
        includeAudio: r.includeAudio,
      })
    } else if (r.kind === 'audio') {
      if (countKind(out, 'audio') >= REF_LIMITS.audio) continue
      out.push({
        path: r.path,
        name: r.name,
        trigger: `Audio ${countKind(out, 'audio') + 1}`,
        kind: 'audio',
      })
    }
  }
  return out
}

function countKind(entries: AssistantRefEntry[], kind: AssistantRefKind): number {
  let n = 0
  for (const e of entries) if (e.kind === kind) n++
  return n
}

/* ──────────────────────────────────────────────────────────────────────────
 * (правка 1178) Ассеты (RefMod) в контексте ассистента.
 *
 * Референсы формы ассистент видит: они перечислены в системном промпте и
 * прикреплены на провод (картинка/видео → digest). Ассеты были невидимы:
 * полоса «Ассеты» есть, а модель о них не знала — и писала промпт так, будто
 * персонажа/локации в прогоне нет.
 *
 * Ассет — НЕ картинка-референс: в DiT он приходит латентом, тегов у пака нет
 * («RefMod currently has no <Name> trigger parser»). Поэтому у записи свой
 * триггер `Asset N` (он НИКОГДА не попадает в промпт как метка) и отдельный
 * лимит: `REFLIMITS.image` ассеты не съедают, иначе выбор ассета отнимал бы
 * слот <Picture N> у настоящего референса.
 * ────────────────────────────────────────────────────────────────────────── */

/** Столько же, сколько в графе: загрузчик пака принимает 8 слотов. */
export const ASSET_LIMIT = 8

/** Один ассет во входных данных (снимок сторов выбора + библиотеки). */
export interface AssistantAssetSource {
  /** id = относительный путь в models/refmods без расширения. */
  id: string
  name: string
  /** person | location | object */
  assetKind: string
  description?: string
  /** 0..1 */
  strength: number
  /** Превью в ComfyUI input/ (пусто — показывать нечего). */
  preview?: string
  copies?: number
}

export interface AssistantAssetEntry {
  id: string
  /** Метка для системного промпта/сервера: «Asset 1». Тегом в промпт НЕ идёт. */
  trigger: string
  name: string
  assetKind: string
  description: string
  strength: number
  preview: string
  copies: number
}

/**
 * Собрать список ассетов для чата. Инварианты:
 *  • нумерация компактная 1..k (по порядку выбора), дырок нет;
 *  • не больше ASSET_LIMIT;
 *  • ассеты с силой 0 (ползунок сброшен) в список не попадают — в граф они
 *    тоже не идут, значит модель не имеет права на них ссылаться.
 */
export function buildAssetSet(sources: AssistantAssetSource[]): AssistantAssetEntry[] {
  const out: AssistantAssetEntry[] = []
  const seen = new Set<string>()
  for (const a of sources) {
    if (!a || typeof a.id !== 'string' || !a.id) continue
    if (seen.has(a.id)) continue
    seen.add(a.id)
    const s = Number.isFinite(a.strength) ? Math.max(0, Math.min(1, a.strength)) : 1
    if (s <= 0) continue
    if (out.length >= ASSET_LIMIT) break
    out.push({
      id: a.id,
      trigger: `Asset ${out.length + 1}`,
      name: a.name || a.id.split('/').pop() || a.id,
      assetKind: a.assetKind || 'person',
      description: (a.description || '').trim().slice(0, 400),
      strength: s,
      preview: typeof a.preview === 'string' ? a.preview : '',
      copies: Number.isFinite(a.copies as number) ? (a.copies as number) : 1,
    })
  }
  return out
}

/* ──────────────────────────────────────────────────────────────────────────
 * (правка 906) «Референсы изменились с прошлого хода».
 *
 * Проблема: метка <Picture N> — это ПОЗИЦИЯ в списке, а не идентификатор файла.
 * Пользователь меняет реф (UI: «убрать» + добавить — новый файл встаёт в конец,
 * см. addVideoRefs), из-за чего <Picture 2> с этого момента означает ДРУГОЙ
 * файл, а в истории чата остались реплики ассистента про старый. Модель видит
 * свежий системный список и свежие описания, но не знает, что номера «переехали»,
 * и охотно продолжает «<Picture 2> — девушка в красном», когда там уже мужчина.
 *
 * Решение: храним в чате отпечаток последнего набора, который модель реально
 * видела (AssistantChat.refSnapshot), и при расхождении добавляем в системный
 * промпт явный блок «что изменилось». Чистые функции — покрыты
 * scratchpad/assistant-ref-replace-check.mjs.
 * ────────────────────────────────────────────────────────────────────────── */

/** Компактная запись набора референсов для хранения в чате. */
export function serializeRefSnapshot(entries: AssistantRefEntry[]): string {
  return JSON.stringify(entries.map((e) => ({ t: e.trigger, p: e.path, n: e.name, i: e.intent, a: e.includeAudio })))
}

interface RefSnapshotItem { t: string; p: string; n: string; i?: string; a?: boolean }

function parseRefSnapshot(raw: string | null | undefined): RefSnapshotItem[] | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return null
    const out: RefSnapshotItem[] = []
    for (const item of parsed) {
      if (!item || typeof item !== 'object') return null
      const t = (item as Record<string, unknown>).t
      const p = (item as Record<string, unknown>).p
      const n = (item as Record<string, unknown>).n
      if (typeof t !== 'string' || typeof p !== 'string' || typeof n !== 'string') return null
      const { i, a } = item as Record<string, unknown>
      out.push({ t, p, n, i: typeof i === 'string' ? i : undefined, a: typeof a === 'boolean' ? a : undefined })
    }
    return out
  } catch {
    return null
  }
}

/**
 * Текст-предупреждение для системного промпта или '' если набор не изменился
 * (или предыдущего снимка нет — первый ход в чате).
 */
export function describeRefsChange(
  prevSnapshot: string | null | undefined,
  entries: AssistantRefEntry[],
): string {
  const prev = parseRefSnapshot(prevSnapshot)
  if (!prev) return ''

  const prevByTrigger = new Map(prev.map((e) => [e.t, e]))
  const nowByTrigger = new Map(entries.map((e) => [e.trigger, e]))

  const changed: string[] = []
  const removed: string[] = []
  const added: string[] = []

  // Метки-теги печатаем в угловых скобках (как их видит модель в промпте),
  // особые триггеры («Первый кадр») — как есть.
  const fmt = (trigger: string): string =>
    /^(Picture|Video|Audio) \d+$/.test(trigger) ? `<${trigger}>` : trigger

  for (const [trigger, now] of nowByTrigger) {
    const before = prevByTrigger.get(trigger)
    if (!before) {
      added.push(`${fmt(trigger)} = «${now.name}»`)
      continue
    }
    if (before.p !== now.path || before.n !== now.name) {
      changed.push(`${fmt(trigger)} — было «${before.n}», стало «${now.name}»`)
    }
  }
  for (const [trigger, before] of prevByTrigger) {
    if (!nowByTrigger.has(trigger)) removed.push(`${fmt(trigger)} = «${before.n}»`)
  }

  if (!changed.length && !removed.length && !added.length) return ''

  const lines = ['=== ⚠️ РЕФЕРЕНСЫ ИЗМЕНИЛИСЬ С ПРОШЛОГО ХОДА ===']
  if (changed.length) lines.push(`Изменены: ${changed.join('; ')}.`)
  if (added.length) lines.push(`Появились: ${added.join('; ')}.`)
  if (removed.length) lines.push(`Убраны: ${removed.join('; ')}.`)
  lines.push(
    'Номера меток могли перейти к ДРУГИМ файлам: в истории этого чата <Picture N>/<Video N>/<Audio N> могли означать другой референс.',
    'Не переноси из прошлых реплик описания, внешность, имена и не ссылайся на старые номера — опирайся ТОЛЬКО на текущий список выше и свежие описания.',
    'Если пользователь говорит «второй референс» / «тот, что был» и по смыслу это уже не текущий файл — уточни, какой именно референс он имеет в виду, прежде чем писать промпт.',
  )
  return lines.join('\n')
}

/** (правка 1443) Только последний запрос, без инструкций/примеров из истории.
 * Если названы теги, пересматриваем только их. Для «опиши подробнее» без
 * номера используем все активные визуальные референсы соответствующего вида. */
export function referenceDetailTargets(text: string, refs: Array<{ trigger: string; kind?: string }>): Set<string> {
  const targets = new Set<string>()
  if (!refs.length) return targets
  const review = /пересмотри|рассмотри|разгляди|присмотрись|вглядись|перепроверь|(?:посмотри|проанализируй).{0,45}(?:ещ[её] раз|снова|заново|внимательн)|(?:ещ[её] раз|снова|заново) (?:посмотри|опиши|изучи)/iu
  const details = /(?:опиши|изучи|разбери|покажи|проанализируй).{0,60}(?:детальн|подробн|точнее|внимательн)|(?:подробн\p{L}*|детальн\p{L}*) (?:опиши|изучи|разбери)|^\s*(?:а )?(?:подробнее|детальнее)(?:[?!. ]*$|\s+.*<(?:Picture|Video))/iu
  const visual = /что (?:(?:ты )?видишь|видно|изображено|написано|на (?:картинке|фото|видео|изображении|рефе|<))|какого цвета|во что одет|какие детали|что за .{1,25} на |что (?:в конце|на последнем кадре)|(?:опиши|изучи|проанализируй|describe|inspect)\s+<(?:Picture|Video) \d+>/iu
  const english = /\b(?:re-?examine|re-?inspect|look (?:again|closer|carefully|more closely)|take another look|in (?:more )?detail|what (?:colou?r|is (?:in|on)|does .{1,50} say))\b/i
  if (![review, details, visual, english].some(re => re.test(text))) return targets
  const named = Array.from(text.matchAll(/\b(picture|video|audio)\s*(\d+)\b/gi), m => `${m[1].toLowerCase()} ${Number(m[2])}`)
  const numbered = Array.from(text.matchAll(/(картинк\p{L}*|фото|изображени\p{L}*|видео|ролик\p{L}*)\s*№?\s*(\d+)/giu),
    m => `${/^(видео|ролик)/i.test(m[1]) ? 'video' : 'picture'} ${Number(m[2])}`)
  const specified = new Set([...named, ...numbered])
  const video = /видео|ролик|\bvideo\b/i.test(text)
  const image = /картинк|фото|изображени|\b(?:image|photo|picture)\b/i.test(text)
  for (const r of refs) {
    if (r.kind === 'audio') continue
    if (specified.size ? specified.has(r.trigger.toLowerCase()) : video === image || video === (r.kind === 'video')) targets.add(r.trigger)
  }
  return targets
}

// Идентификатор версии содержит только тип/номер и короткий отпечаток, без имён файлов.
export function validRefVersion(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 600 &&
    /^(?:none|[pvasf]\d+:[a-f0-9]{24}(?:,[pvasf]\d+:[a-f0-9]{24})*)$/.test(value)
}

type HistoryEntry = { role: string; content: string | unknown[]; refVersion?: string }

const REF_MENTION = /<(Picture|Video|Audio) (\d+)>/gi

/** Сравнение только упомянутых номеров. Непомеченные описания относятся
 * ко всему набору: установить их связь с конкретной картинкой нельзя. */
export function mentionsChangedRefs(text: string, version?: string, current?: string): boolean {
  for (const [, kind, number] of text.matchAll(REF_MENTION)) {
    if (!validRefVersion(version) || !validRefVersion(current)) return true
    const prefix = `${kind[0].toLowerCase()}${number}:`
    const stamp = version.split(',').find(part => part.startsWith(prefix))
    if (!stamp || !current.split(',').includes(stamp)) return true
  }
  return false
}

/** При редактировании формы до следующего запроса версия ещё старая.
 * Для проверки превью и кнопки вставки исключаем изменённые позиции. */
export function liveRefVersion(version: unknown, snapshot: string | undefined, live: AssistantRefEntry[]): string | undefined {
  if (!validRefVersion(version)) return undefined
  const prev = parseRefSnapshot(snapshot)
  if (!prev) return undefined
  if (snapshot === serializeRefSnapshot(live)) return version
  const same = new Set(live.flatMap(r => {
    const before = prev.find(item => item.t === r.trigger)
    if (!before || before.p !== r.path || before.n !== r.name || before.i !== r.intent || before.a !== r.includeAudio) return []
    const slot = `${r.trigger[0].toLowerCase()}${r.trigger.split(' ')[1]}`
    return r.intent?.startsWith('control_source') && r.includeAudio ? [slot, 'a1'] : [slot]
  }))
  return version.split(',').filter(part => same.has(part.split(':')[0])).join(',') || 'none'
}

/** Меняется только копия истории на пути к модели. Старые ответы могут
 * описывать заменённую картинку вообще без тега. Не воспроизводим их как
 * наблюдения; сохраняем пожелания человека и сюжетные поля сценария. */
export function scopeReferenceHistory(messages: HistoryEntry[], current: string, previous?: string): boolean {
  const last = messages.findLastIndex(m => m.role === 'user')
  let stale = false
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    const version = validRefVersion(msg.refVersion) ? msg.refVersion : undefined
    delete msg.refVersion // служебные данные не уходят в llama.cpp
    if (i >= last || msg.role === 'system' || typeof msg.content !== 'string') continue
    if (version === current) continue
    const hasTags = /<(?:Picture|Video|Audio) \d+>/i.test(msg.content)
    if (hasTags && !mentionsChangedRefs(msg.content, version, current)) continue
    if (version === 'none' && !hasTags) continue
    if (!version && (previous === 'none' || !previous) && current === 'none' && !hasTags) continue
    stale = true
    const historyText = msg.content.replace(REF_MENTION, (tag, kind, n) =>
      mentionsChangedRefs(tag, version, current) ? `[прежний ${kind} ${n}]` : tag)
    if (msg.role === 'user') {
      msg.content = `[Предыдущий набор референсов; сохрани замысел и пожелания.] ${historyText}`
      continue
    }
    const story = msg.content.split('\n').filter(line => {
      // «1. <Picture 1> — …» может быть простым списком наблюдений. В смешанном
      // ответе оставляем только строки, чьи метки всё ещё актуальны.
      if (/<(?:Picture|Video|Audio) \d+>/i.test(line)) return !mentionsChangedRefs(line, version, current)
      return /^\s*(?:summary|сюжет|идея|сценарий|overall_soundscape|non_diegetic_music|shot_type|camera_movement)\s*:/i.test(line) ||
        /^\s*(?:#{1,6}\s*)?(?:\*\*)?(?:идея|вариант|idea|option)\s+\d+/i.test(line)
    }).join('\n')
    msg.content = story ? `[Замысел прежней версии; внешность и метки устарели.]\n${story}` : '[Ответ относился к прежним референсам.]'
  }
  return stale
}

