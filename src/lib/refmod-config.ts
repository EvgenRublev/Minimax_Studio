/**
 * (правка 1175) Библиотека «Ассетов» (RefMod) — серверный слой.
 *
 * RefMod — это не LoRA и не обучение: один раз закодированный VAE референс
 * (картинка или видео), сжатый до сетки латентов и сохранённый в
 * `.safetensors` (~0.2–1.6 МБ). В генерации он едет по РОДНОЙ референс-цепочке
 * H3 (`minimax_refs`), поэтому DiT смотрит на него во всех блоках, как на
 * обычную reference-картинку, но стоит он в десятки раз дешевле токенов.
 *
 * Ноды, которые всё это делают, — вендорный пак
 * `custom nodes/ComfyUI-MiniMaxH3Mod` (пин 54f93eb); он же регистрирует папку
 * моделей `refmods` и сам пишет метаданные внутрь `.safetensors` (ключ
 * `refmod_meta` в заголовке safetensors).
 *
 * Что здесь:
 *  • каталог файлов: `<comfyCore>/models/refmods/` (с подпапками);
 *  • наш индекс `data/refmods.json` — только то, чего в файле нет: тип
 *    ассета (персонаж/локация/объект), превью, дата, статус «создаётся»;
 *  • чтение заголовка safetensors без torch (нужен только JSON-заголовок) —
 *    из него берём токены, режим и описание самого RefMod;
 *  • чистое удаление (файл + превью + запись индекса).
 */
import fs from 'fs'
import path from 'path'
import { getAppConfig } from './app-config'
// (правка 1230) очистка библиотеки ассетов и потолок «создаётся» — в чистом
// модуле refmod-purge.ts (его импортирует и регресс-тест). Здесь — обёртки над
// путями ЭТОЙ машины.
import {
  buildingAlive,
  isPendingPurge,
  purgeDir as purgeRefModDir,
  readPendingPurge as readPendingPurgeAt,
  retryPurge as retryPurgeAt,
  writePendingPurge as writePendingPurgeAt,
} from './refmod-purge'

/** Тип ассета — три пользовательских категории (не путать с concept_type пака). */
export type AssetKind = 'person' | 'location' | 'object'

export const ASSET_KINDS: AssetKind[] = ['person', 'location', 'object']

/** Наш тип → concept_type пака (он пишется внутрь файла и используется его prompt_hint). */
export function assetKindToConcept(kind: AssetKind): string {
  if (kind === 'person') return 'identity'
  if (kind === 'location') return 'background'
  return 'generic'
}

export interface RefModAsset {
  /** Имя как его видит ComfyUI: относительный путь в models/refmods без расширения. */
  id: string
  /** (правка 1309) Подпапка в models/refmods, «/» внутри; '' — корень библиотеки. */
  folder: string
  /** Показываемое имя. */
  title: string
  kind: AssetKind
  description: string
  /** Превью — имя файла в ComfyUI input/ (тузы отдаёт /api/comfyfile?type=input). */
  preview: string
  /**
   * (правка 1180) Оригинал превью ДО кропа. Нужен, чтобы повторный кроп
   * начинался с целой картинки, а не с уже обрезанной (та же семантика, что у
   * картинок-референсов, правка 895).
   */
  previewSource: string
  /** (правка 1180) Рамка кропа превью (0..1 от оригинала) или null — без кропа. */
  previewCrop: AssetCrop | null
  /** Файл ещё не появился на диске (джоб создания в очереди). */
  building: boolean
  /** Число токенов, которые ассет стоит сгенерированной последовательности. */
  tokens: number
  /**
   * (правка 1176) Сколько референсов внутри ассета. Пак складывает несколько
   * картинок в один файл-бандл (kind='bundle', format v5), и тогда токенов у
   * ассета столько, сколько сумма по участникам — показываем это честно.
   */
  members: number
  /** Режим извлечения: 'training' (сжатый) | 'encode' (полный) | '' если нечитаемо. */
  mode: string
  conceptType: string
  size: number
  mtime: number
  createdAt: number
  /** Файл есть на диске и заголовок читается. */
  ok: boolean
  /**
   * (правка 1176) Сколько раз повторить референс этого ассета при подмешивании
   * (вход `copies_i` загрузчика пака). Живёт в НАШЕМ индексе, а не в файле:
   * пак читает copies из ноды, а не из safetensors. Держим внутри ассета, а не
   * в списке референсов: повтор — свойство самого ассета («этот персонаж надо
   * держать крепко»), а не конкретного прогона.
   */
  copies: number
  /**
   * (правка 1204) Рецепт сборки: исходники (имена в ComfyUI input/) и настройки
   * извлечения, которыми файл был собран. Нужен, чтобы редактор ассета показал
   * «что внутри» и пересобрал файл тем же способом. В заголовке .safetensors
   * этого нет — держим в своём индексе. undefined для ассетов, созданных до
   * правки, и для чужих файлов: их исходники программа не видела.
   */
  recipe?: AssetRecipe
  /**
   * (правка 1204) имена исходников из рецепта, которых УЖЕ нет в ComfyUI
   * input/ (папку входа чистят и мимо программы). В `recipe` их нет: пересобирать
   * будем из живых, но редактор обязан честно показать, что пропало.
   */
  recipeMissing?: string[]
}

