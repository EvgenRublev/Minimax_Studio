'use client'

/**
 * Splash — экран-заставка на время загрузки ComfyUI.
 *
 * (правка 522) Старый дизайн был «видео-стена» из 8 плиток 9:16, скроллящихся
 * вниз. (правка 1173) Заменин на **последовательный показ работ**: три ролика
 * 16:9 (public/splash-videos/show_01..03.mp4) идут во весь экран окна друг за
 * другом, по кругу, без звука. Так мы показываем реальные работы, сделанные в
 * этой программе, а не абстрактную стену кадров.
 *
 * Что важного в показе:
 *  - очередь крутится бесконечно: после третьего клика снова первый;
 *  - переходы клипа на клип считаются по `ended` (с страховкой по `timeupdate`),
 *    а не по жёсткому таймеру — длительности у роликов разные;
 *  - элемент <video> один на все клипы, src меняется на живом: у нового
 *    элемента до подгрузки байтов экран чёрный, и на склейке был провал ~1.4 с;
 *  - src императивный, НЕ из состояния: иначе перерисовка пишет тот же src
 *    второй раз, Chromium обрывает загрузку («AbortError: The play() request
 *    was interrupted by a new load request»), `playing` не приходит, и
 *    страховка начинает гонять очередь каждые 4 с вместо длин роликов;
 *  - если метаданные видео не отдались (`duration` = Infinity/0 — локальный
 *    сервер отдал обрезанный ответ или кодек не раскрылся), включается
 *    страховочный таймер, иначе заставка зависла бы на чёрном кадре;
 *  - следующий клип готовим заранее (скрытый <video> + `load()`), чтобы
 *    склейка не была чёрной.
 *
 * Сохранена вся прежняя логика:
 *  - опрос готовности ComfyUI через /api/comfy/health каждые 2 с;
 *  - таймер загрузки (m:ss) + шиммер-полоска;
 *  - после ~5 мин — честное предупреждение, что ComfyUI стартует дольше;
 *  - при готовности — «Готово — открываем студию…» и router.replace('/').
 *
 * (правка 748) Первый запуск без зависимостей: параллельно опрашивается
 * /api/setup-status (пишет install.ps1 через Electron). Пока установка идёт —
 * вместо шиммера показывается «Установка компонентов: [N/9] …» с честным
 * прогресс-баром; при ошибке — текст ошибки. Кнопка «закрыть» — в правом
 * верхнем углу, только в десктоп-режиме (preload-мост h3desktop), с явным
 * `-webkit-app-region: no-drag`, иначе её верхняя половина попадала в
 * drag-полосу шапки окна и клик срабатывал через раз.
 *
 * Оформление строится на CSS-переменных темы (--surface-*, --foreground,
 * --splash-*) и следует светлой/тёмной теме приложения.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslation } from 'react-i18next' // (правка 955)

const POLL_MS = 2000
/** Пауза на «Готово» перед переходом, мс. */
const EXIT_DELAY_MS = 700
/** (правка 1173) Страховка: клип так и пошёл — через столько мс крутим очередь. */
const CLIP_START_GRACE_MS = 4000
/** (правка 1173) Буфер встал: прежде чем уходить на следующий клип, даём время докачать. */
const CLIP_STALL_MS = 10_000
/** (правка 1173) Страховочная длительность клипа, если метаданные нечитаемы, мс. */
const CLIP_FALLBACK_MS = 15_000

/** (правка 748) Статус установки зависимостей из .install-cache\setup_status.json. */
interface SetupStatus {
  state: 'running' | 'done' | 'error'
  step?: number
  total?: number
  title?: string
  /* (правка 941) hint — что делать пользователю, log — путь к install.log;
     detail — пояснение шага («загружено X из Y»). */
  hint?: string
  log?: string
  detail?: string
  /* (правка 942) минуты с начала установки — пишет heartbeat числом, а не текстом */
  elapsed_min?: number
}

/**
 * (правка 1173) Работы пользователей, 16:9, немые, идут по очереди.
 * Длительность не прописываем — берём из метаданных видео, чтобы ролики
 * можно было менять, не трогая код.
 *
 * author/url — подпись в углу экрана: ИМЯ автора (крупно) и под ним явная
 * кликабельная ссылка на его страницу. url — полноценный адрес, а не ник:
 * тогда подписи авторов не зависят от соцсети (Telegram, YouTube, Civitai…).
 * Что именно показывать второй строкой, выводит labelOf() из адреса.
 * (правка 1177) Порядок здесь — справочный (нумерация работ в подписи); на
 * экране каждый запуск программы они идут в случайном порядке — shuffledOrder().
 */
