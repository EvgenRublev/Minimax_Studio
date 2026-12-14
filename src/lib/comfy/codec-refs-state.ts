/**
 * (правка 1318) Готовность ускорения видео-референсов CodecOPSD на живом
 * бэкенде. Здесь только «спросить ComfyUI и посмотреть на диск»; все правила
 * выбора — в codec-refs.ts, его исполняет офлайн-тест.
 *
 * Проверка идёт по /object_info, а НЕ по папке в custom_nodes: пакет нод может
 * не зарегистрироваться — не то ядро (ему нужен ComfyUI 0.37+, а откатной
 * канал студии — 0.33.x), не установлены его pip-зависимости (`codecopsd-codec`,
 * `imageio-ffmpeg`), не та платформа. Поставить узлы в граф по факту папки —
 * значит получить HTTP 400 unknown_node_type, тот же класс поломки, что был с
 * MiniMaxStudioLoop (правка 866) и RefMod (правка 1175).
 *
 * Кэш асимметричный, как у refmod-nodes: успех держим долго, отказ — коротко,
 * чтобы поднявшийся после установки нод бэкенд подхватился сам.
 */
import { COMFY_URL } from './minimax-h3-client'
import { existsSync, readdirSync } from 'fs'
import { dirname, join } from 'path'
import { getAppConfig } from '../app-config'
import { resolveLoraFile } from '../loras-config'
import {
  CODEC_REFS_ENCODE_NODE,
  CODEC_REFS_IMAGEIO_MODULE,
  CODEC_REFS_IMAGEIO_VERSION,
  CODEC_REFS_LORA_FILE,
  CODEC_REFS_LORA_NODE,
  CODEC_REFS_READER_PACKAGE,
  decideCodecRefs,
  type CodecRefsVerdict,
} from './codec-refs'

export const CODEC_REFS_NODE_CLASSES = [CODEC_REFS_ENCODE_NODE, CODEC_REFS_LORA_NODE] as const

const OK_TTL_MS = 60_000
const FAIL_TTL_MS = 10_000

let cache: { at: number; missing: string[] } | null = null

/** Классы нод пакета, которых НЕТ в запущенном ComfyUI. */
export async function codecRefsMissingNodes(): Promise<string[]> {
  if (cache) {
    const ttl = cache.missing.length === 0 ? OK_TTL_MS : FAIL_TTL_MS
    if (Date.now() - cache.at < ttl) return cache.missing
  }
  let missing: string[] = []
  try {
    const checks = await Promise.all(
      CODEC_REFS_NODE_CLASSES.map(async (cls) => {
        const res = await fetch(`${COMFY_URL}/object_info/${cls}`, { signal: AbortSignal.timeout(4000) })
        if (!res.ok) return false
        const info = (await res.json().catch(() => null)) as Record<string, unknown> | null
        return Boolean(info && info[cls])
      }),
    )
    missing = CODEC_REFS_NODE_CLASSES.filter((_, i) => !checks[i])
  } catch {
    missing = [...CODEC_REFS_NODE_CLASSES]
  }
  cache = { at: Date.now(), missing }
  return missing
}

/** Файл LoRA на месте — в своей папке LoRA или во внешней коллекции (правка 257)? */
export function codecRefsLoraReady(): boolean {
  try {
    return resolveLoraFile(CODEC_REFS_LORA_FILE) !== null
  } catch {
    return false
  }
}

/** Каталог site-packages портативного Python: плоская раскладка и старая,
 *  где python_embeded лежал рядом с ядром ComfyUI/. */
function sitePackagesCandidates(): string[] {
  const cfg = getAppConfig()
  const out = [join(dirname(cfg.pythonExe), 'Lib', 'site-packages')]
  if (cfg.comfyCore && cfg.comfyCore !== cfg.comfyRoot) {
    out.push(join(cfg.comfyRoot, 'python_embeded', 'Lib', 'site-packages'))
    out.push(join(cfg.comfyCore, 'python_embeded', 'Lib', 'site-packages'))
  }
  return out
}

/**
 * Установлен ли в Python бэкенда читатель кодека (`codecopsd_codec`).
 *
 * Проверка нужна отдельно от нод: пакет регистрирует узлы и без этого
 * зависимого пакета (о проблеме он сообщает только предупреждением в логе, а
 * падает уже внутри запуска). Для пользователя это выглядело бы как
 * «ускорение включили — генерация упала», поэтому отказ предсказываем заранее
 * и называем по имени.
 */
