'use client'

import { useEffect, useState } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { cn } from '@/lib/utils'
import { StudioSidebar, type TabType, type VideoSubType, type PhotoSubType } from '@/components/h3/sidebar'
import { AppTopBar, AppBottomBar } from '@/components/h3/app-top-bar' // (правка 987) (правка 1242: низ — прогресс)
import { GenerateView } from '@/components/h3/generate-view'
import { PhotoView } from '@/components/h3/photo-view' // (правка 1181)
import { ExtendView } from '@/components/h3/extend-view'
import { RefineView } from '@/components/h3/refine-view'
// (правка 1278) Refine картинки — отдельная вкладка раздела «Изображения»
import { PhotoRefineView } from '@/components/h3/photo-refine-view'
// (правка 1335) «Изображения → Редактор» — мини-фотошоп из демо-проекта
import { PhotoEditorView } from '@/components/h3/photo-editor'
import { UpscaleView } from '@/components/h3/upscale-view'
import { TileUpscaleView } from '@/components/h3/tile-upscale-view'
import { ControlNetView } from '@/components/h3/controlnet-view' // (правка 497)
import { FpsView } from '@/components/h3/fps-view'
import { FaceRefineView } from '@/components/h3/face-refine-view'
// (правка 1175) Вкладка «Ассеты»: библиотека RefMod (свои карточки, свои роуты,
// к видео-галерее отношения не имеет).
import { AssetsView } from '@/components/h3/assets-view'
// (правка 1352) Вкладка «Кинотека»: локальный справочник кадров фильмов
import { LibraryView } from '@/components/h3/library-view'
import { GalleryView } from '@/components/h3/gallery-view'
import { MontageView } from '@/components/h3/montage-view' // (правка 720)
// (правка 1221) Вкладка «Доска»: рабочее пространство готовых работ
import { BoardView } from '@/components/h3/board-view'
// (правка 1236) Мост «Перегенерации» с Доски: живёт вне вкладок, чтобы прогон,
// запущенный с карточки, не осиротел при переключении вкладки (см. компонент)
import { BoardRegenBridge } from '@/components/h3/board/board-regen-bridge'
import { VramWarning } from '@/components/h3/vram-warning'
import { LearnView } from '@/components/h3/learn/learn-view'
import { SettingsDialog } from '@/components/h3/settings-dialog'
import { PrefsSync } from '@/components/h3/prefs-sync' // (правка 804)
import { pushPrefs } from '@/lib/prefs-sync' // (правка 804)
// (правка 112) Всплывающее окно с краткой инструкцией при первом запуске
import { WelcomeDialog } from '@/components/h3/welcome-dialog'
import { ModelsWarningBanner } from '@/components/h3/models-warning-banner'
// (правка 911) Ядро ComfyUI не обновляется вместе со студией — предупреждаем,
// если оно старее нужного (иначе пользователь узнаёт об этом только из консоли).
import { CoreWarningBanner } from '@/components/h3/core-warning-banner'
import { initAssistantChatsSync } from '@/lib/assistant-chats-sync'
import { initBoardSync } from '@/lib/board-sync' // (правка 1430) доска ↔ сервер (MCP)
// (правка 718) Сверка «идёт ли генерация» с живым ComfyUI при старте:
// персистентный стор восстанавливает фазу «running» из localStorage, и без
// сверки карточка «Генерация идёт» висела бы после каждого запуска.
import {
  reconcileGenerationOnStartup,
  cleanupLostPendingQueueItems,
  cancelReconcile,
} from '@/lib/gen-startup-reconcile'
import { initComfyTurn } from '@/lib/comfy-turn'
import { sweepOrphanRefineItems } from '@/lib/refine-queue'
// (правка 442) Ассистент — не вкладка, а правая панель на «Генерации» и
// «Продлении»; событие «открыть ассистента» разворачивает панель через стор.
import { useAssistantPanel } from '@/lib/assistant-panel-store'
import { toast } from '@/lib/toast' // (правка 790) тосты проверки обновлений
import { useTranslation } from 'react-i18next' // (правка 955) // (правка 891)

