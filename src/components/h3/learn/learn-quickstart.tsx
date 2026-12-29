'use client'

/**
 * (правка 973) «Быстрый старт» — короткий экскурс для абсолютных новичков.
 * Без технических терминов: что нажать, в каком порядке и что получится.
 * Подробный тур остаётся отдельной подвкладкой «Подробный тур».
 */
import {
  ArrowRightIcon,
  BoxesIcon,
  CheckIcon,
  CircleHelpIcon,
  ClapperboardIcon,
  ClockIcon,
  DownloadIcon,
  FilmIcon,
  GaugeIcon,
  GlobeIcon, // (правка 1310) FAQ про язык интерфейса
  Grid3x3Icon,
  ImageIcon,
  ImagesIcon,
  KeyboardIcon,
  LayersIcon, // (правка 1310) карточка «Доска» в списке разделов
  LightbulbIcon,
  PlayIcon,
  RefreshCwIcon, // (правка 1310) FAQ про обновление программы
  RocketIcon,
  ScanFaceIcon,
  ScissorsIcon,
  SparklesIcon,
  WandSparklesIcon,
  WaypointsIcon,
  ZapIcon,
} from 'lucide-react'
// (правка 1197) тот же цветовой код вкладок, что и в сайдбаре
import { MODE_COLOR } from '@/lib/mode-colors'
import { useTranslation } from 'react-i18next' // (правка 955)

const TABS = [
  {
    icon: SparklesIcon,
        tab: 'generate', // (правка 1197) цвет = кодировка вкладки из MODE_COLOR
    title: 'Генерация',
    text: 'Создать видео с нуля: описать сцену словами, по картинкам или по начальному кадру.',
  },
  {
    // (правка 1215) «Изображения» — вкладка появилась с правкой 1181,
    // результат — одна PNG-картинка
    icon: ImageIcon,
    tab: 'photo',
    title: 'Изображения',
    text: 'Та же цепочка качества, но результат — одна статичная картинка (PNG). Здесь делают кадры, обложки и исходники для ассетов.',
  },
  {
    icon: FilmIcon,
        tab: 'extend', // (правка 1197) цвет = кодировка вкладки из MODE_COLOR
    title: 'Продление',
    text: 'Продолжить готовое видео: программа допишет следующие секунды в той же сцене.',
  },
  {
    icon: WandSparklesIcon,
        tab: 'refine', // (правка 1197) цвет = кодировка вкладки из MODE_COLOR
    title: 'Refine',
    text: 'Улучшить картинку или заново озвучить готовое видео с сохранением кадров.',
  },
  {
    icon: WaypointsIcon,
        tab: 'controlnet', // (правка 1197) цвет = кодировка вкладки из MODE_COLOR
    title: 'ControlNet',
    text: 'Взять движение из другого видео, а внешний вид придумать по описанию.',
  },
  {
    icon: Grid3x3Icon,
        tab: 'tile-upscale', // (правка 1197) цвет = кодировка вкладки из MODE_COLOR
    title: 'Tile Upscale',
    text: 'Увеличить разрешение видео — например, сделать 720p или 1080p.',
  },
  {
    icon: GaugeIcon,
        tab: 'fps', // (правка 1197) цвет = кодировка вкладки из MODE_COLOR
    title: 'FPS',
    text: 'Сделать движение плавнее: добавить кадры между уже существующими.',
  },
  {
    icon: ScanFaceIcon,
        tab: 'face-refine', // (правка 1197) цвет = кодировка вкладки из MODE_COLOR
    title: 'Face Refine',
    text: 'Аккуратно перерисовать лица, если они получились мелкими или размытыми.',
  },
  {
    icon: ZapIcon,
        tab: 'upscale', // (правка 1197) цвет = кодировка вкладки из MODE_COLOR
    title: 'DLSS',
    text: 'Быстрое улучшение чёткости на видеокартах NVIDIA RTX.',
  },
  {
    // (правка 1215) библиотека закреплённых референсов (сама вкладка — правка 1175)
    icon: BoxesIcon,
    tab: 'assets',
    title: 'Ассеты',
    text: 'Один и тот же персонаж, локация или предмет одним файлом: подставляете его в разные ролики — он остаётся узнаваемым.',
  },
  {
    icon: ImagesIcon,
        tab: 'gallery', // (правка 1197) цвет = кодировка вкладки из MODE_COLOR
    title: 'Галерея',
    text: 'Все готовые видео и картинки: смотреть, помечать звёздочкой, сравнивать, повторять генерацию и удалять.',
  },
  {
    icon: ScissorsIcon,
        tab: 'montage', // (правка 1197) цвет = кодировка вкладки из MODE_COLOR
    title: 'Монтаж',
    text: 'Собрать несколько видео в один ролик на таймлайне: подрезать, наложить слой, добавить звук и эффекты.',
  },
  {
    // (правка 1310) «Доска» появилась с правкой 1221, но в быстром старте её
    // не было: новичок не знает, что готовые работы можно разложить по холсту.
    icon: LayersIcon,
    tab: 'board',
    title: 'Доска',
    text: 'Бесконечный холст: картинки, видео, заметки и стрелки. Ничего не генерируется, раскладка сохраняется.',
  },
  {
    icon: RocketIcon,
        tab: 'learn', // (правка 1197) цвет = кодировка вкладки из MODE_COLOR
    title: 'Обучение',
    text: 'Эта подсказка. Сюда всегда можно вернуться, если что-то забыли.',
  },
]

