/**
 * (правка 1318) Ускорение видео-референсов CodecOPSD — правила выбора и
 * константы графа. Модуль нарочно без импортов: его исполняет офлайн-тест
 * `scripts/codec-refs-test.mjs`, который сверяет, когда подмена ставится, а
 * когда нет.
 *
 * Что это. CodecOPSD (https://github.com/Kiteretsu77/CodecOPSD) прореживает
 * токены УСЛОВИЙ: референсное видео перекодируется x264, из потока читаются
 * векторы движения и остаток, и токены 32×32, которые кодек «предсказывает
 * бесплатно», выбрасываются перед DiT. Среднее прореживание ~70 % при почти
 * том же качестве; рядом кладётся LoRA, дообученная под этот паттерн.
 *
 * Чего у нас тут НЕТ. Сам пакет нод мы не распространяем: его лицензия прямо
 * требует отдельного разрешения авторов на коммерческое использование («use in
 * or for a product»). Поэтому студия только ПОДСТРАИВАЕТСЯ под ноды, которые
 * пользователь поставил сам, и только если они реально зарегистрированы в
 * запущенном ComfyUI (проверка по /object_info, а не по папке: иначе было бы
 * `missing_node_type`, как в истории с правкой 866).
 *
 * Границы, которые проверяет тест:
 *   • по умолчанию выключено (включается в Настройках, config.ini
 *     [comfy] codec_refs=1);
 *   • только режимы, куда входит ВИДЕО-референс: «Референсы» с refVideos и
 *     «ControlNet» (его контрольное видео — это ref_video_0);
 *   • ноды есть в ComfyUI и файл LoRA на месте — иначе остаётся штатный путь;
 *   • картинки без видео-референса не подменяются: метод про видеотокены,
 *     а наша настройка размера картинок (`ref_image_size`) у их ноды другая.
 */

/** Имя пакета нод (папка в ComfyUI/custom_nodes) — для подсказки в UI. */
export const CODEC_REFS_PACK = 'ComfyUI-CodecOPSD'

/** Нода encode: замена MiniMaxH3ReferenceToVideo. */
export const CODEC_REFS_ENCODE_NODE = 'CodecOPSDRef2VAEncode'

/** Нода LoRA: ложится в цепочку патчей модели ПОСЛЕ пользовательских LoRA. */
export const CODEC_REFS_LORA_NODE = 'CodecOPSDLoRA'

/** Файл весов (2.6 ГБ, FP32 rank 128) в ComfyUI/models/loras. */
export const CODEC_REFS_LORA_FILE = 'codecopsd_minimax_h3_ref2va.safetensors'

/** pip-пакет читателя кодека (перекодировка x264 + FFmpeg с патчем, отдающий
 *  векторы движения и остаток). Без него ноды пакета регистрируются и
 *  работают, но прореживание падает уже в ране — поэтому студия проверяет
 *  пакет заранее. Имя импорта (`codecopsd_codec`) и имя дистрибутива
 *  (`codecopsd-codec`) различаются — как всегда у pip. */
export const CODEC_REFS_READER_PACKAGE = 'codecopsd_codec'

/* ─── Пины автоустановки (правка 1319) ───────────────────────────────────────
   Версии зафиксированы SHA-коммитом и sha256 колеса: установка не должна в
   один прекрасный день подтянуть другую сборку чужого кода, чем та, на которой
   мы проверяли граф. Менять пин можно только осознанным коммитом с прогоном
   теста и живой проверкой. */

/** Репозиторий и коммит пакета нод (2026-12-10). */
export const CODEC_REFS_PACK_REPO = 'Kiteretsu77/CodecOPSD'
export const CODEC_REFS_PACK_COMMIT = 'c714689fb1eebf7ebde8302409fc18796b65e312'
/** Папка с ComfyUI-кодом в репозитории. */
export const CODEC_REFS_PACK_SUBDIR = 'comfyui'

