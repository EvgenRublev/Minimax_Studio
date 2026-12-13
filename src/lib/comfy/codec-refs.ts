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

/** id узла LoRA в нашем графе: рядом с '46:11' (encode), чтобы читалось связкой. */
export const CODEC_REFS_LORA_NODE_ID = '46:11cd'

/** Значения режимов размера референсов у их ноды (иначе — дефолт пакета). */
export const CODEC_REFS_SIZE_ADJUSTED = 'Adjusted (CodecOPSD)'
export const CODEC_REFS_SIZE_OFFICIAL = 'Official setting'

/**
 * Параметры encode-узла. Взяты из их рабочих графов (ref2va_flex6.json) и
 * учебных настроек: прореживание по порогу кодека, VLM читает только
 * оставшиеся токены (так училась LoRA), VLM в bf16 — это их же ускорение
 * (~4× на текстовом энкодере).
 *
 * `picture_size`/`video_size` = Adjusted: референсные видео берутся по
 * размеру выхода (а не жёсткие 768p, как в ComfyUI), картинки — короткая
 * сторона в 1024…2048. Именно в этой раскладке LoRA и обучена, поэтому
 * «как у ComfyUI» здесь дёшево по токенам, но дороже по качеству.
 */
export function codecRefsEncodeInputs(): Record<string, unknown> {
  return {
    codec_pruning: 'default',
    drop_rate: 66,
    vlm_drop: true,
    picture_size: CODEC_REFS_SIZE_ADJUSTED,
    video_size: CODEC_REFS_SIZE_ADJUSTED,
    vlm_precision: 'bf16',
  }
}

/** Входы ноды LoRA. Сила 1.0: рецепт автора, половина силы маски не меняет. */
export function codecRefsLoRAInputs(): Record<string, unknown> {
  return { lora_name: CODEC_REFS_LORA_FILE, strength: 1.0 }
}

/**
 * Подмена узлов encode: убираем наш `ref_image_size` (у их ноды своих двух
 * таких входов нет) и добавляем её параметры. Возвращает НОВЫЙ объект —
 * исходные входы не мутируем.
 */
export function codecRefsSwapEncodeInputs(inputs: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(inputs)) {
    if (k !== 'ref_image_size') out[k] = v
  }
  return { ...out, ...codecRefsEncodeInputs() }
}

export interface CodecRefsFacts {
  /** Пользователь включил функцию в Настройках. */
  enabled?: boolean
  /** Обе ноды зарегистрированы в запущенном ComfyUI. */
  nodesReady?: boolean
  /** Установлен ли пакет-читатель кодека (`codecopsd-codec`) в Python бэкенда. */
  readerReady?: boolean
  /** Файл LoRA лежит в папке LoRA (своей или внешней). */
  loraReady?: boolean
  /** Сколько видео-референсов у задачи (ControlNet = 1: карта как ref_video_0). */
  videoRefs?: number
}

export interface CodecRefsVerdict {
  use: boolean
  /** Машинный код состояния — UI переводит его сам (строки пользователя). */
  code: 'off' | 'noVideoRef' | 'noNodes' | 'noReader' | 'noLora' | 'on'
  /** Причина отказа по-русски — она уходит в лог прогона. */
  why: string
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
  return { use: true, code: 'on', why: 'видео-референсы прорежаются кодеком' }
}

/** Годится ли имя файла под LoRA CodecOPSD (чтобы не показывать её в панели LoRA). */
export function isCodecRefsLoraName(name: string): boolean {
  const base = (name.split(/[\\/]/).pop() || '').toLowerCase()
  return base.startsWith('codecopsd_') && base.endsWith('.safetensors')
}