const FIRST_VIDEO = [
  {
    n: 1,
    title: 'Откройте «Генерацию»',
    text: 'Это первая вкладка слева. С неё начинается любое новое видео.',
  },
  {
    n: 2,
    title: 'Выберите режим',
    text: '«Текст» — просто описать сцену. «Кадры» — задать первый и последний кадр. «Референсы» — показать картинки или видео-образцы.',
  },
  {
    n: 3,
    title: 'Опишите сцену',
    text: 'Пишите обычными словами, по-русски тоже можно. Например: «Ночной город под дождём, камера медленно приближается к человеку в плаще».',
  },
  {
    n: 4,
    title: 'Поставьте разрешение и длительность',
    text: 'Для первых проб хватит 480p и 5 секунд. Так быстрее и меньше нагрузка на компьютер.',
  },
  {
    n: 5,
    title: 'Выберите качество',
    text: '«Драфт» — быстрый черновик, чтобы проверить идею. «Полное» — финальный вариант, он считается дольше.',
  },
  {
    n: 6,
    title: 'Нажмите «Сгенерировать видео»',
    text: 'Кнопка справа от описания. Или Ctrl+Enter. Прогресс виден прямо на экране, готовое видео появится в «Галерее».',
  },
]

const IMPROVE = [
  {
    icon: WandSparklesIcon,
    title: 'Не понравился результат',
    text: 'Измените описание и сгенерируйте ещё раз. Можно оставить те же настройки, но поменять пару слов — это уже даст другой вариант.',
  },
  {
    icon: FilmIcon,
    title: 'Хочется длиннее',
    text: 'Откройте «Продление», выберите готовое видео и добавьте следующий кусок. Программа сама склеит их в один ролик.',
  },
  {
    icon: Grid3x3Icon,
    title: 'Нужно чётче и больше',
    text: 'Сначала сделайте драфт, потом запустите Refine или Tile Upscale. Так быстрее, чем сразу считать финал в большом разрешении.',
  },
  {
    icon: ScissorsIcon,
    title: 'Нужен один ролик из нескольких',
    text: 'Откройте «Монтаж», перетащите видео из галереи на дорожку и соберите их в нужном порядке.',
  },
  {
    // (правка 1215) вкладки «Изображения» и «Ассеты» в экскурсе не было
    icon: ImageIcon,
    title: 'Нужна картинка, а не видео',
    text: 'Откройте «Изображения»: те же ступени качества, но результат — один PNG. Оттуда же картинку можно взять референсом или в ассет.',
  },
  {
    icon: BoxesIcon,
    title: 'Один и тот же герой в разных роликах',
    text: 'Соберите из нескольких ракурсов ассет во вкладке «Ассеты» (картинки берутся и с диска, и прямо из галереи картинок) и подставляйте его в генерацию — персонаж остаётся узнаваемым. Ассеты можно раскладывать по папкам: перетащить карточку на плитку папки.',
  },
  {
    // (правка 1310) «Доска» в экскурсии не упоминалась вовсе
    icon: LayersIcon,
    title: 'Хочется разложить кадры и идеи',
    text: 'Откройте «Доску»: перетащите туда картинки из «Изображений», видео из галерей или файлы с ПК, добавьте заметки, подписи и стрелки. Раскладка сохраняется, ничего не пересобирается и не генерируется.',
  },
]