/** Колесо читателя кодека: релизный ассет GitHub, его sha256 и размер. */
export const CODEC_REFS_READER_WHEEL_URL =
  'https://github.com/Kiteretsu77/CodecOPSD/releases/download/v0.1.1/codecopsd_codec-0.1.0-cp310-abi3-win_amd64.whl'
export const CODEC_REFS_READER_WHEEL_SHA256 =
  '9f726ed61f1bed208e2574713d680a76ee59605ba8867a0411a47678e9affb33'
export const CODEC_REFS_READER_WHEEL_BYTES = 900834

/** pip-имя и версия второй зависимости пакета: фиксированы, потому что маски
 *  прореживания зависят от того, как именно читатель разворачивает кадры.
 *  Проверять только «модуль импортируется» нельзя: в окружении ComfyUI уже
 *  лежит imageio-ffmpeg 0.6.0, он импортируется, но не тот (найдено на
 *  тестовом ПК 13.12.2026 — автоустановка его молча пропустила). */
export const CODEC_REFS_IMAGEIO_DIST = 'imageio-ffmpeg'
export const CODEC_REFS_IMAGEIO_VERSION = '0.7.0'
export const CODEC_REFS_IMAGEIO_PIN = `${CODEC_REFS_IMAGEIO_DIST}==${CODEC_REFS_IMAGEIO_VERSION}`
/** Имя модуля для проверки импорта. */
export const CODEC_REFS_IMAGEIO_MODULE = 'imageio_ffmpeg'

/** id опциональной модели в реестре: веса качает штатный загрузчик студии. */
export const CODEC_REFS_MODEL_ID = 'lora_codecopsd_ref2va'

/** Маркер нашей установки внутри папки пакета: по нему видно, что раскладка
 *  соответствует пину, и её не нужно переписывать без нужды. */
export const CODEC_REFS_INSTALL_MARKER = 'minimax_studio_install.json'

/** id узла LoRA в нашем графе: рядом с '46:11' (encode), чтобы читалось связкой. */
export const CODEC_REFS_LORA_NODE_ID = '46:11cd'

/** Значения режимов размера референсов у их ноды (иначе — дефолт пакета). */
export const CODEC_REFS_SIZE_ADJUSTED = 'Adjusted (CodecOPSD)'
export const CODEC_REFS_SIZE_OFFICIAL = 'Official setting'

/**
 * Параметры encode-узла по настройке пользователя (заводские = рецепт автора):
 * прореживание по порогу кодека, VLM читает только оставшиеся токены (так
 * училась LoRA), референсы размерятся как при обучении, VLM в bf16 — это же
 * их ускорение (~4× на текстовом энкодере).
 *
 * `size` влияет на оба входа (picture_size и video_size): в «Adjusted»
 * видео-референс берётся по размеру выхода (а не жёсткие 768p, как в ComfyUI),
 * картинки — короткая сторона 1024…2048. Именно в этой раскладке LoRA обучена,
 * поэтому «как у ComfyUI» здесь дешевле по токенам, но дороже по качеству.
 */
export function codecRefsEncodeInputs(tuning?: Partial<CodecRefsTuning>): Record<string, unknown> {
  const t = normalizeCodecRefsTuning(tuning)
  const size = CODEC_REFS_SIZE_LITERALS[t.size]
  return {
    codec_pruning: t.mode,
    drop_rate: t.drop,
    vlm_drop: t.vlmDrop,
    picture_size: size,
    video_size: size,
    vlm_precision: t.vlmPrec,
  }
}

/** Входы ноды LoRA: сила берётся из настройки (нода ставится после пользовательских LoRA). */
export function codecRefsLoRAInputs(tuning?: Partial<CodecRefsTuning>): Record<string, unknown> {
  const t = normalizeCodecRefsTuning(tuning)
  return { lora_name: CODEC_REFS_LORA_FILE, strength: t.strength, sage_attention: t.sage }
}

/**
 * Подмена узлов encode: убираем наш `ref_image_size` (у их ноды своих двух
 * таких входов нет) и добавляем её параметры. Возвращает НОВЫЙ объект —
 * исходные входы не мутируем.
 */