interface SplashWork {
  src: string
  author: string
  url: string
}

const SPLASH_WORKS: SplashWork[] = [
  { src: '/splash-videos/show_01.mp4', author: 'Alex Artalize', url: 'https://t.me/artalize' },
  // (правка 1294) show_02 — работа Denis Glukhikh (mufflerCGI); заменила ролик
  // «prototype 3» (был Pavel Gnilomedov / Rotten_Honey). show_01 — новый ролик
  // Alex Artalize (заменил старый «шрек»), подпись и ссылка того же автора.
  { src: '/splash-videos/show_02.mp4', author: 'Denis Glukhikh', url: 'https://t.me/mufflerCGI' },
  { src: '/splash-videos/show_03.mp4', author: 'Anton Anikin', url: 'https://t.me/proffsystem' },
]

const SPLASH_CLIPS = SPLASH_WORKS.map((w) => w.src)

/**
 * (правка 1177) Случайный порядок показа на каждый запуск программы.
 *
 * Работы в SPLASH_WORKS выстроены авторами (это их справочный порядок и нумерация
 * в подписи), но на экране они идут в перестановке: при каждом новом запуске
 * первой выпадает другая работа, иначе заставка за месяц приедается до одной и
 * той же первой картинки.
 *
 * Перестановка снимается ОДИН раз на монтировании страницы — не на каждый переход
 * между клипами, иначе одна и та же работа могла бы выпасть дважды подряд, а
 * очередь «по кругу» перестала бы быть круговой. Делается это на клиенте:
 * серверная разметка /splash статическая, и случайный порядок в первом рендере
 * разошёлся бы с hydration.
 */
function shuffledOrder(n: number): number[] {
  const order = Array.from({ length: n }, (_, i) => i)
  // Fisher-Yates, идёт с конца — равномерная перестановка без смещения.
  for (let i = order.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1))
    const t = order[i]
    order[i] = order[j]
    order[j] = t
  }
  return order
}

/** Человекочитаемая подпись ссылки: t.me/artalize → @artalize,
 *  example.com/user → example.com/user. Пустая строка — ссылки нет. */