/** Запись индекса (то, что храним мы, а не пак). */
export interface IndexEntry {
  id: string
  title?: string
  kind?: AssetKind
  description?: string
  preview?: string
  /** (правка 1180) см. RefModAsset.previewSource / previewCrop */
  previewSource?: string
  previewCrop?: AssetCrop
  createdAt?: number
  /** Помечено при старте джоба создания; снимается, когда файл появился. */
  building?: boolean
  /**
   * (правка 1230) Момент, когда ассет встал в статус «создаётся». По нему
   * судим, что джоб мёртв: перезапуск ComfyUI или сброс обрывает прогон, файла
   * на диске не будет, а карточка-пустышка останется навсегда.
   */
  buildingAt?: number
  copies?: number
  /** (правка 1204) рецепт сборки — см. AssetRecipe */
  recipe?: AssetRecipe
}

/**
 * (правка 1180) Рамка кропа превью — доли от оригинала (0..1). Тот же формат,
 * что у `CropRect` в src/lib/crop.ts, но тип определён здесь: crop.ts —
 * клиентский модуль (upload + toast), а это читает сервер.
 */
export interface AssetCrop {
  x: number
  y: number
  w: number
  h: number
}

/** Проверка рамки из запроса: клиенту не доверяем, режем по границам кадра. */
export function clampAssetCrop(v: unknown): AssetCrop | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const o = v as Record<string, unknown>
  const part = (x: unknown): number | null =>
    typeof x === 'number' && Number.isFinite(x) ? Math.max(0, Math.min(1, x)) : null
  const x = part(o.x), y = part(o.y), w = part(o.w), h = part(o.h)
  if (x === null || y === null || w === null || h === null) return null
  // Кроп 20×20 px из 4K — мусор; превью от него не отличить от точки.
  if (w < 0.02 || h < 0.02) return null
  return { x, y, w: Math.min(w, 1 - x), h: Math.min(h, 1 - y) }
}

// (правка 1204) sanitizeInputName и рецепт сборки переехали в чистый модуль
// `refmod-recipe.ts` (без fs/path): его импортируют сервер, клиент и
// регресс-тест. Здесь — реэкспорт, чтобы существующие импорты не ломались.
import {
  REFMOD_INPUT_MAX_IMAGES,
  REFMOD_INPUT_MAX_VIDEOS,
  REFMOD_SETTING_LIMITS,
  normalizeAssetRecipe,
  sanitizeInputName,
  type AssetRecipe,
} from './refmod-recipe'
export {
  REFMOD_INPUT_MAX_IMAGES,
  REFMOD_INPUT_MAX_VIDEOS,
  REFMOD_SETTING_LIMITS,
  normalizeAssetRecipe,
  sanitizeInputName,
  type AssetRecipe,
}

/** Диапазон повторов: 1 = обычно, 2-3 = держать крепче, больше — медленный прогон. */
export const REFMOD_COPIES_MAX = 3
export function clampAssetCopies(v: unknown): number {
  const n = Number(v)
  return Number.isFinite(n) ? Math.max(1, Math.min(REFMOD_COPIES_MAX, Math.round(n))) : 1
}

/* (правка 1204) Типы, потолки и normalizeAssetRecipe — в чистом модуле
 * src/lib/refmod-recipe.ts (его импортируют сервер, клиент и регресс-тест);
 * реэкспорт — в начале файла. */

function indexFile(): string {
  return path.join(process.cwd(), 'data', 'refmods.json')
}

