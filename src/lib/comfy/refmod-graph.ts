/**
 * (правка 1175) Графы RefMod («Ассеты»): создание ассета из картинок/видео и
 * вставка готовых ассетов в conditioning обычной генерации и Refine.
 *
 * Работаем поверх вендорного пака `custom nodes/ComfyUI-MiniMaxH3Mod`
 * (пин 54f93eb). Проверенные контракты нод (схема читалась из самого пака на
 * ядре 0.44, не по README):
 *
 *   MiniMaxH3RefModExtract  — v3-нода (io.ComfyNode), is_output_node:
 *     name, mode ('Compressed Reference' | 'Full Reference'), concept_type,
 *     description, save, subfolder, ref_resolution, pool_h, pool_w,
 *     latent_frames, identity (шаги уточнения), multiplier, max_tokens,
 *     image_refs, vae; авторыстолы приходят ключами
 *     `refs_image.ref_image_<i>` / `refs_video.ref_video_<i>` — тот же
 *     формат autogrow, что студия уже пишет для
 *     `ref_images.ref_image_<i>` у MiniMaxH3ReferenceToVideo (счёт с 0).
 *     При save=true пишет `<models/refmods>/<name>.safetensors` и метаданные
 *     кладёт прямо в заголовок safetensors (ключ `refmod_meta`).
 *   MiniMaxH3RefModsLoader  — классическая нода: mod_1..8 (имена из
 *     models/refmods, без расширения), strength_i, copies_i, show_info.
 *     Выходы: mods (H3_REF_MODS), prompt_hint (STRING).
 *   MiniMaxH3RefModApply    — v3-нода: conditioning (MINIMAX_H3_COND либо
 *     CONDITIONING) + mods + retention/curve_*; возвращает тот же тип, что
 *     получила, поэтому вставка не меняет остальной граф.
 *
 * Вставка делаема ТОЛЬКО когда ноды пака реально есть в /object_info — на
 * откатном ядре 0.33 пак может не импортироваться, и тогда граф обязан
 * остаться ровно прежним (урок правок 866/901: unknown node type = HTTP 400).
 */
import type { AssetKind } from '../refmod-config'

/** VAE, которым студия кодирует всё остальное — им же кодируем и RefMod. */
export const REFMOD_VAE_NAME = 'minimax_h3_video_vae_int8_convrot.safetensors'

/** Имена нод вставки (уникальны в рамках одного графа: RefMod в графе один). */
export const REFMOD_LOADER_NODE_ID = 'rm_load'
export const REFMOD_APPLY_NODE_ID = 'rm_apply'

/** Сколько ассетов можно подмешать в один прогон (у ноды-загрузчика 8 слотов). */
export const REFMOD_MAX_PER_RUN = 8

export interface RefModSelection {
  /** id ассета = относительный путь в models/refmods без расширения. */
  id: string
  /** 0..1 — насколько держать референс (1 = как родной референс). */
  strength: number
  /**
   * 1..10 — сколько копий токенов референса впихнуть. (правка 1176) Клиент этого
   * поля не присылает: повтор хранится внутри ассета (наш индекс) и подставляется
   * на сервере в resolveRefMods. Опционально — чтобы граф можно было собирать и
   * вручную.
   */
  copies?: number
}

export interface RefModCreateParams {
  /** Имя файла/ассета (уже санитизированное на роуте, без '/'). */
  name: string
  /**
   * (правка 1371) Папка внутри models/refmods ('' = корень). Нода извлечения
   * сама режет '/' в имени в '_' (nodes.py `_sanitize_name`), поэтому папка
   * обязана приезжать отдельным виджетом `subfolder`, а не склеенной в `name` —
   * иначе ассет из папки «545» ложится в корень как «545_имя» и карточка в
   * папке не догоняет файл.
   */
  subfolder?: string
  description: string
  conceptType: string
  /** 'compressed' → 'Compressed Reference' (сетка + уточнение), 'full' → 'encode'. */
  mode: 'compressed' | 'full'
  images: string[]
  videos: string[]
  /** Короткая сторона в пикселях, которую оставляет VAE-энкод. */
  refResolution: number
  /** Сетка сжатия (только для compressed): сторона клетки латента. */
  pool: number
  /** Шаг уточнения сетки (0 = только average pooling). */
  refineSteps: number
  /** Потолок латент-кадров для видео-референсов. */
  latentFrames: number
  /** Сколько раз повторить референс по времени (усиление коротких клипов). */
  multiplier: number
  /** Жёсткий потолок токенов, которые будет стоить ассет. */
  maxTokens: number
  /** stack = все референсы один видеоблок; separate = каждый своим референсом. */
  imageRefs: 'stack' | 'separate'
  /**
   * Только «Сжатый» режим: вместо стека каждого референса одна общая сетка,
   * уточняемая сразу по всем энкодам, — ассет берёт то, что ОБЩЕЕ у всех
   * ракурсов. Дешевле по токенам (один референс вместо N), но конкретный кадр
   * теряется. Выключено = stack (как в паке по умолчанию).
   */
  merge?: boolean
}

