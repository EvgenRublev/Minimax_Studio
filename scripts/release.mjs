#!/usr/bin/env node
/**
 * scripts/release.mjs — подготовка портативной сборки к релизу.
 *
 * Последовательность:
 *   1. clean       — убрать артефакты прошлой сборки и мусор
 *   2. typecheck   — tsc --noEmit (strict + noUnusedLocals/Parameters)
 *   3. build       — next build --webpack через scripts/build.mjs (хип 8 ГБ)
 *   4. verify      — проверить, что артефакты на месте и проект «чист»
 *
 * Шаг 4 — самый ценный: он ловит ровно те проблемы, из-за которых
 * релиз «не запускается у пользователя»:
 *   • .next/ не собран или собран частично;
 *   • в корне остались логи / мусорные файлы;
 *   • пропал node_modules (без него start.bat не поднимет приложение);
 *   • нет .env (без него ComfyUI-бэкенд не найдёт);
 *   • не хватает electron/ (start.bat уйдёт в браузерный режим);
 *   • нет public/splash-videos/ (заставка останется чёрной).
 *
 * Использование:
 *   node scripts/release.mjs            — полный цикл
 *   node scripts/release.mjs --verify   — только проверка (без сборки)
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.cwd();
const VERIFY_ONLY = process.argv.includes('--verify');

let failed = false;

function run(label, cmd, args) {
  console.log(`\n[release] === ${label} ===`);
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.status !== 0) {
    console.error(`[release] ПРОВАЛ: ${label}`);
    failed = true;
    return false;
  }
  return true;
}

function dirSize(dir) {
  try {
    let total = 0;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      total += e.isDirectory() ? dirSize(p) : statSync(p).size;
    }
    return total;
  } catch {
    return 0;
  }
}

// ── 1. Очистка ────────────────────────────────────────────────────────────
if (!VERIFY_ONLY) {
  if (!run('clean', process.execPath, ['scripts/clean.mjs'])) process.exit(1);

  // ── 2. Проверка типов ───────────────────────────────────────────────────
  if (!run('typecheck', process.execPath, ['node_modules/typescript/bin/tsc', '--noEmit'])) process.exit(1);

  // ── 3. Сборка ──────────────────────────────────────────────────────────
  if (!run('build', process.execPath, ['scripts/build.mjs'])) process.exit(1);

  // ── 3b. Ужатие сборки ──────────────────────────────────────────────────
  // .next/cache (кэш пересборки, ~300 МБ) и манифесты .nft.json (~530 МБ)
  // в рантайме не нужны: server.js запускает next() из node_modules.
  if (!run('prune build', process.execPath, ['scripts/prune-build.mjs'])) process.exit(1);

  // ── 3c. Имя процесса ───────────────────────────────────────────────────
  // Копия electron.exe с именем MinimaxH3Studio.exe — чтобы в диспетчере
  // задач процесс студии не выглядел как «electron».
  run('prepare electron', process.execPath, ['scripts/prepare-electron.mjs']);
}

// ── 4. Проверка артефактов ───────────────────────────────────────────────
console.log(`\n[release] === verify ===`);

// (правка 902) Связка «новые ноды доезжают до ComfyUI» — обязательный инвариант.
// Апдейтер не трогает ComfyUI, поэтому синхронизация custom nodes и патчей ядра
// при запуске должна оставаться на месте. Подробности — AGENTS.md.
if (!run('comfy node sync check', process.execPath, ['scripts/check-comfy-sync.mjs'])) process.exit(1);

// (правка 1042) Вендорный DLSS runtime не в git и легко теряется при
// пересборке setup payload. Полный релиз без него не выпускаем.
if (!run('dlss runtime check', process.execPath, ['scripts/check-dlss-runtime.mjs'])) process.exit(1);

// (правка 1043) Большие upload-роуты обязаны быть вне proxy: иначе Next 16
// режет тело по 10 МБ и LoRA/модели сохраняются битыми.
if (!run('upload guard check', process.execPath, ['scripts/check-upload-guard.mjs'])) process.exit(1);

// (правка 1149) Разбор промптов клипов в extend-чате ассистента: ответ БЕЗ
// ```text-fence или со склеенным маркером (`clip: 1 поле: …`) не должен
// лишать пользователя кнопок «В клип N». На реальном отчёте кнопок не было.
if (!run('assistant fence check', process.execPath, ['scripts/check-assistant-fence.mjs'])) process.exit(1);

// (правка 939) Целостность установщика: офлайн-бандл (install/cache) сверяется по
// sha256 с install/checksums.json, версии в install.ps1/package.json — с именами
// файлов бандла, и на месте вся механика проверки загрузок. Битый архив внутри
// setup.exe для юзера выглядит как «установка падает на 0%», поэтому релиз без
// этой проверки не выпускаем. Суммы: `node scripts/make-installer-cache.mjs`.
if (!run('installer integrity check', process.execPath, ['scripts/check-installer.mjs'])) process.exit(1);

// (правка 959) Клиентские i18n-хуки не должны попадать в серверные модули:
// на сервере react-i18next не отдаёт useTranslation, каждый такой роут падал
// с HTTP 500 (ошибка сохранения настроек, мёртвый ассистент в 7.1.23).
if (!run('server i18n hooks check', process.execPath, ['scripts/check-server-i18n.mjs'])) process.exit(1);

// (правка 941) Поведенческие тесты установщика на реальном коде install.ps1:
// распаковка битых архивов (обрезанный zip, HTML вместо архива, осколки докачки)
// и heartbeat статуса (заставка не должна считать долгий шаг мёртвым).
// (правка 1157) + тест порядка шагов: пины comfy-aimdo нельзя звать раньше, чем
// установлен python_embeded (чистые установки валились на шаге [4/9]).
// (правка 1172) + тест апдейтера: подменённое .update\staging обязано блокировать
// применение обновления (в PS 5.1 вывод Log() прилипал к возврату функции, и
// защита срабатывала только в лог). Сеть, ГПУ и администратор не нужны;
// heartbeat-тест идёт ~30 с.
const powershell = process.env.SystemRoot
  ? join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : 'powershell.exe';
for (const t of ['scripts/installer-integrity-test.ps1', 'scripts/installer-heartbeat-test.ps1',
  'scripts/installer-core-pins-test.ps1', 'scripts/installer-staging-tamper-test.ps1',
  // (правка 1217) пробы пакетов/зависимостей в install.ps1 и apply_update.ps1 не
  // должны ронять установщик: PS 5.1 превращает stderr нативной команды в
  // терминирующую ошибку при ErrorActionPreference='Stop'.
  'scripts/installer-node-probe-test.ps1']) {
  if (!existsSync(join(ROOT, t))) {
    console.error(`[release] нет ${t} — нечего проверять`);
    process.exit(1);
  }
  if (!run(`installer behavior test: ${t}`, powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', t])) process.exit(1);
}

// (правка 961) Логика пути установки проверяется на реальном installer.nsi:
// страница выбора папки дописывает «Minimax Studio», NormalizeInstDir убирает
// задвоение и не пускает установку в корень диска. Нужен makensis; без него
// тест сам печатает SKIP и не валит релиз.
if (!run('installer install-path test', process.execPath, ['scripts/installer-dir-test.mjs'])) process.exit(1);

// (правка 1269) Подмена аудиодорожки: окно короткого аудио-рефа не должно резать
// ВИДЕО (юзер с 19 с получал 5 с). Тест вытаскивает блок аргументов из
// src/lib/replace-video-audio.ts и прогоняет его на реальном ffmpeg; сам ffmpeg
// берётся из upscale/bin, ГПУ и модели не нужны.
if (!run('audio swap length test', process.execPath, ['scripts/audio-swap-length-test.mjs'])) process.exit(1);

// (правка 1434) Точная обрезка по номерам кадров: маркер не снапится к сетке
// латента, ffmpeg режет ровно [startFrame, endFrame) (сверка framemd5 кадров).
// GPU/ComfyUI не нужны — маленький синтетический ролик.
if (!run('trim frames exact test', process.execPath, ['scripts/trim-frames-test.mjs'])) process.exit(1);

// (правка 1436) Сброс панели настроек: reset-методы сторов возвращают
// заводские параметры, но сохраняют промпт/референсы/источник/папку; кнопка
// есть в шапках всех 10 панелей. GPU/ComfyUI не нужны.
if (!run('panel reset test', process.execPath, ['scripts/panel-reset-test.mjs'])) process.exit(1);
if (!run('theme upgrade test', process.execPath, ['scripts/theme-upgrade-test.mjs'])) process.exit(1);

// (правка 1309) Папки библиотеки «Ассеты»: id = путь, поэтому перенос обязан
// везти за собой файл, запись data/refmods.json и не давать выйти за
// models/refmods. Прогоняет refmod-config.ts на swc против временного ядра.
if (!run('refmod folders test', process.execPath, ['scripts/refmod-folders-test.mjs'])) process.exit(1);

// (правка 1312) Авто-профиль дробления DiT: bounded attention, группы голов и
// чанки FFN включаются по бюджету задачи, а не по объёму карты. Прогон
// настоящих h3-vram-plan / gpu-vram / h3-attention-autotune на матрице канв и
// длин; регресс «480p на 8 ГБ считается вдвое дольше» ловится здесь. GPU не нужен.
if (!run('attention autotune test', process.execPath, ['scripts/attention-autotune-test.mjs'])) process.exit(1);

// (правка 1315) Залипший держатель хода в FIFO-шлюзе: таблица решений, по которой
// шлюз разблокирует очередь, не трогая живые прогоны. GPU не нужен.
if (!run('comfy-turn verdict test', process.execPath, ['scripts/comfy-turn-verdict-test.mjs'])) process.exit(1);

if (!run('lora name test', process.execPath, ['scripts/lora-name-test.mjs'])) process.exit(1);

// (правка 1377) Ложный «успех» загрузки при обрыве раннего 409: панели
// спрашивают локальный файл до старта, а после ошибки итог учитывает, был ли
// файл ДО попытки. Таблица исходов + связка с роутами/панелями.
if (!run('upload outcome test', process.execPath, ['scripts/upload-outcome-test.mjs'])) process.exit(1);

// (правка 1318) Ускорение видео-референсов CodecOPSD: выключено = прежний граф,
// включено = подмена узлов только при видео-референсе и зарегистрированных нодах.
if (!run('codec refs test', process.execPath, ['scripts/codec-refs-test.mjs'])) process.exit(1);

// (правка 1378) STT-рантайм ставится кнопкой из настроек: пины совпадают с
// install.ps1, скачивание/сверка sha256/распаковка/публикация проверены на
// синтетическом архиве через локальный HTTP-сервер. Живой stt/ не трогается.
if (!run('stt runtime install test', process.execPath, ['scripts/stt-runtime-test.mjs'])) process.exit(1);

// (правка 1316) Сколько пикселей просить для карточки медиа на «Доске»: таблица
// выбора + настоящий ffmpeg-фильтр постера. GPU не нужен.
if (!run('board media size test', process.execPath, ['scripts/board-media-size-test.mjs'])) process.exit(1);

// (правка 1327) Фиксированный стартовый размер карточки «Доски» при импорте
// (без зависимости от зума): значения, границы, фолбэк, пропорции. GPU не нужен.
if (!run('board start size test', process.execPath, ['scripts/board-start-size-test.mjs'])) process.exit(1);

// (правка 1330) «Всё кроме избранного»: какой набор хранения (звёздочка,
// «Доска»), какой файл на удаление. GPU не нужен.
if (!run('gallery prune test', process.execPath, ['scripts/gallery-prune-test.mjs'])) process.exit(1);

// (правка 1331/1332) Превью пресетов и свои пресеты: у всех встроенных —
// валидная палитра, превью своих детерминировано, карта фрагментов собирается
// только по выбранным своим id. GPU не нужен.
if (!run('preset thumbs test', process.execPath, ['scripts/preset-thumbs-test.mjs'])) process.exit(1);

// (правка 1335) Проект фоторедактора: разбор localStorage переживает битые
// записи, глубина истории — по бюджету памяти. GPU и сеть не нужны.
if (!run('photo editor project test', process.execPath, ['scripts/photo-editor-project-test.mjs'])) process.exit(1);

// (правка 1324) Внутренние файлы разработки (AGENTS.md) не должны ехать ни в
// Minimax_Studio_update.zip, ни в setup.exe, а leftover у старых установок
// снимается апдейтером. Список один, проверяется по фактическому листингу архива.
if (!run('pack excludes test', process.execPath, ['scripts/pack-excludes-test.mjs'])) process.exit(1);

// (правки 1380–1387) Контракты генерации: ControlNet-сетка, папки для
// inputSource, Face Refine 24 fps/сетка, seed, фото-Refine без Audio Guide,
// цикл Refine, FPS > 240 и VRAM-план с RefMod.
if (!run('generation contracts test', process.execPath, ['scripts/generation-contracts-test.mjs'])) process.exit(1);
if (!run('generation memory test', process.execPath, ['scripts/generation-memory-test.mjs'])) process.exit(1);

// (правка 1440) Ассистент заново пересматривает изображение после замены
// файла (даже при том же пути/размере): реальный contentTag/cacheKey,
// мок LLM вместо модели, временный кэш. GPU/ComfyUI не нужны.
if (!run('assistant ref refresh test', process.execPath, ['scripts/assistant-ref-refresh-test.mjs'])) process.exit(1);

// (правка 1420) MCP: полные схемы генерации/изображений и Refine — ползунки и
// галочки должны доезжать до полей /api/comfy/generate и /api/comfy/refine.
if (!run('MCP tools contracts test', process.execPath, ['scripts/mcp-tools-test.mjs'])) process.exit(1);

// (правка 1423) Монтажка: звук, отделённый от видео, должен быть ровно длины
// видео — иначе на стыке двух клипов встык слышен провал. Плюс базовый
// регресс сборки V1/V2/переходов/скорости/подрезки.
if (!run('montage audio test', process.execPath, ['scripts/montage-audio-test.mjs'])) process.exit(1);
if (!run('montage render test', process.execPath, ['scripts/montage-render-test.mjs'])) process.exit(1);

// (правка 1271) Аудит цепочек генерации: графы всех режимов (сайдкары реальных
// прогонов + матрица режимов) сверяются со СХЕМАМИ нод, разобранными из python
// исходников через ast. Ловит класс багов «нода переименовала/убрала вход»:
// это либо HTTP 400 required_input_missing (генерация не стартует), либо молча
// игнорируемый вход (настройка в UI ничего не делает).
if (!run('generation graph schema audit', process.execPath, ['scripts/audit-gen-graphs.mjs'])) process.exit(1);

const checks = [];
const check = (ok, label, hint) => checks.push({ ok, label, hint });

// Сборка.
const buildId = join(ROOT, '.next', 'BUILD_ID');
check(existsSync(buildId), 'production build (.next/BUILD_ID)', 'запустите `npm run build`');
check(existsSync(join(ROOT, '.next', 'server')), 'серверный бандл (.next/server)');
check(existsSync(join(ROOT, '.next', 'static')), 'клиентские ассеты (.next/static)');

// Рантайм.
check(existsSync(join(ROOT, 'node_modules')), 'node_modules (npm-зависимости)', 'запустите `npm install`');
check(
  existsSync(join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe')),
  'Electron (окно приложения)',
  'скопируйте node_modules целиком с исходного ПК',
);
check(
  existsSync(join(ROOT, 'node_modules', 'electron', 'dist', 'MinimaxH3Studio.exe')),
  'переименованный MinimaxH3Studio.exe (имя в диспетчере задач)',
  'выполните `node scripts/prepare-electron.mjs`',
);
check(existsSync(join(ROOT, 'electron', 'main.js')), 'electron/main.js');
check(existsSync(join(ROOT, 'electron', 'preload.js')), 'electron/preload.js');

// Точка входа.
check(existsSync(join(ROOT, 'start.bat')), 'start.bat (точка входа)');
check(existsSync(join(ROOT, 'start_hidden.vbs')), 'start_hidden.vbs');
check(existsSync(join(ROOT, 'server.js')), 'server.js');
check(existsSync(join(ROOT, '.env')), '.env (COMFY_URL)', 'скопируйте .env из исходного ПК');

// Ресурсы.
// (правка 1173) Заставка теперь показывает работы пользователей: три немых
// ролика 16:9, которые идут по очереди. Раньше проверка сводилась к «папка
// существует» — при опечатке в имени или незакоммиченном файле получался
// чёрный экран заставки (update.zip и setup.exe делаются из git-дерева, так
// что не-отслеживаемый файл до юзеров не доедет). Поэтому сверяем список
// клипов прямо из исходника и требует, чтобы каждый был и на диске, и в git.
try {
  const splashSrc = readFileSync(join(ROOT, 'src', 'app', 'splash', 'page.tsx'), 'utf-8');
  const clips = [...splashSrc.matchAll(/['"`](\/splash-videos\/[A-Za-z0-9_-]+\.mp4)['"`]/g)].map((m) => m[1]);
  check(clips.length >= 1, 'сплэш: в src/app/splash/page.tsx есть список клипов');
  const tracked = new Set(
    (spawnSync('git', ['ls-files', 'public/splash-videos'], { cwd: ROOT, encoding: 'utf8' }).stdout || '')
      .split(/\r?\n/).filter(Boolean),
  );
  for (const c of clips) {
    const rel = 'public' + c;
    check(existsSync(join(ROOT, ...rel.split('/'))), `сплэш: ${rel} на диске`);
    check(tracked.has(rel), `сплэш: ${rel} в git (иначе не доедет в update.zip/setup.exe)`);
  }
  // (правка 1173) подписи авторов: у каждой работы свой ник и реальная ссылка.
  // Плейсхолдеры (url '#') допустимы только в работе — в релизе они означают
  // «заставка крутит работы, но продвигать их некому», поэтому здесь это стоп.
  const credits = [...splashSrc.matchAll(/src:\s*['"`]\/splash-videos\/[A-Za-z0-9_-]+\.mp4['"`]\s*,\s*author:\s*['"`]([^'"]*)['"`]\s*,\s*url:\s*['"`]([^'"]*)['"`]/g)];
  check(credits.length === clips.length, `сплэш: работ ${clips.length}, подписей с автором и ссылкой: ${credits.length}`);
  for (const [, author, url] of credits) {
    check(author.trim().length > 0, `сплэш: у одной из работ пустой author`);
    check(/^https?:\/\//i.test(url), `сплэш: ссылка автора «${author || '(без имени)'}» — не реальный http(s)-адрес («${url}»), заполните данные автора перед релизом`);
  }
} catch (e) {
  check(false, 'сплэш: не удалось прочитать src/app/splash/page.tsx', String(e));
}
check(existsSync(join(ROOT, 'public', 'logo.svg')), 'public/logo.svg');
check(existsSync(join(ROOT, 'config', 'config.ini')), 'config/config.ini');
// (правка 740) GPL-3.0 требует передавать лицензию вместе с программой.
check(existsSync(join(ROOT, 'LICENSE')), 'LICENSE (GPL-3.0)');

// (правка 791) Метка версии в «О программе» динамическая (AboutVersion тянет
// current из /api/update, там package.json) — автосредство обновления (src/lib/
// app-update.ts) сравнивает релизы GitHub именно с версией из package.json.
try {
  const dialogSrc = readFileSync(join(ROOT, 'src', 'components', 'h3', 'settings-dialog.tsx'), 'utf-8');
  check(
    /function AboutVersion/.test(dialogSrc) && /fetch\(['"`]\/api\/update/.test(dialogSrc) && !/Версия \d+\.\d+\.\d+/.test(dialogSrc),
    'метка версии динамическая (AboutVersion + /api/update, без хардкода)',
    'settings-dialog.tsx должен использовать компонент AboutVersion вместо зашитой «Версия X.Y.Z»',
  );
} catch (e) {
  check(false, 'метка версии в настройках', `не удалось прочитать settings-dialog: ${e}`);
}

// Мусор в корне.
const junk = [];
for (const e of readdirSync(ROOT, { withFileTypes: true })) {
  if (e.isFile() && (e.name.toLowerCase().endsWith('.log') || e.name === '_nul' || e.name.endsWith('.tsbuildinfo'))) {
    junk.push(e.name);
  }
}
check(junk.length === 0, 'в корне нет логов/мусора', `удалите: ${junk.join(', ')}`);

// Итог.
console.log('');
for (const c of checks) {
  console.log(`  ${c.ok ? 'OK  ' : 'FAIL'}  ${c.label}${c.ok ? '' : `   → ${c.hint}`}`);
}

const bad = checks.filter((c) => !c.ok);
if (bad.length > 0) {
  console.error(`\n[release] ПРОВАЛ: ${bad.length} проверок не пройдено.`);
  process.exit(1);
}

// Мягкие предупреждения — не блокируют релиз, но показывают, что можно ужать.
const warnings = [];
const cacheDir = join(ROOT, '.next', 'cache');
if (existsSync(cacheDir)) {
  const cacheSize = dirSize(cacheDir);
  // Мелкий кэш (tsconfig.tsbuildinfo на ~200 КБ) — норма, он пересоздаётся
  // при каждом запуске typecheck. Предупреждаем только про тяжёлый кэш webpack.
  if (cacheSize > 10 * 1024 * 1024) {
    warnings.push(
      `в .next/cache остался кэш пересборки (${(cacheSize / 1024 / 1024).toFixed(0)} МБ) — выполните 'npm run release'`,
    );
  }
}
const nextSize = dirSize(join(ROOT, '.next'));
if (nextSize > 100 * 1024 * 1024) {
  warnings.push(`.next весит ${(nextSize / 1024 / 1024).toFixed(0)} МБ — выполните 'node scripts/prune-build.mjs'`);
}

const size = dirSize(join(ROOT, '.next'));
const buildIdValue = existsSync(buildId) ? readFileSync(buildId, 'utf-8').trim() : '?';
console.log(
  `\n[release] OK — сборка готова к релизу ` +
    `(.next: ${(size / 1024 / 1024).toFixed(1)} МБ, BUILD_ID ${buildIdValue}).`,
);
for (const w of warnings) {
  console.log(`  ВНИМАНИЕ  ${w}`);
}
