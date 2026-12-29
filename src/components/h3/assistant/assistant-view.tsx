'use client'

/**
 * AssistantView — local LLM chat tab (правка 24; multi-chat in правка 30).
 *
 * Runs Gemma 4 12B (GGUF Q4, multimodal) through the ComfyUI embedded python
 * (llama-cpp-python) — see tools/llm_server.py and src/lib/llm-runner.ts.
 * The system prompt is the MiniMax H3 prompt guide (H3_OFFICIAL_PROMPT_SPEC
 * in src/lib/h3-prompt-spec.ts, sourced from src/lib/prompt-guide.md),
 * enriched with live session context (loaded references with their numbers),
 * so the assistant can emit correct <Picture N> tags automatically — no
 * manual binding (правка 168). The prompt draft is NOT injected into the
 * system prompt: it was the cross-chat topic leak; «Улучшить мой промпт»
 * quotes the draft in the user's message explicitly when wanted.
 *
 * Chats live in the persisted assistant-chats store: multiple named
 * conversations, the active one is restored on mount, and the model
 * "remembers" a chat because its (capped) history is replayed with every
 * request.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { motion } from 'framer-motion'
import {
  BotIcon,
  SendIcon,
  SquareIcon,
  DownloadIcon,
  ArrowDownToLineIcon,
  SparklesIcon,
  WandSparklesIcon,
  PlusIcon,
  MessageSquareIcon,
  XIcon,
  PencilIcon,
  CopyIcon,
  CheckIcon,
  ChevronRightIcon,
  PaperclipIcon,
  FilmIcon,
  Trash2Icon,
} from 'lucide-react'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { getClipboardImageFiles, hasClipboardImage } from '@/lib/paste-utils'
import { useGenStore } from '@/lib/gen-store'
import { useAssistantChats, type AssistantChatMessage, type AssistantChatMode } from '@/lib/assistant-chats-store'
import { useControlNetTarget } from '@/lib/controlnet-target-store' // (правка 502)
import { usePhotoStore } from '@/lib/photo-store' // (правка 1181) чат вкладки «Изображения»
import {
  useAssistantStream,
  getReferences,
  runAssistantCompletion,
  stopAssistantStream,
  stopStreamForChat,
  isStreamActive,
  type LlmStatusResp,
  type ChatAttachment,
} from '@/lib/assistant-stream'
import { liveRefVersion, mentionsChangedRefs, serializeRefSnapshot } from '@/lib/assistant-refs'
import { uploadChatAttachment } from '@/lib/upload'
import { MentionTagWithPreview } from '@/components/h3/mention-preview'
import { VoiceInputButton } from '@/components/h3/voice-input-button'
// (правка 719) Превью вложения с полноэкранным просмотром — как на «Генерации».
import { RefPreviewThumb } from '@/components/h3/ref-preview-thumb'
import { parseAllFences, parsePlainClipSections, parseClipMarker, stripClipMarker, hasH3Field, hasCompleteFence, isTruncatedAnswer, extractInsertablePrompt, hasRefTags, hasExtendDeadTags, hasDanglingPictureTags, danglingRefTags, unusedRefTags, stripDanglingTags } from '@/lib/assistant-fence'
import { MarkdownText } from '@/components/h3/assistant/markdown-text'
// (правка 719) Просмотр референса по клику на тег — как на «Генерации».
import { RefViewerDialog, type RefViewerData } from '@/components/h3/ref-viewer-dialog'
import { useAssistantDraft } from '@/lib/assistant-draft-store'
import { DEFAULT_LLM_MODEL_ID } from '@/components/h3/llm-model-selector' // (правка 268)
import { MODELS } from '@/lib/models-config'
import { useTranslation } from 'react-i18next' // (правка 955)

/** Live download state derived from /api/models/status. */
interface DlInfo {
  active: boolean
  received: number
  total: number | null
  speed: number
  error: string | null
}

/**
 * Имя модели ассистента для подписей — из конфига моделей по modelId
 * статуса, с fallback на стандартную Qwen3.5 9B.
 * Своя модель ('llm_custom') — по имени файла из статуса.
 */
function llmDisplayName(modelId?: string | null, modelName?: string | null): string {
  if (modelId === 'llm_custom') return modelName ? `своя: ${modelName}` : 'своя модель (GGUF)'
  if (modelId === 'llm_assistant_bonsai') return 'Bonsai 2 27B'
  if (modelId === 'llm_assistant_bonsai_light') return 'Bonsai 2 27B (PTQ1_0)'
  if (modelId === 'llm_assistant_bonsai25') return 'Bonsai 2.5 27B (PTQ1_0+MTP)'
  if (modelId) {
    const m = MODELS.find((x) => x.id === modelId)
    if (m) return m.label
  }
  // Bonsai/Gemma/Qwen virtual ids may be absent from MODELS; the status
  // carries the real GGUF name, so do not fall back to the Qwen default.
  if (modelName) {
    // (правка 1344) имя файла 2.5 ('...-2.5-...') — отдельная подпись
    if (/bonsai[-\s]?2\.5/i.test(modelName)) return 'Bonsai 2.5 27B'
    if (/bonsai/i.test(modelName)) return 'Bonsai 2 27B'
    if (/gemma/i.test(modelName)) return 'Gemma 4 12B'
    if (/qwen/i.test(modelName)) return 'Qwen3.5 9B'
    return modelName
  }
  return 'Qwen3.5 9B (по умолчанию)'
}

/**
 * (правка 970) Старые быстрые запросы extend-чата содержали техническую
 * инструкцию про ```text fence и `clip: N` — она уходила в пузырь пользователя
 * как непонятный системный текст. Показываем человеческую формулировку, не
 * переписывая сохранённую историю (модель всё равно получает system-промпт).
 */
function displayUserText(text: string): string {
  if (!text.includes('```text fence')) return text
  const all = text.match(/всех\s+(\d+)\s+клипов/i)
  if (all) {
    return `Заполни (или улучши) промпты всех ${all[1]} клипов продления по контексту исходника — по одному описанию на каждый клип.`
  }
  if (/Предложи\s+2[–-]3\s+клипа/i.test(text)) {
    return 'Предложи 2–3 клипа продления по контексту исходного видео — с номерами клипов, я создам для них карточки.'
  }
  return text
}