/** Тип ассета → concept_type пака (в файле живёт именно он). */
export function conceptTypeForKind(kind: AssetKind): string {
  if (kind === 'person') return 'identity'
  if (kind === 'location') return 'background'
  return 'generic'
}

/**
 * Граф создания RefMod. Сэмплеров и DiT в нём нет вовсе: работает только
 * VAE, поэтому создание дешёвое и не требует VRAM-плана.
 */
export function buildRefModCreateWorkflow(p: RefModCreateParams): Record<string, unknown> {
  const nodes: Record<string, unknown> = {
    rm_vae: {
      inputs: { vae_name: REFMOD_VAE_NAME },
      class_type: 'VAELoader',
      _meta: { title: 'VAE (видео, RefMod)' },
    },
  }

  const imageLinks: Record<string, unknown> = {}
  p.images.slice(0, 16).forEach((img, i) => {
    const id = `rm_img_${i}`
    nodes[id] = {
      inputs: { image: img },
      class_type: 'LoadImage',
      _meta: { title: `Референс ${i + 1}` },
    }
    imageLinks[`refs_image.ref_image_${i}`] = [id, 0]
  })

  const videoLinks: Record<string, unknown> = {}
  p.videos.slice(0, 8).forEach((vid, i) => {
    const id = `rm_vid_${i}`
    nodes[id] = {
      // force_rate 24 — та же нормализация, что у видео-референсов генерации:
      // иначе клип 25/30 fps приедет в латент другими длительностями.
      inputs: {
        video: vid, force_rate: 24, custom_width: 0, custom_height: 0,
        frame_load_cap: 0, skip_first_frames: 0, select_every_nth: 1,
      },
      class_type: 'VHS_LoadVideo',
      _meta: { title: `Видео-референс ${i + 1}` },
    }
    videoLinks[`refs_video.ref_video_${i}`] = [id, 0]
  })

  const pool = Math.max(2, Math.min(64, Math.round(p.pool / 2) * 2))
  nodes.rm_extract = {
    inputs: {
      name: p.name,
      // Пак принимает и человекочитаемые значения режима; берём его канву.
      mode: p.mode === 'full' ? 'Full Reference' : 'Compressed Reference',
      concept_type: p.conceptType,
      description: p.description,
      // (правка 1371) папка — отдельным виджетом: имя нодa всё равно режет '/' в '_'
      subfolder: p.subfolder ?? '',
      save: true,
      image_refs: p.imageRefs,
      ref_resolution: Math.max(256, Math.min(2048, Math.round(p.refResolution / 64) * 64)),
      pool_h: pool,
      pool_w: pool,
      latent_frames: Math.max(1, Math.round(p.latentFrames)),
      identity: Math.max(0, Math.round(p.refineSteps)),
      multiplier: Math.max(1, Math.min(10, Math.round(p.multiplier))),
      max_tokens: Math.max(0, Math.round(p.maxTokens)),
      extraction_preset: 'manual',
      budget_policy: 'truncate',
      // (правка 1175) эти три виджета у ноды НЕ optional — ComfyUI 0.44
      // отвергает промпт с «required input is missing», если их не прислать.
      // Значения — заводские из схемы ноды: без маски, stack вместо merge,
      // обычный full вместо motion_only.
      background_retention: 0.0,
      merge: p.merge === true,
      motion_only: false,
      vae: ['rm_vae', 0],
      ...imageLinks,
      ...videoLinks,
    },
    class_type: 'MiniMaxH3RefModExtract',
    _meta: { title: `Создание ассета: ${p.name}` },
  }

  return nodes
}

