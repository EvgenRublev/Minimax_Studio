/**
 * Fence-логика ассистента (LLM-чат) — правка 34.
 *
 * Модель инструктирована (src/lib/h3-prompt-spec.ts) ВСЕГДА оборачивать
 * готовый структурированный промпт в fence ```text ... ```. UI опирается на
 * это: содержимое fence рендерится как карточка-«промпт» с копированием,
 * а кнопка «В промпт» вставляет именно его в редактор.
 *
 * Чистые функции (без React) — чтобы их можно было покрывать тестами
 * без DOM (scratchpad harness: fence-view-test.mjs) и чтобы единый
 * источник истины для fence-разбора использовали и вью, и тесты.
 */

export interface FenceParse {
  /** Текст ПЕРЕД fence (пояснение модели), обрезанный. */
  preamble: string
  /** Промпт ВНУТРИ fence, обрезанный. */
  prompt: string
  /** Текст ПОСЛЕ закрывающего fence, обрезанный (пусто при стриминге). */
  trailing: string
  /** true, если найден только ОТКРЫВАЮЩИЙ fence (стрим ещё идёт). */
  streaming: boolean
}

/** Официальные структурные поля H3 (первые поля FORMAT A и FORMAT B). */
const H3_FIELD_RE = /(subject_definitions|integrated_multimodal_description)\s*:/i

/**
 * Содержит ли текст настоящий маркер H3-поля.
 * Сам по себе fence ``` НЕ считается: в обычных ответах (Q&A, советы)
 * могут цитироваться фрагменты кода.
 */
export function hasH3Field(content: string): boolean {
  return !!content && H3_FIELD_RE.test(content)
}

/**
 * (правка 823) Ответ помечен как оборванный (правка 717 добавляет в конец
 * текста одну из этих пометок, либо сам ответ — синтетическая реплика
 * `_[Ошибка: …]_`). Обрывок незакрытого fence или текст ошибки вставлять в
 * промпт/клип НЕЛЬЗЯ — это «готовый» промпт, которого нет.
 */
const TRUNCATION_MARKERS = [
  '_[Ответ прерван',
  '_[Ответ обрезан лимитом',
  '_[Соединение прервано',
  '_[Ошибка:',
] as const

export function isTruncatedAnswer(content: string): boolean {
  return TRUNCATION_MARKERS.some((m) => content.includes(m))
}

/** (правка 831) Забрать текст до синтетической пометки обрыва/ошибки
 *  (правка 717 добавляет её в самый конец сообщения после `\n\n`). Без этого
 *  незакрытый fence `\`\`\`text\n…` проглатывал строку `_[Ответ прерван…]_`
 *  внутрь тела промпта, и пометка рендерилась и копировалась как часть
 *  самого промпта. */
function stripTrailingStatusMarker(raw: string): { body: string; marker: string } {
  const m = raw.match(/\n\n(_\[(?:Ответ прерван|Ответ обрезан лимитом|Соединение прервано|Ошибка:)[^\n]*\]_)\s*$/)
  if (!m || typeof m.index !== 'number') return { body: raw, marker: '' }
  return { body: raw.slice(0, m.index), marker: m[1] }
}

/** Есть ли в тексте ХОТЯ БЫ ОДИН закрытый fence. */
export function hasCompleteFence(content: string): boolean {
  return /```[a-zA-Z]*\s*\n?[\s\S]*?\n?\s*```/.test(content)
}

/**
 * (правка 1218) Нормализация контракта fence в готовом ответе.
 *
 * Живые прогоны Qwen3.5 9B (scratchpad/assistant-live-eval.mjs) показали три
 * регулярных отступления от системного промпта, которые ломают UI:
 *   • промпт полями H3 БЕЗ fence (ControlNet/Изображения — до 3/4 ответов);
 *   • fence открыт, но не закрыт;
 *   • промпт продублирован обычным текстом ПЕРЕД fence.
 * Промпт-инструкции это снижают, но не устраняют, поэтому готовый ответ
 * нормализуется детерминированно: поля H3 всегда попадают в закрытый fence,
 * дубль перед fence отбрасывается. Стриминг не трогаем — нормализация
 * выполняется при коммите реплики в чат.
 */