export function codecRefsSwapEncodeInputs(
  inputs: Record<string, unknown>,
  tuning?: Partial<CodecRefsTuning>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(inputs)) {
    if (k !== 'ref_image_size') out[k] = v
  }
  return { ...out, ...codecRefsEncodeInputs(tuning) }
}

export interface CodecRefsFacts {
  /** Пользователь включил функцию в Настройках. */
  enabled?: boolean
  /** Обе ноды зарегистрированы в запущенном ComfyUI. */
  nodesReady?: boolean
  /** Установлен ли пакет-читатель кодека (`codecopsd-codec`) в Python бэкенда. */
  readerReady?: boolean
  /**
   * Та ли версия `imageio-ffmpeg` в бэкенде, что пинит автор пакета.
   *
   * (правка 1326) Это НЕ условие работы, а предупреждение. Живой лог
   * 14.12.2026: на машине с `imageio-ffmpeg 0.6.0` прореживание проходило
   * много прогонов подряд, а единственное падение было
   * `hostbuf_file_reader_read failed` — и пришло оно из comfy-aimdo (выгрузка
   * весов текстового энкодера с диска), а не из читателя кодека. Значит гасить
   * ускорение из-за версии FFmpeg = выключать функцию там, где она работает.
   */
  imageioReady?: boolean
  /** Файл LoRA лежит в папке LoRA (своей или внешней). */
  loraReady?: boolean
  /** Сколько видео-референсов у задачи (ControlNet = 1: карта как ref_video_0). */
  videoRefs?: number
  /** Режим из настройки: `off` («не прореживать») снимает подмену. */
  mode?: CodecRefsMode
}

export interface CodecRefsVerdict {
  use: boolean
  /** Машинный код состояния — UI переводит его сам (строки пользователя). */
  code: 'off' | 'noVideoRef' | 'noNodes' | 'noReader' | 'noLora' | 'on'
  /** Причина отказа по-русски — она уходит в лог прогона. */
  why: string
  /** (правка 1326) Не блокирует, а только предупреждает: ускорение работает,
   *  но что-то в окружении не как у автора (например, версия FFmpeg-читателя). */
  warn?: string
}

/**
 * Единственная точка, решающая «подменять или нет». Порядок проверок важен:
 * сначала воля пользователя, потом техготовность — иначе отказ выглядит как
 * «галочка стоит, а ускорения нет» без объяснения.
 *
 * Читатель кодека проверяется отдельно от нод: пакет намеренно регистрирует
 * узлы и без него (нодаencode упадёт только при запуске с прореживанием),
 * поэтому «ноды есть» ≠ «прореживание работает».
 */
export function decideCodecRefs(f: CodecRefsFacts): CodecRefsVerdict {
  if (f.enabled !== true) return { use: false, code: 'off', why: 'функция выключена в Настройках' }
  if (f.mode === 'off') {
    // Отдельный режим ноды («keep every token») нам не нужен: без прореживания
    // смысл подмены пропадает, а её цена (чужой encode, другой размер рефов)
    // остаётся. Возвращаем штатный граф.
    return { use: false, code: 'off', why: 'прореживание выключено в настройках (режим «Не прореживать»)' }
  }
  if (!f.videoRefs || f.videoRefs < 1) {
    return { use: false, code: 'noVideoRef', why: 'нет видео-референса — прореживать нечего' }
  }
  if (f.nodesReady !== true) {
    return {
      use: false,
      code: 'noNodes',
      why: `ноды ${CODEC_REFS_PACK} не установлены или не загрузились в ComfyUI`,
    }
  }
  if (f.readerReady !== true) {
    return {
      use: false,
      code: 'noReader',
      why: `в Python бэкенда нет пакета ${CODEC_REFS_READER_PACKAGE} (читатель кодека)`,
    }
  }
  if (f.loraReady !== true) {
    return { use: false, code: 'noLora', why: `нет файла ${CODEC_REFS_LORA_FILE} в папке LoRA` }
  }
  /* (правка 1326) Версия FFmpeg-читателя — только предупреждение, не условие
     работы: см. комментарий у imageioReady. Прогон не гасим, но говорим, что
     обновили бы её кнопкой. */
  const warn = f.imageioReady === true ? undefined
    : `в Python бэкенда нет ${CODEC_REFS_IMAGEIO_DIST} ${CODEC_REFS_IMAGEIO_VERSION} (поставлена другая версия) — автор пинит именно её; если читатель кадров начнёт падать, обнови кнопкой в Настройках`
  return { use: true, code: 'on', why: 'видео-референсы прорежаются кодеком', warn }
}