/** Каталог RefMod внутри ядра ComfyUI (пак регистрирует ровно эту папку). */
export function refmodsDir(): string {
  const cfg = getAppConfig()
  return path.join(cfg.comfyCore, 'models', 'refmods')
}

export function ensureRefmodsDir(): string {
  const dir = refmodsDir()
  try { fs.mkdirSync(dir, { recursive: true }) } catch { /* права/гонка — разберётся при чтении */ }
  return dir
}

function readIndex(): IndexEntry[] {
  try {
    const raw = fs.readFileSync(indexFile(), 'utf-8')
    const arr = JSON.parse(raw)
    if (Array.isArray(arr)) return arr.filter((e) => e && typeof e.id === 'string')
  } catch { /* нет файла — пустой индекс */ }
  return []
}

function writeIndex(entries: IndexEntry[]): void {
  try {
    fs.mkdirSync(path.dirname(indexFile()), { recursive: true })
    fs.writeFileSync(indexFile(), JSON.stringify(entries, null, 2), 'utf-8')
  } catch { /* не критично: индекс восстановится из файлов */ }
}

/** (правка 1452) При переносе файлов нельзя принять ошибку чтения за пустую
 * библиотеку или проигнорировать сбой записи. Ошибка → откат переезда. */
export function readAssetIndexStrict(): IndexEntry[] {
  const file = indexFile()
  if (!fs.existsSync(file)) return []
  const entries = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!Array.isArray(entries) || entries.some((e) => !e || typeof e.id !== 'string')) {
    throw new Error('Не удалось прочитать индекс ассетов')
  }
  return entries
}

export function saveAssetIndexStrict(entries: IndexEntry[]): void {
  const file = indexFile()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(entries, null, 2), { flag: 'wx', encoding: 'utf8' })
  try { fs.renameSync(tmp, file) } finally { fs.rmSync(tmp, { force: true }) }
}

export function getAssetIndexEntry(id: string): IndexEntry | undefined {
  return readIndex().find((e) => e.id === id)
}

/** Создаёт/обновляет запись индекса (для меты, которой нет в файле). */
export function upsertAssetIndex(id: string, patch: Partial<IndexEntry>): IndexEntry {
  const all = readIndex()
  const i = all.findIndex((e) => e.id === id)
  const next: IndexEntry = { ...(i >= 0 ? all[i] : { id }), ...patch, id }
  if (i >= 0) all[i] = next
  else all.push(next)
  writeIndex(all)
  return next
}

export function removeAssetIndex(id: string): void {
  writeIndex(readIndex().filter((e) => e.id !== id))
}

/* ── (правка 1309) Папки библиотеки «Ассеты» ──────────────────────────────
   Ничего нового в формат файлов не вводим: id ассета — это и есть
   относительный путь в models/refmods, а обход walkRefmodFiles уже ходит по
   подпапкам. Значит «папка» = подкаталог models/refmods, «перенос» =
   переезд файла (id меняется), и всё, что обязано пережить переезд, — это
   запись индекса data/refmods.json и выделение в генерации
   (refmod-selection-store, id в byMode/inherited). Состав ассета (recipe)
   хранит ИМЕНА файлов-исходников в ComfyUI input/ — к путям refmods он
   отношения не имеет и при переезде не правится.
   Глубину режем до 4 уровней по решению пользователя: загрузчик пака
   (custom nodes/ComfyUI-MiniMaxH3Mod/common.py, mod_output_path) ограничений
   по глубине не имеет, настоящий предел — Windows MAX_PATH: база
   <comfyCore>/models/refmods (~50 символов) + имя файла (≤80 + расширение). */