/* (правка 1242) Верхние разделы сайдбара. Восемь видеоредакторов больше НЕ
   соседствуют в сайдбаре — они собраны в раздел «Видео» и открываются
   подвкладками сверху (VIDEO_SUB_CONTENT + VideoSubTabs в AppTopBar). */
const TAB_CONTENT = {
  video: GenerateView, // подвкладка по умолчанию; реальная выбирается по videoSub
  photo: PhotoView, // (правка 1181)
  assets: AssetsView, // (правка 1175)
  library: LibraryView, // (правка 1352)
  gallery: GalleryView,
  montage: MontageView, // (правка 720)
  board: BoardView, // (правка 1221)
  learn: LearnView,
}

/** Подвкладки раздела «Видео» — содержимое ровно то же, что было раньше. */
const VIDEO_SUB_CONTENT: Record<VideoSubType, () => React.JSX.Element> = {
  generate: GenerateView,
  extend: ExtendView,
  refine: RefineView,
  upscale: UpscaleView,
  controlnet: ControlNetView,
  'tile-upscale': TileUpscaleView,
  fps: FpsView,
  'face-refine': FaceRefineView,
}

/** (правка 1278) Подвкладки «Изображений»: создание и Refine картинки.
 *  (правка 1335) третья подвкладка — «Редактор» (фоторедактор со слоями). */
const PHOTO_SUB_CONTENT: Record<PhotoSubType, () => React.JSX.Element> = {
  generate: PhotoView,
  refine: PhotoRefineView,
  editor: PhotoEditorView,
}