const FAQ = [
  {
    icon: ClockIcon,
    title: 'Долго ждать?',
    text: 'Первый запуск всегда дольше: программа загружает всё необходимое. Драфт считается быстрее полного качества, короткое видео — быстрее длинного.',
  },
  {
    icon: CircleHelpIcon,
    title: 'Пишет, что не хватает памяти',
    text: 'Уменьшите разрешение или длительность, закройте другие тяжёлые программы и попробуйте «Драфт». Настройки можно менять в любой момент.',
  },
  {
    icon: DownloadIcon,
    title: 'Нет моделей или кнопка неактивна',
    text: 'Откройте «Настройки» (шестерёнка внизу слева) → «Общие» → «Скачать все». Это делается один раз, потом интернет для работы не нужен.',
  },
  {
    icon: ImagesIcon,
    title: 'Где готовое видео?',
    text: 'В «Галерее». Там же можно открыть видео на весь экран, посмотреть папки, сравнить два ролика и удалить лишнее.',
  },
  {
    // (правка 1215) частые вопросы про новые вкладки и отмену
    icon: ImageIcon,
    title: 'А где готовые картинки?',
    text: 'У вкладки «Изображения» своя галерея прямо под формой: картинки лежат в выбранной папке вывода — там же, где и видео (общая папка или папка проекта). На карточке есть звёздочка «в избранное», «Метаданные» и «Повторить генерацию». Те же картинки видны и во вкладке «Галерея», рядом с роликами.',
  },
  {
    icon: ClockIcon,
    title: 'Нажал «Остановить», а генерация не остановилась?',
    text: 'Остановить отменяет только текущую задачу: остальные остаются в очереди. Картинка и очередь гаснутся сразу, а команда отмены уходит в ComfyUI фоном — если он был занят, подождите пару секунд.',
  },
  {
    icon: CircleHelpIcon,
    title: 'Картинка в мелкую цветную сетку',
    text: 'Значит черновой проход был слишком мелким для финального размера. Поднимите «Low-res разрешение (MP)» — программа не опустит черновик ниже половины мегапикселя и 1/1.5 финальной площади.',
  },
  {
    // (правка 1310) переключатель языка интерфейса есть в программе, но в
    // экскуре о нём не говорилось ни слова
    icon: GlobeIcon,
    title: 'Хочется интерфейс на английском',
    text: 'Настройки → Внешний вид → «Язык интерфейса»: Русский или English. Переводятся интерфейс, уведомления, сообщения сервера и этот раздел; ответы Ассистента остаются на русском. Применяется сразу, перезапуск не нужен.',
  },
  {
    icon: RefreshCwIcon,
    title: 'Как обновить программу',
    text: 'Настройки → О программе → «Обновления»: студия сама проверяет новую версию, качает её с процентом и ставит при вас. Обновление меняет только файлы студии и не трогает модели и папку ComfyUI.',
  },
]