function labelOf(url: string): string {
  if (!/^https?:\/\//i.test(url)) return ''
  try {
    const u = new URL(url)
    const seg = u.pathname.split('/').filter(Boolean)
    const tme = /^t\.me$/i.test(u.hostname)
    if (tme && seg[0]) {
      const h = (seg[0] === 's' && seg[1] ? seg[1] : seg[0]).replace(/^@+/, '')
      return '@' + h
    }
    return (u.hostname.replace(/^www\./i, '') + (seg[0] ? '/' + seg.join('/') : '')).slice(0, 34)
  } catch {
    return url.replace(/^https?:\/\//i, '').slice(0, 34)
  }
}

export default function SplashPage() {
  const { t } = useTranslation() // (правка 955)

  const router = useRouter()
  const [ready, setReady] = useState(false)
  const [failed, setFailed] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const startedAt = useRef(Date.now())
  // (правка 748) Статус установки зависимостей (первый запуск) и сам
  // десктоп-мост: кнопка «закрыть» нужна только в Electron-окне.
  const [setup, setSetup] = useState<SetupStatus | null>(null)
  const [desktop, setDesktop] = useState(false)
  /* (правка 1376) Объяснение долгого ожидания: видеодрайвер (CUDA 13
   * требует ≥ 580). Заполняется один раз, когда `failed` (минуты ожидания). */
  const [driverWarn, setDriverWarn] = useState<string | null>(null)
  const driverProbed = useRef(false)

  /* (правка 1173) Очередь клипов. Состояния для src нет специально: src у <video> —
   * императивный, его ведёт только этот эффект. Если бы src шёл из пропсов
   * (state), перерисовка писала бы тот же src второй раз, Chromium прерывал бы
   * загрузку («AbortError: The play() request was interrupted by a new load
   * request»), `playing` не выстреливал бы, и срабатывала бы страховка — ролик
   * менялся каждые 4 с вместо своей длительности. `active` — только для подписи
   * автора: у <video> src в пропсах неизменный (первый клип), поэтому
   * перерисовка его не трогает. (правки 1177, 1203) Порядок показа на этот
   * запуск держит локальная переменная эффекта `order`: индекс в очереди
   * (indexRef) смотрит в неё, а уже она — в массив клипов. Прежний `orderRef`
   * нужен был только счётчику «01 / 03» вверху, а его убрали. SSR-значения
   * канонические, перестановка проставляется на монтировании. */
  const [active, setActive] = useState(0)
  /* Позиция в очереди показа (не номер работы!) — см. order внутри эффекта. */
  const indexRef = useRef(0)
  const clipRef = useRef<HTMLVideoElement | null>(null)
  /* Ролик, который качаем впрок: свой элемент, чтобы не трогать показываемый. */
  const preloadRef = useRef<HTMLVideoElement | null>(null)
  /* Страховки живут в ref, чтобы их мог снять обработчик ended, висящий на
   * элементе (в замыкании эффекта он был бы недоступен). */
  const guardTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  /* Был ли хоть один сыгранный кадр — нужно для страховки на `stalled`. */
  const everPlayed = useRef(false)
  /* Когда был последний переход на другой клип — для дебаунса страховок. */
  const lastSwapMs = useRef(0)
  const clearGuard = useCallback(() => {
    if (guardTimer.current) {
      clearTimeout(guardTimer.current)
      guardTimer.current = undefined
    }
  }, [])

  /* (правка 1173) Смена клипа. ЭЛЕМЕНТ <video> НЕ пересоздаём: у нового элемента
   * до подгрузки байтов экран чёрный, и на склейке получался провал ~1.4 с.
   * Меняем src на живом элементе — пока следующий ролик подгружается, на экране
   * остаётся последний кадр предыдущего, что выглядит как обычная склейка. */
  useEffect(() => {
    const node = clipRef.current
    if (!node) return
    // Фиксация типа: el заведомо не null во всех вложенных обработчиках
    // (иначе TS не сужает ref через early return внутри функции-стрелки).
    const el: HTMLVideoElement = node

    /* (правка 1177) Жребий порядка — ровно один раз на запуск. Первый клип уже
     * стоит в серверной разметке, поэтому если выпал другой — ставим его src и
     * load() до запуска воспроизведения: иначе первая показанная работа не
     * совпала бы с подписью автора в углу. */
    const order = shuffledOrder(SPLASH_CLIPS.length)
    indexRef.current = 0
    const first = order[0]
    setActive(first)
    if (first !== 0) {
      el.src = SPLASH_CLIPS[first]
      el.load()
    }

    const startWatch = () => {
      // Клип так и не пошёл (битый файл, заблокированный автоплей, вставший
      // буфер) — не держим пользователя на одном кадре, крутим очередь.
      clearGuard()
      guardTimer.current = setTimeout(advance, CLIP_START_GRACE_MS)
    }
    const startBlindTimer = () => {
      // Длительность нечитаемая (0/Infinity) — очередь идём по страховочной
      // длительности, иначе она встанет навсегда.
      clearGuard()
      guardTimer.current = setTimeout(advance, CLIP_FALLBACK_MS)
    }
    function advance() {
      // Короткий дебаунс: `timeupdate`-страховка и `ended` могут прийти друг за
      // другом на одном и том же клипе — без этого очередь перескакивала бы ролик.
      const now = Date.now()
      if (now - lastSwapMs.current < 500) return
      lastSwapMs.current = now
      clearGuard()
      const pos = (indexRef.current + 1) % order.length
      indexRef.current = pos
      // (правка 1177) next — номер работы, pos — позиция в очереди этого запуска.
      const next = order[pos]
      setActive(next)
      // 1) src, 2) load(), и только потом play(): наоборот делать нельзя —
      // play() до завершения load() даёт AbortError и тихую остановку очереди.
      el.src = SPLASH_CLIPS[next]
      // перезапуск фейда входа: сброс через none + принудительный reflow
      el.style.animation = 'none'
      void el.offsetWidth
      el.style.animation = ''
      el.load()
      startWatch()
      const pre = preloadRef.current
      if (pre) {
        pre.src = SPLASH_CLIPS[order[(pos + 1) % order.length]]
        pre.load()
      }
    }
    /* play() с гарантией: если запрос отбили (обрыв загрузки, гонка событий),
     * повторяем как только данных хватит на кадр. */
    const tryPlay = () => {
      const p = el.play()
      if (p && typeof p.catch === 'function') {
        p.catch(() => {
          /* автоплей могут блокировать, а сам запрос мог быть прерван load():
             страховочный таймер и canplay ниже всё равно продолжат очередь */
        })
      }
    }

    /* Страховка, если `ended` не выстрелит (обрезанный файл, хром-баг с
     * end-событием): подошли к концу — уходим сами. */
    const onTimeUpdate = () => {
      const d = Number.isFinite(el.duration) ? el.duration : 0
      if (d && el.duration - el.currentTime < 0.35) advance()
    }
    const onEnded = () => advance()
    const onCanPlay = () => {
      if (el.paused) tryPlay()
    }
    const onPlaying = () => {
      clearGuard()
      everPlayed.current = true
      if (!Number.isFinite(el.duration) || !el.duration) startBlindTimer()
    }
    const onError = () => startBlindTimer()
    /* Буфер встал (тяжёлый кадр, рваная отдача локального сервера): не уходим
     * на другой клип — картинка уже была, и провал в пару секунд выглядит как
     * обычная пауза. Страховка нужна только когда кадр мог не появиться вообще:
     * пока ни одного `playing` не было, grace-таймер из startWatch() продолжает
     * считать, а здесь мы его лишь продлеваем на больший срок. */
    const onStalled = () => {
      if (everPlayed.current) return
      clearGuard()
      guardTimer.current = setTimeout(advance, CLIP_STALL_MS)
    }

    el.addEventListener('ended', onEnded)
    el.addEventListener('playing', onPlaying)
    el.addEventListener('error', onError)
    el.addEventListener('canplay', onCanPlay)
    el.addEventListener('timeupdate', onTimeUpdate)
    el.addEventListener('stalled', onStalled)

    // Первый клип уже стоит в разметке: играем и ставим страховку.
    startWatch()
    tryPlay()
    const pre = preloadRef.current
    if (pre) {
      // (правка 1177) впрок качаем второго по ОЧЕРЕДИ этого запуска.
      pre.src = SPLASH_CLIPS[order[1 % order.length]]
      pre.load()
    }

    return () => {
      el.removeEventListener('ended', onEnded)
      el.removeEventListener('playing', onPlaying)
      el.removeEventListener('error', onError)
      el.removeEventListener('canplay', onCanPlay)
      el.removeEventListener('timeupdate', onTimeUpdate)
      el.removeEventListener('stalled', onStalled)
      clearGuard()
    }
  }, [clearGuard])

  /* Опрос готовности ComfyUI. Ссылка на контроллер — чтобы таймеры не
   * стреляли после размонтирования при переходе в приложение. */
  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout>
    // (правка 587) Таймер перехода в приложение тоже трекаем: без этого
    // уход со сплэша в окно 700 мс «Готово» оставлял висящий setTimeout,
    // который после размонтирования насильно возвращал приложение на '/'.
    let exitTimer: ReturnType<typeof setTimeout> | undefined

    const tick = async () => {
      try {
        const r = await fetch('/api/comfy/health', { signal: AbortSignal.timeout(8000) })
        if (!cancelled && r.ok) {
          const d = await r.json().catch(() => ({}))
          if (d.ok !== false) {
            setReady(true)
            exitTimer = setTimeout(() => router.replace('/'), EXIT_DELAY_MS)
            return
          }
        }
      } catch {
        /* ComfyUI ещё грузится (или веб-сервер сам ещё стартует) — ждём */
      }
      if (!cancelled) timer = setTimeout(tick, POLL_MS)
    }
    void tick()
    return () => {
      cancelled = true
      clearTimeout(timer)
      if (exitTimer) clearTimeout(exitTimer)
    }
  }, [router])

  /* (правка 748) Опрос статуса установки зависимостей. Пока state=running —
   * ComfyUI заведомо не поднялся (Electron поднимет его после установки),
   * поэтому показываем честные шаги «[N/9]» вместо шиммера. done → null:
   * дальше обычная «загрузка ComfyUI». */
  useEffect(() => {
    let cancelled = false
    const poll = async () => {
      try {
        const r = await fetch('/api/setup-status', { signal: AbortSignal.timeout(5000) })
        if (r.ok) {
          const d = await r.json().catch(() => ({}))
          const st = (d as { status?: SetupStatus | null }).status ?? null
          if (!cancelled) setSetup(st && st.state !== 'done' ? st : null)
        }
      } catch {
        /* веб-сервер только стартует или статус-файла нет — как обычно */
      }
    }
    void poll()
    const id = setInterval(poll, POLL_MS)
    return () => {
      cancelled = true
      clearInterval(id)
    }
  }, [])

  /* (правка 748) Десктоп-режим? (preload-мост h3desktop есть только в Electron) */
  useEffect(() => {
    setDesktop(Boolean((window as unknown as { h3desktop?: unknown }).h3desktop))
  }, [])

  /* Счётчик секунд загрузки — чтобы было видно, что всё живо. */
  useEffect(() => {
    if (ready) return
    const id = setInterval(() => setElapsed(Math.floor((Date.now() - startedAt.current) / 1000)), 1000)
    return () => clearInterval(id)
  }, [ready])

  /* ComfyUI не поднялся за ~5 минут — честно сообщаем, но продолжаем ждать. */
  useEffect(() => {
    if (elapsed > 300 && !failed) setFailed(true)
  }, [elapsed, failed])

  /* (правка 1376) Долгое ожидание чаще всего = старый видеодрайвер: torch
   * (CUDA 13) на нём не стартует, и заставка висела на «Идёт загрузка
   * ComfyUI…» без объяснения. Один опрос драйвера — и цифры юзеру. */
  useEffect(() => {
    if (!failed || driverProbed.current) return
    driverProbed.current = true
    let cancelled = false
    void (async () => {
      try {
        const r = await fetch('/api/comfy/gpu-driver', { signal: AbortSignal.timeout(8000) })
        if (!r.ok || cancelled) return
        const d = (await r.json().catch(() => null)) as {
          present?: boolean
          driver?: string | null
          stale?: boolean
        } | null
        if (!d || cancelled) return
        if (!d.present) {
          setDriverWarn(t("Видеокарта NVIDIA не найдена — ComfyUI рассчитан на CUDA (карты NVIDIA)"))
        } else if (d.stale) {
          setDriverWarn(
            t("Видеодрайвер {{p1}} слишком старый: ComfyUI работает на CUDA 13 — нужен драйвер 580 или новее. Обновите драйвер NVIDIA.", {
              p1: d.driver ?? '?',
            }),
          )
        }
      } catch {
        /* Драйвера нет или опрос не удался — статусная строка остаётся как есть. */
      }
    })()
    return () => {
      cancelled = true
    }
  }, [failed, t])

  return (
    /* (правка 1173) Заставка по-прежнему занимает всё окно (immersive), но
       объявляет себя зоной no-drag: в Electron сверху живёт системная шапка
       (DesktopTitleBar, 36 px) с `-webkit-app-region: drag`, и её полоса
       «съедала» клики по верхней части собственной кнопки «закрыть» — она
       срабатывала через раз. no-drag на весь оверлей вычитает его из
       перетаскиваемой зоны, и кнопка получает клики всегда. */
    <div
      className="fixed inset-0 flex flex-col overflow-hidden bg-black"
      style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
    >
      {/* ── Работы: один клип 16:9 во весь экран, по очереди и по кругу ── */}
      <div className="absolute inset-0 bg-[var(--surface-1)]">
        {/* Элемент один на все клипы: src меняется на живом — последний кадр
            предыдущей работы остаётся видимым, пока подгружается следующая.
            src здесь — только значение первого клипа на первую отрисовку:
            дальше им владеет эффект, перерисовок с новым src нет. */}
        <video
          ref={clipRef}
          className="splash-clip"
          src={SPLASH_CLIPS[0]}
          muted
          playsInline
          preload="auto"
        />
        {/* Качаем следующий ролик впрок (сам не показывается). */}
        <video ref={preloadRef} className="hidden" muted playsInline preload="auto" aria-hidden="true" />
      </div>

      {/* Затемнение сверху и снизу: бренд, подпись работы и статус читаются на
          любом кадре. Сверху — выше и плотнее: подпись теперь по центру, а кадр
          в верхней части часто светлый (небо). */}
      <div
        className="pointer-events-none absolute inset-x-0 top-0 z-[5] h-36"
        style={{ background: 'linear-gradient(to bottom, rgba(0,0,0,.62), transparent)' }}
      />
      <div
        className="pointer-events-none absolute inset-x-0 bottom-0 z-[5] h-32"
        style={{ background: 'linear-gradient(to top, rgba(0,0,0,.65), transparent)' }}
      />

      {/* ── Верхняя панель: слева бренд, справа подписи окна ──
          (правка 1173) Подпись работы уехала в отдельный центрированный блок:
          в левом углу и так бренд, а с тремя строками подписи угол превращался
          в кашу. Центр сверху читается как «сейчас в эфире» и не спорит с
          логотипом. */}
      <div className="pointer-events-none absolute inset-x-0 top-0 z-10 flex items-start justify-between px-8 py-5">
        <div className="flex items-center gap-3">
          <div
            className="flex h-9 w-9 items-center justify-center rounded-lg text-sm font-bold text-white"
            style={{ background: 'linear-gradient(135deg, var(--splash-a), var(--splash-b))', boxShadow: '0 0 20px -6px var(--splash-glow)' }}
          >
            H3
          </div>
          <div>
            <div className="text-[15px] font-semibold leading-tight text-white drop-shadow-[0_1px_3px_rgba(0,0,0,.8)]">
              MiniMax H3 Studio
            </div>
            <div className="text-[11px] uppercase tracking-wider text-white/60 drop-shadow-[0_1px_3px_rgba(0,0,0,.8)]">
              AI Video Generation
            </div>
          </div>
        </div>
      </div>

      {/* (правка 1203) Подпись автора — В ВЕРХНЕМ ЦЕНТРЕ, на месте убранного
          счётчика очереди («01 / 03 · работа в программе»): ИМЯ крупной строкой,
          под ним ссылка заметной «пилюлей» (полупрозрачный фон + рамка), поэтому
          она сразу читается как кнопка, а не как подпись кадра. Имя центрировано
          над пилюлей (`items-center`). Блок стоит отдельно от бренда слева и от
          подписей окна справа; `left-1/2 -translate-x-1/2` — фиксированный центр,
          длина текста не гуляет по горизонтали. Сменяется вместе с клипом, поэтому
          у inner-блока свой `key`. `z-20` и `pointer-events-auto` на ссылке
          обязательны: весь оверлей заставки объявлен no-drag (правка 1173), иначе
          клик по пилюле попадал бы в полосу перетаскивания Electron. */}
      <div className="pointer-events-none absolute left-1/2 top-[18px] z-20 -translate-x-1/2">
        {(() => {
          const w = SPLASH_WORKS[active]
          const href = /^https?:\/\//i.test(w.url) ? w.url : undefined
          const label = labelOf(w.url)
          // Для Telegram прямо пишем сервис: «Telegram: @ник» однозначно
          // объясняет, куда ведёт ссылка.
          const isTg = /^https?:\/\/t\.me\//i.test(w.url)
          const linkText = label ? (isTg ? t("Telegram") + ': ' + label : label) : t("ссылка не указана")
          return (
            <div key={`author-${active}`} className="splash-credit flex flex-col items-center">
              <div className="text-[15px] font-semibold leading-[1.15] text-white [text-shadow:0_1px_2px_rgba(0,0,0,.9),0_0_12px_rgba(0,0,0,.55)]">
                {w.author}
              </div>
              <a
                href={href}
                target="_blank"
                rel="noreferrer"
                onClick={(e) => {
                  // Если ссылки ещё нет — никуда не ведём: переход по пустому
                  // href в Electron перезагрузил бы заставку.
                  if (!href) e.preventDefault()
                }}
                title={href ? t("Открыть страницу автора в браузере") : t("Ссылка автора ещё не добавлена")}
                aria-label={`${t("Работа автора")}: ${w.author} — ${linkText}`}
                className="splash-credit-link pointer-events-auto mt-1.5 inline-flex cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full border border-white/15 bg-black/35 px-2.5 py-[5px] text-[12px] font-medium leading-none text-[#9ad4f7] no-underline backdrop-blur-sm transition-colors duration-200 hover:border-[#8ecff5]/45 hover:bg-black/55 hover:text-[#c6e8ff]"
              >
                <svg className="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <path d="M21.9 4.3 18.6 19.6c-.25 1.1-.9 1.37-1.83.85l-5.05-3.72-2.43 2.34c-.27.27-.5.5-1.01.5l.36-5.13 9.33-8.44c.4-.36-.09-.56-.63-.2L6.33 13.66 1.35 12.1c-1.08-.34-1.1-1.07.23-1.59l19.05-7.33c.9-.33 1.68.2 1.27 1.42z" />
                </svg>
                <span>{linkText}</span>
                <svg className="h-3 w-3 shrink-0 opacity-70" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M7 17 17 7" />
                  <path d="M8 7h9v9" />
                </svg>
              </a>
            </div>
          )
        })()}
      </div>
      {/* Правый край бренд-панели: кто сделал программу и кнопка закрытия.
          Кнопка крупнее прежней (28×28, глиф ✕ вместо текста), помечена
          `no-drag`: без этого её верхняя половина лежала в drag-полосе шапки
          Electron и клик «залипал» через раз. */}
      <div className="pointer-events-none absolute right-8 top-5 z-10 flex items-center gap-3 text-xs text-white/60">
        <span>by Evgen Rublev</span>
        <span className="opacity-50">·</span>
        <span className="font-medium text-white/80">Comfy UI</span>
        {desktop && (
          <button
            type="button"
            onClick={() =>
              (window as unknown as { h3desktop?: { close: () => void } }).h3desktop?.close()
            }
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
            className="pointer-events-auto ml-1 flex h-7 w-7 items-center justify-center rounded-md border border-white/10 bg-black/25 text-white/55 backdrop-blur-sm transition-colors hover:bg-red-500/80 hover:text-white"
            title={t("Закрыть программу")}
            aria-label={t("Закрыть программу")}
          >
            <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        )}
      </div>

      {/* ── Статус загрузки (как в прежнем splash) ──
          `pointer-events-none`: полоса занимает всю ширину внизу и раньше
          перехватывала клики по ссылке автора (правка 1173). */}
      <div className="pointer-events-none relative z-10 mt-auto flex flex-col items-center gap-3 px-8 pb-3 pt-2">
        {ready ? (
          <div className="flex items-center gap-2 text-emerald-300 drop-shadow-[0_1px_3px_rgba(0,0,0,.9)]">
            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M20 6 9 17l-5-5" />
            </svg>
            <span className="text-sm font-medium">{t("Готово — открываем студию…")}</span>
          </div>
        ) : setup?.state === 'error' ? (
          /* (правка 748) Установка упала — честно говорим и не ждём вечно. */
          <div className="flex flex-col items-center gap-1.5">
            <p className="max-w-2xl text-center text-sm font-medium text-red-300 drop-shadow-[0_1px_3px_rgba(0,0,0,.9)]">
              {setup.title || 'Установка завершилась с ошибкой'}
            </p>
            {/* (правка 941) причину не обрезаем: install.ps1 пишет hint целиком,
                а сообщение про битый архив содержит длинный путь. */}
            <p className="max-w-2xl text-center text-xs text-white/70">
              {setup.hint || 'Подробности — в файле install.log в папке программы.'}
              {' '}{t("Можно закрыть программу и запустить снова — установка продолжится с того места, где оборвалась.")}
            </p>
            {setup.log && (
              <p className="max-w-2xl break-all text-center text-[10px] text-white/40">
                {setup.log}
              </p>
            )}
          </div>
        ) : setup?.state === 'running' ? (
          /* (правка 748) Установка зависимостей идёт — детерминированный
             прогресс по шагам install.ps1 (N/9), а не бесконечный шиммер. */
          <>
            <div className="h-1 w-64 overflow-hidden rounded-full bg-white/15 relative">
              <div
                className="absolute inset-y-0 left-0 rounded-full transition-[width] duration-700"
                style={{
                  width: `${Math.min(100, Math.round(((setup.step ?? 0) / Math.max(1, setup.total ?? 9)) * 100))}%`,
                  background: 'linear-gradient(90deg, var(--splash-a), var(--splash-b))',
                }}
              />
            </div>
            <p className="flex items-center gap-2 text-xs tabular-nums text-white/70">
              <span
                className="inline-block h-1.5 w-1.5 rounded-full animate-[splash-pulse_1.5s_ease-in-out_infinite]"
                style={{ background: 'var(--splash-a)' }}
              />
              {' '}{t("Установка компонентов: [")}{setup.step ?? 0}/{setup.total ?? 9}] {setup.title || '…'}
              <span className="opacity-50">·</span>
              {/* (правка 942) время берём из установщика (elapsed_min от heartbeat):
                  собственный таймер заставки сбрасывается при каждом её монтировании,
                  а «сколько идёт установка» должен показывать настоящий счётчик. */}
              <span className="font-semibold text-white">
                {Math.max(setup.elapsed_min ?? 0, Math.floor(elapsed / 60))} {' '}{t("мин")}
              </span>
            </p>
            {/* (правка 941) что происходит на шаге и сколько он уже идёт —
                окно установки можно свернуть, а заставка объясняет сама. */}
            {(setup.hint || setup.detail) && (
              <p className="max-w-2xl text-center text-[11px] text-white/55">
                {setup.detail && <span>{setup.detail} · </span>}
                {t(setup.hint ?? '')}
              </p>
            )}
          </>
        ) : (
          <>
            {/* Бегущая полоска-шиммер */}
            <div className="h-1 w-64 overflow-hidden rounded-full bg-white/15 relative">
              <div
                className="absolute inset-y-0 w-1/3 rounded-full animate-[splash-slide_1.6s_ease-in-out_infinite]"
                style={{ background: 'linear-gradient(90deg, transparent, var(--splash-a), transparent)' }}
              />
            </div>
            <p className="flex items-center gap-2 text-xs tabular-nums text-white/70">
              <span
                className="inline-block h-1.5 w-1.5 rounded-full animate-[splash-pulse_1.5s_ease-in-out_infinite]"
                style={{ background: 'var(--splash-a)' }}
              />
              {failed
                ? t("ComfyUI стартует дольше обычного — детали в окне консоли…")
                : t("Идёт загрузка ComfyUI…")}
              <span className="opacity-50">·</span>
              <span className="font-semibold text-white">
                {Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, '0')}
              </span>
            </p>
            {/* (правка 1376) Причина долгого ожидания — версия видеодрайвера
                (CUDA 13 требует ≥ 580). Числами, а не «подождите ещё». */}
            {failed && driverWarn && (
              <p className="max-w-2xl text-center text-xs text-amber-300 drop-shadow-[0_1px_3px_rgba(0,0,0,.9)]">
                {driverWarn}
              </p>
            )}
          </>
        )}
      </div>

      {/* Ключевые кадры анимаций (локально, не плодим классы в globals.css). */}
      <style>{`
        .splash-clip {
          position: absolute;
          inset: 0;
          width: 100%;
          height: 100%;
          /* 16:9 во весь экран; если окно другой пропорции — кроим край,
             без чёрных полос и без искажения кадра. */
          object-fit: cover;
          display: block;
          background: #000;
          animation: splash-fade .45s ease-out both;
        }

        @keyframes splash-fade {
          0% { opacity: 0; }
          100% { opacity: 1; }
        }
        /* Счётчик работ и подпись автора появляются чуть позже кадра: сначала
           глаз цепляет картинку, потом читается имя. Перемонтируем их по key
           на каждом клипе, поэтому анимация проигрывается заново. */
        .splash-credit {
          animation: splash-credit-in .7s .35s cubic-bezier(.2,.7,.3,1) both;
        }
        @keyframes splash-credit-in {
          0% { opacity: 0; transform: translateY(6px); }
          100% { opacity: 1; transform: translateY(0); }
        }
        /* Ссылка автора — «пилюля» с фоном и рамкой; на hover они плотнее.
           Подчёркивания нет: кнопка и так читается как кнопка. */
        .splash-credit-link {
          -webkit-app-region: no-drag;
        }
        @keyframes splash-slide {
          0% { left: -35%; }
          100% { left: 100%; }
        }
        @keyframes splash-pulse {
          0%, 100% { opacity: 0.4; transform: scale(1); }
          50% { opacity: 1; transform: scale(1.3); }
        }
      `}</style>
    </div>
  )
}