/** Компонент, который может понадобиться для ускорения. */
export type CodecRefsStep = 'pack' | 'reader' | 'imageio' | 'weights'

export interface CodecRefsInventory {
  nodesReady?: boolean
  readerReady?: boolean
  /** Нужен ли `imageio-ffmpeg` (его нет в окружении ComfyUI по умолчанию). */
  imageioReady?: boolean
  loraReady?: boolean
}

/**
 * Что именно и в каком порядке нужно поставить, чтобы ускорение заработало.
 * Первыми — веса: это самая длинная и самая вероятная часть (2.6 ГБ), человек
 * сразу видит движущийся прогресс, а не «крутилку без результата». Ноды и
 * pip-пакеты — маленькие, их догружаем следом.
 *
 * Это единственная точка, которая решает состав установки; кнопка в Настройках
 * и тест опираются на неё (правило новичка: пользователь нажимает одну кнопку,
 * а не собирает зависимости по кусочкам).
 */
export function codecRefsNeededSteps(inv: CodecRefsInventory): CodecRefsStep[] {
  const out: CodecRefsStep[] = []
  if (inv.loraReady !== true) out.push('weights')
  if (inv.nodesReady !== true) out.push('pack')
  if (inv.readerReady !== true) out.push('reader')
  if (inv.imageioReady !== true) out.push('imageio')
  return out
}

/** Порядок шагов: сначала то, что качается дольше всего. */
export const CODEC_REFS_STEP_ORDER: CodecRefsStep[] = ['weights', 'pack', 'reader', 'imageio']

/** Годится ли имя файла под LoRA CodecOPSD (чтобы не показывать её в панели LoRA). */
export function isCodecRefsLoraName(name: string): boolean {
  const base = (name.split(/[\\/]/).pop() || '').toLowerCase()
  return base.startsWith('codecopsd_') && base.endsWith('.safetensors')
}

/**
 * Годна ли зависимость imageio-ffmpeg: модуль импортируется И его версия ровно
 * та, что запинена. «Импортируется» недостаточно — в окружении ComfyUI уже есть
 * imageio-ffmpeg 0.6.0, и проверка по импорту пропускала её, оставляя метод
 * прореживания на другой версии читателя.
 */
export function imageioIsGood(f: { importable?: boolean; version?: string | null }): boolean {
  return f.importable === true && f.version === CODEC_REFS_IMAGEIO_VERSION
}

/* ─── Ручки настройки (правка 1322) ───────────────────────────────────────────
   Всё, что действительно есть у нод пакета, выведено в Настройки: под капот
   пользователю лазить нельзя (принцип новичка). Значения живут в config.ini
   [comfy], приходят строками, и нормализация одна для роутов, шаблона и теста:
   неподходящее значение в Combo-входе нода отвергает всем промпту (HTTP 400),
   поэтому сюда не должно попасть ничего, кроме разобранного. */

/** Что именно убирать из токенов референса. */
export type CodecRefsMode = 'default' | 'priority' | 'threshold' | 'off'
/** Как размерить референсы. */
export type CodecRefsSize = 'adjusted' | 'official' | 'exact'
/** Точность текстового энкодера (VLM). */
export type CodecRefsVlmPrec = 'bf16' | 'fp32'

