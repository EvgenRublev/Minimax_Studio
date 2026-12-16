'use client'

/**
 * VideoLightbox — modern cinematic video player modal.
 * Used by gallery-tab and video-gallery-grid for fullscreen preview.
 */

import { useState, useEffect, useCallback, useRef } from 'react'
import { createPortal } from 'react-dom'
import { motion, AnimatePresence } from 'framer-motion'
import { pushPrefs } from '@/lib/prefs-sync' // (правка 804)
// (правка 1178) «Сохранить стоп-кадр»: кадр из <video> → JPEG наружу, через
// нативный диалог выбора места (Electron) или File System Access (браузер).
import { saveVideoFrame } from '@/lib/save-video-frame'
// (правка 1265) там же «копия в буфер обмена» (Ctrl+C): общий для обоих
// просмотрщиков хендлер, замок и тосты; предикаты клавиш — отдельным
// импорт-фри модулем, их проверяет офлайн-гейт.
import { isCopyHotkey, isTextEntryTarget } from '@/lib/copy-frame-keys'
import { useCopyFrame } from './use-copy-frame'
import { toast } from '@/lib/toast' // (правка 1178) отклик о сохранении/отмене
// (правка 869) «Просмотр на весь экран (F)» — тот же механизм, что в «Монтаже»
// (правка 868): CSS-оверлей + настоящий фулскрин окна (Electron/браузер).
import { useFsFullscreen } from '@/lib/use-fs-fullscreen'
import { pixelFitSize } from '@/lib/pixel-fit' // (правка 1191) общий расчёт с просмотрщиком картинок
import {
  XIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  DownloadIcon,
  CameraIcon,
  Trash2Icon,
  PlayIcon,
  PauseIcon,
  Volume2Icon,
  VolumeXIcon,
  Maximize2Icon,
  Minimize2Icon,
  LayersIcon, // (правка 1239) «На Доску»
} from 'lucide-react'
import { useTranslation } from 'react-i18next' // (правка 955)

interface VideoFile {
  url: string
  filename: string
  subfolder: string
  /** (правка 1258) Картинка или ролик. Галерея теперь показывает и те и другие
   *  в одном списке, поэтому просмотрщик общий: у картинки — <img> без
   *  плеерных контролов, у ролика — обычный плеер. */
  kind?: 'video' | 'image'
}

interface VideoLightboxProps {
  files: VideoFile[]
  initialIndex: number
  onClose: () => void
  onDelete?: (filename: string, subfolder: string) => void | Promise<void>
  /**
   * (правка 1239) «Отправить на Доску» — кнопка в шапке есть только если
   * родитель умеет называть файлы галереи (видеогалереи). Просмотр референсов
   * (ref-preview-thumb) колбэк не передаёт: референс — вход, а не работа.
   */
  onSendToBoard?: (file: VideoFile) => void
}

/** (правка 256) Громкость/мьют лайтбокса — в localStorage: жалоба с YouTube
 *  «каждый раз приходится убавлять заново, не запоминается». */
const VOLUME_KEY = 'minimax.lightbox.volume'

function readStoredVolume(): number {
  if (typeof window === 'undefined') return 0.7
  const raw = window.localStorage.getItem(VOLUME_KEY)
  const n = parseFloat(raw ?? '')
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : 0.7
}