/**
 * Вставка выбранных ассетов в conditioning. Возвращает новые узлы и ссылку на
 * conditioning, которую должны брать все последующие потребители (гайды,
 * guider'ы pass 1 и pass 2). Если ассетов нет — nodes пустые, ссылка та же.
 */
export function insertRefMods(
  mods: RefModSelection[] | undefined,
  condSrc: [string, number],
): { nodes: Record<string, unknown>; condSrc: [string, number] } {
  const list = (mods ?? []).filter((m) => m && m.id && (m.strength ?? 1) > 0).slice(0, REFMOD_MAX_PER_RUN)
  if (list.length === 0) return { nodes: {}, condSrc }

  const inputs: Record<string, unknown> = {
    show_info: false,
    // Нода-загрузчик считает слоты с 1; пустые слоты обязаны быть "(none)".
    max_total_tokens: 0,
  }
  for (let i = 0; i < REFMOD_MAX_PER_RUN; i++) {
    const slot = i + 1
    const m = list[i]
    inputs[`mod_${slot}`] = m ? m.id : '(none)'
    inputs[`strength_${slot}`] = m ? Math.max(0, Math.min(1, m.strength ?? 1)) : 1.0
    inputs[`copies_${slot}`] = m ? Math.max(1, Math.min(10, m.copies ?? 1)) : 1
  }

  const nodes: Record<string, unknown> = {
    [REFMOD_LOADER_NODE_ID]: {
      inputs,
      class_type: 'MiniMaxH3RefModsLoader',
      _meta: { title: `Ассеты: ${list.map((m) => m.id.split('/').pop()).join(', ')}` },
    },
    [REFMOD_APPLY_NODE_ID]: {
      inputs: {
        conditioning: condSrc,
        mods: [REFMOD_LOADER_NODE_ID, 0],
        override: false,
        // retention = master-сила по всем ассетам; пер-ассетную силу уже внёс
        // загрузчик, поэтому здесь держим 1.0.
        retention: 1.0,
        curve_direction: 'constant',
        curve_shape: 'linear',
        curve_value: 1.0,
        scramble_seed: -1,
      },
      class_type: 'MiniMaxH3RefModApply',
      _meta: { title: 'Применение ассетов (RefMod)' },
    },
  }

  return { nodes, condSrc: [REFMOD_APPLY_NODE_ID, 0] }
}

/** Оценка «сколько токенов стоит прогнать» по ассетам (для VRAM-плана и UI). */
export function estimateRefModTokens(
  mods: Array<{ tokens: number; strength?: number; copies?: number }>,
): number {
  return mods.reduce((sum, m) => sum + Math.round((m.tokens || 0) * Math.max(1, m.copies ?? 1)), 0)
}

/**
 * (правка 1176) Подсказка для текстового канала.
 *
 * Тегов у RefMod нет — в README пака прямо написано «RefMod currently has no
 * <Name> trigger parser»: ассет приходит в DiT латентом (minimax_refs), а не
 * словом в промпте. Но сам загрузчик умеет собирать из описаний ассетов строку
 * `concept_type: описание; …` (его выход prompt_hint) и рекомендует доклеить её
 * к позитивному промпту. Формат повторяем один в один, включая то, что ассет
 * без описания в подсказку не попадает: голый concept_type модели не о чём.
 */
export function refModPromptHint(
  mods: Array<{ conceptType?: string; description?: string }>,
): string {
  const parts: string[] = []
  for (const m of mods) {
    const d = (m.description || '').trim()
    if (!d) continue
    const t = (m.conceptType || 'generic').trim()
    parts.push(`${t}: ${d}`)
  }
  return parts.join('; ')
}

/** То, что реально уходит в промпт: подсказка отдельной строкой, чтобы её
 *  можно было опознать глазами и не склеить со словом промпта. */
export function appendRefModHint(prompt: string, hint: string): string {
  const h = hint.trim()
  if (!h) return prompt
  const p = (prompt || '').trimEnd()
  return p ? `${p}\n\n${h}` : h
}