const HOTKEYS = [
  { keys: 'Ctrl + Enter', text: 'начать генерацию' },
  { keys: 'R / К', text: 'продиктовать описание вслух (в поле промпта)' },
  { keys: 'Ctrl + V', text: 'вставить картинку как пример' },
  { keys: 'Space', text: 'пауза в просмотрщике видео' },
  { keys: 'F', text: 'полный экран' },
  { keys: 'Esc', text: 'закрыть окно или просмотр' },
  { keys: '← →', text: 'листать картинки в просмотрщике и шаги этого тура' },
  { keys: 'Esc · Enter', text: 'в галерее: снять выделение / сравнить пару' },
]

const TERMS = [
  { word: 'Промпт', text: 'описание сцены обычными словами.' },
  { word: 'Референс', text: 'картинка, видео или звук-образец, по которому нужно сделать похоже.' },
  { word: 'Драфт', text: 'быстрый черновик видео. Нужен, чтобы проверить идею, не тратя много времени.' },
  { word: 'Полное', text: 'финальный вариант в хорошем качестве: сначала черновой проход, потом детализация. Считается дольше.' },
  // (правка 1215) новые слова интерфейса: картинки, ассеты, очередь
  { word: 'Изображения', text: 'вкладка одной статичной картинки (PNG). Черновика «Драфт» там нет — картинка всегда делается в два прохода.' },
  { word: 'Ассет', text: 'закреплённый референс: персонаж, локация или предмет одним файлом, чтобы он повторялся в разных роликах.' },
  { word: 'Очередь', text: 'список запущенных задач внизу справа. «Остановить» отменяет только текущую, остальные дождутся своей очереди.' },
  { word: 'Ассистент', text: 'помощник справа на вкладках «Генерация», «Изображения», «Продление» и «ControlNet». Подсказывает и улучшает описание.' },
  { word: 'Галерея', text: 'место, где хранятся готовые видео; у «Изображений» своя галерея картинок.' },
]

function SectionTitle({ icon: Icon, title, sub }: { icon: typeof SparklesIcon; title: string; sub?: string }) {
  return (
    <div className="flex items-start gap-2.5">
      <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-success/15 text-success">
        <Icon className="h-4 w-4" />
      </span>
      <div>
        <h2 className="text-sm font-semibold text-foreground">{title}</h2>
        {sub && <p className="mt-0.5 text-xs text-muted-foreground">{sub}</p>}
      </div>
    </div>
  )
}

