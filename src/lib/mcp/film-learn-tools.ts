/**
 * (правка 1430) MCP-инструменты «Кинотеки» и «Обучения» — только чтение.
 *
 * Кинотека: data/film-library (film-library.ts) — список фильмов и карточка
 * с кадрами: абсолютный путь каждого кадра и промпт-описание из meta.json;
 * превью первых кадров отдаются картинками через /api/films/image.
 * Обучение: статический LEARN_CONTENT (learn-content-data.ts) — тот же текст,
 * что показывает вкладка «Обучение»; в упакованной студии исходников на диске
 * нет, поэтому контент собран в модуль.
 */
import type { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { filmFramePath, listFilms, readFilmMeta } from '../film-library'
import { LEARN_CONTENT } from '../learn-content-data'
import { fetchStudioBinary } from './internal-api'
import { READ_ANNOTATIONS, jsonResult, runTool, type Payload, type ToolImage } from './tool-utils'

const MAX_PREVIEW_FRAMES = 8

/* ── Кинотека ── */

function filmListItem(film: Awaited<ReturnType<typeof listFilms>>[number]): Payload {
  return {
    folder: film.folder,
    title: film.title,
    year: film.year,
    frame_count: film.images.length,
    tags: film.tags ?? [],
    description: (film.description || '').slice(0, 500),
    source: film.source || null,
    added: film.added || null,
  }
}

/* ── Обучение ── */

const QUICKSTART_BLOCKS = ['tabs', 'first_video', 'improve', 'faq', 'hotkeys', 'terms'] as const

/** Сводка всех разделов обучения: заголовки и количество — без тел. */
function learnOverview(): Payload {
  const q = LEARN_CONTENT.quickstart
  return {
    hint: 'Полный текст — studio_read_learn(section, …). Разделы: quickstart, basics, recipes, prompts.',
    counts: {
      quickstart: {
        tabs: q.tabs.length,
        first_video: q.first_video.length,
        improve: q.improve.length,
        faq: q.faq.length,
        hotkeys: q.hotkeys.length,
        terms: q.terms.length,
      },
      basics: LEARN_CONTENT.basics.length,
      recipes: LEARN_CONTENT.recipes.length,
      prompts: { guide_chars: LEARN_CONTENT.prompts.guide_md.length, dont: LEARN_CONTENT.prompts.dont.length },
    },
    sections: {
      quickstart: {
        tabs: q.tabs.map((t) => ({ tab: t.tab, title: t.title })),
        first_video: q.first_video.map((s, i) => ({ n: i + 1, title: s.title })),
        improve: q.improve.map((s) => ({ title: s.title })),
        faq: q.faq.map((s) => ({ title: s.title })),
        hotkeys: q.hotkeys.map((h) => ({ keys: h.keys })),
        terms: q.terms.map((w) => ({ word: w.word })),
      },
      basics: LEARN_CONTENT.basics.map((s) => ({ id: s.id, title: s.title, short: s.short })),
      recipes: LEARN_CONTENT.recipes.map((r) => ({ title: r.title, subtitle: r.subtitle, when: r.when })),
      prompts: { guide_chars: LEARN_CONTENT.prompts.guide_md.length, dont: LEARN_CONTENT.prompts.dont },
    },
  }
}

/* ── Регистрация ── */

export function registerFilmLearnTools(server: McpServer): void {
  server.registerTool(
    'studio_list_films',
    {
      title: 'Фильмы кинотеки',
      description:
        'Список фильмов «Кинотеки» (справочник кадров из готовых фильмов): папка, название, год, число кадров, тэги, описание. folder нужен для studio_get_film.',
      inputSchema: z.object({
        query: z.string().optional().describe('Подстрока в названии или описании без учёта регистра'),
        tag: z.string().optional().describe('Точный тэг фильма (регистр не важен)'),
        limit: z.number().int().min(1).max(200).default(50),
      }),
      annotations: READ_ANNOTATIONS,
    },
    async (args) =>
      runTool(async () => {
        const films = await listFilms()
        const needle = (args.query || '').trim().toLowerCase()
        const tag = (args.tag || '').trim().toLowerCase()
        const filtered = films.filter((f) => {
          if (needle) {
            const hay = `${f.title} ${f.description || ''}`.toLowerCase()
            if (!hay.includes(needle)) return false
          }
          if (tag && !(f.tags ?? []).some((x) => x.toLowerCase() === tag)) return false
          return true
        })
        const data: Payload = {
          total: films.length,
          returned: Math.min(filtered.length, args.limit),
          films: filtered.slice(0, args.limit).map(filmListItem),
        }
        return jsonResult(data)
      }),
  )

  server.registerTool(
    'studio_get_film',
    {
      title: 'Карточка фильма',
      description:
        'Фильм из кинотеки целиком: название, год, тэги, описание, кредиты и ВСЕ кадры — абсолютный путь каждого и промпт-описание сцены (содержание/стиль/колор-грейд/свет/композиция). Первые кадры (previews, по умолчанию 4) также приходят картинками.',
      inputSchema: z.object({
        folder: z.string().min(1).describe('Папка фильма из studio_list_films'),
        previews: z.number().int().min(0).max(MAX_PREVIEW_FRAMES).default(4).describe('Сколько первых кадров приложить картинками'),
      }),
      annotations: READ_ANNOTATIONS,
    },
    async (args) =>
      runTool(async () => {
        const meta = await readFilmMeta(args.folder)
        if (!meta) throw new Error(`Фильм «${args.folder}» не найден в кинотеке — сверьтесь со studio_list_films`)
        const frames = meta.images.map((file) => ({
          file,
          path: filmFramePath(args.folder, file),
          description: meta.frameInfo?.[file] ?? null,
        }))
        const data: Payload = {
          folder: args.folder,
          title: meta.title,
          year: meta.year,
          description: meta.description || '',
          source: meta.source || null,
          tags: meta.tags ?? [],
          added: meta.added || null,
          credits: meta.credits ?? [],
          frame_count: meta.images.length,
          frames,
        }
        const images: ToolImage[] = []
        for (const frame of frames.slice(0, args.previews)) {
          const params = new URLSearchParams({ folder: args.folder, file: frame.file })
          const img = await fetchStudioBinary(`/api/films/image?${params.toString()}`)
          if (img) images.push({ data: Buffer.from(img.bytes).toString('base64'), mimeType: img.type })
        }
        return jsonResult(data, images)
      }),
  )

  server.registerTool(
    'studio_get_learn',
    {
      title: 'Обучение — обзор',
      description:
        'Что есть во вкладке «Обучение»: разделы «Быстрый старт» (вкладки, первый ролик, улучшения, FAQ, горячие клавиши, термины), «Основы» (шаги), «Рецепты» и «Промпты» — заголовки и количество. Тела записей — studio_read_learn.',
      inputSchema: z.object({}),
      annotations: READ_ANNOTATIONS,
    },
    async () => runTool(async () => jsonResult(learnOverview())),
  )

  server.registerTool(
    'studio_read_learn',
    {
      title: 'Обучение — прочитать',
      description:
        'Полный текст раздела обучения. section: quickstart (block: tabs/first_video/improve/faq/hotkeys/terms; без block — всё), basics (step: id или номер шага от 0; без step — указатель шагов), recipes (recipe: номер от 0; без него — все), prompts (гайд по промптам + «чего не делать»).',
      inputSchema: z.object({
        section: z.enum(['quickstart', 'basics', 'recipes', 'prompts']).describe('Раздел обучения'),
        block: z.enum(QUICKSTART_BLOCKS).optional().describe('Быстрый старт: какая группа записей'),
        step: z.union([z.string().min(1), z.number().int().min(0)]).optional().describe('Основы: id или номер шага от 0'),
        recipe: z.number().int().min(0).optional().describe('Рецепты: номер от 0'),
      }),
      annotations: READ_ANNOTATIONS,
    },
    async (args) =>
      runTool(async () => {
        if (args.section === 'quickstart') {
          const q = LEARN_CONTENT.quickstart
          const blocks = args.block ? [args.block] : QUICKSTART_BLOCKS
          const data: Payload = { section: 'quickstart' }
          for (const block of blocks) {
            switch (block) {
              case 'tabs': data.tabs = q.tabs; break
              case 'first_video': data.first_video = q.first_video; break
              case 'improve': data.improve = q.improve; break
              case 'faq': data.faq = q.faq; break
              case 'hotkeys': data.hotkeys = q.hotkeys; break
              case 'terms': data.terms = q.terms; break
            }
          }
          return jsonResult(data)
        }
        if (args.section === 'basics') {
          const steps = LEARN_CONTENT.basics
          if (args.step === undefined) {
            return jsonResult({
              section: 'basics',
              count: steps.length,
              hint: 'Полный шаг — studio_read_learn(section="basics", step=<id или номер от 0>)',
              steps: steps.map((s) => ({ id: s.id, title: s.title, short: s.short })),
            })
          }
          const step =
            typeof args.step === 'number'
              ? steps[args.step]
              : steps.find((s) => s.id === args.step)
          if (!step) throw new Error(`Шаг «${args.step}» не найден — сверьтесь со studio_get_learn`)
          return jsonResult({ section: 'basics', step })
        }
        if (args.section === 'recipes') {
          const recipes = LEARN_CONTENT.recipes
          if (args.recipe === undefined) {
            return jsonResult({ section: 'recipes', count: recipes.length, recipes })
          }
          const recipe = recipes[args.recipe]
          if (!recipe) throw new Error(`Рецепт №${args.recipe} не найден — всего ${recipes.length}`)
          return jsonResult({ section: 'recipes', recipe })
        }
        return jsonResult({ section: 'prompts', guide_md: LEARN_CONTENT.prompts.guide_md, dont: LEARN_CONTENT.prompts.dont })
      }),
  )
}