/** Нормальный относительный путь папки ('' = корень) или null — мусор/выход за каталог. */
export function normalizeFolderPath(p: unknown): string | null {
  const raw = String(p ?? '').trim().replace(/\\/g, '/')
  const segs = raw
    .split('/')
    .map((s) => s.replace(/[:*?"<>|]+/g, '_').replace(/\s+/g, ' ').trim().replace(/^[.\s]+|[.\s]+$/g, ''))
    .filter(Boolean)
  if (segs.length > 4 || segs.some((s) => s.length > 60)) return null
  return segs.join('/')
}

/** Имя одной папки из ввода юзера (сегмент, а не путь). */
export function sanitizeFolderName(name: string): string {
  const s = String(name ?? '')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 60)
  return s
}

/** Идентичность пути внутри models/refmods (Windows не различает регистр). */
function samePath(a: string, b: string): boolean {
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
}

/**
 * Переносит ассет в другую папку (или в корень, target=''). Возвращает новый
 * id; запись индекса переезжает вместе с файлом, recipe правится по id.
 */
export function moveRefModToFolder(id: string, target: string): { ok: boolean; newId?: string; error?: string } {
  const abs = refmodPathById(id)
  if (!abs) return { ok: false, error: 'некорректное имя ассета' }
  const folder = normalizeFolderPath(target)
  if (folder === null) return { ok: false, error: 'некорректное имя папки' }
  if (!fs.existsSync(abs)) return { ok: false, error: 'ассет не найден' }
  const base = path.basename(abs)
  const dir = refmodsDir()
  const destAbs = path.join(dir, folder, base)
  if (samePath(destAbs, abs)) return { ok: true, newId: id }
  const newId = folder ? `${folder}/${base.replace(/\.safetensors$/i, '')}` : base.replace(/\.safetensors$/i, '')
  try {
    fs.mkdirSync(path.dirname(destAbs), { recursive: true })
    if (fs.existsSync(destAbs)) return { ok: false, error: 'в этой папке уже есть ассет с таким именем' }
    fs.renameSync(abs, destAbs)
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
  const entry = getAssetIndexEntry(id)
  removeAssetIndex(id)
  if (entry) upsertAssetIndex(newId, { ...entry, id: newId })
  return { ok: true, newId }
}

/**
 * Переименовывает папку со всем её содержимым: каждый ассет переезжает по
 * тому же правилу, что и одиночный (индекс + members). from/to — относительные
 * пути в models/refmods ('' нельзя: корень не переименовывается).
 */
export function renameRefModFolder(from: string, to: string): { ok: boolean; moved?: number; error?: string } {
  const src = normalizeFolderPath(from)
  const dst = normalizeFolderPath(to)
  if (!src || dst === null) return { ok: false, error: 'некорректное имя папки' }
  if (src === dst) return { ok: true, moved: 0 }
  const dir = refmodsDir()
  const srcAbs = path.join(dir, src)
  const dstAbs = path.join(dir, dst)
  if (!fs.existsSync(srcAbs) || !fs.statSync(srcAbs).isDirectory()) return { ok: false, error: 'папка не найдена' }
  if (fs.existsSync(dstAbs)) return { ok: false, error: 'папка с таким именем уже есть' }
  // вложенность: «a» в «a/b» переименовать нельзя (rename породит рекурсию)
  const rel = path.relative(srcAbs, dstAbs)
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return { ok: false, error: 'нельзя вложить папку в саму себя' }
  try {
    fs.mkdirSync(path.dirname(dstAbs), { recursive: true })
    fs.renameSync(srcAbs, dstAbs)
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
  // индекс: все записи со старым префиксом переезжают (файлы уже на месте)
  const all = readIndex()
  let moved = 0
  for (let i = 0; i < all.length; i++) {
    const e = all[i]
    if (e.id !== src && !e.id.startsWith(`${src}/`)) continue
    all[i] = { ...e, id: dst + e.id.slice(src.length) }
    moved++
  }
  writeIndex(all)
  return { ok: true, moved }
}

/** Удаляет папку со всем содержимым (ассеты библиотеки + индекс). Пуста ли, жива ли — неважно. */
export function deleteRefModFolder(folder: string, withAssets: boolean): { ok: boolean; deleted?: number; error?: string } {
  const src = normalizeFolderPath(folder)
  if (!src) return { ok: false, error: 'нельзя удалить корень библиотеки' }
  const dir = refmodsDir()
  const abs = path.join(dir, src)
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) return { ok: false, error: 'папка не найдена' }
  const ids = walkRefmodFiles(abs).map((r) => `${src}/${r.replace(/\.safetensors$/i, '')}`)
  let deleted = 0
  if (withAssets) {
    for (const id of ids) {
      const r = deleteRefMod(id)
      if (!r.ok) return { ok: false, error: r.error }
      deleted++
    }
  }
  try {
    // purgeRefModDir чистит СОДЕРЖИМОЕ пофайлово (папки моделей держит ComfyUI);
    // саму пустую оболочку снимаем отдельно, иначе от папки останется скорлупа
    const failed = purgeRefModDir(abs)
    if (failed.length) return { ok: false, error: `папка занята (ComfyUI?): ${failed[0].file}` }
    fs.rmSync(abs, { recursive: true, force: true })
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
  // осевшие записи индекса (ассеты из «только папку» тоже уходят в никуда)
  writeIndex(readIndex().filter((e) => e.id !== src && !e.id.startsWith(`${src}/`)))
  return { ok: true, deleted }
}

/**
 * Имя файла, пригодное для ComfyUI и для папки моделей: без путей, без
 * Windows-запретов, без пробелов по краям. Тот же алгоритм, что у LoRA.
 */
export function sanitizeAssetName(name: string): string {
  const flat = String(name ?? '')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
  // (правка 1175) загрузчик пака отклоняет имя, если сегмент пути — «.» или «..»
  // (защита от выхода за models/refmods), а safetensors-путь с конечной точкой
  // вообще не находит файл. Точки по краям (и осевшие после среза на 80
  // символах) снимаем, пустые сегменты убираем: имя обязано быть относительным,
  // непустым и без путей.
  return flat
    .split('/')
    .map((seg) => seg.replace(/^\.+/, '').replace(/\.+$/, ''))
    .filter((seg) => seg.length > 0)
    .join('/')
}

/**
 * (правка 1175) Каталог RefMod внутри ядра ComfyUI (пак регистрирует ровно эту
 * папку). Подкаталоги-исключения — те же, что у `_MOD_SKIP_DIRS` вендорного
 * пака: загрузчик их не перечисляет, значит и мы не имеем права предлагать их
 * как ассеты.
 */
const REFMOD_SKIP_DIRS = new Set(['graph_presets', '.git', '__pycache__'])

/** Относительный путь к .safetensors внутри models/refmods (или null). */
export function walkRefmodFiles(dir: string, rel = ''): string[] {
  const out: string[] = []
  let names: string[]
  try { names = fs.readdirSync(dir) } catch { return out }
  for (const n of names.sort()) {
    if (n.startsWith('.')) continue
    const abs = path.join(dir, n)
    const r = rel ? `${rel}/${n}` : n
    let st: fs.Stats
    try { st = fs.statSync(abs) } catch { continue }
    if (st.isDirectory()) {
      if (!REFMOD_SKIP_DIRS.has(n)) out.push(...walkRefmodFiles(abs, r))
    } else if (n.toLowerCase().endsWith('.safetensors')) out.push(r)
  }
  return out
}

/**
 * (правка 1340) Все подкаталоги models/refmods рекурсивно (относительные пути
 * «/», отсортированные). Плитки вкладки строились из поля `folder` ассетов,
 * поэтому ПУСТАЯ папка была невидимой сразу после создания: в списке нет ни
 * одного ассета с таким путём. Реальные каталоги с диска — источник правды для
 * рядов крошек и плиток: пустые папки обязаны быть видны.
 */
export function listRefmodFolders(): string[] {
  const out: string[] = []
  const walk = (dir: string, rel: string) => {
    let names: string[]
    try { names = fs.readdirSync(dir) } catch { return }
    for (const n of names.sort()) {
      if (n.startsWith('.')) continue
      const abs = path.join(dir, n)
      const r = rel ? `${rel}/${n}` : n
      let st: fs.Stats
      try { st = fs.statSync(abs) } catch { continue }
      if (st.isDirectory() && !REFMOD_SKIP_DIRS.has(n)) {
        out.push(r)
        walk(abs, r)
      }
    }
  }
  walk(refmodsDir(), '')
  return out.sort((a, b) => a.localeCompare(b, 'ru'))
}

const MAX_HEADER_BYTES = 8 * 1024 * 1024 // заголовок RefMod — десятки КБ, не больше

/**
 * Читает метаданные RefMod из заголовка .safetensors (без torch).
 * Пак кладёт JSON строкой в `__metadata__.refmod_meta`.
 *
 * (правка 1176) ВАЖНО про бандлы. Когда ассет собран из нескольких картинок в
 * режиме «по отдельности» (image_refs='separate'), пак пишет ОДИН файл вида
 * `kind: "bundle"` (format v5), а латент-размеры лежат НЕ в корне меты, а в
 * каждом элементе массива `members`: `{latent_h, latent_w, latent_t}`. Старая
 * читалка смотрела только в корень → u0442okaenou получался 0 у всех
 * многoкартинных ассетов, и UI врал про цену прогона. Теперь: для бандла
 * токены считаются как сумма по участникам, а concept_type/description/mode
 * берутся из первого участника, где они непустые.
 */
export function readRefmodMeta(fullPath: string): {
  ok: boolean
  name?: string
  kind?: string
  conceptType?: string
  description?: string
  mode?: string
  tokens: number
  /** Сколько референсов-участников в бандле (1 у одиночного RefMod). */
  members: number
} {
  const empty = { ok: false, tokens: 0, members: 0 }
  let fd: number | null = null
  try {
    const size = fs.statSync(fullPath).size
    if (size < 8) return empty
    fd = fs.openSync(fullPath, 'r')
    const lenBuf = Buffer.alloc(8)
    if (fs.readSync(fd, lenBuf, 0, 8, 0) < 8) return empty
    const headerLen = Number(lenBuf.readBigUInt64LE(0))
    if (!Number.isFinite(headerLen) || headerLen <= 0 || headerLen > Math.min(MAX_HEADER_BYTES, size - 8)) return empty
    const head = Buffer.alloc(headerLen)
    if (fs.readSync(fd, head, 0, headerLen, 8) < headerLen) return empty
    const header = JSON.parse(head.toString('utf-8')) as Record<string, unknown>
    const meta = (header.__metadata__ || {}) as Record<string, unknown>
    const raw = meta.refmod_meta ?? meta.audio_refmod_meta
    if (typeof raw !== 'string') return { ok: true, tokens: 0, members: 0 }
    const m = JSON.parse(raw) as Record<string, unknown>

    // Формула токенов пака (core.py: H3RefMod.token_count): аудио = 2*T,
    // иначе T * (H/2) * (W/2). Считаем по одному объекту латента.
    const tokensOf = (o: Record<string, unknown>): number => {
      const lh = Number(o.latent_h) || 0
      const lw = Number(o.latent_w) || 0
      const lt = Number(o.latent_t) || 0
      const t = o.kind === 'audio' ? 2 * lt : lt * Math.floor(lh / 2) * Math.floor(lw / 2)
      return Number.isFinite(t) ? t : 0
    }
    const strOf = (o: Record<string, unknown>, key: string): string | undefined =>
      typeof o[key] === 'string' && (o[key] as string).trim() ? (o[key] as string) : undefined

    const list: Record<string, unknown>[] = Array.isArray(m.members)
      ? (m.members as unknown[]).filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
      : []
    if (list.length > 0) {
      const tokens = list.reduce((sum, one) => sum + tokensOf(one), 0)
      const pick = (key: string): string | undefined => {
        const fromRoot = strOf(m, key)
        if (fromRoot) return fromRoot
        for (const one of list) { const v = strOf(one, key); if (v) return v }
        return undefined
      }
      return {
        ok: true,
        name: strOf(m, 'name'),
        kind: strOf(m, 'kind') || 'bundle',
        conceptType: pick('concept_type'),
        description: pick('description'),
        mode: pick('mode'),
        tokens,
        members: list.length,
      }
    }

    return {
      ok: true,
      name: strOf(m, 'name'),
      kind: strOf(m, 'kind'),
      conceptType: strOf(m, 'concept_type'),
      description: strOf(m, 'description'),
      mode: strOf(m, 'mode'),
      tokens: tokensOf(m),
      members: 1,
    }
  } catch {
    return empty
  } finally {
    if (fd !== null) { try { fs.closeSync(fd) } catch { /* ignore */ } }
  }
}

/** Полный путь к .safetensors ассета по его id (с защитой от выхода за каталог). */
export function refmodPathById(id: string): string | null {
  const clean = String(id ?? '').replace(/\\/g, '/').replace(/\.safetensors$/i, '')
  if (!clean || clean.includes('..') || clean.startsWith('/')) return null
  const dir = refmodsDir()
  const abs = path.join(dir, `${clean}.safetensors`)
  const rel = path.relative(dir, abs)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
  return abs
}

/**
 * (правка 1180) Живой ли файл превью в ComfyUI input/. Папку входа чистят
 * (и сам ComfyUI, и «сбросить входы»), а карточка не имеет права показывать
 * битую картинку или кроить то, чего нет: нет файла → превью считается
 * сброшенным, и галерея честно показывает заглушку.
 */
function liveInputFile(name: unknown): string {
  const n = sanitizeInputName(name)
  if (!n) return ''
  try {
    return fs.existsSync(path.join(getAppConfig().inputDir, n)) ? n : ''
  } catch {
    return ''
  }
}

/** Полный список ассетов: файлы на диске + наш индекс; «призраков» не показываем. */
export function listRefMods(): RefModAsset[] {
  const dir = refmodsDir()
  const files = walkRefmodFiles(dir)
  // (правка 1230) файлы, помеченные полным сбросом к удалению
  const pendingPurged = readPendingPurgeAt(pendingPurgeFile())
  const index = new Map(readIndex().map((e) => [e.id, e]))
  const out: RefModAsset[] = []

  // (правка 1204) рецепт показывает исходники в ComfyUI input/, а папку входа
  // чистят и мимо программы. Мёртвые имена обязаны быть отделены от живых:
  // редактор покажет и то, и другое, но пересобирать будет из живых.
  const splitRecipe = (raw: unknown): { recipe?: AssetRecipe; missing: string[] } => {
    const r = normalizeAssetRecipe(raw)
    if (!r) return { missing: [] }
    const missing: string[] = []
    const keep = (list: string[]): string[] => list.filter((name) => {
      if (liveInputFile(name)) return true
      missing.push(name)
      return false
    })
    const images = keep(r.images)
    const videos = keep(r.videos)
    if (images.length === 0 && videos.length === 0) return { missing }
    return { recipe: { ...r, images, videos }, missing }
  }

  for (const relPath of files) {
    const id = relPath.replace(/\.safetensors$/i, '')
    const abs = path.join(dir, relPath)
    let st: fs.Stats
    try { st = fs.statSync(abs) } catch { continue }
    // (правка 1230) файл уже помечен сбросом к удалению, но ядро его держит:
    // карточку показывать нельзя, иначе после «полного сброса» остаются пустые
    if (isPendingPurge(pendingPurged, relPath, st.mtimeMs)) continue
    const meta = readRefmodMeta(abs)
    const entry = index.get(id)
    // (правка 1180) пара «показываемый файл / оригинал до кропа» проверяется на
    // диске целиком: если обрезанная копия пропала, а оригинал жив — показываем
    // оригинал БЕЗ рамки кропа (кроить заново всё одно не из чего).
    const shownFile = liveInputFile(entry?.preview)
    const sourceFile = liveInputFile(entry?.previewSource)
    const previewFile = shownFile || sourceFile
    // (правка 1204) живые/мёртвые исходники рецепта считаем один раз на ассет
    const recipeSplit = splitRecipe(entry?.recipe)
    out.push({
      id,
      folder: path.dirname(relPath).replace(/\\/g, '/') === '.' ? '' : path.dirname(relPath).replace(/\\/g, '/'),
      title: entry?.title || meta.name || path.basename(id),
      kind: (entry?.kind && ASSET_KINDS.includes(entry.kind) ? entry.kind : 'object') as AssetKind,
      description: entry?.description ?? meta.description ?? '',
      preview: previewFile,
      previewSource: sourceFile || shownFile,
      previewCrop: shownFile && sourceFile ? clampAssetCrop(entry?.previewCrop) : null,
      building: false,
      tokens: meta.tokens,
      members: meta.members,
      mode: meta.mode ?? '',
      conceptType: meta.conceptType ?? '',
      size: st.size,
      mtime: st.mtimeMs,
      createdAt: entry?.createdAt ?? Math.round(st.birthtimeMs || st.mtimeMs),
      ok: meta.ok,
      copies: clampAssetCopies(entry?.copies ?? 1),
      // (правка 1204) состав и настройки, из которых файл собран, — для редактора
      recipe: recipeSplit.recipe,
      recipeMissing: recipeSplit.missing,
    })
  }

  // Джобы, которые ещё не доехали до диска: показываем карточку «создаётся».
  for (const entry of index.values()) {
    if (out.some((a) => a.id === entry.id)) continue
    if (!entry.building) continue // осиротевшая запись без файла — чистим ниже
    // (правка 1230) «Создаётся» живёт ровно столько, сколько может идти
    // извлечение: если прогон убило перезапуском ComfyUI или сбросом, файл на
    // диск не придёт никогда, а карточка-пустышка стояла бы вечно. Потолок и
    // его расчёт — buildingAlive() в src/lib/refmod-purge.ts.
    if (!buildingAlive(entry.buildingAt ?? entry.createdAt)) continue
    const buildingRecipeSplit = splitRecipe(entry.recipe)
    out.push({
      id: entry.id,
      folder: path.dirname(entry.id).replace(/\\/g, '/') === '.' ? '' : path.dirname(entry.id).replace(/\\/g, '/'),
      title: entry.title || path.basename(entry.id),
      kind: (entry.kind && ASSET_KINDS.includes(entry.kind) ? entry.kind : 'object') as AssetKind,
      description: entry.description ?? '',
      preview: liveInputFile(entry.preview) || liveInputFile(entry.previewSource),
      // (правка 1180) building-запись: превью пользователь мог выбрать и скроить
      // ещё до того, как файл появился на диске
      previewSource: liveInputFile(entry.previewSource) || liveInputFile(entry.preview),
      previewCrop: liveInputFile(entry.preview) && liveInputFile(entry.previewSource)
        ? clampAssetCrop(entry.previewCrop)
        : null,
      building: true,
      tokens: 0,
      members: 0,
      mode: '',
      conceptType: '',
      size: 0,
      mtime: 0,
      createdAt: entry.createdAt ?? Date.now(),
      ok: false,
      copies: clampAssetCopies(entry.copies ?? 1),
      // (правка 1204) «создаётся» тоже обязан нести состав: если джоб умрёт,
      // карточка остаётся, и правка должна показать то, что человек задавал
      recipe: buildingRecipeSplit.recipe,
      recipeMissing: buildingRecipeSplit.missing,
    })
  }

  // (аналог правки 89 для LoRA) мусорные записи индекса, у которых нет ни файла,
  // ни статуса «создаётся», не копим.
  // (правка 1230) файл, помеченный сбросом к удалению, — НЕ повод терять его
  // запись индекса: карточка скрыта, а метаданные ещё могут пригодиться, пока
  // файл не доудалён.
  const live = new Set(out.map((a) => a.id))
  const hidden = new Set<string>()
  for (const rel of files) {
    try {
      if (isPendingPurge(pendingPurged, rel, fs.statSync(path.join(dir, rel)).mtimeMs)) {
        hidden.add(rel.replace(/\.safetensors$/i, ''))
      }
    } catch { /* файл исчез между обходами — пусть записью распорядится позже */ }
  }
  const pruned = readIndex().filter((e) => live.has(e.id) || hidden.has(e.id))
  if (pruned.length !== index.size) writeIndex(pruned)

  return out.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
}

/* ────────────────────────────────────────────────────────────────────────────
 * (правка 1230) Полная очистка библиотеки ассетов.
 *
 * Вся механика — в чистом модуле src/lib/refmod-purge.ts (там каталог, очередь
 * дозачистки и потолок статуса «создаётся»); здесь только пути ЭТОЙ машины,
 * которые берутся из config.ini. Причина, почему сброс обязан чистить и
 * ассеты, и почему их приходится доудалять на следующем старте, описана там.
 * ──────────────────────────────────────────────────────────────────────── */

function pendingPurgeFile(): string {
  return path.join(process.cwd(), 'data', 'refmods-pending-purge.json')
}

/** Сбрасывает индекс ассетов и чистит models/refmods. */
export function purgeRefModLibrary(): { deleted: number; failed: string[] } {
  let deleted = 0
  for (const f of [indexFile(), `${indexFile()}.tmp`, pendingPurgeFile()]) {
    try {
      if (fs.existsSync(f)) {
        fs.rmSync(f, { force: true })
        deleted++
      }
    } catch { /* не удалось — пусть хотя бы очередь перепишется ниже */ }
  }
  const failed = purgeRefModDir(refmodsDir())
  if (failed.length) {
    const rows = readPendingPurgeAt(pendingPurgeFile())
    for (const r of failed) rows.set(r.file, r.mtimeMs)
    writePendingPurgeAt(pendingPurgeFile(), rows)
  }
  return { deleted, failed: failed.map((r) => r.file) }
}

/**
 * (правка 1230) Дозачистка того, что не отдалось при сбросе. Вызывается на
 * старте сервера: ComfyUI ещё не поднят, поэтому файлы свободны.
 */
export function retryPendingRefModPurge(): { deleted: number; left: number } {
  return retryPurgeAt(pendingPurgeFile(), refmodsDir())
}

/** Удаляет файл ассета (+ превью и запись индекса). */
export function deleteRefMod(id: string): { ok: boolean; error?: string } {
  const abs = refmodPathById(id)
  if (!abs) return { ok: false, error: 'некорректное имя ассета' }
  if (!fs.existsSync(abs)) {
    removeAssetIndex(id)
    return { ok: true }
  }
  try {
    fs.rmSync(abs, { force: true })
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
  removeAssetIndex(id)
  return { ok: true }
}