export function LearnQuickStart() {
  const { t: tt } = useTranslation() // (правка 955)

  return (
    <div className="select-text mx-auto w-full max-w-5xl space-y-7 pb-8 pt-1">
      {/* Приветствие */}
      <div className="rounded-2xl border border-mode/25 bg-mode/10 p-5">
        <div className="flex items-center gap-2 text-xs font-medium text-success">
          <RocketIcon className="h-3.5 w-3.5" />
          {' '}{tt("Быстрый старт")}
        </div>
        <h1 className="mt-2 text-xl font-semibold text-foreground">
          {tt("Сделайте первое видео, даже если никогда не работали с нейросетями")}
        </h1>
        <p className="mt-2 max-w-3xl text-sm leading-relaxed text-muted-foreground">
          {tt("Здесь всё по шагам и простыми словами: куда нажать, что написать и где забрать результат. Технические подробности знать не нужно — программа сделает всё сама.")}
        </p>
        <div className="mt-4 flex flex-wrap gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-[var(--surface-2)]/60 px-2.5 py-1 text-[11px] text-foreground/80">
            <CheckIcon className="h-3 w-3 text-success" /> {' '}{tt("Первое видео — 5–10 минут")}
          </span>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-[var(--surface-2)]/60 px-2.5 py-1 text-[11px] text-foreground/80">
            <CheckIcon className="h-3 w-3 text-success" /> {' '}{tt("Всё на русском")}
          </span>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-[var(--surface-2)]/60 px-2.5 py-1 text-[11px] text-foreground/80">
            <CheckIcon className="h-3 w-3 text-success" /> {' '}{tt("Настройки можно менять без страха")}
          </span>
        </div>
      </div>

      {/* Три первых шага */}
      <section className="space-y-3">
        <SectionTitle icon={PlayIcon} title={tt("С чего начать")} sub="Три вещи, которые нужны один раз." />
        <div className="grid gap-3 md:grid-cols-3">
          {[
            {
              n: 1,
              icon: DownloadIcon,
              title: tt("Скачайте модели"),
              text: tt("«Настройки» внизу слева → «Общие» → «Скачать все». Это файлы, которые создают видео. Качать один раз, потом интернет не нужен."),
            },
            {
              n: 2,
              icon: SparklesIcon,
              title: tt("Придумайте сцену"),
              text: tt("Кто в кадре, что происходит, где это, какое настроение. Не нужно знать специальных слов — опишите как другу."),
            },
            {
              n: 3,
              icon: ClapperboardIcon,
              title: tt("Нажмите «Сгенерировать»"),
              text: tt("Программа сделает видео и положит его в «Галерею». Первый раз может быть дольше обычного."),
            },
          ].map((s) => (
            <div key={s.n} className="rounded-xl border border-border bg-[var(--surface-2)]/40 p-4">
              <div className="flex items-center gap-2">
                <span className="flex h-6 w-6 items-center justify-center rounded-full bg-success text-[11px] font-bold text-white">
                  {s.n}
                </span>
                <s.icon className="h-4 w-4 text-success" />
              </div>
              <p className="mt-2.5 text-sm font-semibold text-foreground">{s.title}</p>
              <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{s.text}</p>
            </div>
          ))}
        </div>
      </section>

      {/* Карта вкладок */}
      <section className="space-y-3">
        <SectionTitle
          icon={ClapperboardIcon}
          title={tt("Что находится слева")}
          sub="Восемь разделов. Начинающим нужны первые два — «Видео» (Генерация) и «Изображения»; остальные — когда захочется большего. Все видеорежимы спрятаны внутрь «Видео» и переключаются подвкладками вверху окна."
        />
        <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
          {TABS.map((t) => (
            <div key={t.title} className="flex gap-3 rounded-xl border border-border bg-[var(--surface-1)] p-3">
              <span
  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--r-ctl)] border border-[var(--tk)]/25 bg-[var(--tk)]/10 text-[var(--tk)]"
  // (правка 1197) цвет подписи и плашки = цветовой код этой вкладки
  style={{ ['--tk' as string]: MODE_COLOR[t.tab as keyof typeof MODE_COLOR] }}
>
                <t.icon className="h-4 w-4" />
              </span>
              <div className="min-w-0">
                <p className="text-xs font-semibold text-foreground">{tt(t.title)}</p>
                <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">{tt(t.text)}</p>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Первое видео */}
      <section className="space-y-3">
        <SectionTitle icon={PlayIcon} title={tt("Первое видео: шесть шагов")} sub="Держите этот список перед глазами — больше ничего не нужно." />
        <div className="space-y-2">
          {FIRST_VIDEO.map((s) => (
            <div key={s.n} className="flex gap-3 rounded-xl border border-border bg-[var(--surface-2)]/30 p-3.5">
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-mode/30 bg-mode/10 text-xs font-bold text-mode">
                {s.n}
              </span>
              <div className="min-w-0">
                <p className="text-sm font-medium text-foreground">{tt(s.title)}</p>
                <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{tt(s.text)}</p>
              </div>
            </div>
          ))}
        </div>
        <div className="flex gap-3 rounded-xl border border-warning/25 bg-warning/5 p-3.5">
          <LightbulbIcon className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <div className="text-xs leading-relaxed text-warning/80">
            <p className="font-medium text-warning">{tt("Не знаете, что написать?")}</p>
            <p className="mt-1">
              {tt("Откройте ассистента справа и нажмите «Предложить идеи» или «Исправить мой промпт». Он задаст пару вопросов и сам соберёт описание. Готовый текст можно сразу отправить в генерацию.")}
            </p>
          </div>
        </div>
      </section>

      {/* Что дальше */}
      <section className="space-y-3">
        <SectionTitle icon={WandSparklesIcon} title={tt("Что делать с результатом")} sub="Простые пути, если хочется лучше." />
        <div className="grid gap-3 sm:grid-cols-2">
          {IMPROVE.map((c) => (
            <div key={c.title} className="rounded-xl border border-border bg-[var(--surface-2)]/40 p-4">
              <div className="flex items-center gap-2">
                <c.icon className="h-4 w-4 text-mode" />
                <p className="text-sm font-semibold text-foreground">{tt(c.title)}</p>
              </div>
              <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">{tt(c.text)}</p>
            </div>
          ))}
        </div>
      </section>

      {/* Частые вопросы */}
      <section className="space-y-3">
        <SectionTitle icon={CircleHelpIcon} title={tt("Если что-то пошло не так")} sub="Самые частые ситуации у новичков." />
        <div className="grid gap-3 md:grid-cols-2">
          {FAQ.map((q) => (
            <div key={q.title} className="rounded-xl border border-border bg-[var(--surface-1)] p-4">
              <div className="flex items-center gap-2">
                <q.icon className="h-4 w-4 text-assistant" />
                <p className="text-xs font-semibold text-foreground">{tt(q.title)}</p>
              </div>
              <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">{tt(q.text)}</p>
            </div>
          ))}
        </div>
      </section>

      {/* Клавиши */}
      <section className="space-y-3">
        <SectionTitle icon={KeyboardIcon} title={tt("Полезные клавиши")} sub="Необязательно, но ускоряет работу." />
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {HOTKEYS.map((h) => (
            <div key={h.keys} className="flex items-center justify-between gap-3 rounded-lg border border-border bg-[var(--surface-2)]/40 px-3 py-2">
              <kbd className="rounded border border-border bg-[var(--surface-2)] px-1.5 py-0.5 font-mono text-[10px] text-foreground/90">
                {h.keys}
              </kbd>
              <span className="text-[11px] text-muted-foreground">{tt(h.text)}</span>
            </div>
          ))}
        </div>
      </section>

      {/* Словарик */}
      <section className="space-y-3">
        <SectionTitle icon={CircleHelpIcon} title={tt("Словарик")} sub="Девять слов, которые встретятся в интерфейсе." />
        <div className="grid gap-2 sm:grid-cols-2">
          {TERMS.map((t) => (
            <div key={t.word} className="rounded-lg border border-border bg-[var(--surface-1)] px-3 py-2.5">
              <span className="text-xs font-semibold text-foreground">{tt(t.word)}</span>
              <span className="ml-1.5 text-[11px] text-muted-foreground">— {tt(t.text)}</span>
            </div>
          ))}
        </div>
      </section>

      {/* Финал */}
      <div className="flex flex-col items-start justify-between gap-3 rounded-2xl border border-mode/25 bg-mode/5 p-5 sm:flex-row sm:items-center">
        <div>
          <p className="text-sm font-semibold text-foreground">{tt("Готово — можно пробовать")}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {tt("Откройте «Генерацию», опишите сцену и нажмите большую кнопку. Если что-то непонятно — вернитесь сюда или загляните в «Подробный тур».")}
          </p>
        </div>
        <span className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-mode/30 bg-mode/10 px-3 py-1.5 text-xs font-medium text-mode">
          {tt("Первый шаг — «Генерация»")}{' '} <ArrowRightIcon className="h-3.5 w-3.5" />
        </span>
      </div>
    </div>
  )
}