const H3_FIELD_LINE_RE = /^[ \t]*(subject_definitions|integrated_multimodal_description|summary|retention_analysis|detailed_description|overall_soundscape|non_diegetic_music)\s*:/im

/** Русские названия полей, которые модель иногда подставляет (правка 1218). */
const RU_FIELD_NAMES: Array<[RegExp, string]> = [
  [/^\s*интегрированное\s+мультимодальное\s+описание\s*:/gim, 'integrated_multimodal_description:'],
  [/^\s*общая\s+звуковая\s+сцена\s*:/gim, 'overall_soundscape:'],
  [/^\s*немедийная\s+музыка\s*:/gim, 'non_diegetic_music:'],
]

export function normalizeAssistantFence(raw: string): string {
  if (!raw) return raw
  let body = raw
  for (const [re, en] of RU_FIELD_NAMES) body = body.replace(re, en)

  const { body: cleaned, marker } = stripTrailingStatusMarker(body)
  if (!H3_FIELD_LINE_RE.test(cleaned)) return raw

  // Продление: ответ без fence, но с маркерами `clip: N` — это штатный
  // формат (parsePlainClipSections). Один общий fence склеил бы клипы в одну
  // карточку, поэтому такие ответы не трогаем.
  if (!/```/.test(cleaned) && /(?:^|\n)\s*clip\s*:\s*\d+/i.test(cleaned)) return raw

  const fenceCount = (cleaned.match(/```/g) || []).length
  let out = cleaned

  if (fenceCount > 0) {
    const firstFence = cleaned.indexOf('```')
    const preamble = cleaned.slice(0, firstFence)
    // Дубль промпта до fence: оставляем только fence-часть.
    if (H3_FIELD_LINE_RE.test(preamble)) out = cleaned.slice(firstFence).trimStart()
    // Открытый fence без закрывающего — закрываем.
    const count = (out.match(/```/g) || []).length
    if (count % 2 === 1) out = `${out.trimEnd()}\n\`\`\``
  } else {
    // Полей H3 нет внутри fence — оборачиваем от первой строки поля.
    const start = cleaned.search(H3_FIELD_LINE_RE)
    if (start < 0) return raw
    const preamble = cleaned.slice(0, start).trimEnd()
    const prompt = cleaned.slice(start).trimEnd()
    out = `${preamble ? `${preamble}\n\n` : ''}\`\`\`text\n${prompt}\n\`\`\``
  }

  return marker ? `${out}\n\n${marker}` : out
}

/**
 * Разобрать ответ ассистента на preamble / fence-промпт / trailing.
 * Возвращает null, если fence нет вообще.
 *
 * - Полный fence (```text … ```) → prompt = содержимое, trailing = всё
 *   после закрывающего fence.
 * - Только открывающий fence (стриминг, закрывающий ещё не прилетел) →
 *   prompt = всё после открывающего fence, streaming = true.
 */
export function parseFence(raw: string): FenceParse | null {
  if (!raw) return null
  const { body, marker } = stripTrailingStatusMarker(raw)
  let m = body.match(/```[a-zA-Z]*\s*\n?([\s\S]*?)\n?\s*```/)
  let streaming = false
  if (!m) {
    const open = body.match(/```[a-zA-Z]*[ \t]*\n?([\s\S]*)$/)
    if (!open) return null
    m = open
    streaming = true
  }
  const idx = body.indexOf(m[0])
  const preamble = body.slice(0, idx).trim()
  const rest = streaming ? '' : body.slice(idx + m[0].length).trim()
  const trailing = [rest, marker].filter(Boolean).join('\n\n')
  return { preamble, prompt: m[1].trim(), trailing, streaming }
}

/**
 * (правка 427) Разобрать ВСЕ fence-блоки сообщения (не только первый, как
 * parseFence): в extend-чатах модель выдаёт промпт КАЖДОГО клипа отдельным
 * fence с маркером `clip: N` — UI рисует карточку и кнопку вставки на
 * каждый. Порядок сегментов = порядок fence в тексте; текст между fence
 * попадает в preamble/trailing соседних сегментов. Незакрытый fence в конце
 * (стриминг) — последний сегмент с streaming=true.
 */
export function parseAllFences(raw: string): FenceParse[] {
  if (!raw) return []
  const { body, marker } = stripTrailingStatusMarker(raw)
  const out: FenceParse[] = []
  const re = /```[a-zA-Z]*\s*\n?([\s\S]*?)\n?\s*```/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(body)) !== null) {
    out.push({ preamble: body.slice(last, m.index).trim(), prompt: m[1].trim(), trailing: '', streaming: false })
    last = m.index + m[0].length
  }
  const rest = body.slice(last)
  // Незакрытый fence в конце — стриминг: важно проверять ДАЖЕ когда
  // завершённых fence не было вовсе (единственный fence ещё стримится).
  const open = rest.match(/```[a-zA-Z]*[ \t]*\n?([\s\S]*)$/)
  if (open && typeof open.index === 'number') {
    out.push({
      preamble: rest.slice(0, open.index).trim(),
      prompt: open[1].trim(),
      trailing: marker,
      streaming: true,
    })
  } else if (out.length) {
    const tail = [rest.trim(), marker].filter(Boolean).join('\n\n')
    if (tail) out[out.length - 1].trailing = tail
  }
  return out
}

/** (правка 427) Маркер клипа в extend-чате: первая строка fence `clip: N`
 *  (регистронезависимо, пробелы вокруг `:` допустимы). null — маркера нет. */
export function parseClipMarker(fenceContent: string): number | null {
  if (!fenceContent) return null
  const firstLine = fenceContent.split('\n', 1)[0].trim()
  // (правка 1149) Модель иногда ставит маркер НЕ отдельной строкой:
  // `clip: 1 integrated_multimodal_description: ...`. Номер читаем и в этом
  // случае — хвост строки остаётся частью промпта (см. stripClipMarker).
  const m = firstLine.match(/^clip\s*:\s*(\d+)(?![0-9])/i)
  if (!m) return null
  const n = parseInt(m[1], 10)
  return Number.isFinite(n) && n >= 1 ? n : null
}

/** (правка 427, 1149) Промпт клипа без маркера `clip: N` — то, что реально
 *  вставляется в карточку клипа. Если маркер слит с первым полем
 *  (`clip: 1 integrated_multimodal_description: ...`), вырезаем ТОЛЬКО
 *  префикс `clip: N`, остаток строки сохраняем. */
export function stripClipMarker(fenceContent: string): string {
  const lines = fenceContent.split('\n')
  const first = (lines[0] ?? '').trim()
  const m = first.match(/^clip\s*:\s*(\d+)(?![0-9])\s*/i)
  if (!m) return fenceContent.trim()
  const rest = first.slice(m[0].length).trim()
  const tail = lines.slice(1).join('\n').trim()
  return [rest, tail].filter(Boolean).join('\n').trim()
}

/**
 * (правка 1149) Ассистент иногда отвечает в extend-чате БЕЗ ```text-fence —
 * просто текстом с маркерами `clip: N` (так случилось на реальном отчёте:
 * промпты были верные, а кнопок «В клип N» не было, потому что fence-парсер
 * находил ноль блоков). Возвращаем те же секции, что и fence-парсер:
 * промпт на каждый маркер; без маркеров — весь текст одним промптом
 * (только если он похож на H3-промпт).
 */
export function parsePlainClipSections(raw: string): Array<{ clip: number | null; prompt: string }> {
  if (!raw) return []
  const text = raw.replace(/^\s*```[a-zA-Z0-9_-]*\s*$/gm, '').trim()
  if (!text) return []
  const lines = text.split('\n')
  const starts: Array<{ line: number; clip: number }> = []
  lines.forEach((l, i) => {
    const m = l.trim().match(/^clip\s*:\s*(\d+)(?![0-9])/i)
    if (m) starts.push({ line: i, clip: parseInt(m[1], 10) })
  })
  if (!starts.length) {
    if (!/integrated_multimodal_description|subject_definitions/i.test(text)) return []
    return [{ clip: null, prompt: text }]
  }
  const out: Array<{ clip: number | null; prompt: string }> = []
  starts.forEach((s, k) => {
    const end = k + 1 < starts.length ? starts[k + 1].line : lines.length
    const prompt = stripClipMarker(lines.slice(s.line, end).join('\n'))
    if (prompt) out.push({ clip: s.clip, prompt })
  })
  return out
}

function stripDecorativeQuotes(t: string): string {
  return t.replace(/^["«]+/, '').replace(/["»]+$/g, '').trim()
}

/** (правка 828) Референсные метки FORMAT B: <Picture N>/<Video N>/<Subject N>
 *  (и закрывающие). В FORMAT A они запрещены спекой (h3-prompt-spec.ts);
 *  при генерации в режимах t2v/flf generate-view вычищает их из промпта
 *  (правка 150) — молча. <Audio N> НЕ считаем: он легален и в A.
 *  (правка 919) extend — НЕ сюда: в продлении <Picture N> РАБОТАЮТ (рефы
 *  уходят в ref_images каждого клипа), а теги не вычищаются. */
const REF_TAG_RE = /<\/?(?:Picture|Video|Subject)\s*\d+\s*>/i

/** Есть ли в вставляемом промпте метки референсов (≈ FORMAT B). */
export function hasRefTags(prompt: string): boolean {
  return !!prompt && REF_TAG_RE.test(prompt)
}

/**
 * (правка 919) Проверка меток ПРОДЛЕНИЯ — отдельно от hasRefTags.
 * В extend-клипах <Picture N> поддерживаются: картинки-рефы вкладки идут
 * в ref_images.ref_image_N КАЖДОГО клипа (minimax-h3-template.ts:2328-2337),
 * и никакой код теги из промпта клипа не вырезает. Поэтому предупреждение
 * «метки будут удалены» было ложным (правка 828 считала extend режимом A).
 * Реально «мёртвые» в продлении теги:
 *   • <Subject N> — FORMAT B, ни к чему не привязан;
 *   • <Video N> при N >= 2 — ролик продления один, <Video 1> добавляется
 *     автоматически (extend-view.tsx, правка 165).
 * Возвращает true, если такие метки есть. <Picture N> не трогаем — они рабочие.
 */
const EXTEND_DEAD_TAG_RE = /<\/?Subject\s*\d+\s*>|<\/?Video\s+([2-9]|\d{2,})\s*>/i

export function hasExtendDeadTags(prompt: string): boolean {
  return !!prompt && EXTEND_DEAD_TAG_RE.test(prompt)
}

/**
 * (правка 919) «Висячие» <Picture N> в промпте клипа: номер больше числа
 * добавленных картинок-рефов. Такой тег ссылается в пустоту — предупреждаем.
 */
export function hasDanglingPictureTags(prompt: string, refCount: number): boolean {
  if (!prompt) return false
  const re = /<Picture\s+(\d+)\s*>/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(prompt)) !== null) {
    const n = parseInt(m[1], 10)
    if (n >= 1 && n > refCount) return true
  }
  return false
}

/**
 * (правка 1062) Все «висячие» метки промпта сразу по трём видам референсов:
 * номер больше числа прикреплённых активов этого вида. Возвращает сами теги
 * (`<Picture 2>`, …) в порядке появления — для предупреждения при вставке
 * ответа ассистента в форму (генерация такие теги всё равно отклонит).
 */
export function danglingRefTags(
  prompt: string,
  counts: { Picture: number; Video: number; Audio: number },
): string[] {
  if (!prompt) return []
  const out: string[] = []
  const re = /<(Picture|Video|Audio)\s+(\d+)\s*>/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(prompt)) !== null) {
    // (правка 1106) Ключ счётов всегда с большой буквы, а тег в промпте модель
    // может написать и <picture 1> (регистр в регулярке не проверялся) —
    // раньше такие метки считались «несуществующими» и ловили ложный тост.
    const kind = (m[1][0].toUpperCase() + m[1].slice(1).toLowerCase()) as keyof typeof counts
    const n = parseInt(m[2], 10)
    const have = counts[kind] ?? 0
    if (n >= 1 && n > have && !out.includes(m[0])) out.push(m[0])
  }
  return out
}

/**
 * (правка 1106) Обратная сторона danglingRefTags: референсы, которые
 * ПРИКРЕПЛЕНЫ, но в промпте не упомянуты ни одной меткой. Жалоба зеркальная
 * («иногда наоборот ничего не указывает»): реф в форме есть, а привязки к нему
 * в промпте нет, и в кадре он не работает. Возвращает ожидаемые теги в порядке
 * нумерации (`<Picture 2>`, …).
 */
export function unusedRefTags(
  prompt: string,
  counts: { Picture: number; Video: number; Audio: number },
): string[] {
  if (!prompt) return []
  const used = new Set<string>()
  const re = /<\/?(Picture|Video|Audio)\s+(\d+)\s*>/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(prompt)) !== null) {
    used.add(`${m[1].toLowerCase()} ${parseInt(m[2], 10)}`)
  }
  const out: string[] = []
  for (const kind of ['Picture', 'Video', 'Audio'] as const) {
    for (let n = 1; n <= (counts[kind] ?? 0); n++) {
      if (!used.has(`${kind.toLowerCase()} ${n}`)) out.push(`<${kind} ${n}>`)
    }
  }
  return out
}

/**
 * (правка 1179) Вычистить метки, которые ссылаются на несуществующие референсы
 * (номер больше числа прикреплённых активов вида). Нужно как действие в тосте
 * «В промпт»: слабая модель упорно ставит <Picture 1>, когда картинок-рефов нет
 * вовсе (в прогоне только ассеты), а генерация такой промпт отклоняет.
 * Метки существующих видов не трогаем; `<Subject N>` тоже — его значение
 * определяет `subject_definitions`, а не счётчик картинок.
 */
export function stripDanglingTags(
  prompt: string,
  counts: { Picture: number; Video: number; Audio: number },
): string {
  if (!prompt) return ''
  const stripped = prompt.replace(
    /<(Picture|Video|Audio)\s+(\d+)\s*>/gi,
    (all, kind: string, num: string) => {
      const key = (kind[0].toUpperCase() + kind.slice(1).toLowerCase()) as keyof typeof counts
      const n = parseInt(num, 10)
      return n >= 1 && n > (counts[key] ?? 0) ? '' : all
    },
  )
  // После вырезанных тегов остаются двойные пробелы и « .» на месте слова —
  // причёсываем построчно, структуру полей H3 (переносы) не трогаем.
  return stripped
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+([,.;:!?])/g, '$1')
    .replace(/[ \t]+$/gm, '')
    .trim()
}

/**
 * Извлечь вставляемый H3-промпт из ответа ассистента (правка 34):
 * 1) содержимое fence-блока — ровно между ```text и ```, т.е. обрезка
 *    ПО ЗАКРЫВАЮЩЕМУ FENCE, а не до конца строки; (правка 823) только если
 *    внутри есть настоящие H3-поля (иначе это код-цитата из Q&A);
 * 2) fence нет — от первого маркера H3-поля, также с обрезкой по
 *    закрывающему fence, если он встречается;
 * 3) (правка 823) иначе — пустая строка: текст без H3-структуры (Q&A,
 *    пояснение, обрывок) в поле промпта не вставляется.
 * Возвращает '' если ничего пригодного нет.
 */
export function extractInsertablePrompt(content: string): string {
  if (!content) return ''

  // (правка 823) Fence — предпочтительный источник, НО только если внутри
  // настоящие H3-поля. Раньше любой ``` (пример кода в Q&A, цитата) вставлялся
  // в поле промпта как «промпт» — один из каналов «странных результатов».
  const fence = content.match(/```[a-zA-Z]*\s*\n?([\s\S]*?)\n?\s*```/)
  if (fence && fence[1].trim() && hasH3Field(fence[1])) {
    return stripDecorativeQuotes(fence[1].trim())
  }

  // 2) Нет (полного) fence: от первого H3-поля, с обрезкой по закрывающему
  //    fence, если он всё же встречается дальше.
  //    (правка 823) Для ОБОРВАННОГО ответа этот путь запрещён: без закрытого
  //    fence текст мог быть обрезан посередине — вставили бы полупромпт.
  if (!isTruncatedAnswer(content)) {
    const marker = content.search(H3_FIELD_RE)
    if (marker >= 0) {
      let text = content.slice(marker)
      const close = text.search(/\n\s*```/)
      if (close >= 0) text = text.slice(0, close)
      return stripDecorativeQuotes(text.trim())
    }
  }

  // 3) (правка 823) Фолбэк «последний абзац > 40 символов» УДАЛЁН.
  //    Он вставлял в поле промпта русское пояснение из Q&A («Этот абзац
  //    объясняет причину…») или обрывок ответа — это не H3-промпт.
  //    Нет fence с H3-полями и нет маркера поля → вставлять нечего.
  return ''
}
