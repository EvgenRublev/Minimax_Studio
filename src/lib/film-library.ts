/**
 * (правка 1352) «Кинотека» — серверный слой локальной библиотеки кадров.
 *
 * Кинотека — НЕ галерея работ и НЕ ассеты: это справочник кадров из
 * готовых фильмов (фильмов, мультиков, клипов, роликов). Фильм добавляет
 * пользователь: название + кадры с компьютера (правка 1353); у фильмов,
 * добавленных до этого, в meta.json могут лежать кредиты и адрес
 * источника. Легут в проект обычными файлами:
 *
 *   data/film-library/<Название (год)>/
 *   ├── meta.json   — название, год, кредиты, источник, список кадров
 *   └── frame01.jpg — сами кадры
 *
 * Каталог на диске — единственный источник правды: meta.json пишется при
 * добавлении фильма, список собирается обходом папок. Общего индекса (как
 * data/refmods.json) здесь нет: фильм = папка, и это переживает и гит, и
 * апдейт-зип — библиотеку наполняет сама студия.
 *
 * (правка 1354) Слой промптов из кадров сядет поверх этих данных: у каждого
 * кадра появится описание сцены, а карточка фильма — промпт-пакет.
 */
import fs from 'fs'
import path from 'path'

export interface FilmCredit {
  role: string
  name: string
}

/**
 * (правка 1361) Промпт-описание одного кадра. Аспекты — каждый в своём
 * поле (запрос юзера): содержание кадра (что происходит), стиль,
 * колор-грейд, освещение, композиция. (правка 1362) Описания ведутся
 * НА АНГЛИЙСКОМ — всё вместе пойдёт в промпт генерации.
 * Ключа в meta.json — `frameInfo`: имя файла кадра → описание.
 */
export interface FrameInfo {
  /** (правка 1362) Что происходит в кадре: герои, действие, обстановка. */
  content: string
  style: string
  colorGrading: string
  lighting: string
  composition: string
}

/** Одно описание кадра из произвольного JSON: строки, trim, лимит 2000. */
export function normalizeFrameInfo(raw: unknown): FrameInfo {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const s = (v: unknown): string =>
    typeof v === 'string' ? v.trim().slice(0, 2000) : ''
  return {
    content: s(r.content),
    style: s(r.style),
    colorGrading: s(r.colorGrading),
    lighting: s(r.lighting),
    composition: s(r.composition),
  }
}

/**
 * Карта описаний кадров из произвольного JSON: ключ — имя файла кадра.
 * Полностью пустые записи отбрасываются (стёртое описание = absence).
 */
export function normalizeFrameInfoMap(raw: unknown): Record<string, FrameInfo> {
  const out: Record<string, FrameInfo> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [key, value] of Object.entries(raw)) {
    const name = String(key).trim().slice(0, 200)
    if (!name) continue
    const info = normalizeFrameInfo(value)
    if (info.content || info.style || info.colorGrading || info.lighting || info.composition) {
      out[name] = info
    }
  }
  return out
}

export interface FilmMeta {
  title: string
  year: number
  credits: FilmCredit[]
  /** (правка 1357) Описание фильма — ручное поле редактора; у старых
   *  фильмов поля нет (нормализуется в '' при чтении). */
  description: string
  /** Адрес страницы-источника из meta.json (у пользовательских фильмов пуст). */
  source: string
  added: string
  images: string[]
  /** (правка 1356) Тэги фильма — ручные, пишит их пользователь на экране
   *  фильма; у старых фильмов поля может не быть (нормализуются в []). */
  tags?: string[]
  /** (правка 1361) Промпт-описания кадров: имя файла кадра → четыре
   *  поля (стиль/колор-грейд/освещение/композиция). У старых фильмов поля
   *  нет (нормализуется в {} при чтении). */
  frameInfo?: Record<string, FrameInfo>
}

/**
 * (правка 1356) Тэги из произвольного списка: только строки, без пустых и
 * дублей (регистр не важен), пробелы схлопываются, лимит 40 штук по 60
 * символов. Одна и та же нормализация на записи (PATCH) и на чтении
 * (readFilmMeta) — meta.json всегда живёт в чистом виде.
 */
export function normalizeTags(input: unknown): string[] {
  if (!Array.isArray(input)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of input) {
    if (typeof raw !== 'string') continue
    const tag = raw.replace(/\s+/g, ' ').trim().slice(0, 60)
    if (!tag) continue
    const key = tag.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(tag)
    if (out.length >= 40) break
  }
  return out
}

export interface FilmSummary extends FilmMeta {
  folder: string
}

/** Корень кинотеки — как data/refmods.json, от cwd проекта. */
export function filmLibraryRoot(): string {
  return path.join(process.cwd(), 'data', 'film-library')
}

/** «Название (год)» — имя папки фильма; спецсимволы Windows вычищаются. */
export function sanitizeFolderName(title: string, year: number): string {
  const t = title.replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim()
  return year ? `${t} (${year})` : t
}

/** meta.json фильма или null, если папка нечитаема / без метаданных. */
export async function readFilmMeta(folder: string): Promise<FilmMeta | null> {
  const p = path.join(filmLibraryRoot(), folder, 'meta.json')
  try {
    const meta = JSON.parse(await fs.promises.readFile(p, 'utf-8')) as FilmMeta
    if (!Array.isArray(meta.images)) meta.images = []
    if (!Array.isArray(meta.credits)) meta.credits = []
    // (правка 1356) Тэги приводятся к чистому списку: у старых фильмов поля нет.
    meta.tags = normalizeTags(meta.tags)
    // (правка 1357) Описание — строка; у старых фильмов поля нет.
    meta.description = typeof meta.description === 'string' ? meta.description : ''
    // (правка 1361) Описания кадров — чистая карта; у старых фильмов поля нет.
    meta.frameInfo = normalizeFrameInfoMap(meta.frameInfo)
    return meta
  } catch {
    return null
  }
}

/**
 * Имя файла кадра: спецсимволы Windows и управляющие знаки вычищаются,
 * длина режется. Общий хелпер роутов (правка 1357): и добавление фильма,
 * и добор кадров в существующий называют файлы одинаково.
 */
export function safeFileName(name: string): string {
  const base = String(name || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
  return base || 'frame.jpg'
}

/** Все фильмы библиотеки, отсортированные по названию. */
export async function listFilms(): Promise<FilmSummary[]> {
  let entries: fs.Dirent[]
  try {
    entries = await fs.promises.readdir(filmLibraryRoot(), { withFileTypes: true })
  } catch {
    return []
  }
  const out: FilmSummary[] = []
  for (const e of entries) {
    if (!e.isDirectory()) continue
    const meta = await readFilmMeta(e.name)
    if (!meta) continue
    out.push({ folder: e.name, ...meta })
  }
  out.sort((a, b) => a.title.localeCompare(b.title) || a.year - b.year)
  return out
}

/**
 * Абсолютный путь кадра внутри кинотеки; null — если folder/file
 * вылезает за корень («..», абсолютные пути). Те же правила, что у
 * isPathInsideRoots в local-file.ts.
 */
export function filmFramePath(folder: string, file: string): string | null {
  const root = path.resolve(filmLibraryRoot())
  const target = path.resolve(root, folder, file)
  const rel = path.relative(root, target)
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return null
  return target
}