export function AssistantView({
  panelMode,
  onCollapse,
}: {
  /** (правка 442) Панельный режим: режим чатов жёстко привязан к вкладке
   *  ('generate'/'extend'), переключатель режима в списке чатов скрыт,
   *  шапка компактная, список чатов — выдвижной поверх чата. */
  panelMode?: AssistantChatMode
  /** (правка 442) Кнопка сворачивания панели в узкий рейл (в шапке). */
  onCollapse?: () => void
} = {}) {
  const { t: tt } = useTranslation() // (правка 955)

  const inPanel = panelMode !== undefined
  // (правка 442) Список чатов в панели — выдвижной поверх чата (места мало).
  const [chatListOpen, setChatListOpen] = useState(false)
  /* ── chats (persisted store; hydrated on mount to stay SSR-safe) ── */
  const chats = useAssistantChats((s) => s.chats)
  // (правка 266) Реактивная подписка на pendingImprove: если вкладка уже
  // смонтирована, ни streaming, ни activeId не меняются — без подписки эффект
  // автозапуска не перезапускался и запрос висел бессрочно.
  const pendingImprove = useAssistantChats((s) => s.pendingImprove)
  // (правка 427) Режим-фильтр списка чатов: «Генерация» / «Продление».
  const assistantMode = useAssistantChats((s) => s.assistantMode)
  const [activeId, setActiveId] = useState<string | null>(null)
  // (правка 427) Режим АКТИВНОГО чата: от него зависят превью тегов
  // (<Picture N> → extendImageRefs в extend-чатах, refImages вкладки
  // ControlNet в controlnet-чатах (правка 502)), подписи карточек fence
  // и набор кнопок вставки («В промпт» vs «В клип N»).
  const activeChatMode: AssistantChatMode =
    chats.find((c) => c.id === activeId)?.mode ?? 'generate'
  const isExtendChat = activeChatMode === 'extend'
  // (правка 502)
  const isControlNetChat = activeChatMode === 'controlnet'
  // (правка 1181) Чат вкладки «Изображения»: свои референсы (photo-store), свои
  // кнопки вставки и своя подсказка — картинный промпт не про движение/звук.
  const isPhotoChat = activeChatMode === 'photo'
  // (правка 540) guide3d убран — перенос движения через вкладку ControlNet

  // (правка 256) Черновик ввода/вложения — в стиле-сторе, а не useState:
  // вкладки размонтируются (AnimatePresence key={activeTab}) и локальный
  // стейт терялся при переключении «Ассистент → Генерация → обратно».
  const input = useAssistantDraft((s) => s.input)
  const setInput = useAssistantDraft((s) => s.setInput)
  const [status, setStatus] = useState<LlmStatusResp | null>(null)
  const [dl, setDl] = useState<DlInfo>({ active: false, received: 0, total: null, speed: 0, error: null })
  // (правка 83) Фактический размер выбранной LLM-модели (из /api/models/status)
  // вместо хардкода «~5.7 ГБ» (у Qwen ~5.7 ГБ, у других квантов — свой размер).
  const [sizeLabel, setSizeLabel] = useState<string | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  // (правка 267) «Прилип к низу»: автопрокрутка только пока пользователь у низа
  // (<80px от дна); прокрутил вверх — стрим его не сбрасывает. См. onScroll
  // контейнера и эффект ниже.
  const stickToBottomRef = useRef(true)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const [copiedPrompt, setCopiedPrompt] = useState<string | null>(null)
  // (правка 1068) Копирование ответа ассистента целиком. Раньше копировать
  // можно было только промпт из ```text-fence; в чатах, где модель ответила
  // без fence (частый случай в ControlNet), кнопки копирования не было вовсе.
  const [copiedMessage, setCopiedMessage] = useState<string | null>(null)

  /* ── (правка 86) Вложение к сообщению чата (изображение / видео) ── */
  const attachment = useAssistantDraft((s) => s.attachment)
  const setAttachment = useAssistantDraft((s) => s.setAttachment)
  const [attUploading, setAttUploading] = useState(false)
  const attFileRef = useRef<HTMLInputElement>(null)
  /**
   * (правка 717) Флаг «отправка уже идёт». isStreamActive() не помогает в
   * окне загрузки вложения (поток ещё не стартовал), и быстрые кнопки/Enter
   * могли запустить второй send() — сообщение дописывалось дважды, а второй
   * запрос молча отбрасывался по `if (running) return`.
   */
  const sendingRef = useRef(false)

  /* ── In-flight reply (правка 31: движок живёт на уровне модуля) ──
   * Стрим выполняется в src/lib/assistant-stream.ts и переживает
   * размонтирование этой вкладки (AnimatePresence). Здесь только
   * «переподключаемся»: пока ответ идёт в этом чате — рендерим живой
   * хвост; завершённый ответ появляется сам, т.к. сообщения ниже
   * выводятся реактивно из персист-стора чатов. */
  const streamChatId = useAssistantStream((s) => s.chatId)
  const streamText = useAssistantStream((s) => s.text)
  const streaming = streamChatId !== null
  const streamingHere = streamChatId === activeId

  // (правка 719) Просмотр референса по клику на тег <Picture N>/<Video N>
  // в ответе ассистента — как на вкладке «Генерация».
  const [viewingRef, setViewingRef] = useState<RefViewerData | null>(null)

  // Live references (for hover previews on <Picture N>/<Video N> tags).
  const refs = useGenStore((s) => s.video.refs)
  const genMode = useGenStore(s => s.video.mode)
  const photoMode = usePhotoStore(s => s.mode)
  const extendSource = useGenStore(s => s.video.extendSourceVideoPath)
  const controlSource = useControlNetTarget(s => s.source)
  const controlType = useControlNetTarget(s => s.params.controlType)
  // (правка 587) Подписка на непустоту промпта: ярлык кнопки «Исправить мой
  // промпт / Предложить идеи» раньше читал getState() в рендере — нереактивно,
  // метка оставалась старой до чужого ре-рендера.
  const hasPrompt = useGenStore((s) => s.video.prompt.trim().length > 0)
  // (правка 427) Extend-режим: референсы и клипы вкладки «Продление» —
  // <Picture N> в extend-чатах нумеруются по extendImageRefs, а кнопки
  // «В клип N» — по числу extendClips.
  const extendRefs = useGenStore((s) => s.video.extendImageRefs)
  const extendClipsCount = useGenStore((s) => s.video.extendClips.length)
  // (правка 502) ControlNet-режим: <Picture N> нумеруются по refImages
  // вкладки «ControlNet» (controlnet-target-store).
  const controlnetRefs = useControlNetTarget((s) => s.refImages)
  // Ярлык быстрой кнопки ControlNet-чата: «Исправить» имеет смысл только
  // когда в поле вкладки уже есть промпт; иначе предлагаем придумать с нуля.
  const controlnetHasPrompt = useControlNetTarget((s) => s.prompt.trim().length > 0)
  // (правка 1181) Photo-чат: <Picture N> нумеруются по референсам вкладки
  // «Изображения» (photo-store), ярлык быстрой кнопки — по её же промпту.
  const photoRefs = usePhotoStore((s) => s.refs)
  const photoHasPrompt = usePhotoStore((s) => s.prompt.trim().length > 0)

  /** Build a preview URL for a reference by (kind, 1-based index).
   *  (правка 427) В extend-чате <Picture N> — это extendImageRefs вкладки
   *  «Продление», а не refs вкладки «Генерация».
   *  (правка 502) В controlnet-чате — refImages вкладки «ControlNet».
   *  (правка 1181) В photo-чате — refs вкладки «Изображения» (только картинки). */
  const previewFor = useCallback(
    (kind: 'image' | 'video', index: number): { url?: string; label?: string; path?: string } => {
      // (правка 502) ControlNet: только картинки (refImages без поля kind).
      if (isControlNetChat) {
        if (kind === 'video' && index === 1 && controlSource) {
          return { url: controlSource.url, label: controlSource.filename, path: controlSource.inputSource }
        }
        if (kind !== 'image') return {}
        const r = controlnetRefs[index - 1]
        if (!r) return {}
        const url =
          r.previewUrl ||
          (r.path ? `/api/comfy/file?filename=${encodeURIComponent(r.path)}&type=input` : undefined)
        return { url, label: r.name, path: r.path }
      }
      // (правка 1181) «Изображения»: тоже только картинки — полоса референсов
      // вкладки принимает PNG/JPG, видео-референсов в режиме картинок нет.
      if (isPhotoChat) {
        if (kind !== 'image') return {}
        const r = photoRefs[index - 1]
        if (!r) return {}
        const url =
          r.previewUrl ||
          (r.path ? `/api/comfy/file?filename=${encodeURIComponent(r.path)}&type=input` : undefined)
        return { url, label: r.name, path: r.path }
      }
      if (isExtendChat && kind === 'video' && index === 1 && extendSource) {
        return { url: `/api/comfy/file?filename=${encodeURIComponent(extendSource)}&type=input`, label: extendSource, path: extendSource }
      }
      const source = isExtendChat ? extendRefs : refs
      const list = source.filter((r) => r.kind === kind)
      const r = list[index - 1]
      if (!r) return {}
      const url =
        r.previewUrl ||
        (r.path ? `/api/comfy/file?filename=${encodeURIComponent(r.path)}&type=input` : undefined)
      return { url, label: r.name, path: r.path }
    },
    [refs, extendRefs, controlnetRefs, photoRefs, isExtendChat, isControlNetChat, isPhotoChat, extendSource, controlSource],
  )

  /**
   * (правка 719) Клик по тегу <Picture N>/<Video N> в ответе ассистента —
   * полноэкранный просмотр референса (как на вкладке «Генерация»).
   */
  const openRefByTag = useCallback(
    (kind: 'image' | 'video', index: number) => {
      const info = previewFor(kind, index)
      if (!info.url && !info.path) return
      setViewingRef({
        kind,
        name: info.label || `Референс ${index}`,
        path: info.path ?? '',
        url: info.url,
      })
    },
    [previewFor],
  )

  /** Copy prompt to clipboard with visual feedback. */
  const copyPrompt = useCallback(
    async (prompt: string, id: string) => {
      try {
        await navigator.clipboard.writeText(prompt)
        setCopiedPrompt(id)
        toast.success(tt("Промпт скопирован"))
        setTimeout(() => setCopiedPrompt(null), 2000)
      } catch {
        toast.error(tt("Не удалось скопировать"))
      }
    },
    [],
  )

  /**
   * (правка 1068) Копирование сообщения ассистента целиком — во всех режимах
   * чата. Убираем только строки-ограждения ```text/```, сам текст (пояснение +
   * промпт + заметки) остаётся как есть. Кнопка живёт в нижней строке пузыря,
   * поэтому есть и там, где fence-карточки нет.
   */
  const copyMessage = useCallback(
    async (raw: string, key: string) => {
      try {
        // Убираем строки-ограждения ```text/``` и слипшиеся пустые строки —
        // в буфер попадает читаемый текст: пояснение + промпт + заметки.
        const text = raw
          .replace(/^```[a-zA-Z]*[ \t]*$/gm, '')
          .replace(/\n{3,}/g, '\n\n')
          .trim()
        await navigator.clipboard.writeText(text)
        setCopiedMessage(key)
        toast.success(tt("Сообщение скопировано"))
        setTimeout(() => setCopiedMessage(null), 2000)
      } catch {
        toast.error(tt("Не удалось скопировать"))
      }
    },
    [],
  )

  /**
   * Render chat message content with hover previews on <Picture N>/<Video N>
   * tags (audio excluded). Plain text passes through unchanged. The tags are
   * highlighted the same way as the Learn guide (purple/cyan) so the user
   * can still read them as tags, but hovering now shows the asset preview.
   *
   * If the message contains a ```text / ``` code-fence, everything inside
   * the fence is treated as "the prompt" and rendered with a distinct
   * background so the user can visually separate the LLM's explanation
   * from the actual prompt to copy.
   */
  const renderChatContent = useCallback(
    (rawText: string, liveStream = false, preview = previewFor, open = openRefByTag): React.ReactNode => {
      if (!rawText) return null

      // Fence parsing — единый источник истины: src/lib/assistant-fence.ts
      // (правка 34). Fence в ответе ассистента = «промпт»; текст ПЕРЕД ним
      // (preamble) и ПОСЛЕ закрывающего fence (trailing) рендерится обычным
      // приглушённым текстом. parseAllFences также ловит только ОТКРЫВАЮЩИЙ
      // fence во время стрима — карточка появляется сразу и заполняется,
      // вместо того чтобы сырой «```text» мелькнул обычным текстом.
      // (правка 427) parseAllFences возвращает ВСЕ fence сообщения: в
      // extend-чатах модель выдаёт промпт каждого клипа отдельным fence с
      // маркером `clip: N` — карточка рисуется на каждый. Один fence —
      // рендер идентичен старому parseFence.
      const fences = parseAllFences(rawText)
      if (fences.length) {
        return (
          <div className="space-y-3">
            {fences.map((fence, fi) => {
              // (правка 831) Пульсирующий индикатор и «генерируется…» — только
              // для реально идущего стрима: в уже сохранённом сообщении
              // незакрытый fence означает обрыв ответа, а не генерацию.
              const fenceStreaming = fence.streaming && liveStream
              // (правка 427) extend: маркер `clip: N` первой строкой fence —
              // показываем номер в подписи карточки и вырезаем строку из тела
              // (в карточку клипа она не попадёт — stripClipMarker при вставке).
              const clipMarker = isExtendChat ? parseClipMarker(fence.prompt) : null
              const prompt = clipMarker !== null ? stripClipMarker(fence.prompt) : fence.prompt
              // Render preamble (if any) with muted style, then the prompt
              // as plain text — (правка 444) без фиолетовой рамки/фона и без
              // моноширинного шрифта; остаются только кнопка копирования,
              // метка клипа (extend) и курсор стрима.
              // (правка 88) Preamble/trailing и ответы без fence рендерятся как
              // markdown (списки, жирный, заголовки…); текст промпта — обычный,
              // с подсветкой тегов.
              const preambleNodes = fence.preamble ? (
                <MarkdownText text={fence.preamble} previewFor={preview} onRefClick={open} />
              ) : null
              const trailingNodes = fence.trailing ? (
                <MarkdownText text={fence.trailing} previewFor={preview} onRefClick={open} />
              ) : null
              return (
                <div key={fi} className="space-y-3">
                  {preambleNodes && (
                    <div className="text-sm leading-relaxed text-foreground/75">
                      {preambleNodes}
                    </div>
                  )}
                  {/* (правка 448) Тонкая разделительная полоска между
                      пояснением ассистента и самим промптом — только когда
                      пояснение есть (иначе линия висела бы в воздухе). */}
                  {preambleNodes && <div className="h-px bg-border/50" />}
                  <div>
                    <div className="flex items-center justify-between gap-2 mb-0.5">
                      <span className="text-[10px] text-muted-foreground/60 flex items-center gap-1.5">
                        {fenceStreaming && (
                          <span className="w-1.5 h-1.5 rounded-full bg-mode/80 animate-pulse" />
                        )}
                        {clipMarker !== null
                          ? tt("Клип {{p1}}", { p1: clipMarker })
                          : fenceStreaming ? tt("генерируется…") : ''}
                      </span>
                      <button
                        type="button"
                        onClick={() => copyPrompt(prompt, prompt.slice(0, 40))}
                        className="p-1 rounded-md text-muted-foreground hover:text-foreground hover:bg-[var(--surface-2)] transition-colors"
                        title={tt("Скопировать промпт")}
                      >
                        {copiedPrompt === prompt.slice(0, 40) ? (
                          <CheckIcon className="w-3 h-3 text-success" />
                        ) : (
                          <CopyIcon className="w-3 h-3" />
                        )}
                      </button>
                    </div>
                    <div className="leading-relaxed whitespace-pre-wrap break-words text-foreground/95">
                      {renderHighlightedParts(prompt)}
                      {fenceStreaming && (
                        <span className="inline-block w-[7px] h-[14px] align-middle ml-0.5 bg-mode/80 animate-pulse" />
                      )}
                    </div>
                  </div>
                  {trailingNodes && (
                    <div className="text-sm leading-relaxed text-foreground/75">
                      {trailingNodes}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )
      }

      // No fence — render the whole text as markdown.
      return <MarkdownText text={rawText} previewFor={preview} onRefClick={open} />

      function renderHighlightedParts(text: string): React.ReactNode[] {
        const parts = text.split(/(<(?:Picture|Video|Audio) \d+>|<d>[\s\S]*?<\/d>)/g)
        return parts.map((p, i) => {
          if (!p) return null
          const m = p.match(/^<(Picture|Video) (\d+)>$/)
          if (m) {
            const kind = m[1] === 'Picture' ? 'image' : 'video'
            const index = parseInt(m[2], 10)
            const { url, label } = preview(kind, index)
            const cls =
              kind === 'video'
                ? 'bg-mode/15 text-mode'
                : 'bg-assistant/15 text-assistant'
            return (
              <MentionTagWithPreview
                key={i}
                triggerText={p}
                previewUrl={url}
                label={label}
                kind={kind}
                className={cn('rounded', cls)}
              />
            )
          }
          if (/^<Audio \d+>$/.test(p)) {
            return (
              <span key={i} className="rounded bg-success/15 text-success">
                {p}
              </span>
            )
          }
          if (/^<d>[\s\S]*<\/d>$/.test(p)) {
            return (
              <span key={i} className="rounded bg-warning/15 text-warning">
                {p}
              </span>
            )
          }
          return <span key={i}>{p}</span>
        })
      }
    },
    [previewFor, openRefByTag, copiedPrompt, isExtendChat],
  )

  /** Activate the persisted chat (or create one) on first mount only. */
  useEffect(() => {
    const st = useAssistantChats.getState()
    let id = st.activeChatId && st.chats.some((c) => c.id === st.activeChatId)
      ? st.activeChatId
      : (st.chats[0]?.id ?? null)
    if (!id) id = st.createChat()
    setActiveId(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // (правка 427) Смена режима-фильтра: если открытый чат — чужого режима,
  // АВТОМАТИЧЕСКИ открываем первый чат выбранного режима (или создаём новый,
  // если в режиме пусто). Выбрано вместо заглушки «этот чат из другого
  // режима» с кнопкой: фильтр ощущается фильтром, а не тупиком — лишний
  // клик не требуется ни при переключении, ни при пустом режиме.
  useEffect(() => {
    const st = useAssistantChats.getState()
    const current = st.chats.find((c) => c.id === activeId)
    if (current && current.mode === assistantMode) return
    const first = st.chats.find((c) => c.mode === assistantMode)
    const id = first ? first.id : st.createChat(assistantMode)
    st.setActiveChat(id)
    if (id !== activeId) setActiveId(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assistantMode, activeId, chats])

  // (правка 442) Панельный режим: режим-фильтр жёстко следует за вкладкой —
  // панель на «Генерации» всегда показывает generate-чаты, на «Продлении» —
  // extend-чаты (переключателя режима в панели нет). Эффект выше подхватит
  // смену assistantMode и откроет/создаст чат нужного режима.
  useEffect(() => {
    if (!panelMode) return
    const st = useAssistantChats.getState()
    if (st.assistantMode !== panelMode) st.setAssistantMode(panelMode)
  }, [panelMode, assistantMode])

  /**
   * Auto-run a queued "improve prompt" request (правка 32): the user
   * message is appended to the active chat and the completion starts.
   * Правка 32: смена вкладки/чата больше НЕ обрывает идущий ответ — значит
   * при монтировании стрим может ещё жить. runAssistantCompletion() — no-op
   * при running, и запрос завис бы без ответа; поэтому, пока стрим активен,
   * запрос ЖДЁТ в сторе и стартует сразу после его завершения.
   * (правка 266) Эффект зависит и от pendingImprove: при уже смонтированной
   * вкладке запрос приходит БЕЗ смены streaming/activeId — без подписки на
   * стор эффект не перезапускался и запрос висел бессрочно.
   */
  useEffect(() => {
    if (streaming || !activeId) return
    const pending = useAssistantChats.getState().pendingImprove
    if (!pending) return
    const st = useAssistantChats.getState()
    // (правка 266) Improve выполняется в чате, который создал
    // requestImprovePrompt (его id пронесён в pendingImprove), а не в текущем
    // activeId — иначе запрос попадал в чужой диалог, а созданный чат оставался
    // пустым. Фолбэк на activeId — для персистнутых pending без chatId.
    const id = st.chats.some((c) => c.id === pending.chatId)
      ? pending.chatId
      : st.chats.some((c) => c.id === activeId) ? activeId : st.createChat()
    // (правка 427) Фильтр списка — в режим чата improve-запроса, иначе
    // свежий extend-чат остался бы скрытым фильтром «Генерация» (дублирует
    // setAssistantMode в requestImprovePrompt — для персистнутых pending).
    const targetChat = st.chats.find((c) => c.id === id)
    if (targetChat && targetChat.mode !== st.assistantMode) st.setAssistantMode(targetChat.mode)
    if (id !== activeId) setActiveId(id)
    st.clearImprove()
    const userMsg: AssistantChatMessage = { role: 'user', content: pending.content }
    const history = [...(st.chats.find((c) => c.id === id)?.messages ?? []), userMsg]
    st.appendMessage(id, userMsg)
    runAssistantCompletion(id, history)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [streaming, activeId, pendingImprove])

  const activeChat = chats.find((c) => c.id === activeId) ?? null
  // (правка 1443) Старый <Picture 1> нельзя показывать с превью нового файла.
  // Подписки выше обновляют снимок и до следующей отправки в чат.
  const currentRefs = useMemo(() => getReferences(activeChatMode),
    [activeChatMode, refs, extendRefs, controlnetRefs, photoRefs, genMode, photoMode, extendSource, controlSource, controlType])
  const currentVersion = useMemo(() => liveRefVersion(activeChat?.refVersion, activeChat?.refSnapshot, currentRefs),
    [activeChat?.refVersion, activeChat?.refSnapshot, currentRefs])
  const streamRefsChanged = activeChat?.refSnapshot !== serializeRefSnapshot(currentRefs)
  const refAccess = (version?: string) => {
    const changed = (kind: 'image' | 'video', index: number) =>
      mentionsChangedRefs(`<${kind === 'image' ? 'Picture' : 'Video'} ${index}>`, version, currentVersion)
    const preview: typeof previewFor = (kind, index) => changed(kind, index) ? {} : previewFor(kind, index)
    const open: typeof openRefByTag = (kind, index) => { if (!changed(kind, index)) openRefByTag(kind, index) }
    return { preview, open }
  }
  const streamAccess = refAccess(streamRefsChanged ? undefined : activeChat?.refVersion)
  /** Сообщения выведены РЕАКТИВНО из персист-стора: ответ, закоммиченный
   *  движком, пока мы были на другой вкладке, появляется здесь сам. */
  const messages = activeChat?.messages ?? []
  // Стабильные ключи (index сдвигается при обрезке >200 сообщений и
  // ре-анимирует все пузыри); одинаковые сообщения различаем счётчиком.
  const messageKeys = useMemo(() => {
    const seen = new Map<string, number>()
    return messages.map((m) => {
      const base = `${m.role}-${hashStr(m.content)}-${m.attachment?.path ?? ''}`
      const n = seen.get(base) ?? 0
      seen.set(base, n + 1)
      return n === 0 ? base : `${base}-${n}`
    })
  }, [messages])

  /** Идёт генерация видео — отправка сообщений заблокирована (vram-arbiter). */
  const chatBlocked = status?.blockedByGeneration === true

  // Poll LLM status + download progress
  useEffect(() => {
    let cancelled = false
    // Факт использования ассистента в этой сессии: экран генерации
    // опрашивает /api/llm/status (для блокировки кнопки) только если он был
    sessionStorage.setItem('assistantUsed', '1')
    const tick = async () => {
      try {
        const r = await fetch('/api/llm/status', { signal: AbortSignal.timeout(4000) })
        const s = (await r.json()) as LlmStatusResp
        if (!cancelled) setStatus(s)
        if (s.modelReady) {
          if (!cancelled) setDl((d) => (d.active || d.error ? { active: false, received: 0, total: null, speed: 0, error: null } : d))
          return
        }
        const mr = await fetch('/api/models/status', { signal: AbortSignal.timeout(4000) })
        const md = await mr.json()
        const activeId = s.modelId || DEFAULT_LLM_MODEL_ID
        const mine = (md.models ?? []).find((m: { id: string; sizeLabel?: string }) => m.id === activeId)
        if (!cancelled && mine) {
          if (mine.sizeLabel) setSizeLabel(mine.sizeLabel)
          if (mine.status === 'downloading') {
            setDl({
              active: true,
              received: mine.bytesReceived ?? 0,
              total: mine.totalBytes ?? null,
              speed: mine.speed ?? 0,
              error: null,
            })
          } else if (mine.status === 'error') {
            setDl({ active: false, received: 0, total: null, speed: 0, error: mine.error || 'Ошибка загрузки' })
          }
        } else if (!cancelled) {
          // (правка 1344) Bonsai — виртуальный id ('llm_assistant_bonsai*'):
          // записи в реестре нет, «модель» — набор файлов. Плашка собирается
          // из состояний записей набора; total — сумма всех файлов, иначе
          // кнопка и прогресс показывают «~5.7 ГБ» (размер Qwen 9B).
          const bundleIds: readonly string[] | undefined = (md.llmBundles ?? {})[activeId]
          if (bundleIds) {
            type BundleItem = { id: string; status?: string; sizeBytes?: number; bytesReceived?: number; speed?: number; error?: string }
            const items = (md.models ?? []).filter((m: BundleItem) => bundleIds.includes(m.id))
            const total = items.reduce((sum, m) => sum + (m.sizeBytes ?? 0), 0)
            if (total > 0) setSizeLabel(`~${(total / 1024 ** 3).toFixed(1)} ГБ`)
            const downloading = items.filter((m) => m.status === 'downloading')
            if (downloading.length > 0) {
              setDl({
                active: true,
                received: downloading.reduce((sum, m) => sum + (m.bytesReceived ?? 0), 0),
                total: total > 0 ? total : null,
                speed: Math.max(0, ...downloading.map((m) => m.speed ?? 0)),
                error: null,
              })
            } else if (items.some((m) => m.status === 'error')) {
              const errItem = items.find((m) => m.status === 'error')
              setDl({ active: false, received: 0, total: null, speed: 0, error: errItem?.error || 'Ошибка загрузки' })
            }
          }
        }
      } catch {
        /* backend not up */
      }
    }
    void tick()
    const id = setInterval(() => void tick(), 2000)
    return () => {
      cancelled = true
      clearInterval(id)
    }
  }, [])

  // Autoscroll on new content (use rAF to ensure DOM has updated)
  useEffect(() => {
    const el = scrollRef.current
    // (правка 267) Скроллим только «прилипнув» к низу — иначе каждый токен
    // стрима сбрасывал пользователя, прокрутившего вверх читать историю.
    // rAF отменяем при размонтировании/перезапуске эффекта.
    if (!el || !stickToBottomRef.current) return
    const raf = requestAnimationFrame(() => {
      el.scrollTop = el.scrollHeight
    })
    return () => cancelAnimationFrame(raf)
  }, [messages, streamText, activeId, status?.modelReady])

  /* ── Авто-растекание textarea (правка 38): до 8 строк, дальше скролл ── */
  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    // text-sm = 14px, line-height ≈ 1.5 → ~21px/line; 8 lines = 168px + 20px padding
    el.style.height = Math.min(el.scrollHeight, 188) + 'px'
  }, [input])

  const clickTs = useRef(0)

  const startDownload = useCallback(async () => {
    clickTs.current = Date.now()
    setDl({ active: true, received: 0, total: null, speed: 0, error: null })
    try {
      const modelId = status?.modelId || DEFAULT_LLM_MODEL_ID // (правка 268)
      const r = await fetch('/api/models/download', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelId }),
      })
      const d = await r.json()
      if (!d.ok) {
        setDl({ active: false, received: 0, total: null, speed: 0, error: d.error || 'Не удалось начать загрузку' })
        toast.error(d.error || 'Не удалось начать загрузку')
      } else {
        toast.success(tt("Загрузка модели началась"))
      }
    } catch {
      setDl({ active: false, received: 0, total: null, speed: 0, error: tt("Ошибка запуска загрузки") })
      toast.error(tt("Ошибка запуска загрузки"))
    }
  }, [status?.modelId])

  // (правка 86) Обработка выбора файла для вложения
  const handleAttFile = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    const isVideo = file.type.startsWith('video/')
    const isImage = file.type.startsWith('image/')
    if (!isVideo && !isImage) {
      toast.error(tt("Поддерживаются только изображения и видео"))
      return
    }
    // (правка 349) Старое превью отзываем при замене вложения — иначе
    // blob-URL утекает на каждый перевыбор файла.
    const prevAtt = useAssistantDraft.getState().attachment
    if (prevAtt) {
      try { URL.revokeObjectURL(prevAtt.previewUrl) } catch { /* уже отозван */ }
    }
    setAttachment({
      file,
      previewUrl: URL.createObjectURL(file),
      name: file.name,
      kind: isVideo ? 'video' : 'image',
    })
    e.target.value = '' // сброс, чтобы повторный выбор того же файла сработал
  }, [])

  const removeAttachment = useCallback(() => {
    if (attachment) URL.revokeObjectURL(attachment.previewUrl)
    setAttachment(null)
  }, [attachment])

  const send = useCallback(
    async (text?: string) => {
      const content = (text ?? input).trim()
      // chatBlocked: генерация идёт — vram-arbiter всё равно вернёт 409,
      // блокируем заранее (Enter и быстрые кнопки идут в обход disabled)
      if (!content || isStreamActive() || chatBlocked) return
      // (правка 717) Защита от ДВОЙНОЙ отправки. Проверка isStreamActive()
      // не срабатывала в окне загрузки вложения (поток ещё не начался), и
      // быстрые кнопки/Enter могли запустить второй send(): сообщение
      // дописывалось дважды, а второй runAssistantCompletion отваливался по
      // `if (running) return` — без ответа и без ошибки.
      if (sendingRef.current) return
      sendingRef.current = true
      try {
        // (правка 267) Отправка своего сообщения — возвращаемся к низу ленты.
        stickToBottomRef.current = true
        let id = activeId
        if (!id || !useAssistantChats.getState().chats.some((c) => c.id === id)) {
          id = useAssistantChats.getState().createChat()
          setActiveId(id)
        }

        // (правка 87; правка 108) Загружаем вложение ПЕРВЫМ, чтобы сохранить путь
        // в сообщение. (правка 108) Загрузка в ИЗОЛИРОВАННОЕ хранилище
        // data/chat-attachments/ (НЕ в ComfyUI/input/): файл существует только в
        // чате и используется только для LLM-описания — не попадает в референсы
        // генерации, галерею, upscale и «чистку input».
        let attInfo: { path: string; name: string; kind: 'image' | 'video'; src?: 'chat' | 'comfy' } | undefined
        let atts: ChatAttachment[] | undefined
        if (attachment) {
          setAttUploading(true)
          try {
            const { path } = await uploadChatAttachment(attachment.file)
            attInfo = { path, name: attachment.name, kind: attachment.kind, src: 'chat' }
            atts = [{ path, name: attachment.name, kind: attachment.kind }]
          } catch (err) {
            toast.error(err instanceof Error ? err.message : tt("Не удалось загрузить файл"))
            setAttUploading(false)
            removeAttachment()
            return
          }
          setAttUploading(false)
          removeAttachment()
        }

        setInput('')
        const userMsg: AssistantChatMessage = { role: 'user', content, attachment: attInfo }
        // Persist the user message immediately (с вложением для отображения в чате)
        useAssistantChats.getState().appendMessage(id, userMsg)
        // (правка 265) history — свежий снапшот ПОСЛЕ appendMessage: userMsg в нём
        // уже есть; добавление его в литерал дублировало сообщение в запросе.
        const history = useAssistantChats.getState().chats.find((c) => c.id === id)?.messages ?? []

        runAssistantCompletion(id, history, atts)
      } finally {
        // (правка 717) Флаг снимается в finally — иначе после исключения
        // (например, ошибка загрузки вложения) чат «залипал» бы заблокирован.
        sendingRef.current = false
      }
    },
    [input, activeId, chatBlocked, attachment, removeAttachment],
  )

  const stop = useCallback(() => {
    stopAssistantStream()
  }, [])

  /**
   * Switch to another chat (правка 32: стрим НЕ обрываем).
   * Ответ, который уже летит, продолжает генерироваться в СВОЁМ чате —
   * движок живёт на уровне модуля и переживает смену чата/вкладки.
   * Живой хвост виден только в том чате, где он начался (streamingHere),
   * «Стоп» доступен глобально у поля ввода.
   */
  const switchChat = useCallback(
    (id: string) => {
      useAssistantChats.getState().setActiveChat(id)
      setActiveId(id)
      // (правка 442) В панели список чатов — выдвижной: после выбора закрываем.
      if (inPanel) setChatListOpen(false)
    },
    [inPanel],
  )

  /** Новый чат (правка 32: идущий в другом чате ответ не трогаем). */
  const newChat = useCallback(() => {
    const id = useAssistantChats.getState().createChat()
    setActiveId(id)
    if (inPanel) setChatListOpen(false)
  }, [inPanel])

  const deleteChat = useCallback(
    (id: string) => {
      // Правка 32: если стрим идёт ИМЕННО в удаляемом чате — сначала его
      // останавливаем. Движок докоммитит частичный ответ в finally ПОСЛЕ
      // удаления чата, appendMessage не найдёт чат и молча отбросит —
      // как и надо (мусорный хвост не сохраняется), модель освобождается.
      // Для чужого чата — no-op.
      stopStreamForChat(id)
      const st = useAssistantChats.getState()
      st.deleteChat(id)
      const remaining = useAssistantChats.getState()
      if (id === activeId) {
        const nextId = remaining.activeChatId ?? remaining.createChat()
        setActiveId(nextId)
      }
    },
    [activeId],
  )

  /* ── (правка 264) Переименование чата ──
   * Инлайн-редактор в списке: pencil → input (prefilled текущим названием),
   * Enter/blur/✓ — сохранить, Esc/× — отмена. Двойной клик по имени — то же.
   * renameChat из стора обновляет только title (без updatedAt) — список
   * не пересортировывается, синхронизация (assistant-chats-sync) сама
   * отправит изменённый chats-массив на сервер через debounce-PUT. */
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const renameInputRef = useRef<HTMLInputElement>(null)

  const startRename = useCallback((id: string, current: string) => {
    setRenamingId(id)
    setRenameValue(current)
    // Фокус + выделение всего после рендера input'а
    requestAnimationFrame(() => {
      renameInputRef.current?.focus()
      renameInputRef.current?.select()
    })
  }, [])

  const commitRename = useCallback(() => {
    if (!renamingId) return
    const v = renameValue.trim()
    if (v) useAssistantChats.getState().renameChat(renamingId, v)
    setRenamingId(null)
    setRenameValue('')
  }, [renamingId, renameValue])

  const cancelRename = useCallback(() => {
    setRenamingId(null)
    setRenameValue('')
  }, [])

  /** Insert an assistant reply into the prompt editor.
   *  Извлечение промпта — единый источник: src/lib/assistant-fence.ts
   *  (правка 34): fence-контент → от маркера H3-поля → последний
   *  содержательный абзац; всегда с обрезкой по закрывающему fence, без
   *  хвоста модели и декоративных кавычек. */
  const insertIntoPrompt = useCallback((content: string) => {
    const clean = extractInsertablePrompt(content)
    if (!clean) return
    const st = useGenStore.getState()
    st.setVideoPrompt(clean)
    // (правка 828) S21: guard «формат ≠ режим». Промпт с метками
    // <Picture N>/<Video N>/<Subject N> (FORMAT B) в режимах «Текст»/«Кадры»
    // при генерации молча теряет метки (generate-view, правка 150) —
    // предупреждаем, но НЕ блокируем вставку.
    if (hasRefTags(clean) && st.video.mode !== 'ref') {
      toast.warning(tt("В промпте метки референсов (<Picture N>…), а форма в режиме «Текст»/«Кадры» — при генерации они будут удалены. Переключите режим на «Референсы» или уберите метки."))
    }
    // (правка 1062) Метка на несуществующий референс — вторая половина той же
    // проблемы (ассистент иногда «дописывает» позицию, которой в форме нет).
    // Генерация такие теги отклоняет (тост «Промпт ссылается на
    // несуществующие референсы»), поэтому предупреждаем сразу при вставке и
    // говорим, чего не хватает. Вставку не блокируем: реф можно добавить.
    // (правка 1106) Третья половина — обратная: референс в форме ЕСТЬ, а метки
    // к нему в промпте нет, и он ни к чему не привязан. Тоже только
    // предупреждение: реф может быть добавлен сознательно «на потом».
    if (st.video.mode === 'ref') {
      const counts = { Picture: 0, Video: 0, Audio: 0 }
      for (const r of st.video.refs) {
        if (r.kind === 'image') counts.Picture++
        else if (r.kind === 'video') counts.Video++
        else if (r.kind === 'audio') counts.Audio++
      }
      const dangling = danglingRefTags(clean, counts)
      if (dangling.length) {
        // (правка 1179) Мало предупредить: ассистент (особенно слабая модель)
        // ставит <Picture 1>, когда картинок-рефов нет вообще, а в прогоне только
        // ассеты (RefMod) — т.е. метку брать неоткуда. Генерация такой промпт
        // отклоняет, поэтому к тосту добавлено действие «Убрать метки».
        toast.warning(
          tt("Промпт ссылается на референсы, которых нет: {{p1}}. Добавьте их в форму или уберите метки — иначе генерация не запустится.", { p1: dangling.join(', ') }),
          {
            action: {
              label: tt("Убрать метки"),
              onClick: () => {
                const stripped = stripDanglingTags(clean, counts)
                st.setVideoPrompt(stripped)
                toast.success(tt("Метки убраны: {{p1}}", { p1: dangling.join(', ') }))
              },
            },
          },
        )
      }
      const unused = unusedRefTags(clean, counts)
      if (unused.length) {
        toast.warning(tt("Эти референсы не упомянуты в промпте ни одной меткой: {{p1}}. Без метки они не привязаны к кадру — добавьте <Picture N>/<Video N>/<Audio N> или уберите лишние референсы.", { p1: unused.join(', ') }))
      }
    }
    // (правка 161) Кнопка видна только когда !streaming — стрим завершён.
    // Но серверный assistantBusy может ещё быть true (drain-насос не
    // завершился). GenerateView при монтировании poll'ит /api/llm/status
    // и блокирует «Сгенерировать». Снимаем лок: генерация не мешает
    // LLM (strim уже закончен), реальный gate — 409 от runGeneration.
    void fetch('/api/llm/release', { method: 'POST' }).catch(() => {})
    window.dispatchEvent(new CustomEvent('h3:goto-generate'))
    toast.success(tt("Промпт вставлен в редактор"))
  }, [])

  /** (правка 502) Вставка fence-промпта controlnet-чата в поле промпта
   *  вкладки «ControlNet» (controlnet-target-store) + переход на вкладку. */
  const insertIntoControlNetPrompt = useCallback((content: string) => {
    const clean = extractInsertablePrompt(content)
    if (!clean) return
    useControlNetTarget.getState().setPrompt(clean)
    void fetch('/api/llm/release', { method: 'POST' }).catch(() => {})
    window.dispatchEvent(new CustomEvent('h3:goto-controlnet'))
    toast.success(tt("Промпт вставлен во вкладку ControlNet"))
  }, [])

  /** (правка 1181) Вставка fence-промпта photo-чата в поле «Описание картинки»
   *  вкладки «Изображения» (photo-store) + переход на вкладку. Проверки меток
   *  те же, что у «Генерации», но по числу КАРТИНОК-референсов: видео- и
   *  аудио-рефов в режиме картинок нет, так что <Video N>/<Audio N> — всегда
   *  метка в пустоту. */
  const insertIntoPhotoPrompt = useCallback((content: string) => {
    const clean = extractInsertablePrompt(content)
    if (!clean) return
    const st = usePhotoStore.getState()
    st.setPrompt(clean)
    if (hasRefTags(clean) && st.mode !== 'ref') {
      toast.warning(tt("В промпте метки референсов (<Picture N>…), а вкладка «Изображения» в режиме «Текст» — при генерации они будут удалены. Переключите режим на «Референсы» или уберите метки."))
    }
    if (st.mode === 'ref') {
      const counts = { Picture: st.refs.length, Video: 0, Audio: 0 }
      const dangling = danglingRefTags(clean, counts)
      if (dangling.length) {
        toast.warning(
          tt("Промпт ссылается на референсы, которых нет: {{p1}}. Добавьте их в форму или уберите метки — иначе генерация не запустится.", { p1: dangling.join(', ') }),
          {
            action: {
              label: tt("Убрать метки"),
              onClick: () => {
                const stripped = stripDanglingTags(clean, counts)
                usePhotoStore.getState().setPrompt(stripped)
                toast.success(tt("Метки убраны: {{p1}}", { p1: dangling.join(', ') }))
              },
            },
          },
        )
      }
      const unused = unusedRefTags(clean, counts)
      if (unused.length) {
        toast.warning(tt("Эти референсы не упомянуты в промпте ни одной меткой: {{p1}}. Без метки они не привязаны к кадру — добавьте <Picture N> или уберите лишние референсы.", { p1: unused.join(', ') }))
      }
    }
    void fetch('/api/llm/release', { method: 'POST' }).catch(() => {})
    window.dispatchEvent(new CustomEvent('h3:goto-photo'))
    toast.success(tt("Промпт вставлен во вкладку «Изображения»"))
  }, [tt])

  /** (правка 427) Вставка fence-промпта extend-чата в карточку клипа N.
   *  Маркерная строка `clip: N` вырезается (stripClipMarker) — она нужна
   *  только UI для адресации. Копия массива extendClips по индексу — как
   *  редактирование в extend-view; release LLM и переход на вкладку
   *  «Продление» — как у «В промпт» (правка 161). */
  const insertIntoClip = useCallback((fenceContent: string, clipNumber: number) => {
    const clean = stripClipMarker(fenceContent).trim()
    if (!clean) return
    const st = useGenStore.getState()
    const clips = [...st.video.extendClips]
    const idx = clipNumber - 1
    if (idx < 0 || idx >= clips.length) {
      toast.error(tt("Клипа {{p1}} нет — добавьте его на вкладке «Продление»", { p1: clipNumber }))
      return
    }
    clips[idx] = { ...clips[idx], prompt: clean }
    st.patchVideo({ extendClips: clips })
    // (правка 828, исправлено правкой 919) S21: в продлении <Picture N>
    // РАБОТАЮТ (рефы уходят в ref_images каждого клипа) — предупреждение
    // «метки будут удалены» было ложным. Проверяем только реально мёртвые
    // метки: <Subject N>/<Video 2+> и <Picture N> без такого номера в рефах.
    if (hasExtendDeadTags(clean)) {
      toast.warning(tt("В промпте клипа метки <Subject N>/<Video N> — в продлении они не сработают: <Video 1> добавляется автоматически, других видео-рефов нет."))
    } else if (hasDanglingPictureTags(clean, st.video.extendImageRefs.length)) {
      toast.warning(tt("В промпте клипа есть <Picture N>, но картинок-рефов в «Продлении» {{p1}} — такой тег ссылается в пустоту.", { p1: st.video.extendImageRefs.length }))
    }
    void fetch('/api/llm/release', { method: 'POST' }).catch(() => {})
    window.dispatchEvent(new CustomEvent('h3:goto-extend'))
    toast.success(tt("Промпт вставлен в клип {{p1}}", { p1: clipNumber }))
  }, [])

  /** (правка 428) Массовая вставка: ассистент обычно выдаёт промпты ВСЕХ
   *  клипов одним сообщением (несколько fence с маркерами `clip: N`) — тогда
   *  вместо россыпи кнопок «В клип N» показываем ОДНУ «Вставить все (N)».
   *  Все правки применяются к одной копии массива и одним patchVideo. */
  const insertAllIntoClips = useCallback((pairs: Array<{ content: string; clip: number }>) => {
    const st = useGenStore.getState()
    const clips = [...st.video.extendClips]
    let applied = 0
    // (правка 919) Считаем только реально нерабочие в продлении метки.
    let withDeadTags = 0
    let withDangling = 0
    const refCount = st.video.extendImageRefs.length
    for (const { content, clip } of pairs) {
      const clean = stripClipMarker(content).trim()
      const idx = clip - 1
      if (!clean || idx < 0 || idx >= clips.length) continue
      clips[idx] = { ...clips[idx], prompt: clean }
      applied++
      if (hasExtendDeadTags(clean)) withDeadTags++
      else if (hasDanglingPictureTags(clean, refCount)) withDangling++
    }
    if (applied === 0) {
      toast.error(tt("Нечего вставлять — клипы не найдены"))
      return
    }
    st.patchVideo({ extendClips: clips })
    // (правка 919) <Picture N> в продлении рабочие — про них молчим, если
    // номер существует. Предупреждаем только о мёртвых метках.
    if (withDeadTags > 0) {
      toast.warning(tt("В {{p1}} вставленных промптах есть <Subject N>/<Video N> — в продлении они не сработают: <Video 1> добавляется автоматически.", { p1: withDeadTags }))
    } else if (withDangling > 0) {
      toast.warning(tt("В {{p1}} вставленных промптах есть <Picture N> без такого номера среди картинок-рефов (их {{p2}}).", { p1: withDangling, p2: refCount }))
    }
    void fetch('/api/llm/release', { method: 'POST' }).catch(() => {})
    window.dispatchEvent(new CustomEvent('h3:goto-extend'))
    toast.success(tt("Промпты вставлены в клипы: {{p1}} шт.", { p1: applied }))
  }, [])

  /**
   * Does this assistant reply actually contain a structured prompt?
   * The "В промпт" button is rendered ONLY in that case — plain
   * conversational answers (greetings, Q&A, tips) have nothing to insert,
   * and a dead button there only confuses users.
   */
  const hasStructuredPrompt = useCallback((content: string): boolean => {
    if (!content.trim()) return false
    // (правка 823) Кнопка «В промпт» — ТОЛЬКО для настоящего H3-промпта
    // (subject_definitions / integrated_multimodal_description). Раньше любой
    // ``` (пример кода, цитата) считался промптом и вставлялся в редактор.
    // (правка 823) Оборванный ответ (лимит/«Стоп») без ЗАКРЫТОГО fence —
    // не предлагаем вставлять: текст мог обрезаться посередине промпта.
    if (isTruncatedAnswer(content) && !hasCompleteFence(content)) return false
    return hasH3Field(content)
  }, [])

  const modelReady = status?.modelReady
  const running = status?.running


  // SSR/hydration guard: persisted store (chats) differs between server and
  // first client render. Render a neutral placeholder until mounted.
  const [mounted, setMounted] = useState(false)
  useEffect(() => setMounted(true), [])
  if (!mounted) {
    return (
      <div className="flex-1 flex flex-col min-h-0 bg-[var(--surface-1)]">
        <div className={cn('shrink-0 border-b border-border', inPanel ? 'px-3 pt-3 pb-2' : 'px-4 pt-4 pb-3')}>
          {/* (правка 1197) тот же вид, что у реальной шапки: загрузка не должна
              «перескакивать» на mount */}
          <h1 className={cn('ui-view-title flex items-center gap-2', inPanel && 'text-sm')}>
            <BotIcon className={cn('shrink-0 text-assistant', inPanel ? 'w-4 h-4' : 'w-[18px] h-[18px]')} />
            {tt("Ассистент")}
          </h1>
        </div>
        <div className="flex-1 flex items-center justify-center">
          <div className="text-xs text-muted-foreground">{tt("Загрузка…")}</div>
        </div>
      </div>
    )
  }

  return (
    <div
      className="relative flex-1 flex flex-row min-h-0 bg-[var(--surface-1)]"
      onPaste={(e) => {
        // (правка 123) Ctrl+V из буфера обмена — изображение становится
        // вложением чата (то же, что кнопка «скрепка»). Срабатывает при
        // фокусе в любом поле вкладки; text-вставку не трогаем —
        // перехватываем только если в буфере есть картинка.
        // preventDefault синхронно (до await).
        if (!hasClipboardImage(e.clipboardData)) return
        e.preventDefault()
        if (attUploading) {
          toast.error(tt("Дождитесь отправки сообщения — текущее вложение загружается"))
          return
        }
        void getClipboardImageFiles(e.clipboardData).then((files) => {
          if (files.length === 0) return
          const file = files[0]
          if (attachment) URL.revokeObjectURL(attachment.previewUrl)
          setAttachment({ file, previewUrl: URL.createObjectURL(file), name: file.name, kind: 'image' })
        })
      }}
    >
      {/* Left: main content */}
      <div className="flex-1 flex flex-col min-h-0 min-w-0">
      {/* Header — (правка 442) в панели компактный: кнопка списка чатов слева,
          кнопка сворачивания панели справа. (правка 1197) без размытых цветных
          пятен и без градиентной плашки под иконкой: метка берёт цвет
          ассистента (--assistant), заголовок — общий для всех вкладок. */}
      <div className={cn('shrink-0 border-b border-border', inPanel ? 'px-3 py-1.5' : 'px-4 pt-4 pb-3')}>
        <div className={cn('flex gap-2', inPanel ? 'items-center' : 'items-end justify-between')}>
          {inPanel && (
            <button
              type="button"
              onClick={() => setChatListOpen((o) => !o)}
              title={tt("Список чатов")}
              className={cn(
                'shrink-0 w-7 h-7 rounded-lg border flex items-center justify-center transition-colors',
                chatListOpen
                  ? 'border-warning/50 bg-warning/15 text-warning'
                  : 'border-border bg-[var(--surface-2)] text-muted-foreground hover:text-foreground',
              )}
            >
              <MessageSquareIcon className="w-3.5 h-3.5" />
            </button>
          )}
          <div className="min-w-0 flex-1">
            <h1 className={cn('ui-view-title flex items-center gap-2', inPanel && 'text-sm')}>
              <BotIcon className={cn('shrink-0 text-assistant', inPanel ? 'w-4 h-4' : 'w-[18px] h-[18px]')} />
              {tt("Ассистент")}
            </h1>
          </div>
          {modelReady && (
            <div className="flex items-center gap-2 shrink-0">
              {/* (правка 540) Тогл «3D → Video» убран — перенос движения через вкладку ControlNet */}
              <span
                className={cn(
                  'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[10px] border',
                  running
                    ? 'border-success/30 bg-success/10 text-success'
                    : 'border-border bg-[var(--surface-2)] text-muted-foreground',
                )}
              >
                <span className={cn('w-1.5 h-1.5 rounded-full', running ? 'bg-success' : 'bg-muted-foreground/50')} />
                {running ? (status?.gpuMode === 'gpu' ? 'GPU' : 'CPU') : tt("спит")}
              </span>
            </div>
          )}
          {inPanel && onCollapse && (
            <button
              type="button"
              onClick={onCollapse}
              title={tt("Свернуть панель")}
              className="shrink-0 w-7 h-7 rounded-lg border border-border bg-[var(--surface-2)] flex items-center justify-center text-muted-foreground hover:text-foreground transition-colors"
            >
              <ChevronRightIcon className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Body */}
      {!modelReady ? (
        /* ── Model not downloaded yet ── */
        <div className="flex-1 flex items-center justify-center p-6">
          <div className="max-w-md w-full rounded-xl border border-border bg-surface-2 p-6 text-center space-y-4">
            <div className="w-12 h-12 rounded-xl border border-border bg-surface-3 flex items-center justify-center mx-auto">
              <BotIcon className="w-5 h-5 text-muted-foreground" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-foreground">
                {status?.modelId === 'llm_custom' ? tt("Файл своей модели не найден") : tt("Модель ассистента не скачана")}
              </h3>
              <p className="text-xs text-muted-foreground mt-1.5 leading-relaxed">
                {status?.modelId === 'llm_custom' ? (
                  <>
                    {tt("Проверьте путь к своей модели в")}{' '} <b>{tt("Настройках → LLM")}</b>{tt(": файл «")}{status?.modelName || '—'}{tt("» недоступен. Свои модели студия не скачивает — исправьте путь или очистите поле, чтобы вернуться к встроенной модели.")}
                  </>
                ) : (
                  <>
                    {tt("Локальная модель ассистента (")}{llmDisplayName(status?.modelId, status?.modelName)}{tt(") — скачивается в")}{' '} <span className="font-mono text-[10px]">{status?.modelDirRel || 'ComfyUI/models/llm/'}</span>{tt(". Работает локально, без интернета, прямо на вашем железе.")}
                  </>
                )}
              </p>
            </div>
            {status?.modelId === 'llm_custom' ? null : dl.error ? (
              <div className="space-y-2">
                <p className="text-xs text-destructive break-words">{tt("Ошибка:")}{' '} {tt(dl.error)}</p>
                <Button variant="outline" size="sm" onClick={startDownload} className="gap-1.5">
                  <DownloadIcon className="w-3.5 h-3.5" />
                  {' '}{tt("Повторить")}
                </Button>
              </div>
            ) : dl.active ? (
              <div className="space-y-2">
                <div className="h-2 rounded-full bg-[var(--surface-2)] overflow-hidden">
                  <div
                    className="h-full bg-[var(--warning)] rounded-full transition-all duration-500"
                    style={{
                      width: `${
                        dl.total && dl.total > 0
                          ? Math.min(100, Math.floor((dl.received / dl.total) * 100))
                          : 8
                      }%`,
                    }}
                  />
                </div>
                <p className="text-xs text-muted-foreground font-mono tabular-nums">
                  {dl.received > 0
                    ? `${(dl.received / 1024 / 1024 / 1024).toFixed(2)} / ${sizeLabel || '~5.7 ГБ'}` +
                      (dl.total && dl.total > 0 ? ` · ${Math.floor((dl.received / dl.total) * 100)}%` : '') +
                      (dl.speed > 0 ? tt("· {{p1}} МБ/с", { p1: (dl.speed / 1024 / 1024).toFixed(1) }) : '')
                    : tt("Подключение к серверу загрузки…")}
                </p>
              </div>
            ) : (
              <Button
                onClick={startDownload}
                className="gap-2"
              >
                <DownloadIcon className="w-4 h-4" />
                {' '}{tt("Скачать модель (")}{sizeLabel || '~5.7 ГБ'})
              </Button>
            )}
            <p className="text-[10px] text-muted-foreground/60">
              {tt("После загрузки первый запуск занимает 1–2 минуты. Пока идёт генерация видео, модель при нехватке VRAM сама стартует в CPU-режиме.")}
            </p>
          </div>
        </div>
      ) : (
        /* ── Chat ── */
        <>
          <div
            ref={scrollRef}
            // (правка 267) Отслеживаем «прилип к низу» для автопрокрутки
            onScroll={(e) => {
              const el = e.currentTarget
              stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
            }}
            // (правка 1397) верхний отступ: первый пузырь не прилипает к шапке
            className="flex-1 overflow-y-auto px-6 pt-4 pb-4 min-h-0"
          >
            {messages.length === 0 && (
              <div className="h-full flex items-center justify-center">
                <div className="max-w-md text-center space-y-3">
                  <SparklesIcon className="w-8 h-8 text-warning/60 mx-auto" />
                  <p className="text-sm text-muted-foreground">
                    {/* (правка 427) Приветствие зависит от режима чата. */}
                    {isExtendChat
                      ? tt("Опишите, как продолжить видео — ассистент соберёт промпты клипов (по одному на клип) с учётом исходника и референсов продления.")
                      : isControlNetChat
                        ? tt("Опишите сцену — ассистент соберёт промпт для ControlNet. Движение и камеру задаёт контрольное видео, в промпте — только сцена, внешность, стиль, свет и звук.")
                        : isPhotoChat
                          ? tt("Опишите картинку по-русски — ассистент соберёт промпт одного статичного кадра (композиция, свет, стиль, теги ваших референсов). Движение камеры и звук в картинку не попадают — он их не пишет.")
                          : tt("Опишите идею видео по-русски — ассистент соберёт готовый промпт (на английском, с тегами ваших референсов) и запомнит диалог.")}
                  </p>
                </div>
              </div>
            )}
            <div className="space-y-3 max-w-3xl mx-auto">
              {messages.map((m, i) => {
                const stale = mentionsChangedRefs(m.content, m.refVersion, currentVersion)
                const access = refAccess(m.refVersion)
                const insert = (apply: () => void) => {
                  if (!stale || window.confirm(tt('Референсы в этом ответе могли измениться. Вставить промпт с текущей нумерацией?'))) apply()
                }
                // (правка 1083) Один маленький значок копирования в углу пузыря.
                // У ответа с fence-промптом иконка уже есть в углу карточки
                // промпта — второй не ставим. Текстовые «Скопировать» убраны.
                const showCornerCopy = !streaming
                  && (m.role === 'user' || (m.role === 'assistant' && parseAllFences(m.content).length === 0))
                return (
                <motion.div
                  key={messageKeys[i]}
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  className={cn('flex', m.role === 'user' ? 'justify-end' : 'justify-start')}
                >
                  <div
                    className={cn(
                      // (правка 564) select-text: текст сообщений чата выделяется
                      // (копирование ответов), кнопки внутри исключены в CSS.
                      'select-text relative max-w-[85%] rounded-2xl px-4 py-2.5 text-sm leading-relaxed break-words',
                      // (правка 88) у ассистента текст рендерится маркдауном —
                      // pre-wrap там не нужен (двойные переносы), у юзера остаётся.
                      m.role === 'user' && 'whitespace-pre-wrap',
                      m.role === 'user'
                        ? 'bg-[var(--surface-3)] text-foreground rounded-br-sm'
                        : 'bg-[var(--surface-2)]/60 border border-border/60 text-foreground/95 rounded-bl-sm',
                    )}
                  >
                    {/* (правка 1083) Один маленький значок копирования в углу
                        пузыря — как иконка на карточке промпта. У сообщений
                        ассистента с fence-промптом она уже есть в углу карточки,
                        поэтому здесь значок только для своих сообщений и для
                        ответов без fence. Текстовые «Скопировать» убраны. */}
                    {showCornerCopy && (
                      <button
                        type="button"
                        onClick={() => void copyMessage(m.content, messageKeys[i])}
                        className={cn(
                          'absolute right-1 top-1 rounded-md p-1 transition-colors',
                          m.role === 'user'
                            ? 'text-white/60 hover:bg-white/20 hover:text-white'
                            : 'text-muted-foreground/50 hover:bg-[var(--surface-2)] hover:text-foreground',
                        )}
                        title={m.role === 'user' ? tt("Скопировать сообщение") : tt("Скопировать сообщение ассистента")}
                      >
                        {copiedMessage === messageKeys[i]
                          ? <CheckIcon className={cn('w-3 h-3', m.role === 'user' ? 'text-success' : 'text-success')} />
                          : <CopyIcon className="w-3 h-3" />}
                      </button>
                    )}
                    {/* (правка 87) Вложение: изображение или видео в пузыре.
                        (правка 108) src='chat' → изолированное хранилище чата
                        (data/chat-attachments/); legacy (без src) → /api/comfy/file. */}
                    {m.attachment && (() => {
                      const attSrc = m.attachment.src === 'chat'
                        ? `/api/assistant/attachment?filename=${encodeURIComponent(m.attachment.path)}`
                        : `/api/comfy/file?filename=${encodeURIComponent(m.attachment.path)}&type=input`
                      return (
                        <div className="mb-2">
                          {/* (правка 719) Клик по вложению — полноэкранный
                              просмотр (как на вкладке «Генерация»). */}
                          <RefPreviewThumb
                            kind={m.attachment.kind}
                            name={m.attachment.name}
                            path={m.attachment.path}
                            url={attSrc}
                            className="block max-w-full"
                            title={tt("Открыть вложение во весь экран")}
                          >
                            {m.attachment.kind === 'image' ? (
                              <img
                                src={attSrc}
                                alt={m.attachment.name}
                                className="max-h-48 max-w-full rounded-lg object-contain cursor-zoom-in"
                              />
                            ) : (
                              <video
                                src={attSrc}
                                className="max-h-48 max-w-full rounded-lg"
                                controls
                                preload="metadata"
                                /* (правка 719) Клик по кнопкам плеера не должен
                                   открывать полноэкранный просмотр. */
                                onClick={(e) => e.stopPropagation()}
                              />
                            )}
                          </RefPreviewThumb>
                          <p className="mt-1 text-[10px] opacity-60">{m.attachment.name}</p>
                        </div>
                      )
                    })()}
                    {/* (правка 695) User messages — plain markdown, без fence-парсинга:
                        инструкция «```text fence с clip: N» содержит три backtick-а,
                        и parseAllFences находил их как «открытый fence», добавляя
                        «генерируется…» к сообщению юзера. Fence-карточки нужны
                        только в ответах ассистента. */}
                    {m.role === 'user'
                      ? (<div className={cn('leading-relaxed break-words', showCornerCopy && 'pr-6')}><MarkdownText text={displayUserText(m.content)} previewFor={access.preview} onRefClick={access.open} /></div>)
                      : (<div className={cn(showCornerCopy && 'pr-6')}>{renderChatContent(m.content, false, access.preview, access.open) || ''}</div>)}
                    {/* (правка 427) Вставка — по режиму чата: «В промпт»
                        только в чатах «Генерация»; в чатах «Продление» —
                        per-fence «В клип N» (по маркеру `clip: N`, а без
                        маркера — ряд кнопок по числу клипов).
                        (правка 502) В чатах «ControlNet» — «В промпт»
                        вкладки ControlNet.
                        (правка 1181) В чатах «Изображения» — «В промпт»
                        вкладки «Изображения» (photo-store). */}
                    {m.role === 'assistant' && !streaming && !isExtendChat && hasStructuredPrompt(m.content) && (
                      <div className="mt-2 pt-2 border-t border-border/60 flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => insert(() =>
                            isPhotoChat
                              ? insertIntoPhotoPrompt(m.content)
                              : isControlNetChat
                                ? insertIntoControlNetPrompt(m.content)
                                : insertIntoPrompt(m.content)
                          )}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[10px] border border-assistant/30 bg-assistant/10 text-assistant hover:bg-assistant/20 transition-colors"
                        >
                          <ArrowDownToLineIcon className="w-3 h-3" />
                          {' '}{tt("В промпт")}
                        </button>
                      </div>
                    )}
                    {m.role === 'assistant' && !streaming && isExtendChat && (() => {
                      let msgFences = parseAllFences(m.content)
                        // (правка 823) Незакрытый fence = обрывок (лимит/«Стоп»):
                        // его промпт НЕ предлагаем вставлять в клип.
                        .filter((f) => !f.streaming)
                      if (!msgFences.length) {
                        // (правка 1149) Модель иногда выдаёт промпты клипов БЕЗ
                        // ```text-fence — просто текстом с маркерами `clip: N`.
                        // Раньше в этом случае кнопок «В клип N» не было вовсе.
                        // Разбираем такой ответ сами и подсовываем те же секции,
                        // что дал бы fence-парсер (с маркером первой строкой).
                        msgFences = parsePlainClipSections(m.content).map((s) => ({
                          preamble: '',
                          prompt: s.clip !== null ? `clip: ${s.clip}\n${s.prompt}` : s.prompt,
                          trailing: '',
                          streaming: false,
                        }))
                      }
                      if (!msgFences.length) return null
                      // (правка 428) Fence с валидным маркером `clip: N`
                      // собираем в пары; если их 2+ — ОДНА кнопка «Вставить
                      // все» вместо россыпи «В клип N». Fence без маркера
                      // (или с устаревшим номером) — ряд ручных кнопок.
                      const marked: Array<{ content: string; clip: number }> = []
                      const unmarked: Array<{ content: string; fi: number }> = []
                      msgFences.forEach((f, fi) => {
                        const marker = parseClipMarker(f.prompt)
                        if (marker !== null && marker >= 1 && marker <= extendClipsCount) {
                          marked.push({ content: f.prompt, clip: marker })
                        } else {
                          unmarked.push({ content: f.prompt, fi })
                        }
                      })
                      // (правка 453) Дубли кнопок: модель часто выдаёт 2+
                      // fence БЕЗ маркера `clip: N` — раньше для КАЖДОГО
                      // рисовался идентичный ряд «В клип: [1] [2]…» (какой
                      // ряд к какому промпту — непонятно). Теперь: если все
                      // fence без маркеров и их ≥2 (но не больше, чем клипов)
                      // — сопоставляем ПОЗИЦИОННО (fence i → клип i+1) и
                      // показываем ОДНУ кнопку «Вставить все». Одиночный
                      // fence — ряд ручного выбора один раз. Нестыковка
                      // (fence'ов больше клипов) — ряды с подписью номера
                      // промпта, чтобы отличались.
                      // (правка 970) Если PROMPT-кнопки уже размечены по всем
                      // существующим клипам, ручной ряд «В клип: …» — дубль
                      // (ровно этот случай: модель предложила 2 клипа, а создан
                      // 1 — под сообщением висели ДВЕ кнопки для клипа 1).
                      const markedClips = new Set(marked.map((p) => p.clip))
                      const hideUnmarked = extendClipsCount > 0 && markedClips.size >= extendClipsCount
                      const positional =
                        !hideUnmarked &&
                        marked.length === 0 &&
                        unmarked.length >= 2 &&
                        unmarked.length <= extendClipsCount
                      return (
                        <div className="mt-2 pt-2 border-t border-border/60 space-y-1.5">
                          {marked.length >= 2 ? (
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => insert(() => insertAllIntoClips(marked))}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[10px] border border-assistant/30 bg-assistant/10 text-assistant hover:bg-assistant/20 transition-colors"
                              >
                                <ArrowDownToLineIcon className="w-3 h-3" />
                                {' '}{tt("Вставить все (")}{marked.length})
                              </button>
                              <span className="text-[10px] text-muted-foreground/60">
                                {tt("→ клипы")}{' '} {marked.map((p) => p.clip).join(', ')}
                              </span>
                            </div>
                          ) : (
                            marked.map((p) => (
                              <div key={p.clip} className="flex items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() => insert(() => insertIntoClip(p.content, p.clip))}
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[10px] border border-assistant/30 bg-assistant/10 text-assistant hover:bg-assistant/20 transition-colors"
                                >
                                  <ArrowDownToLineIcon className="w-3 h-3" />
                                  {' '}{tt("В клип")}{' '} {p.clip}
                                </button>
                              </div>
                            ))
                          )}
                          {!hideUnmarked && (positional ? (
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => insert(() =>
                                  insertAllIntoClips(
                                    unmarked.map((u, i) => ({ content: u.content, clip: i + 1 })),
                                  )
                                )}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[10px] border border-assistant/30 bg-assistant/10 text-assistant hover:bg-assistant/20 transition-colors"
                              >
                                <ArrowDownToLineIcon className="w-3 h-3" />
                                {' '}{tt("Вставить все (")}{unmarked.length})
                              </button>
                              <span className="text-[10px] text-muted-foreground/60">
                                {tt("→ клипы")}{' '} {unmarked.map((_, i) => i + 1).join(', ')}
                              </span>
                            </div>
                          ) : (
                            unmarked.map(({ content, fi }) => {
                              if (extendClipsCount === 0) {
                                return fi === unmarked[0].fi ? (
                                  <p key={fi} className="text-[10px] text-muted-foreground/60">
                                    {tt("Нет клипов — добавьте их на вкладке «Продление», затем вставьте промпт.")}
                                  </p>
                                ) : null
                              }
                              return (
                                <div key={fi} className="flex items-center gap-1 flex-wrap">
                                  <span className="text-[10px] text-muted-foreground/60 mr-0.5">
                                    {unmarked.length > 1 ? tt("Промпт {{p1}} →", { p1: fi + 1 }) : tt("В клип:")}
                                  </span>
                                  {Array.from({ length: extendClipsCount }, (_, k) => (
                                    <button
                                      key={k}
                                      type="button"
                                      onClick={() => insert(() => insertIntoClip(content, k + 1))}
                                      className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[10px] border border-assistant/30 bg-assistant/10 text-assistant hover:bg-assistant/20 transition-colors"
                                    >
                                      {tt("Клип")}{' '} {k + 1}
                                    </button>
                                  ))}
                                </div>
                              )
                            })
                          ))}
                        </div>
                      )
                    })()}
                  </div>
                </motion.div>
                )
              })}
                  { streamingHere && (
                <div className="flex justify-start">
                  <div className="select-text max-w-[85%] rounded-2xl px-4 py-2.5 text-sm leading-relaxed break-words bg-[var(--surface-2)]/60 border border-border/60 text-foreground/95 rounded-bl-sm">
                    {streamText ? renderChatContent(streamText, true, streamAccess.preview, streamAccess.open) : tt("Готовлю ответ…")}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Quick actions + input (правка 87: центрировано, max-width) */}
          <div className="shrink-0 border-t border-border px-4 py-3 bg-[var(--surface-1)]">
          <div className="max-w-3xl mx-auto space-y-2">
            {!streaming && (
              <div className="flex items-center gap-1.5 flex-wrap">
                {isExtendChat ? (
                  /* (правка 427) Extend-чат: быстрая кнопка просит промпты
                      ВСЕХ клипов — по fence с маркером clip: N на клип. */
                  <button
                    type="button"
                    onClick={() => {
                      void send(
                        extendClipsCount > 0
                          ? `Заполни (или улучши) промпты всех ${extendClipsCount} клипов продления по контексту исходника — по одному описанию на каждый клип.`
                          : 'Предложи 2–3 клипа продления по контексту исходного видео — с номерами клипов, я создам для них карточки.',
                      )
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border border-warning/30 bg-warning/10 text-warning text-xs hover:bg-warning/20 transition-colors"
                  >
                    <WandSparklesIcon className="w-3 h-3" />
                    {extendClipsCount > 0 ? tt("Промпты для всех клипов") : tt("Предложить клипы продления")}
                  </button>
                ) : isControlNetChat ? (
                  /* (правка 502) ControlNet-чат: «Исправить промпт» (правка 560
                      — переименовано) с текущим промптом вкладки «ControlNet»
                      (пустой — придумать с нуля). */
                  <button
                    type="button"
                    onClick={() => {
                      const draft = useControlNetTarget.getState().prompt.trim()
                      void send(
                        draft
                          ? `Исправь мой текущий промпт для режима ControlNet, сохранив смысл. Движение и камеру НЕ описывай — их задаёт контрольное видео. Текущий промпт:\n\n${draft}`
                          : 'Придумай промпт для режима ControlNet с нуля: движение и камеру задаёт контрольное видео, опиши только сцену, внешность персонажей, стиль, свет и звук.',
                      )
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border border-warning/30 bg-warning/10 text-warning text-xs hover:bg-warning/20 transition-colors"
                  >
                    <WandSparklesIcon className="w-3 h-3" />
                    {controlnetHasPrompt ? tt("Исправить промпт") : tt("Придумать промпт")}
                  </button>
                ) : isPhotoChat ? (
                  /* (правка 1181) Photo-чат: промпт ОДНОЙ статичной картинки —
                      движение/звук в неё не попадают, и просим их не писать.
                      (правка 1208) без слов «кадр из клипа»: ассистент не
                      должен знать, как студия получает картинку. */
                  <button
                    type="button"
                    onClick={() => {
                      const draft = usePhotoStore.getState().prompt.trim()
                      void send(
                        draft
                          ? `Исправь мой текущий промпт для режима «Изображение», сохранив смысл. Результат — ОДНА статичная картинка: движение камеры, смену позы, таймкоды, второй шот и звук НЕ описывай. Текущий промпт:\n\n${draft}`
                          : 'Придумай 3 разных идеи для одной статичной картинки (композиция, свет, стиль), я выберу и попрошу промпт. Движение камеры и звук не описывай — результат это PNG-картинка.',
                      )
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border border-warning/30 bg-warning/10 text-warning text-xs hover:bg-warning/20 transition-colors"
                  >
                    <WandSparklesIcon className="w-3 h-3" />
                    {photoHasPrompt ? tt("Исправить мой промпт") : tt("Предложить идеи")}
                  </button>
                ) : (
                <button
                  type="button"
                  onClick={() => {
                    const draft = useGenStore.getState().video.prompt.trim()
                    void send(
                      draft
                        ? `Исправь мой текущий промпт, сохранив смысл. Текущий промпт:\n\n${draft}`
                        : 'Предложи 3 разных идеи для короткого видео (по одной сцене на идею), я выберу и попрошу промпт.',
                    )
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border border-warning/30 bg-warning/10 text-warning text-xs hover:bg-warning/20 transition-colors"
                >
                  <WandSparklesIcon className="w-3 h-3" />
                  {hasPrompt ? tt("Исправить мой промпт") : tt("Предложить идеи")}
                </button>
                )}
              </div>
            )}
            {/* (правка 86) Превью вложения */}
            {attachment && (
              <div className="flex items-center gap-2 px-3 py-2 rounded-lg border border-warning/30 bg-warning/10">
                {attachment.kind === 'image' ? (
                  <img
                    src={attachment.previewUrl}
                    alt={attachment.name}
                    className="w-10 h-10 rounded-md object-cover shrink-0"
                  />
                ) : (
                  <div className="w-10 h-10 rounded-md bg-[var(--surface-3)] flex items-center justify-center shrink-0">
                    <FilmIcon className="w-5 h-5 text-warning" />
                  </div>
                )}
                <span className="text-xs text-foreground truncate flex-1 min-w-0">{attachment.name}</span>
                {attUploading ? (
                  <span className="text-[10px] text-warning animate-pulse shrink-0">{tt("Загрузка…")}</span>
                ) : (
                  <button
                    type="button"
                    onClick={removeAttachment}
                    className="p-1 rounded hover:bg-destructive/20 text-muted-foreground hover:text-destructive transition-colors shrink-0"
                    title={tt("Убрать вложение")}
                  >
                    <XIcon className="w-3.5 h-3.5" />
                  </button>
                )}
                {/* (правка 691) «Очистить» — сбрасывает текст и вложение одним
                    жестом (показана, когда есть что чистить). */}
                {(input.trim() || attachment) && (
                  <button
                    type="button"
                    onClick={() => { setInput(''); removeAttachment() }}
                    className="p-1 rounded hover:bg-destructive/20 text-muted-foreground hover:text-destructive transition-colors shrink-0"
                    title={tt("Очистить поле ввода и вложение")}
                  >
                    <Trash2Icon className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            )}
            <div className="flex items-center gap-2">
              {/* (правка 86) Кнопка «+» — прикрепить изображение или видео */}
              <button
                type="button"
                onClick={() => attFileRef.current?.click()}
                disabled={streaming || attUploading}
                title={tt("Прикрепить изображение или видео для анализа LLM")}
                className={cn(
                  'shrink-0 inline-flex items-center justify-center rounded-xl border transition-colors',
                  'h-11 w-11',
                  'border-border bg-[var(--surface-2)] text-muted-foreground',
                  'hover:text-foreground hover:bg-[var(--surface-3)]',
                  'disabled:opacity-40 disabled:cursor-not-allowed',
                )}
              >
                <PaperclipIcon className="w-4 h-4" />
              </button>
              <input
                ref={attFileRef}
                type="file"
                accept="image/*,video/*"
                className="hidden"
                onChange={handleAttFile}
              />
              {/* Поле ввода + микрофон (правка 87: центрировано) */}
              <div className="relative flex-1 min-w-0">
                <textarea
                  ref={textareaRef}
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault()
                      // Кнопка Send disabled во время загрузки вложения —
                      // Enter должен соблюдать тот же guard: иначе текст
                      // уходил БЕЗ вложения, а повторный send (по завершении
                      // загрузки) молча отбрасывался (running=true).
                      if (attUploading) {
                        toast.error(tt("Дождитесь загрузки вложения"))
                        return
                      }
                      void send()
                    }
                  }}
                  placeholder={tt("Опишите идею…")}
                  rows={1}
                  // (правка 452) Точный вертикальный ритм: 11+20+11 + 2px рамки =
                  // ровно 44px (h-11 кнопок) — текст, плейсхолдер и кнопки стоят
                  // на одной оси. placeholder:text-xs убран: уменьшенный шрифт
                  // ломал baseline и плейсхолдер висел выше центра.
                  className="block w-full resize-none rounded-xl border border-border bg-[var(--surface-1)] px-3.5 py-[11px] pr-12 text-sm leading-5 text-foreground placeholder:text-muted-foreground/50 placeholder:whitespace-nowrap placeholder:overflow-hidden placeholder:text-ellipsis focus:outline-none focus:ring-1 focus:ring-warning/50 min-h-[44px] max-h-[188px] overflow-y-auto"
                />
                {/* (правка 139) Микрофон: явный flex-center контейнер h-11, чтобы кнопка 32px
                    гарантированно стояла ровно по вертикали поля (раньше inline-flex 32px в
                    absolutely-positioned div с top-1/2 визуально «прижимался» к низу) */}
                <div className="absolute right-2.5 top-1/2 -translate-y-1/2 flex h-11 w-11 items-center justify-center">
                  <VoiceInputButton
                    variant="inline"
                    hotkey
                    onText={(t) => {
                      // (правка 256) setInput — прямой сеттер стора (не fn-апдейтер)
                      const prev = useAssistantDraft.getState().input
                      setInput(prev.trim() ? `${prev.replace(/\s+$/, '')} ${t}` : t)
                      textareaRef.current?.focus()
                    }}
                  />
                </div>
              </div>
              {streaming ? (
                <Button variant="outline" size="sm" onClick={stop} className="h-11 gap-1.5">
                  <SquareIcon className="w-4 h-4" />
                  {' '}{tt("Стоп")}
                </Button>
              ) : (
                <Button
                  size="sm"
                  onClick={() => { void send() }}
                  disabled={!input.trim() || chatBlocked || attUploading}
                  title={chatBlocked ? tt("⚙️ Идёт генерация видео — отправка недоступна") : tt("Отправить")}
                  className="h-11 px-4 gap-1.5 rounded-xl border border-warning/30 bg-warning/15 text-warning hover:bg-warning/25 hover:border-warning/50 font-medium shadow-sm shadow-none transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  <SendIcon className="w-4 h-4" />
                  {' '}{tt("Отправить")}
                </Button>
              )}
            </div>
          </div>
          </div>
        </>
      )}
      </div>

      {/* Right: chat list sidebar (правка 87).
          (правка 442) В панели — выдвижной оверлей поверх чата (места для
          постоянной колонки нет), переключатель режима скрыт: режим задаёт
          вкладка (panelMode). */}
      {inPanel && chatListOpen && (
        <div className="absolute inset-0 z-10 bg-black/30" onClick={() => setChatListOpen(false)} />
      )}
      {(!inPanel || chatListOpen) && (
      <div
        className={cn(
          'border-l border-border flex flex-col',
          inPanel
            ? 'absolute inset-y-0 right-0 w-52 z-20 bg-[var(--surface-0)] shadow-2xl shadow-black/50'
            : 'w-56 bg-[var(--surface-0)]/60 shrink-0',
        )}
      >
        <div className="p-3 border-b border-border space-y-2">
          {/* (правка 427) Режим-фильтр чатов — стиль как «Качество прохода»
              в extend-view (grid-cols-2, активная — emerald). Переключает
              ТОЛЬКО список: режим открытого чата синхронизирует эффект выше
              (авто-открытие первого чата режима или создание нового).
              (правка 442) В панели скрыт — режим жёстко следует за вкладкой. */}
          {!inPanel && (
          <div className="grid grid-cols-2 gap-1.5">
            {/* (правка 502) Третий режим: «ControlNet».
                (правка 1181) Четвёртый: «Изображения». */}
            {([['generate', 'Генерация'], ['extend', 'Продление'], ['controlnet', 'ControlNet'], ['photo', 'Изображения']] as const).map(([m, label]) => (
              <button
                key={m}
                type="button"
                onClick={() => useAssistantChats.getState().setAssistantMode(m)}
                className={cn(
                  'h-7 rounded-md border text-xs font-medium transition-all',
                  assistantMode === m
                    ? 'bg-success/15 border-success/50 text-success'
                    : 'bg-[var(--surface-2)] border-border text-muted-foreground hover:border-success/30',
                )}
              >
                {tt(label)}
              </button>
            ))}
          </div>
          )}
          <Button
            variant="outline"
            size="sm"
            className="w-full gap-1.5 text-xs justify-center"
            onClick={newChat}
          >
            <PlusIcon className="w-3.5 h-3.5" />
            {' '}{tt("Новый чат")}
          </Button>
        </div>
        <div className="flex-1 overflow-y-auto">
          {/* (правка 427) Список показывает только чаты выбранного режима. */}
          {chats.filter((c) => c.mode === assistantMode).map((c) => {
            const isRenaming = renamingId === c.id
            return (
            <div
              key={c.id}
              onClick={() => { if (!isRenaming) switchChat(c.id) }}
              className={cn(
                'group flex items-center gap-2 px-3 py-2.5 cursor-pointer border-b border-border/40',
                c.id === activeId ? 'bg-warning/10' : 'hover:bg-white/5',
              )}
            >
              <MessageSquareIcon
                className={cn('w-3.5 h-3.5 shrink-0', c.id === activeId ? 'text-warning' : 'text-muted-foreground/60')}
              />
              {isRenaming ? (
                /* (правка 264) Инлайн-редактор имени чата */
                <div className="flex-1 min-w-0 flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                  <input
                    ref={renameInputRef}
                    type="text"
                    value={renameValue}
                    maxLength={80}
                    onChange={(e) => setRenameValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') { e.preventDefault(); commitRename() }
                      else if (e.key === 'Escape') { e.preventDefault(); cancelRename() }
                    }}
                    onBlur={commitRename}
                    className="flex-1 min-w-0 rounded-md border border-mode/50 bg-[var(--surface-2)] px-2 py-1 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-mode/50"
                    placeholder={tt("Название чата")}
                  />
                  <button
                    type="button"
                    onClick={commitRename}
                    className="shrink-0 w-6 h-6 flex items-center justify-center text-success hover:text-success hover:bg-success/10 rounded"
                    title={tt("Сохранить (Enter)")}
                  >
                    <CheckIcon className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={cancelRename}
                    className="shrink-0 w-6 h-6 flex items-center justify-center text-muted-foreground/60 hover:text-destructive hover:bg-destructive/10 rounded"
                    title={tt("Отмена (Esc)")}
                  >
                    <XIcon className="w-3.5 h-3.5" />
                  </button>
                </div>
              ) : (
                <div className="flex-1 min-w-0">
                  <p
                    className="text-xs text-foreground truncate"
                    onDoubleClick={(e) => { e.stopPropagation(); startRename(c.id, c.title) }}
                    title={tt(c.title)}
                  >
                    {tt(c.title)}
                    {c.id === streamChatId && (
                      <span
                        className="ml-1.5 inline-block w-1.5 h-1.5 rounded-full bg-mode/80 animate-pulse align-middle"
                        title={tt("Ответ генерируется в этом чате")}
                      />
                    )}
                  </p>
                  <p className="text-[10px] text-muted-foreground/60">
                    {c.id === streamChatId
                      ? tt("ответ идёт…")
                      : tt("{{p1}} сообщ. · {{p2}}", { p1: c.messages.length, p2: new Date(c.updatedAt).toLocaleDateString('ru-RU') })}
                  </p>
                </div>
              )}
              {isRenaming ? null : (
                <>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      startRename(c.id, c.title)
                    }}
                    className="shrink-0 w-5 h-5 flex items-center justify-center text-muted-foreground/40 hover:text-mode opacity-0 group-hover:opacity-100 transition-opacity"
                    title={tt("Переименовать (двойной клик по имени)")}
                  >
                    <PencilIcon className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      deleteChat(c.id)
                    }}
                    className="shrink-0 w-5 h-5 flex items-center justify-center text-muted-foreground/40 hover:text-destructive opacity-0 group-hover:opacity-100 transition-opacity"
                    title={tt("Удалить чат")}
                  >
                    <XIcon className="w-3 h-3" />
                  </button>
                </>
              )}
            </div>
            )
          })}
          {chats.filter((c) => c.mode === assistantMode).length === 0 && (
            <p className="text-[10px] text-muted-foreground/50 text-center py-6 px-3">
              {tt("Нет чатов в режиме «")}{assistantMode === 'extend' ? tt("Продление") : assistantMode === 'controlnet' ? 'ControlNet' : assistantMode === 'photo' ? tt("Изображения") : tt("Генерация")}{tt("». Создайте новый.")}
            </p>
          )}
        </div>
      </div>
      )}

      {/* (правка 719) Просмотр референса по клику на тег <Picture N>/
          <Video N> в ответе ассистента. */}
      <RefViewerDialog
        data={viewingRef}
        onOpenChange={(v) => { if (!v) setViewingRef(null) }}
      />
    </div>
  )
}

/** Короткий хэш строки (djb2). */
function hashStr(s: string): string {
  let h = 0
  for (let i = 0; i < s.length; i++) {
    h = (h * 31 + s.charCodeAt(i)) | 0
  }
  return (h >>> 0).toString(36)
}
