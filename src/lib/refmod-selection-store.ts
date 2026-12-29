/**
 * (правка 1175) Выбранные ассеты (RefMod) по режимам.
 *
 * Отдельный стор — а не поле внутри gen-store/refine-store — по двум причинам:
 *  1) список библиотеки приходит с сервера, а выбор живёт между вкладками
 *     (вкладки размонтируются: `page.tsx` ключует содержимое по `activeTab`);
 *  2) один и тот же ассет может быть включён в «Генерации» и выключен в
 *     «Refine» — сила настраивается на каждый режим отдельно.
 *
 * (правка 1176) Здесь только `id` + сила. Число повторов (copies) убрано из
 * списка референсов: это свойство самого ассета, оно живёт в его индексе и
 * правится внутри ассета (создание/правка), а не в панели прогона. Всё
 * остальное (имя, тип, превью, токены, повтор) берётся из `/api/refmods`.
 * Сервер сверяет id с диском (`resolveRefMods`) и молча снимает ассеты, если
 * нод пака нет в текущем ядре.
 *
 * (правка 1178) Наследие ассетов из метаданных. Рефайн обязан держать ту же
 * внешность, что и генерация, поэтому ассеты, реально подмешанные при
 * генерации (их пишет сайдкар `applied_refmods`), подставляются в Refine
 * сами — ровно как картинки-референсы из меты. Но в отличие от рефов они
 * попадают в обычный выбор: строки с ползунком силы, их можно убрать или
 * крутить. Чтобы «убранное пользователем» не воскресало при следующем
 * выборе источника, помеченные наследием id хранятся отдельно (`inherited`)
 * и при смене источника снимаются только они.
 */
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { REFMOD_MAX_PER_RUN, type RefModSelection } from './comfy/refmod-graph'
// (правка 1178) Нужен, чтобы не отправлять на сервер ассеты, которых больше
// нет в библиотеке (полоса обещает «будут пропущены», а сервер отвечает 400).
import { useRefModLibrary } from './refmods-store'

export type RefModMode = 'generate' | 'refine' | 'photo'

// (правка 1181) 'photo' — вкладка «Изображения»: те же ассеты, но выбор
// живёт отдельно (картинка может держать одну внешность, видео — другую).
const EMPTY: Record<RefModMode, RefModSelection[]> = { generate: [], refine: [], photo: [] }
const EMPTY_INH: Record<RefModMode, string[]> = { generate: [], refine: [], photo: [] }

interface RefModSelectionState {
  byMode: Record<RefModMode, RefModSelection[]>
  /**
   * (правка 1178) Ассеты, добавленные НЕ пользователем, а из метаданных
   * исходника. Нужны, чтобы при смене источника снять ровно их, а не всё
   * подряд.
   */
  inherited: Record<RefModMode, string[]>
  /**
   * (правка 1176) Дописывать ли в промпт подсказку из описаний ассетов
   * (формат пакового prompt_hint: «identity: …; background: …»). По умолчанию
   * включено: у RefMod нет тегов, и это единственный текстовый канал, который
   * объясняет модели, что именно принёс ассет.
   */
  hint: boolean
  /** Добавить ассет (или обновить силу, если он уже выбран). */
  add: (mode: RefModMode, id: string, strength?: number) => void
  remove: (mode: RefModMode, id: string) => void
  setStrength: (mode: RefModMode, id: string, strength: number) => void
  /**
   * (правка 1178) Подставить ассеты из метаданных исходника (рефайн берёт их
   * с оригинала, как промпт и референсы). Замена, а не дополнение: строки,
   * добавленные пользователем вручную, остаются, а ранее подставленные снимаются,
   * если в новом источнике их нет.
   */
  applyInherited: (mode: RefModMode, mods: Array<{ id: string; strength?: number }>) => void
  setHint: (on: boolean) => void
  clear: (mode: RefModMode) => void
  /**
   * (правка 1309) Переезд ассета в другую папку меняет его id (= путь).
   * Выбор вкладок хранит id, поэтому переименование папки или drag&drop
   * обязан переписать id везде, иначе выбранный ассет тихо выпадет из
   * генерации при следующей чистке неизвестных id. Значение '' — ассет
   * удалён (папка ушла с содержимым): строка снимается с выбора.
   */
  renameIds: (map: Record<string, string | { to: string; kind: 'file' | 'folder' }>) => void
    /** Сброс выбора — только для тестов. */
  reset: () => void
}