export function VideoLightbox({ files, initialIndex, onClose, onDelete, onSendToBoard }: VideoLightboxProps) {
  const { t } = useTranslation() // (правка 955)

  const [index, setIndex] = useState(initialIndex)
  const [showControls, setShowControls] = useState(true)
  const [isPlaying, setIsPlaying] = useState(false)
  const [isMuted, setIsMuted] = useState(false)
  const [volume, setVolume] = useState(readStoredVolume)
  const [progress, setProgress] = useState(0)
  const [duration, setDuration] = useState(0)
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)
  /** (правка 1060) Открыто ли подтверждение удаления — читается таймером
   *  авто-скрытия контролов (см. handleMouseMove). Ref, а не state: таймер
   *  должен видеть актуальное значение без пересоздания. */
  const confirmOpenRef = useRef(false)
  confirmOpenRef.current = showDeleteConfirm
  /** (правка 1178) Идёт ли сохранение кадра. Ref, а не state: открытое окно
   *  «Сохранить как» блокирует главный поток, и повторный клик/клавиша не
   *  должен открыть второй диалог. Обработчик клавиш тоже читает ref. */
  const frameSavingRef = useRef(false)
  /** (правка 1265) Ctrl+C — копия кадра/картинки в буфер обмена. Замок от
   *  повторного нажатия и тосты живут в общем хуке: они одинаковы у обоих
   *  просмотрщиков. */
  const copyFrame = useCopyFrame()
  /** Bumped by "Повторить" — remounts the <video> with a fresh request. */
  const [retryCount, setRetryCount] = useState(0)
  /** Set when the video element fails to load (broken cache entry etc.). */
  const [loadError, setLoadError] = useState(false)
  const videoRef = useRef<HTMLVideoElement>(null)
  // (правка 1258) кадр для картинок: <video> у них нет, а «пиксел в пиксел» и
  // вписывание в окно считаются по naturalWidth/naturalHeight.
  const imgRef = useRef<HTMLImageElement>(null)
  /**
   * (правка 1265) Ctrl+C — картинка или ТЕКУЩИЙ КАДР ролика в буфер обмена.
   * Разрешение родное, а не размер окна: 1080p-ролик в маленьком окне копируется
   * полным FullHD. Пауза не обязательна — берётся тот кадр, что сейчас показан.
   * Элемент выбираем здесь: у картинки нет `<video>`, кадр берётся из `<img>`.
   */
  const copyCurrentMedia = () => copyFrame(files[index]?.kind === 'image' ? imgRef.current : videoRef.current)
  const controlsTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  // (правка 869) F — полный экран: разворачивает и окно (скрывает таскбар),
  // см. use-fs-fullscreen.
  const { isFs, setIsFs, toggleFs } = useFsFullscreen()

  const goTo = useCallback(
    (i: number) => {
      if (files.length === 0) return
      setIndex(((i % files.length) + files.length) % files.length)
      setShowDeleteConfirm(false)
    },
    [files.length],
  )

  // Keyboard navigation
  useEffect(() => {
    /* (правка 1258) У картинки нет плеера: пробел (пауза), m (звук) и s
       (стоп-кадр) к ней неприменимы — иначе клавиша «s» молча лезла бы в
       отсутствующий <video>. Навигация стрелками и F/Esc работают у обоих. */
    const isImage = files[index]?.kind === 'image'
    const handler = (e: KeyboardEvent) => {
      /* (правка 1265) Ctrl+C (он же ⌘+C) — картинка или текущий кадр в буфер
         обмена. Отдельно ДО switch: проверка «клавиша + модификатор» в самом
         switch путалась бы с одиночными клавишами плеера. В текстовом поле под
         курсором Ctrl+C остаётся обычным копированием текста. */
      if (isCopyHotkey(e)) {
        if (isTextEntryTarget(e.target)) return
        e.preventDefault()
        void copyCurrentMedia()
        return
      }
      switch (e.key) {
        case 'Escape':
          // (правка 869) в полноэкранном режиме Esc сначала выходит из него,
          // и только потом закрывает лайтбокс.
          if (isFs) { setIsFs(false); break }
          onClose(); break
        case 'ArrowLeft': goTo(index - 1); break
        case 'ArrowRight': goTo(index + 1); break
        case ' ':
          if (isImage) break
          e.preventDefault()
          togglePlay()
          break
        case 'm':
        case 'M':
          if (isImage) break
          toggleMute()
          break
        // (правка 1178) S (и «ы» в русской раскладке) — сохранить стоп-кадр.
        case 's':
        case 'S':
        case 'ы':
        case 'Ы':
          if (isImage) break
          void saveFrame()
          break
        // (правка 869) F (и «а» в русской раскладке) — полный экран, как в «Монтаже».
        case 'f':
        case 'F':
        case 'а':
        case 'А':
          toggleFs()
          break
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [index, files, onClose, goTo, isFs, setIsFs, toggleFs, copyCurrentMedia])

  // Apply volume imperatively — covers slider changes and initial mount alike
  useEffect(() => {
    const v = videoRef.current
    if (v) v.volume = Math.min(1, Math.max(0, volume))
  }, [volume, index])

  // (правка 1400) В Electron верхние 32 px окна — drag-зона DesktopTitleBar.
  // Лайтбокс перекрывает её визуально, но зона продолжала перехватывать центр
  // кнопок верхней панели: кликабельным оставался только нижний край. Пока
  // плеер открыт, снимаем drag-зону с шапки окна (правило в globals.css).
  useEffect(() => {
    document.body.classList.add('h3-lightbox-open')
    return () => {
      document.body.classList.remove('h3-lightbox-open')
    }
  }, [])

  // Reset the load error when switching files or retrying
  useEffect(() => {
    setLoadError(false)
  }, [index, retryCount])

  // (правка 352) Таймер авто-скрытия контролов — гасим при unmount,
  // иначе колбэк стрелял по размонтированному компоненту.
  useEffect(() => () => clearTimeout(controlsTimer.current), [])

  // (правка 1060) Подтверждение удаления держит контролы на экране: пока оно
  // открыто, авто-скрытие выключено, а таймер сбрасывается при открытии.
  // Раньше полоса гасла через 3 с после движения мыши, получала
  // pointer-events:none — и клик по «Удалить» не срабатывал.
  useEffect(() => {
    if (!showDeleteConfirm) return
    setShowControls(true)
    clearTimeout(controlsTimer.current)
  }, [showDeleteConfirm])

  /**
   * (правка 1159) Плеер не подчиняется масштабу интерфейса.
   *
   * Жалоба: «1080p в нашем плеере меньше, чем тот же файл в плеере Windows».
   * Причина: масштаб UI (по умолчанию 80%, правка 579) применяется нативным
   * зумом Chromium и делит ВСЁ, включая видео: 1920 CSS px × 0.8 = 1536
   * физических вместо 1920. Поэтому размер кадра считаем от физических
   * пикселей: 1 пиксел ролика = 1 пиксел экрана (как в проводнике/плеере
   * Windows), а в маленьком окне ужимаем по границе. Масштаб UI уже учтён в
   * window.devicePixelRatio (Chromium включает в него зум страницы), т.е.
   *   1 CSS px = devicePixelRatio физических px
   * и «натуральный» CSS-размер ролика = videoWidth / devicePixelRatio.
   */
  const areaRef = useRef<HTMLDivElement>(null)
  const [fit, setFit] = useState<{ w: number; h: number } | null>(null)
  const computeFit = useCallback(() => {
    // (правка 1258) один расчёт для ролика и картинки: берём тот элемент,
    // который сейчас в DOM, и его нативные размеры.
    const v = videoRef.current
    const img = imgRef.current
    const vw = v ? v.videoWidth : img ? img.naturalWidth : 0
    const vh = v ? v.videoHeight : img ? img.naturalHeight : 0
    const area = areaRef.current
    if (!area) return
    if (!vw || !vh) return
    const aw = area.clientWidth
    const ah = area.clientHeight
    if (!aw || !ah) return
    // (правка 1191) расчёт вынесен в pixelFitSize(): 1/dpr — «пиксел в пиксел»
    // с учётом масштаба UI, aw/vw и ah/vh — вписать в окно. Тот же закон теперь
    // и у просмотрщика картинок/референсов (RefViewerDialog).
    const { w, h } = pixelFitSize(vw, vh, aw, ah)
    setFit((prev) => (prev && prev.w === w && prev.h === h ? prev : { w, h }))
  }, [])

  useEffect(() => {
    const area = areaRef.current
    if (!area) return
    computeFit()
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(computeFit) : null
    ro?.observe(area)
    window.addEventListener('resize', computeFit)
    return () => {
      ro?.disconnect()
      window.removeEventListener('resize', computeFit)
    }
  }, [computeFit])

  // Новый файл — старый размер не тащим: пересчитаем по loadedmetadata.
  useEffect(() => {
    setFit(null)
  }, [index, retryCount])

  // Страховка: если текущий файл исчез из списка (удалён извне), закрываем
  // модалку явно — рендер null оставил бы её «зависшей» без возможности Esc.
  const hasFile = index >= 0 && index < files.length
  useEffect(() => {
    if (!hasFile) onClose()
  }, [hasFile, onClose])

  const file = hasFile ? files[index] : null
  if (!file) return null

  const togglePlay = () => {
    const v = videoRef.current
    if (!v) return
    if (v.paused) {
      v.play().catch(() => {})
      setIsPlaying(true)
    } else {
      v.pause()
      setIsPlaying(false)
    }
  }

  const toggleMute = () => {
    const v = videoRef.current
    if (!v) return
    v.muted = !v.muted
    setIsMuted(v.muted)
  }

  const handleVolumeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const vol = parseFloat(e.target.value)
    setVolume(vol)
    try { window.localStorage.setItem(VOLUME_KEY, String(vol)); pushPrefs() /* (правка 804) */ } catch { /* private mode */ }
    const v = videoRef.current
    if (v) {
      v.volume = vol
      if (vol > 0 && v.muted) {
        v.muted = false
        setIsMuted(false)
      }
      if (vol === 0) {
        v.muted = true
        setIsMuted(true)
      }
    }
  }

  const handleSeek = (e: React.MouseEvent<HTMLDivElement>) => {
    const v = videoRef.current
    if (!v || !duration) return
    const rect = e.currentTarget.getBoundingClientRect()
    const pct = (e.clientX - rect.left) / rect.width
    v.currentTime = Math.max(0, Math.min(duration, pct * duration))
  }



  const handleTimeUpdate = () => {
    const v = videoRef.current
    if (!v || !duration) return
    setProgress((v.currentTime / duration) * 100)
  }

  const handleMouseMove = () => {
    setShowControls(true)
    clearTimeout(controlsTimer.current)
    controlsTimer.current = setTimeout(() => {
      // (правка 1060) Пока открыто подтверждение удаления, контролы НЕ прячем:
      // иначе полоса получает pointer-events:none, и кнопка «Удалить» видна,
      // но клик по ней ничего не делает (жалоба: «жму — ничего не происходит»).
      if (isPlaying && !confirmOpenRef.current) setShowControls(false)
    }, 3000)
  }

  /** (правка 1060) Не даём авто-скрытию «убить» подтверждение удаления. */
  const openDeleteConfirm = () => {
    setShowControls(true)
    clearTimeout(controlsTimer.current)
    setShowDeleteConfirm(true)
  }

  const formatTime = (s: number) => {
    const m = Math.floor(s / 60)
    return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`
  }

  const handleDelete = async () => {
    if (!file || !onDelete) return
    await onDelete(file.filename, file.subfolder)
    if (files.length <= 1) onClose()
    else goTo(index < files.length - 1 ? index : index - 1)
  }

  /**
   * (правка 1178) «Сохранить стоп-кадр». Кадр снимается с декодера, а не с
   * экрана: разрешение родное (1080p из маленького окна = полный FullHD jpg).
   * Пауза не обязательна — берётся тот кадр, что сейчас показан.
   */
  const saveFrame = async () => {
    const v = videoRef.current
    if (!v || frameSavingRef.current) return
    frameSavingRef.current = true
    try {
      const r = await saveVideoFrame(v, file.filename)
      if (r.ok) {
        // Путь возвращают Electron и FS Access; браузерный download (без
        // диалога выбора) — пустой, поэтому второй вариант формулировки.
        toast.success(r.path
          ? t('Стоп-кадр сохранён: {{p1}}', { p1: r.path })
          : t('Стоп-кадр сохранён в папку загрузок'))
      } else if (!r.canceled) {
        toast.error(r.error || t('Не удалось сохранить стоп-кадр'))
      }
    } finally {
      frameSavingRef.current = false
    }
  }

  const content = (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className="fixed inset-0 z-[9999] bg-black flex flex-col"
      onMouseMove={handleMouseMove}
      onClick={(e) => { if (e.target === e.currentTarget) onClose() }}
    >
      {/* Video area */}
      <div
        ref={areaRef}
        className="flex-1 relative flex items-center justify-center cursor-none group min-h-0 min-w-0"
        style={{ cursor: showControls ? 'default' : 'none' }}
        onClick={(e) => { if (e.target === e.currentTarget) onClose() }}
      >
        {/* Video — volume is applied imperatively (React types dropped the
            `volume` attribute for <video>, so a prop here is a silent no-op)
            (правка 1258) у картинки — <img>: тот же закон вписывания
            (pixelFitSize), но без автоплея, паузы и звука */}
        {file.kind === 'image' ? (
          <img
            key={`${file.subfolder}/${file.filename}`}
            ref={imgRef}
            src={file.url}
            alt={file.filename}
            draggable={false}
            className="max-w-full max-h-full object-contain"
            style={fit ? { width: `${fit.w}px`, height: `${fit.h}px` } : undefined}
            onLoad={computeFit}
            onError={() => setLoadError(true)}
          />
        ) : (
        <video
          key={`${file.subfolder}/${file.filename}#${retryCount}`}
          ref={videoRef}
          src={file.url}
          autoPlay
          muted={isMuted}
          loop
          playsInline
          preload="metadata"
          className="max-w-full max-h-full object-contain"
          style={fit ? { width: `${fit.w}px`, height: `${fit.h}px` } : undefined}
          onLoadedMetadata={computeFit}
          onClick={togglePlay}
          onPlay={() => setIsPlaying(true)}
          onPause={() => setIsPlaying(false)}
          onDurationChange={(e) => {
            const d = e.currentTarget.duration
            setDuration(Number.isFinite(d) ? d : 0)
          }}
          onTimeUpdate={handleTimeUpdate}
          onError={() => setLoadError(true)}
        />
        )}

        {/* Load error overlay with retry */}
        {loadError && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/60 pointer-events-auto">
            <p className="text-sm text-white/80">
              {file.kind === 'image' ? t("Не удалось загрузить картинку") : t("Не удалось загрузить видео")}
            </p>
            <button
              onClick={() => setRetryCount((n) => n + 1)}
              className="px-4 py-1.5 rounded-lg bg-white/15 hover:bg-white/25 text-white text-xs font-medium transition-colors"
            >
              {t("Повторить")}
            </button>
          </div>
        )}

        {/* Play/Pause center indicator (у картинки паузы нет) */}
        <AnimatePresence>
          {!isPlaying && showControls && file.kind !== 'image' && (
            <motion.div
              initial={{ opacity: 0, scale: 0.8 }}
              animate={{ opacity: 0.3, scale: 1 }}
              exit={{ opacity: 0 }}
              className="absolute inset-0 flex items-center justify-center pointer-events-none"
            >
              <PlayIcon className="w-20 h-20 text-white fill-white/50" />
            </motion.div>
          )}
        </AnimatePresence>

        {/* Top bar. (правка 1178) `z-20` + явный `pointer-events-auto`: у полосы
            не было своего слоя, а под ней — <video> на весь вьюпорт и блоки
            фейдов; при части раскладок попадание в центр кнопки уходило в видео
            (оно ставило паузу), а «край» кнопки ещё ловил клик. Теперь слой
            полосы зафиксирован, и клики по её кнопкам никуда не утекают. */}
        <div
          className={`absolute top-0 left-0 right-0 z-20 flex items-center justify-between gap-4 px-4 py-3 transition-opacity duration-300 ${
            showControls ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'
          }`}
          style={{ background: 'linear-gradient(to bottom, rgba(0,0,0,0.7) 0%, transparent 100%)' }}
          // (правка 1178) Пока курсор внутри полосы — авто-скрытие выключено.
          // Гонка, которую это закрывает: полоса ещё ВИДНА (opacitytransition
          // 300 мс), а `pointer-events-none` уже включён — клик проваливается в
          // <video> и ставит/снимает паузу. Со стороны выглядит как «кнопка
          // срабатывает только краем».
          onPointerEnter={() => {
            setShowControls(true)
            clearTimeout(controlsTimer.current)
          }}
        >
          {/* (правка 1178) min-w-0 ОБЯЗАТЕЛЕН у группы заголовка: без него
              длинное имя файла («00043-2356462541_Ветер в соснах.mp4») даёт
              min-content ширину больше контейнера, и правая группа кнопок
              уезжает за правый край — кликабельной остаётся только кромка.
              truncate без min-w-0 не работает вообще. */}
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <h3 className="min-w-0 flex-1 truncate text-sm text-white/90 font-medium">{file.filename}</h3>
            <span className="shrink-0 text-xs text-white/40 font-mono">
              {index + 1}/{files.length}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {/* (правка 1178) Стоп-кадр — рядом со «Скачать»: обе кнопки про
                «забрать кадр/ролик к себе на диск», но стоп-кадр уходит именно
                через диалог выбора места, а не в папку загрузок студии.
                Классы: фиксированный квадрат 32×32 (`h-8 w-8`) вместо `p-2` и
                `shrink-0`. Раньше размер кнопки складывался из padding'а и
                контента, и в flex-строке с длинным именем файла кнопки сжимались
                до размеров иконки — попадать в «центр» было некуда, кликабельной
                оставалась только кромка. */}
            {/* (правка 1258) стоп-кадр картинке не нужен — она и есть кадр */}
            {file.kind !== 'image' && (
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); void saveFrame() }}
              className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-white/10 text-white transition-colors hover:bg-white/20"
              title={t('Сохранить стоп-кадр (S)')}
            >
              {/* pointer-events-none у иконки: сама svg перекрывала центр кнопки
                  (курсор «на кнопке», а клика шло в <svg>) — добавляем явно. */}
              <CameraIcon className="pointer-events-none w-4 h-4" />
            </button>
            )}
            {/* Download */}
            <a
              href={file.url}
              download={file.filename}
              className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-white/10 text-white transition-colors hover:bg-white/20"
              title={t("Скачать")}
            >
              <DownloadIcon className="pointer-events-none w-4 h-4" />
            </a>
            {/* (правка 1239) «На Доску» — есть только в галереях (родитель передал
                колбэк); в просмотре референсов кнопки нет */}
            {onSendToBoard && file && (
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); onSendToBoard(file) }}
                className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-white/10 text-white transition-colors hover:bg-white/20"
                title={t("Отправить на Доску")}
              >
                <LayersIcon className="pointer-events-none w-4 h-4" />
              </button>
            )}
            {/* Delete */}
            {onDelete && (
              showDeleteConfirm ? (
                <div className="flex items-center gap-1 ml-1 pointer-events-auto">
                  <button
                    onClick={() => void handleDelete()}
                    className="px-3 py-1.5 rounded-lg bg-destructive/80 hover:bg-destructive text-white text-xs font-medium transition-colors"
                  >
                    {t("Удалить")}
                  </button>
                  <button
                    onClick={() => setShowDeleteConfirm(false)}
                    className="px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white text-xs transition-colors"
                  >
                    {t("Отмена")}
                  </button>
                </div>
              ) : (
                <button
                  onClick={openDeleteConfirm}
                  className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-white/10 text-white transition-colors hover:bg-destructive/40"
                  title={t("Удалить")}
                >
                  <Trash2Icon className="w-4 h-4" />
                </button>
              )
            )}
            {/* Close */}
            <button
              onClick={onClose}
              className="ml-1 grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-white/10 text-white transition-colors hover:bg-white/20"
              title={t("Закрыть (Esc)")}
            >
              <XIcon className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Bottom controls. (правка 1178) Свой слой + явный pointer-events, как
            у верхней полосы: кнопки плеера не должны ловить клики «в видео». */}
        <div
          className={`absolute bottom-0 left-0 right-0 z-20 transition-opacity duration-300 ${
            showControls ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'
          }`}
          style={{ background: 'linear-gradient(to top, rgba(0,0,0,0.7) 0%, transparent 100%)' }}
          // (правка 1178) Та же страховка, что у верхней полосы: курсор в полосе —
          // авто-скрытие не срабатывает, кнопки не теряют клик на переходе
          // opacity/pointer-events.
          onPointerEnter={() => {
            setShowControls(true)
            clearTimeout(controlsTimer.current)
          }}
        >
          {/* Progress bar (у картинки таймлайна нет — правка 1258) */}
          {file.kind !== 'image' && (
          <div
            className="mx-4 mb-2 h-1 bg-white/20 rounded-full cursor-pointer group/bar hover:h-1.5 transition-all"
            onClick={handleSeek}
          >
            <div
              className="h-full bg-[var(--primary)] rounded-full relative"
              style={{ width: `${progress}%` }}
            >
              <div className="absolute right-0 top-1/2 -translate-y-1/2 w-3 h-3 bg-white rounded-full opacity-0 group-hover/bar:opacity-100 transition-opacity shadow-lg" />
            </div>
          </div>
          )}

          {/* Controls row */}
          <div className="flex items-center justify-between px-4 pb-3">
            <div className="flex items-center gap-2">
              {/* Play/Pause */}
              {file.kind !== 'image' && (<>
              <button onClick={togglePlay} className="p-1.5 text-white/90 hover:text-white transition-colors" title="Play/Pause (Space)">
                {isPlaying ? <PauseIcon className="w-5 h-5 fill-current" /> : <PlayIcon className="w-5 h-5 fill-current" />}
              </button>

              {/* Time */}
              {/* (правка 1400) одна строка и на 1 px меньше */}
              <span className="shrink-0 whitespace-nowrap text-[11px] text-white/60 font-mono ml-1">
                {formatTime((progress / 100) * duration)} / {formatTime(duration)}
              </span>
              </>)}
            </div>

            {/* (правка 1400) громкость снова справа, рядом с навигацией */}
            <div className="flex shrink-0 items-center gap-2">
              {file.kind !== 'image' && (<>
                {/* Mute */}
                <button onClick={toggleMute} className="p-1.5 text-white/70 hover:text-white transition-colors" title="Mute (M)">
                  {isMuted ? <VolumeXIcon className="w-4 h-4" /> : <Volume2Icon className="w-4 h-4" />}
                </button>

                {/* Volume slider */}
                <input
                  type="range"
                  min="0"
                  max="1"
                  step="0.05"
                  value={isMuted ? 0 : volume}
                  onChange={handleVolumeChange}
                  className="w-20 h-1 accent-[var(--primary)] cursor-pointer"
                  title={t("Громкость: {{p1}}%", { p1: Math.round((isMuted ? 0 : volume) * 100) })}
                />
              </>)}

              {/* Nav + fullscreen */}
              <div className="flex items-center gap-1.5">
              {files.length > 1 && (
                <>
                  <button onClick={() => goTo(index - 1)} className="p-1.5 text-white/70 hover:text-white transition-colors" title={t("Предыдущее")}>
                    <ChevronLeftIcon className="w-4 h-4" />
                  </button>
                  <button onClick={() => goTo(index + 1)} className="p-1.5 text-white/70 hover:text-white transition-colors" title={t("Следующее")}>
                    <ChevronRightIcon className="w-4 h-4" />
                  </button>
                </>
              )}
              {/* (правка 869) Просмотр на весь экран (F) — как в «Монтаже». */}
              <button
                onClick={toggleFs}
                className="p-1.5 text-white/70 hover:text-white transition-colors"
                title={isFs ? t("выйти из полноэкранного режима (F)") : t("просмотр на весь экран (F)")}
                >
                  {isFs ? <Minimize2Icon className="w-4 h-4" /> : <Maximize2Icon className="w-4 h-4" />}
                </button>
              </div>
            </div>
          </div>
        </div>

        {/* Side nav arrows */}
        {files.length > 1 && showControls && (
          <>
            <motion.button
              initial={{ opacity: 0, x: -20 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -20 }}
              onClick={() => goTo(index - 1)}
              className="absolute left-4 top-1/2 -translate-y-1/2 p-3 rounded-xl bg-black/40 hover:bg-black/60 text-white/80 backdrop-blur-sm transition-colors"
            >
              <ChevronLeftIcon className="w-5 h-5" />
            </motion.button>
            <motion.button
              initial={{ opacity: 0, x: 20 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: 20 }}
              onClick={() => goTo(index + 1)}
              className="absolute right-4 top-1/2 -translate-y-1/2 p-3 rounded-xl bg-black/40 hover:bg-black/60 text-white/80 backdrop-blur-sm transition-colors"
            >
              <ChevronRightIcon className="w-5 h-5" />
            </motion.button>
          </>
        )}
      </div>

      {/* Keyboard hints */}
      {showControls && (
        <div className="absolute bottom-[80px] left-1/2 -translate-x-1/2 flex items-center gap-4 text-[10px] text-white/30 pointer-events-none">
          {/* (правка 1258) подсказки про плеер показываем только роликам */}
          {file.kind !== 'image' && (<>
          <span>Space — Play/Pause</span>
          <span>M — Mute</span>
          {/* (правка 1178) S — сохранить текущий кадр как JPEG (диалог выбора места). */}
          <span>{t('S — Стоп-кадр')}</span>
          </>)}
          {/* (правка 1265) Ctrl+C — копия в буфер обмена: у ролика это текущий
              кадр, у картинки — она сама. Работает у обоих типов. */}
          <span>{t('Ctrl+C — копия в буфер')}</span>
          <span>{t("F — Полный экран")}</span>
          <span>{t("←→ — Навигация")}</span>
          <span>{t("Esc — Закрыть")}</span>
        </div>
      )}
    </motion.div>
  )

  return createPortal(content, document.body)
}