export function codecRefsReaderReady(): boolean {
  for (const sp of sitePackagesCandidates()) {
    if (existsSync(join(sp, CODEC_REFS_READER_PACKAGE))) return true
    try {
      // pip пишет `codecopsd_codec-<версия>.dist-info`
      if (readdirSync(sp).some((n) => n.startsWith(CODEC_REFS_READER_PACKAGE) && n.endsWith('-info'))) return true
    } catch {
      /* нет site-packages — портативного Python здесь нет, пакет тем более */
    }
  }
  return false
}

/**
 * Есть ли в Python бэкенда SageAttention (её включает отдельная ручка
 * ускорения). Проверяем по каталогу пакета — дешёво и без запуска Python;
 * если его нет, ручка в Настройках просто не показывается, а не обещает
 * то, что не работает.
 */
export function codecRefsSageAvailable(): boolean {
  for (const sp of sitePackagesCandidates()) {
    try {
      if (readdirSync(sp).some((n) => n.toLowerCase().startsWith('sageattention'))) return true
    } catch {
      /* нет site-packages — нет и пакета */
    }
  }
  return false
}

/**
 * Та ли версия `imageio-ffmpeg` в бэкенде — проверяется по каталогу
 * dist-info, без запуска Python: решение о подмене узлов принимается на каждую
 * задачу, и гонять ради этого интерпретатор нельзя.
 *
 * Зачем это вообще в решениях: прореживание кодирует референс libx264 из этого
 * пакета и тут же читает его патченным читателем. С 0.6.0 (уже лежит в
 * окружении ComfyUI) крупный референс читается не всегда и генерация падала с
 * `hostbuf_file_reader_read failed` — то есть без проверки версии мы сами
 * заводим пользователя в падающий режим.
 */
export function codecRefsImageioReady(): boolean {
  const want = CODEC_REFS_IMAGEIO_VERSION
  for (const sp of sitePackagesCandidates()) {
    try {
      for (const n of readdirSync(sp)) {
        const low = n.toLowerCase()
        if (!low.startsWith(`${CODEC_REFS_IMAGEIO_MODULE}-`) || !low.endsWith('.dist-info')) continue
        const version = low.slice(CODEC_REFS_IMAGEIO_MODULE.length + 1, low.length - '.dist-info'.length)
        if (version === want.toLowerCase()) return true
      }
    } catch {
      /* нет site-packages — считаем, что зависимости нет */
    }
  }
  return false
}

/** Вердикт для задачи: настройка + ноды + читатель кодека + веса + видео-рефы. */
export async function codecRefsVerdict(videoRefs: number): Promise<CodecRefsVerdict> {
  const cfg = getAppConfig()
  const enabled = cfg.codecRefs === true
  // Дешёвые проверки раньше дорогих: выключенная настройка не должна гонять
  // HTTP к бэкенду на каждую задачу.
  if (!enabled || !videoRefs) return decideCodecRefs({ enabled, videoRefs, mode: cfg.codecRefsTuning.mode })
  const missing = await codecRefsMissingNodes()
  return decideCodecRefs({
    enabled,
    nodesReady: missing.length === 0,
    readerReady: codecRefsReaderReady(),
    imageioReady: codecRefsImageioReady(),
    loraReady: codecRefsLoraReady(),
    videoRefs,
    mode: cfg.codecRefsTuning.mode,
  })
}

/** Полный статус для панели Настроек. */
export async function codecRefsStatus() {
  const cfg = getAppConfig()
  const enabled = cfg.codecRefs === true
  const missing = await codecRefsMissingNodes()
  const readerReady = codecRefsReaderReady()
  const loraReady = codecRefsLoraReady()
  const verdict = decideCodecRefs({
    enabled,
    nodesReady: missing.length === 0,
    readerReady,
    imageioReady: codecRefsImageioReady(),
    loraReady,
    videoRefs: 1,
    mode: cfg.codecRefsTuning.mode,
  })
  return {
    enabled,
    nodes_ready: missing.length === 0,
    missing_nodes: missing,
    reader_ready: readerReady,
    imageio_ready: codecRefsImageioReady(),
    imageio_need: CODEC_REFS_IMAGEIO_VERSION,
    lora_ready: loraReady,
    lora_file: CODEC_REFS_LORA_FILE,
    sage_available: codecRefsSageAvailable(),
    tuning: cfg.codecRefsTuning,
    code: verdict.code,
    reason: verdict.why,
    /* (правка 1326) версия FFmpeg-читателя — предупреждение, а не отказ:
       UI показывает его строкой, а не прячет ускорение. */
    warn: verdict.warn,
  }
}

/** Для тестов: сброс кэша, чтобы смена ядра/установка нод не требовали рестарта. */
export function resetCodecRefsCache(): void {
  cache = null
}