const clamp01 = (v: number) => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 1)

export const useRefModSelection = create<RefModSelectionState>()(
  persist(
    (set) => ({
      byMode: { ...EMPTY },
      inherited: { ...EMPTY_INH },
      hint: true,
      add: (mode, id, strength) => set((s) => {
        const list = s.byMode[mode] ?? []
        if (list.some((m) => m.id === id)) return s
        return { byMode: { ...s.byMode, [mode]: [...list, { id, strength: clamp01(strength ?? 1) }] } }
      }),
      remove: (mode, id) => set((s) => ({
        byMode: { ...s.byMode, [mode]: (s.byMode[mode] ?? []).filter((m) => m.id !== id) },
        // (правка 1178) раз пользователь сам убрал строку — она больше не
        // «наша наследная», и при следующем подставлении её не должны трогать
        inherited: { ...s.inherited, [mode]: (s.inherited[mode] ?? []).filter((x) => x !== id) },
      })),
      setStrength: (mode, id, strength) => set((s) => ({
        byMode: {
          ...s.byMode,
          [mode]: (s.byMode[mode] ?? []).map((m) => (m.id === id ? { ...m, strength: clamp01(strength) } : m)),
        },
      })),
      setHint: (on) => set({ hint: !!on }),
      /**
       * (правка 1178) Подстановка ассетов из метаданных исходника. Меняем
       * только то, что подставили сами (`inherited`) — строки, добавленные
       * вручную, не трогаем. Смена источника: прежние наследные строки,
       * которых нет в новом сайдкаре, снимаются.
       */
      applyInherited: (mode, mods) => set((s) => {
        const want = mods
          .filter((m) => !!m && typeof m.id === 'string' && m.id.trim().length > 0)
          .slice(0, REFMOD_MAX_PER_RUN)
        const wantIds = new Set(want.map((m) => m.id))
        const mine = new Set(s.inherited[mode] ?? [])
        const kept = (s.byMode[mode] ?? []).filter((m) => !mine.has(m.id) || wantIds.has(m.id))
        const taken = new Set(kept.map((m) => m.id))
        const next = [...kept]
        for (const m of want) {
          if (taken.has(m.id)) continue
          next.push({ id: m.id, strength: clamp01(m.strength ?? 1) })
          taken.add(m.id)
        }
        return {
          byMode: { ...s.byMode, [mode]: next.slice(0, REFMOD_MAX_PER_RUN) },
          inherited: { ...s.inherited, [mode]: want.map((m) => m.id) },
        }
      }),
      clear: (mode) => set((s) => ({
        byMode: { ...s.byMode, [mode]: [] },
        inherited: { ...s.inherited, [mode]: [] },
      })),
      renameIds: (map) => set((s) => {
        const entries = Object.entries(map || {}).filter(([from, to]) => !!from && from !== to)
        if (!entries.length) return s
        const swap = (id: string): string | null => {
          for (const [from, target] of entries) {
            // (правка 1452) Рядом могут лежать Портрет.safetensors и папка Портрет/.
            const kind = typeof target === 'string' ? undefined : target.kind
            const to = typeof target === 'string' ? target : target.to
            if (kind !== 'folder' && id === from) return to || null
            if (kind !== 'file' && id.startsWith(`${from}/`)) return to ? to + id.slice(from.length) : null
          }
          return id
        }
        const modes = Object.keys(s.byMode) as RefModMode[]
        const byMode = { ...s.byMode }
        const inherited = { ...s.inherited }
        for (const m of modes) {
          byMode[m] = (s.byMode[m] ?? [])
            .map((x) => {
              const nid = swap(x.id)
              return nid === null ? null : { ...x, id: nid }
            })
            .filter((x): x is RefModSelection => !!x)
          inherited[m] = (s.inherited[m] ?? []).map(swap).filter((x): x is string => !!x)
        }
        return { byMode, inherited }
      }),
      reset: () => set({ byMode: { ...EMPTY }, inherited: { ...EMPTY_INH }, hint: true }),
    }),
    {
      name: 'h3-refmod-selection',
      // v2 — поле hint; v3 (правка 1176) — copies убраны из выбора;
      // v4 (правка 1178) — inherited: какие id подставлены из меты исходника;
      // v5 (правка 1181) — режим 'photo' (вкладка «Изображения»).
      version: 5,
      // Превью, токены и повторы в локальное хранилище не пишем — они приходят
      // с сервера вместе со списком ассетов.
      partialize: (state) => ({
        hint: state.hint,
        inherited: state.inherited,
        byMode: Object.fromEntries(
          (Object.keys(state.byMode) as RefModMode[]).map((mode) => [
            mode,
            (state.byMode[mode] ?? []).map((m) => ({ id: m.id, strength: clamp01(m.strength) })),
          ]),
        ),
      }),
      migrate: (persisted) => {
        const raw = (persisted ?? {}) as {
          byMode?: Partial<Record<RefModMode, unknown>>
          inherited?: Partial<Record<RefModMode, unknown>>
          hint?: unknown
        }
        const norm = (list: unknown): RefModSelection[] =>
          Array.isArray(list)
            ? list
                .filter((m): m is { id: string; strength?: number } => !!m && typeof (m as { id?: unknown }).id === 'string')
                .map((m) => ({ id: m.id, strength: clamp01(Number(m.strength ?? 1)) }))
            : []
        const normIds = (list: unknown): string[] =>
          Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string' && !!x) : []
        return {
          // Подсказка по умолчанию включена: без неё у ассетов нет ни тега, ни
          // текстового описания, и модель видит только латентные референсы.
          hint: raw.hint !== false,
          byMode: {
            generate: norm(raw.byMode?.generate),
            refine: norm(raw.byMode?.refine),
            // (правка 1181) выбора «Изображений» в старых версиях не было
            photo: norm(raw.byMode?.photo),
          },
          // Строки из старой версии выбора наследными не считаем: их никогда
          // не подставляли автоматически.
          inherited: {
            generate: normIds(raw.inherited?.generate),
            refine: normIds(raw.inherited?.refine),
            photo: normIds(raw.inherited?.photo),
          },
        }
      },
    },
  ),
)