export default function Home() {
  const { t: tt } = useTranslation() // (правка 955)

  const [activeTab, setActiveTab] = useState<TabType>('video')
  // (правка 1242) активная подвкладка раздела «Видео»; по умолчанию «Генерация»
  const [videoSub, setVideoSub] = useState<VideoSubType>('generate')
  // (правка 1278) активная подвкладка «Изображений»; по умолчанию «Генерация»
  const [photoSub, setPhotoSub] = useState<PhotoSubType>('generate')
  const [settingsOpen, setSettingsOpen] = useState(false)

  // (правка 112) Приветственное окно при первом запуске.
  // (правка 113) Флаг «не показывать» пишется ТОЛЬКО если пользователь
  // поставил галочку; иначе окно появляется при каждом запуске.
  // Инициализируется в useEffect — SSR не читает localStorage.
  const [welcomeOpen, setWelcomeOpen] = useState(false)
  useEffect(() => {
    try {
      if (!localStorage.getItem('h3_welcome_seen_v1')) setWelcomeOpen(true)
    } catch { /* приватный режим и т.п. — просто не показываем */ }
  }, [])
  const closeWelcome = (dontShowAgain: boolean) => {
    if (dontShowAgain) {
      try {
        localStorage.setItem('h3_welcome_seen_v1', '1')
        pushPrefs() // (правка 804) дублируем prefs на сервер
      } catch { /* ignore */ }
    }
    setWelcomeOpen(false)
  }

  // (правка 116) «Показать окно приветствия» из Настройки → Общие:
  // компонент шлёт событие h3:show-welcome (флаг уже сброшен им),
  // мы просто открываем окно поверх.
  useEffect(() => {
    const showWelcome = () => setWelcomeOpen(true)
    window.addEventListener('h3:show-welcome', showWelcome)
    return () => window.removeEventListener('h3:show-welcome', showWelcome)
  }, [])

  // Cross-component navigation (e.g. MetaDialog's "→ В редактор" button,
  // or the prompt editor's "Улучшить промпт" → assistant panel)
  useEffect(() => {
    // (правка 1242) видеоредакторы — теперь подвкладки раздела «Видео»:
    // переход по событию ставит раздел И подвкладку.
    const goVideo = (sub: VideoSubType) => { setActiveTab('video'); setVideoSub(sub) }
    const gotoGenerate = () => goVideo('generate')
    const gotoExtend = () => goVideo('extend')
    const gotoRefine = () => goVideo('refine')
  // (правка 1278) «В Refine» на карточке картинки — внутри раздела «Изображения»
  const goPhoto = (sub: PhotoSubType) => { setActiveTab('photo'); setPhotoSub(sub) }
  const gotoPhotoRefine = () => goPhoto('refine')
    const gotoUpscale = () => goVideo('upscale')
    const gotoTileUpscale = () => goVideo('tile-upscale')
    const gotoControlNet = () => goVideo('controlnet') // (правка 497)
    const gotoPhoto = () => setActiveTab('photo') // (правка 1181) вставка из photo-чата
    const gotoFps = () => goVideo('fps')
    const gotoFaceRefine = () => goVideo('face-refine')
    const gotoAssets = () => setActiveTab('assets') // (правка 1175)
    const gotoMontage = () => setActiveTab('montage') // (правка 720)
    // (правка 1239) «Показать» в тосте «Отправлено на „Доску“»
    const gotoBoard = () => setActiveTab('board')
    const gotoEditor = () => goPhoto('editor')
    // (правка 1430) переходы MCP-действий: кинотека живёт во вкладке «Библиотека»
    const gotoLibrary = () => setActiveTab('library')
    const gotoLearn = () => setActiveTab('learn')
    // (правка 442) «Открыть ассистента»: вкладки «Ассистент» больше нет —
    // переключаемся на вкладку нужного режима (generate/extend) и разворачиваем
    // правую панель. Стор модульный: панель примонтируется уже развёрнутой.
    const openAssistantPanel = (e: Event) => {
      const mode = (e as CustomEvent<{ mode?: 'generate' | 'extend' | 'controlnet' | 'photo' }>).detail?.mode
      // (правка 502) 'controlnet' → вкладка «ControlNet».
      // (правка 1181) 'photo' → вкладка «Изображения».
      // (правка 1242) режимы генерации/продления/ControlNet — подвкладки «Видео».
      if (mode === 'photo') setActiveTab('photo')
      else goVideo(mode === 'extend' ? 'extend' : mode === 'controlnet' ? 'controlnet' : 'generate')
      useAssistantPanel.getState().setCollapsed(false)
    }
    window.addEventListener('h3:goto-generate', gotoGenerate)
    const gotoPhotoGenerate = () => goPhoto('generate')
    window.addEventListener('h3:goto-photo-generate', gotoPhotoGenerate)
    window.addEventListener('h3:goto-extend', gotoExtend)
    window.addEventListener('h3:goto-refine', gotoRefine)
    window.addEventListener('h3:goto-photo-refine', gotoPhotoRefine) // (правка 1278)
    window.addEventListener('h3:goto-upscale', gotoUpscale)
    window.addEventListener('h3:goto-tile-upscale', gotoTileUpscale)
    window.addEventListener('h3:goto-controlnet', gotoControlNet) // (правка 497)
    window.addEventListener('h3:goto-photo', gotoPhoto) // (правка 1181)
    window.addEventListener('h3:goto-fps', gotoFps)
    window.addEventListener('h3:goto-face-refine', gotoFaceRefine)
    window.addEventListener('h3:goto-assets', gotoAssets) // (правка 1175)
    window.addEventListener('h3:goto-montage', gotoMontage) // (правка 720)
    window.addEventListener('h3:goto-board', gotoBoard) // (правка 1239)
    window.addEventListener('h3:goto-editor', gotoEditor)
    window.addEventListener('h3:goto-library', gotoLibrary) // (правка 1430)
    window.addEventListener('h3:goto-learn', gotoLearn) // (правка 1430)
    window.addEventListener('h3:open-assistant-panel', openAssistantPanel)
    return () => {
      window.removeEventListener('h3:goto-generate', gotoGenerate)
      window.removeEventListener('h3:goto-photo-generate', gotoPhotoGenerate)
      window.removeEventListener('h3:goto-extend', gotoExtend)
      window.removeEventListener('h3:goto-refine', gotoRefine)
      window.removeEventListener('h3:goto-photo-refine', gotoPhotoRefine) // (правка 1278)
      window.removeEventListener('h3:goto-upscale', gotoUpscale)
      window.removeEventListener('h3:goto-tile-upscale', gotoTileUpscale)
      window.removeEventListener('h3:goto-controlnet', gotoControlNet) // (правка 497)
      window.removeEventListener('h3:goto-photo', gotoPhoto) // (правка 1181)
      window.removeEventListener('h3:goto-fps', gotoFps)
      window.removeEventListener('h3:goto-face-refine', gotoFaceRefine)
      window.removeEventListener('h3:goto-assets', gotoAssets) // (правка 1175)
      window.removeEventListener('h3:goto-montage', gotoMontage) // (правка 720)
      window.removeEventListener('h3:goto-board', gotoBoard) // (правка 1239)
      window.removeEventListener('h3:goto-editor', gotoEditor)
      window.removeEventListener('h3:goto-library', gotoLibrary) // (правка 1430)
      window.removeEventListener('h3:goto-learn', gotoLearn) // (правка 1430)
      window.removeEventListener('h3:open-assistant-panel', openAssistantPanel)
    }
  }, [])

  // (правка 73) Синхронизация чатов ассистента с файлом проекта
  // (data/assistant-chats.json) — переносимое хранилище.
  useEffect(() => {
    initAssistantChatsSync()
  }, [])

  // (правка 1430) Синхронизация доски с сервером: живёт на уровне приложения,
  // чтобы отправка на доску из галерей доезжала до MCP и без открытой вкладки.
  useEffect(() => initBoardSync(), [])

  // (правка 718) Сверка активных генераций при старте приложения.
  // ComfyUI поднимается ~30-60 с, поэтому сверка сама ждёт его ответа
  // (до 5 минут) и снимает «зависшее» состояние из localStorage. Пока
  // ComfyUI не отвечает, состояние НЕ трогаем — мы не знаем, что идёт.
  useEffect(() => {
    // Сначала убираем «потерянные» элементы очереди (их payload не пережил
    // reload), затем восстанавливаем ход у реально живой задачи ComfyUI.
    cleanupLostPendingQueueItems()
    // Refine после reload не имеет живого раннера; без этого его prompt_id
    // никто не финализирует (глобальный поллер намеренно не делает stitch),
    // и шлюз держал бы ход до watchdog.
    sweepOrphanRefineItems()
    initComfyTurn()
    void reconcileGenerationOnStartup()
    return () => cancelReconcile()
  }, [])

  // (правка 790) Стартовая проверка обновлений студии: тост «доступно
  // обновление» с кнопкой «Скачать», и «обновление готово» с кнопкой
  // «Перезапустить», если прошлый раз обновление было скачано и разложено.
  // Сервер кэширует фид GitHub на 10 минут — лишнего внимания API не будет.
  useEffect(() => {
    const t = setTimeout(async () => {
      try {
        const res = await fetch('/api/update')
        const j = await res.json()
        // (правка 1072) В тосте только факт выхода версии и кнопка действия:
        // длинные строки чейнджлога делали уведомление нечитаемым. Полный
        // список изменений — Настройки → О программе.
        if (j.armed) {
          toast.info(tt("Обновление v{{p1}} готово к установке", { p1: j.armed.version }), {
            // (правка 794) duration: Infinity — тост не исчезает сам, только
            // крестиком: стартовое уведомление об обновлении нельзя пропустить.
            duration: Infinity,
            action: window.h3desktop?.applyUpdate
              ? {
                  label: tt("Перезапустить"),
                  onClick: () => void window.h3desktop?.applyUpdate?.(),
                }
              : undefined,
          })
        } else if (j.update) {
          toast.warning(tt("Доступна новая версия: v{{p1}}", { p1: j.update.version }), {
            // (правка 794) Не исчезает сам — см. выше.
            duration: Infinity,
            action: {
              label: tt("Скачать"),
              onClick: () => {
                void fetch('/api/update/download', { method: 'POST' })
                  .then((r) => r.json())
                  .then((d) => {
                    if (!d.ok) toast.error(d.error || 'Не удалось начать загрузку')
                    else toast.success(tt("Загрузка v{{p1}} началась — прогресс в Настройках → О программе", { p1: j.update.version }))
                  })
                  .catch(() => toast.error(tt("Ошибка запроса к серверу")))
              },
            },
          })
        }
      } catch { /* сеть/сервер недоступны — молча пропускаем */ }
    }, 5000)
    return () => clearTimeout(t)
  }, [])

  // (правка 1242) в разделе «Видео» контент выбирается по подвкладке; остальные
  // разделы — по верхнему табу. Размонтирование/смена ключа при смене подвкладки
  // даёт тот же fresh-mount, что был у прежних отдельных вкладок.
  const contentKey = activeTab === 'video'
    ? `video:${videoSub}`
    : activeTab === 'photo'
      ? `photo:${photoSub}`
      : activeTab
  const ContentComponent = activeTab === 'video'
    ? VIDEO_SUB_CONTENT[videoSub]
    : activeTab === 'photo'
      ? PHOTO_SUB_CONTENT[photoSub]
      : TAB_CONTENT[activeTab]

  return (
    <div className="h-full w-full flex flex-col overflow-hidden">
      {/* (правка 987) Верхняя панель на всю ширину — на всех вкладках.
          (правка 1242) в центре — подвкладки раздела «Видео» (прогресс ушёл вниз) */}
      <AppTopBar
        activeTab={activeTab}
        videoSub={videoSub}
        onVideoSub={setVideoSub}
        photoSub={photoSub}
        onPhotoSub={setPhotoSub}
      />

      {/* Предупреждения — над рядом панелей, чтобы они не сдвигали только
          контент относительно сайдбара; верх/низ панелей остаются выровнены. */}
      <ModelsWarningBanner onOpenSettings={() => setSettingsOpen(true)} />
      <CoreWarningBanner />

      <div className="flex-1 min-h-0 flex overflow-hidden gap-2 pl-4 pr-2 py-2">
        {/* Sidebar */}
        <StudioSidebar
          activeTab={activeTab}
          onTabChange={setActiveTab}
          onOpenSettings={() => setSettingsOpen(true)}
        />

        {/* Main Content — панель без внешней рамки */}
        <main
          className={cn(
            'flex-1 min-w-0 relative flex flex-col overflow-hidden rounded-xl bg-[var(--surface-0)]',
            // «Обучение» — большое информационное поле: выравниваем его по
            // высоте с левой панелью и даём заметные отступы по бокам.
            activeTab === 'learn' && 'my-3 mx-3',
          )}
        >
          <div className="flex-1 min-h-0 relative">
          <AnimatePresence mode="wait">
            <motion.div
              key={contentKey}
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              transition={{ duration: 0.2, ease: 'easeInOut' }}
              className="h-full flex"
            >
              <ContentComponent />
            </motion.div>
          </AnimatePresence>
          </div>
        </main>
      </div>

      {/* Панель прогресса — на всю ширину окна, под сайдбаром и основной
          областью; сайдбар заканчивается выше неё. */}
      <AppBottomBar />

      {/* Settings dialog (connection, GPU memory) — opened from the sidebar */}
      <PrefsSync />
      {/* (правка 1236) мост перегенерации карточек Доски — рендерит null */}
      <BoardRegenBridge />
      <VramWarning />
      <SettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} />

      {/* (правка 112) Приветствие при первом запуске — поверх всего */}
      <AnimatePresence>
        {welcomeOpen && (
          <WelcomeDialog
            onClose={closeWelcome}
            onOpenSettings={(dontShowAgain) => {
              closeWelcome(dontShowAgain)
              setSettingsOpen(true)
            }}
            onGoLearn={(dontShowAgain) => {
              closeWelcome(dontShowAgain)
              setActiveTab('learn')
            }}
          />
        )}
      </AnimatePresence>
    </div>
  )
}