export interface CodecRefsTuning {
  /** Режим прореживания. `off` = функция фактически выключена. */
  mode: CodecRefsMode
  /** Доля убираемых токенов в режиме `priority`, %. */
  drop: number
  /** Читает ли VLM только оставшиеся токены (так училась LoRA). */
  vlmDrop: boolean
  /** Размеры референсов. */
  size: CodecRefsSize
  /** Точность VLM: bf16 — как у автора и MiniMax (~4× быстрее). */
  vlmPrec: CodecRefsVlmPrec
  /** Сила LoRA автора. */
  strength: number
  /** SageAttention в блоках DiT (нужен пакет sageattention в бэкенде). */
  sage: boolean
}

/** Заводские значения — рецепт автора. */
export const DEFAULT_CODEC_REFS_TUNING: CodecRefsTuning = {
  mode: 'default',
  drop: 66,
  vlmDrop: true,
  size: 'adjusted',
  vlmPrec: 'bf16',
  strength: 1.0,
  sage: false,
}

/** Диапазоны — общие для UI, нормализации и теста. */
export const CODEC_REFS_DROP_MIN = 5
export const CODEC_REFS_DROP_MAX = 95
export const CODEC_REFS_STRENGTH_MIN = 0.2
export const CODEC_REFS_STRENGTH_MAX = 1.5

/** Литералы Combo-входов ноды. */
export const CODEC_REFS_SIZE_LITERALS: Record<CodecRefsSize, string> = {
  adjusted: CODEC_REFS_SIZE_ADJUSTED,
  official: CODEC_REFS_SIZE_OFFICIAL,
  exact: 'Exact input size',
}

const CODEC_REFS_MODES: CodecRefsMode[] = ['default', 'priority', 'threshold', 'off']
const CODEC_REFS_SIZES: CodecRefsSize[] = ['adjusted', 'official', 'exact']
const CODEC_REFS_VLMS: CodecRefsVlmPrec[] = ['bf16', 'fp32']

function asNumber(v: unknown): number | null {
  const n = typeof v === 'number' ? v : Number.parseFloat(String(v ?? ''))
  return Number.isFinite(n) ? n : null
}

/** Как приходят значения из config.ini и из UI: строки, числа, пустые. */
export interface CodecRefsTuningRaw {
  mode?: string
  drop?: string | number
  vlmDrop?: boolean
  size?: string
  vlmPrec?: string
  strength?: string | number
  sage?: boolean
}

/**
 * Значения из config.ini (строки, пустые, мусорные) → безопасный набор.
 * Всё непонятное молча становится заводским: лучше «как у автора», чем
 * отвергнутый ComfyUI промпт.
 */
export function normalizeCodecRefsTuning(
  raw: Partial<CodecRefsTuning> | Partial<CodecRefsTuningRaw> | null | undefined,
): CodecRefsTuning {
  const d = DEFAULT_CODEC_REFS_TUNING
  const mode = (raw?.mode ?? d.mode) as CodecRefsMode
  const size = (raw?.size ?? d.size) as CodecRefsSize
  const vlmPrec = (raw?.vlmPrec ?? d.vlmPrec) as CodecRefsVlmPrec
  const drop = asNumber(raw?.drop)
  const strength = asNumber(raw?.strength)
  return {
    mode: CODEC_REFS_MODES.includes(mode) ? mode : d.mode,
    drop: drop === null ? d.drop : Math.min(CODEC_REFS_DROP_MAX, Math.max(CODEC_REFS_DROP_MIN, Math.round(drop))),
    vlmDrop: raw?.vlmDrop === undefined ? d.vlmDrop : raw.vlmDrop === true,
    size: CODEC_REFS_SIZES.includes(size) ? size : d.size,
    vlmPrec: CODEC_REFS_VLMS.includes(vlmPrec) ? vlmPrec : d.vlmPrec,
    strength: strength === null
      ? d.strength
      : Math.min(CODEC_REFS_STRENGTH_MAX, Math.max(CODEC_REFS_STRENGTH_MIN, Math.round(strength * 100) / 100)),
    sage: raw?.sage === true,
  }
}