/** Выбор режима для отправки на сервер (пустой список → undefined, чтобы в
 *  граф не попадал ни один узел RefMod).
 *
 * (правка 1178) Строки, которых нет в библиотеке, на сервер не уходят: полоса
 * честно пишет «они будут пропущены», а сервер за неизвестное имя отвечает
 * 400 на весь прогон. Для ручного выбора это редкость (ассет удалили после
 * выбора), для наследного из метаданных — обычное дело: ролику месяц, ассет
 * давно удалён. Фильтруем только когда библиотека реально загружена: до
 * загрузки список пуст, и молча отдать «ничего» было бы неверно. */
export function refModsForSubmit(mode: RefModMode): RefModSelection[] | undefined {
  const list = useRefModSelection.getState().byMode[mode] ?? []
  const lib = useRefModLibrary.getState()
  const known = lib.loaded ? new Set(lib.assets.map((a) => a.id)) : null
  const usable = list.filter((m) => m.strength > 0 && (!known || known.has(m.id)))
  return usable.length > 0 ? usable : undefined
}

/** Ссылка на компонент, которому нужно перерисоваться при изменении выбора. */
export function useRefModSelectionFor(mode: RefModMode): RefModSelection[] {
  return useRefModSelection((s) => s.byMode[mode] ?? EMPTY[mode])
}

/**
 * (правка 1178) `applied_refmods` из .meta.json → выбор для стора. Поле пишет
 * сервер (и генерация, и рефайн — иначе повторный рефайн не узнал бы, чем
 * держали внешность): у RefMod нет тегов, так что других следов ассета в
 * ролике нет вовсе.
 *
 * Ничего не фильтруем по библиотеке: снятый позже ассет обязан показаться
 * честной строкой «ассет пропал из библиотеки», а не исчезнуть молча, —
 * сервер (`resolveRefMods`) сам уберёт его из графа, если файла нет на диске.
 */
export function normalizeMetaMods(raw: unknown): Array<{ id: string; strength: number }> {
  if (!Array.isArray(raw)) return []
  const out: Array<{ id: string; strength: number }> = []
  for (const item of raw) {
    const id = (item as { id?: unknown } | null)?.id
    if (typeof id !== 'string' || !id.trim()) continue
    if (out.some((m) => m.id === id)) continue
    const s = Number((item as { strength?: unknown } | null)?.strength)
    out.push({ id: id.trim(), strength: Number.isFinite(s) ? Math.max(0, Math.min(1, s)) : 1 })
  }
  return out
}
