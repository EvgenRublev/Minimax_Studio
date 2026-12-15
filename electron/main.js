/**
 * Electron main process — десктоп-обёртка MiniMax H3 Studio 7 (правка 561).
 *
 * Приложение остаётся веб-приложением (Next.js production server на :3000),
 * но живёт в СОБСТВЕННОМ окне без браузерного хрома: своя иконка и имя в
 * таскбаре, закрывается как обычная программа.
 *
 * Оркестрация (аналог прежнего start.bat-флоу, см. правку 551):
 *   1. single-instance lock — вторая копия фокусирует существующее окно;
 *   2. убить висящие слушатели :3000 и :8188 (осиротевшие прошлые сессии);
 *   3. поднять web-сервер (server.js) дочерним процессом — на Node самого
 *      Electron (ELECTRON_RUN_AS_NODE=1), системный Node для рантайма не нужен;
 *   4. поднять ComfyUI (python_embeded) с флагами VRAM из config/config.ini;
 *   5. дождаться ответа :3000 и открыть окно на /splash — заставка сама
 *      ждёт готовности ComfyUI (/api/comfy/health) и входит в студию;
 *   6. закрытие окна = выход из приложения = taskkill /T /F деревьев
 *      server.js и ComfyUI (вместе с их дочерними LLM/upscale-процессами).
 *
 * Запуск: node_modules\.bin\electron electron\main.js (скрипт `npm run desktop`,
 * либо автоматически из start.bat — там же фолбэк на старый браузерный режим).
 */
// (правка 1265) clipboard/nativeImage — копия кадра в системный буфер обмена
const { app, BrowserWindow, Menu, MenuItem, dialog, shell, ipcMain, session, clipboard, nativeImage } = require('electron')
const { spawn, spawnSync } = require('node:child_process')
const { existsSync, readFileSync, mkdirSync, writeFileSync, appendFileSync, statSync } = require('node:fs')
const fsPromises = require('node:fs').promises
const path = require('node:path')
const util = require('node:util')
// (правка 866) само-восстановление студийных custom_nodes (см. scripts/sync_custom_nodes.js)
const { syncStudioNodes, syncCorePatches, syncVhsPatches, pruneObsoleteFiles, resolveComfyCore } = require('../scripts/sync_custom_nodes')

const APP_ROOT = path.resolve(__dirname, '..')
const PORT = 3000
const COMFY_PORT = 8188
const CONFIG_INI = path.join(APP_ROOT, 'config', 'config.ini')
const COMFY_ROOT = resolveComfyRoot()
// (правка 905) каталог ядра ComfyUI: плоская раскладка (0.44+) — сам
// COMFY_ROOT, старая — COMFY_ROOT\ComfyUI. Резолвится на старте ComfyUI
// (resolveComfyCore), а не при загрузке модуля: при первом запуске ядро
// может ещё не быть установлено (Electron сам запускает install.ps1).
const COMFY_PY = path.join(COMFY_ROOT, 'python_embeded', 'python.exe')
const ICON = path.join(__dirname, 'icons', 'icon.ico')

/* (правка 748) Файл машиночитаемого статуса установки зависимостей:
 * пишет install.ps1 (шаги 1-9) и мы сами (done/error). Заставка читает
 * его через /api/setup-status и показывает «шаг N/9» вместо вечного
 * «Идёт загрузка ComfyUI…». */
const SETUP_STATUS = path.join(APP_ROOT, '.install-cache', 'setup_status.json')

function resolveComfyRoot() {
  let configured = ''
  try {
    if (existsSync(CONFIG_INI)) {
      let section = ''
      for (const line of readFileSync(CONFIG_INI, 'utf8').split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue
        const sectionMatch = /^\[([^\]]+)\]$/.exec(trimmed)
        if (sectionMatch) {
          section = sectionMatch[1].toLowerCase()
          continue
        }
        const eq = trimmed.indexOf('=')
        if (section === 'comfy' && eq > 0 && trimmed.slice(0, eq).trim().toLowerCase() === 'comfy_dir') {
          configured = trimmed.slice(eq + 1).trim().replace(/"/g, '')
          break
        }
      }
    }
  } catch { /* использовать env/default */ }
  const raw = configured || (process.env.COMFY_ROOT || '').trim() || defaultComfyRootName()
  const primary = path.resolve(APP_ROOT, raw)
  // (правка 905) путь мог указать в несуществующую папку (переименование
  // ComfyUI-Easy-Install -> ComfyUI): ищем установку под известными именами.
  if (existsSync(primary)) return primary
  for (const name of ['ComfyUI', 'ComfyUI-Easy-Install']) {
    const p = path.join(APP_ROOT, name)
    if (existsSync(p)) return p
  }
  return primary
}

/* (правка 905) Папка бэкенда по умолчанию — ComfyUI. Установки, сделанные до
 * переименования, подхватывают старую ComfyUI-Easy-Install. */
function defaultComfyRootName() {
  const flat = path.join(APP_ROOT, 'ComfyUI')
  const legacy = path.join(APP_ROOT, 'ComfyUI-Easy-Install')
  if (!existsSync(flat) && existsSync(legacy)) return 'ComfyUI-Easy-Install'
  return 'ComfyUI'
}

/* ── (правка 567) Захват консоли ────────────────────────────────
 * Весь вывод server.js, ComfyUI и самого Electron копится в кольцевой
 * буфер (для панели «Консоль» в UI) И дублируется в реальную консоль
 * (свёрнутое окно start.bat) — ничего не теряется.
 * Кэп: 2 МБ текста, обрезаем по границе строки.
 *
 * (правка 588) Протокол ОПЕРАЦИЙ вместо сырого текста: ComfyUI/tqdm
 * печатает прогресс генерации ОДНИМ \r (возврат каретки без \n) — настоящая
 * консоль при этом ПЕРЕЗАПИСЫВАЕТ строку на месте. Раньше каждый шаг
 * добавлялся новой строкой — стена «0%|…| 1/6», «0%|…| 2/6»… нечитаема.
 * Теперь вывод детей проходит через терминальный ассемблер (см.
 * makeConsoleWriter): \n → операция 'a' (дописать), одиночный \r → 'r'
 * (записать текст с НАЧАЛА последней строки, затирая старое — ровно как
 * в консоли Windows; tqdm сам дописывает пробелы, чтобы затирать хвост).
 * Буфер и UI применяют операции одинаково → «Сохранить лог» тоже чистый. */
const CONSOLE_MAX = 2_000_000
let consoleBuf = ''
/** Очередь операций для UI: ['a'|'r', text][]. */
let consolePend = []
let consoleTimer = null

/**
 * (правка 716) Флаг штатного выхода. Объявлен ВВЕРХУ файла: раньше он
 * объявлялся ниже по модулю (let quitting = false), и обработчик
 * server.on('exit') ссылался на него в TDZ-зоне. Работало только потому,
 * что обработчик регистрировался после достижения объявления, — любой
 * рефакторинг (или exit во время инициализации модуля) давал
 * ReferenceError ВНУТРИ обработчика: без диалога и без app.quit() —
 * зависший процесс Electron без окна.
 */
let quitting = false

// (правка 804) Однократный «заход на сброс хранилища» при выходе: первый
// before-quit отменяется ради flushStorageData(), второй — обычный путь.
let storageFlushDone = false

/**
 * (правка 795) Флаг «применяем обновление». Ставится в ipc h3:apply-update
 * перед app.quit(). Нужен потому, что before-quit вызывает killAncestorCmd(),
 * который бьёт taskkill /T /F по cmd-родителю — а апдейтер (PowerShell),
 * порождённый нами же, остаётся в ЭТОМ ДЕРЕВЕ (detached:true не разрывает
 * связь родитель-потомок для taskkill /T) и погибал на старте, не успев
 * написать ни строки в .update\apply_update.log. При applyingUpdate
 * родительский cmd не трогаем: его снимает сам apply_update.ps1 (WaitPids).
 */
let applyingUpdate = false

function consoleBroadcast() {
  if (consoleTimer) return
  consoleTimer = setTimeout(() => {
    consoleTimer = null
    if (!consolePend.length || !win || win.isDestroyed()) { consolePend = []; return }
    const ops = consolePend
    consolePend = []
    win.webContents.send('h3:console-append', ops)
  }, 400)
}

/** Применить операцию к текстовому буферу (consoleBuf и UI применяют одно и то же). */
function applyConsoleOp(buf, op, text) {
  if (op === 'r') {
    const nl = buf.lastIndexOf('\n')
    const oldLine = buf.slice(nl + 1)
    // Хвост старой строки затираем пробелами (EL, clear-to-line-end): если
    // новая строка короче, остатки прошлого состояния не «просвечивают».
    const pad = oldLine.length > text.length ? ' '.repeat(oldLine.length - text.length) : ''
    return buf.slice(0, nl + 1) + text + pad
  }
  return buf + text
}

function pushConsoleOp(op, str) {
  consoleBuf = applyConsoleOp(consoleBuf, op, str)
  if (consoleBuf.length > CONSOLE_MAX) {
    const nl = consoleBuf.indexOf('\n', consoleBuf.length - CONSOLE_MAX)
    consoleBuf = nl >= 0 ? consoleBuf.slice(nl + 1) : consoleBuf.slice(-CONSOLE_MAX)
  }
  consolePend.push([op, str])
  consoleBroadcast()
}

function appendConsole(str, tee = true) {
  // tee=false — строка уже выведена в реальную консоль другим путём
  // (патч console.log ниже пишет через orig.log сам) — не дублируем.
  // (правка 573) ПОЛНОСТЬЮ отключаем запись в process.stdout — при скрытом
  // запуске (start_hidden.vbs) stdout — это pipe, и запись в него вызывает
  // EPIPE (broken pipe). Логи сохраняются только в буфер для UI.
  // if (tee && process.stdout.isTTY) {
  //   try { process.stdout.write(str) } catch { /* ignore */ }
  // }
  pushConsoleOp('a', str)
}

/* (правка 588) Терминальный ассемблер строк одного потока ребёнка:
 * копит неполный хвост между чанками, режет поток по \n и \r и эмитит
 * операции. Семантика — как курсор в консоли: одиночный \r означает, что
 * СЛЕДУЮЩИЙ сегмент пишется с начала строки (операция 'r' — перезапись
 * с затиранием хвоста). Одиночный \r в САМОМ конце чанка придерживается
 * (до следующего чанка неизвестно, \r\n это или перезапись строки). */
function makeConsoleWriter() {
  let carry = ''
  let atLineStart = false
  const flush = (seg, withNewline) => {
    if (atLineStart) {
      pushConsoleOp('r', seg)
      atLineStart = false
    } else {
      pushConsoleOp('a', seg)
    }
    if (withNewline) pushConsoleOp('a', '\n')
  }
  return (chunkStr) => {
    carry += chunkStr
    let i = 0
    while (i < carry.length) {
      const nl = carry.indexOf('\n', i)
      const cr = carry.indexOf('\r', i)
      if (nl === -1 && cr === -1) break // неполная строка — ждём продолжения
      if (cr !== -1 && (nl === -1 || cr < nl)) {
        if (cr + 1 >= carry.length) break // \r в конце чанка: ждём следующий
        if (carry[cr + 1] === '\n') {
          flush(carry.slice(i, cr), true) // \r\n — обычный конец строки
          i = cr + 2
        } else {
          flush(carry.slice(i, cr), false) // одиночный \r: дальше — с начала строки
          atLineStart = true
          i = cr + 1
        }
      } else {
        flush(carry.slice(i, nl), true) // \n без \r
        i = nl + 1
      }
    }
    carry = carry.slice(i)
  }
}

/* Свои логи ([desktop] …) — тоже в буфер: «вообще вся информация».
 * orig.log выводит в реальную консоль, appendConsole — без tee (без дубля). */
{
  const fmt = (a) => a.map((x) => (typeof x === 'string' ? x : util.inspect(x))).join(' ')
  // (правка 571) Не вызываем оригинальный console.log/warn/error — он пишет
  // в process.stdout, который при скрытом запуске (start_hidden.vbs) может
  // быть «broken pipe» (EPIPE). appendConsole сам пишет в буфер и в UI.
  console.log = (...a) => { appendConsole(fmt(a) + '\n', false) }
  console.warn = (...a) => { appendConsole('[warn] ' + fmt(a) + '\n', false) }
  console.error = (...a) => { appendConsole('[error] ' + fmt(a) + '\n', false) }
}
appendConsole(`[desktop] MiniMax H3 Studio — захват консоли запущен (${new Date().toISOString()})\n`)

/* ── Дочерние процессы (убиваются при выходе) ── */
const children = new Set()
/** (правка 950) Текущий процесс ComfyUI — нужен для перезапуска из UI. */
let comfyChild = null

/* (правка 587) ComfyUI/python на Windows часто пишет в консоль в OEM-кодировке
 * (cp866) — toString('utf8') даёт кракозябры в панели «Консоль». Если
 * UTF-декодировка содержит U+FFFD (битые последовательности), пробуем IBM866
 * (TextDecoder с полным ICU, Node 22+ / Electron 44). */
let ibm866Decoder = null
function decodeChildOutput(d) {
  const s = d.toString('utf8')
  if (!s.includes('\uFFFD')) return s
  try {
    if (!ibm866Decoder) ibm866Decoder = new TextDecoder('ibm866')
    return ibm866Decoder.decode(d)
  } catch { return s }
}

function spawnChild(cmd, args, opts = {}) {
  const c = spawn(cmd, args, {
    cwd: APP_ROOT,
    // (правка 567) pipe + захват в буфер «Консоли» (appendConsole сам
    // дублирует в реальную консоль) — inherit рендереру недоступен.
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    ...opts,
  })
  // (правка 587) Асинхронная ошибка spawn (ENOENT и т.п.) без обработчика
  // 'error' роняла весь main-процесс вместо понятного сообщения.
  c.on('error', (err) => {
    appendConsole(`[desktop] не удалось запустить процесс (${cmd}): ${err.message}\n`)
    children.delete(c)
  })
  // (правка 588) Каждый поток — со СВОИМ ассемблером строк (неполный хвост
  // одного потока не должен склеиваться с чужим чанком).
  const writeOut = makeConsoleWriter()
  const writeErr = makeConsoleWriter()
  c.stdout.on('data', (d) => writeOut(decodeChildOutput(d)))
  c.stderr.on('data', (d) => writeErr(decodeChildOutput(d)))
  children.add(c)
  c.on('exit', () => children.delete(c))
  return c
}

/** Убить дерево процесса (сам процесс + все дочерние — LLM/upscale и т.п.).
 *  taskkill /T /F — как в llm-runner: надёжнее child.kill() на Windows. */
function killTree(pid) {
  if (!pid) return
  try {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
  } catch { /* уже мёртв */ }
}

/** Имя образа процесса по PID («node.exe» / «python.exe» / …), '' если не нашли.
 *  (правка 587) Проверка владельца перед taskkill порта. */
function processImageName(pid) {
  try {
    const out = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
      encoding: 'utf8', windowsHide: true,
    }).stdout || ''
    const m = /^"([^"]+\.exe)"/i.exec(out.trim())
    return m ? m[1].toLowerCase() : ''
  } catch { return '' }
}

/** Убить слушателей TCP-порта (осиротевшие прошлые сессии).
 *  (правка 561) Порт из start.bat: ДВА литеральных фильтра подряд —
 *  `:port ` в начале поля адреса И «LISTENING». Одиночный findstr-матч
 *  по подстроке ловил бы ESTABLISHED-соединения браузера/node и taskkill
 *  убивал бы чужие процессы. taskkill по PID пулинг-сокетов не трогает.
 *  (правка 587) Владелец-фильтр: убиваем только node/python/electron —
 *  постороннее приложение, случаем занявшее порт 3000/8188 (IIS, свой
 *  сервис, браузер), больше не убивается молча. */
const KILLABLE_IMAGES = new Set(['node.exe', 'python.exe', 'pythonw.exe', 'electron.exe'])
function killPortListeners(port) {
  let out = ''
  try {
    out = spawnSync('netstat', ['-aon'], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).stdout || ''
  } catch { return }
  const needle = `:${port}`
  const pids = new Set()
  for (const line of out.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/)
    if (parts.length >= 5 && parts[3] === 'LISTENING') {
      const local = parts[1] || ''
      // локальный адрес вида 0.0.0.0:3000 / [::]:3000 / 127.0.0.1:3000
      if (local.endsWith(needle)) pids.add(parts[4])
    }
  }
  for (const pid of pids) {
    if (Number(pid) === process.pid) continue // себя не убиваем
    const image = processImageName(pid)
    // (правка 716) Fail-SAFE, а не fail-open. Раньше проверка была
    // `if (image && !KILLABLE_IMAGES.has(image))` — при ПУСТОМ image
    // (процесс уже завершился: tasklist печатает локализованное
    // «INFO: No tasks are running…», которое не подпадает под regex;
    // либо tasklist не сработал) защита пропускалась и PID убивался
    // БЕЗУСЛОВНО — ровно тот случай, который комментарий выше обещает
    // не трогать (чужое приложение, случайно занявшее порт).
    if (!image) {
      console.log(`[desktop] слушатель порта ${port} (PID ${pid}) — владелец не определён, не убиваем`)
      continue
    }
    if (!KILLABLE_IMAGES.has(image)) {
      console.log(`[desktop] слушатель порта ${port} (PID ${pid}, ${image}) — не наш процесс, не трогаем`)
      continue
    }
    try {
      spawnSync('taskkill', ['/PID', pid, '/F'], { windowsHide: true })
      console.log(`[desktop] убит слушатель порта ${port}: PID ${pid} (${image})`)
    } catch { /* ignore */ }
  }
}

/* ── config.ini → флаги ComfyUI (порт правки 551 из start.bat) ── */
// (правка 1080 → 1081) Таблица «флаг ↔ минимальная версия ядра» и сборка
// аргументов живут в scripts/comfy-launch-args.js: их исполняет
// scripts/check-comfy-sync.mjs, потому что inline-версия в этом файле уже
// роняла приложение на старте («branch is not defined» после переименования
// переменной), а `node --check` таких ошибок не видит.
const { comfyCoreVersion, comfyFlags } = require('../scripts/comfy-launch-args')

function parseIniVram() {
  // (правки 1131, 1141, 1143) Заводские значения 2/1 — те же, что в
  // app-config.ts и config.ini. Здесь они используются только если файла
  // конфига нет вовсе.
  const v = { reserveGb: '2', dynamicVram: '1', asyncOffload: '0', vramHeadroom: '1', fastDisk: 'auto' }
  if (!existsSync(CONFIG_INI)) return v
  let text = ''
  try {
    text = readFileSync(CONFIG_INI, 'utf8')
  } catch { return v }
  const grab = (key) => {
    for (const line of text.split(/\r?\n/)) {
      if (line.trim().toLowerCase().startsWith(key + '=')) {
        return line.slice(line.indexOf('=') + 1).trim().replace(/"/g, '')
      }
    }
    return undefined
  }
  // первый матч выигрывает (дубли ключей от старых конфигов), /b-семантика bat
  const num = (raw, dflt, re) => (raw !== undefined && re.test(raw) ? raw : dflt)
  // (правка 814) Заводские значения — 1/0, как в app-config.ts и config.ini.
  // Раньше здесь стояли старые дефолты 3 и 2: ключа нет → Electron запускал
  // ComfyUI с завышенными резервами, и поведение расходилось с интерфейсом
  // (в настройках показывалось 1, а генерация резервировала больше).
  // (правка 1141) headroom 1: без него Refine «Частями» забивает VRAM до
  // предела и aimdo зависает. В простом бюджете он больше не дублируется.
  // «1+1» отнимал у генерации лишний гигабайт.
  v.reserveGb = num(grab('reserve_gb'), '2', /^[0-9][0-9.]*$/)
  v.dynamicVram = num(grab('dynamic_vram'), '1', /^[01]$/)
  v.asyncOffload = num(grab('async_offload'), '0', /^[01]$/)
  // (правка 1073) pinned memory — отдельный ключ, больше не выключается вместе
  // с async_offload. Без него DynamicVRAM (comfy-aimdo) лишается host-кэша
  // весов: comfy/model_management.pinned_hostbuf_size() при
  // --disable-pinned-memory даёт 0, и модель (w6a8 = 14,8 ГБ) при каждом шаге
  // перечитывается с диска.
  // (правка 1119) pinned_memory=0 по умолчанию, как в config.ini: меньше
  // занятой RAM и без падений 1450/1453 на pinned-аллокациях. 1 включают
  // осознанно, если модель не грузится.
  v.pinnedMemory = num(grab('pinned_memory'), '0', /^[01]$/)
  // (правка 1077) nvml_pressure=1|0 — учитывать ли aimdo чужие процессы в VRAM
  // (флаг ядра --disable-nvml-pressure). На 12 ГБ это второй по влиянию рычаг
  // после pinned: с pressure aimdo отдаёт весам меньше половины карты.
  v.nvmlPressure = num(grab('nvml_pressure'), '1', /^[01]$/)
  v.vramHeadroom = num(grab('vram_headroom'), '1', /^[0-9][0-9.]*$/)
  // (правка 1029) fast_disk=auto|1|0: ComfyUI по умолчанию сам считает
  // fast только NVMe; на SATA SSD auto даёт false. 1 = --fast-disk,
  // 0 = --disable-fast-disk.  auto — не передаём флаг.
  v.fastDisk = num(grab('fast_disk'), 'auto', /^(?:auto|0|1)$/)
  return v
}

function startComfy() {
  if (!existsSync(COMFY_PY)) {
    console.log('[desktop] ComfyUI не найден — режим frontend-only (генерация недоступна)')
    return null
  }
  const v = parseIniVram()
  // (правка 866) Синхронизация студийных custom_nodes до старта Python: install.ps1
  // ставил их только при установке, внутрипрограммный апдейт ComfyUI не трогает —
  // у обновившихся юзеров воркфлоу падал с HTTP 400 missing_node_type
  // (MiniMaxStudioLoop, 7.1.11). Фикс едет внутри апдейт-зипа и срабатывает при
  // первом запуске после обновления, переустановка не нужна.
  try {
    for (const name of syncStudioNodes(APP_ROOT, COMFY_ROOT)) {
      appendConsole(`[desktop] студийная нода обновлена в ComfyUI: ${name}\n`)
    }
  } catch (err) {
    console.log(`[desktop] синхронизация custom_nodes не удалась: ${err && err.message ? err.message : err}`)
  }
  // (правка 901) То же для патчей ядра: внутрипрограммный апдейт не трогает
  // ComfyUI, и новая нода MiniMaxH3AddGuide (второй выход latent) не доезжала —
  // аудио-гайд падал с HTTP 400 / IndexError при валидации воркфлоу.
  try {
    for (const rel of syncCorePatches(APP_ROOT, COMFY_ROOT)) {
      appendConsole(`[desktop] патч ядра ComfyUI обновлён: ${rel}\n`)
    }
  } catch (err) {
    console.log(`[desktop] синхронизация патчей ядра не удалась: ${err && err.message ? err.message : err}`)
  }
  // (правка 917) Патч VideoHelperSuite: беззвучное видео в 0.44 роняло задание на
  // ноде-загрузчике (ядро обходит выходы через PromptModelTracker, ленивое аудио
  // VHS бросает «VHS failed to extract audio»). Доезжает до юзера без переустановки.
  try {
    for (const rel of syncVhsPatches(APP_ROOT, COMFY_ROOT)) {
      appendConsole(`[desktop] патч VideoHelperSuite обновлён: ${rel}\n`)
    }
  } catch (err) {
    console.log(`[desktop] синхронизация патча VHS не удалась: ${err && err.message ? err.message : err}`)
  }
  // (правка 1080 → 1081) Флаги собирает scripts/comfy-launch-args.js (его
  // исполняет check-comfy-sync): у откатного ядра 0.33 нет --disable-fast-disk,
  // и argparse упал бы на нём с «unrecognized arguments» — ComfyUI не стартовал
  // бы вовсе.
  const coreDir = resolveComfyCore(COMFY_ROOT)
  const coreVer = comfyCoreVersion(coreDir)
  const { flags, skipped } = comfyFlags(v, coreVer)
  const args = ['-I', path.join(coreDir, 'main.py'), ...flags]
  for (const flag of skipped) {
    appendConsole(`[desktop] ядро ComfyUI ${coreVer || '?'} не понимает флаг ${flag} — не передаём\n`)
  }
  console.log(`[desktop] ComfyUI: ${args.join(' ')}`)
  const child = spawnChild(COMFY_PY, args)
  // (правка 950) держим ссылку для «Перезапустить ComfyUI» из «Консоли»
  comfyChild = child
  child.on('exit', () => {
    if (comfyChild === child) comfyChild = null
  })
  return child
}

/* ── (правка 748) Первый запуск: зависимости не установлены ──────
 * Если python_embeded нет (пользователь снял галку «установить
 * зависимости» в инсталляторе или скачивание оборвалось), приложение
 * само запускает install.ps1 СКРЫТО (windowsHide — без консоли) и ждёт.
 * install.ps1 пишет каждый шаг в .install-cache\setup_status.json,
 * заставка показывает «Установка компонентов: [N/9] …». ComfyUI
 * поднимается только после успешного завершения установки.
 * Если установщик уже запущен снаружи (install.bat из ПУСКа или прошлый
 * запуск) — второй не поднимаем, просто следим за статус-файлом. */
const POWERSHELL = path.join(process.env.SystemRoot || 'C:\\Windows',
  'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

function readSetupStatus() {
  try {
    /* (правка 942) раздутый статус-файл не парсим и чиним: 256 КБ для JSON из
       ~10 полей — с огромным запасом, а вживую из-за бага heartbeat он вырос до
       1,6 ГБ и читался бы в интерфейс вечность. Установщик перепишет его на
       следующем шаге. */
    const sz = statSync(SETUP_STATUS)
    if (sz.size > 262_144) {
      appendConsole(`[desktop] setup_status.json слишком большой (${Math.round(sz.size / 1024)} КБ) — удаляю, установщик перепишет\n`)
      try { require('node:fs').rmSync(SETUP_STATUS, { force: true }) } catch { /* ignore */ }
      return null
    }
    return JSON.parse(readFileSync(SETUP_STATUS, 'utf8'))
  } catch {
    return null
  }
}

function writeSetupStatus(state, step, total, title, hint) {
  try {
    mkdirSync(path.dirname(SETUP_STATUS), { recursive: true })
    const prev = readSetupStatus() || {}
    writeFileSync(SETUP_STATUS, JSON.stringify({
      state, step, total, title,
      /* (правка 941) hint — что делать пользователю, log — где подробности.
         install.ps1 пишет их сам; Electron дописывает финальный статус и терять
         их не должен, иначе на заставке остаётся только «код N». */
      hint: hint || prev.hint || '',
      log: path.join(APP_ROOT, 'install.log'),
      speed: 0,
      detail: '',
      pid: process.pid,
      ts: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    }), 'utf8')
  } catch (err) {
    console.log(`[desktop] не удалось записать статус установки: ${err && err.message ? err.message : err}`)
  }
}

/** Статус «установка идёт» актуален? (устаревший = упавший установщик) */
function statusIsLive(st) {
  if (!st || st.state !== 'running') return false
  const ts = Date.parse(st.ts || '')
  return Number.isFinite(ts) && Date.now() - ts < 12 * 60 * 1000
}

async function runSetupIfNeeded() {
  if (existsSync(COMFY_PY)) return true
  const ps1 = path.join(APP_ROOT, 'install', 'install.ps1')

  const st = readSetupStatus()
  if (statusIsLive(st)) {
    appendConsole(`[desktop] установка уже идёт (PID ${st.pid}) — жду её завершения\n`)
    return await waitForExternalSetup()
  }
  if (!existsSync(ps1)) {
    writeSetupStatus('error', 0, 9, 'Не найден install\\install.ps1',
      'Файл установки потерян из папки программы: обновите студию или переустановите её.')
    return false
  }

  appendConsole('[desktop] зависимости не установлены — запускаю установку (скрыто)\n')
  writeSetupStatus('running', 0, 9, 'Запуск установки зависимостей…',
    'Дальше установщик сам покажет шаги 1-9; это один раз, окно можно свернуть.')
  const inst = spawnChild(POWERSHELL, [
    '-NoProfile', '-NoLogo', '-ExecutionPolicy', 'Bypass',
    '-File', ps1, '-Root', APP_ROOT, '-NoPause',
  ])
  const code = await new Promise((resolve) => inst.on('exit', (c) => resolve(c)))
  if (quitting) return false
  /* (правка 941) install.ps1 сам записал финальный статус с настоящей причиной,
     подсказкой и путём к логу — не затираем его своим «код N». */
  const fin = readSetupStatus()
  if (code === 0 && existsSync(COMFY_PY)) {
    if (!fin || fin.state !== 'done') writeSetupStatus('done', 9, 9, 'Установка завершена')
    return true
  }
  if (!fin || fin.state !== 'error') {
    writeSetupStatus('error', 0, 9, `Установка завершилась с ошибкой (код ${code})`,
      'Открой install.log и найди строку [ERROR] — там причина. Повторный запуск продолжает установку с того же места.')
  }
  return false
}

/** Ждём внешнего установщика: пока статус «running» и живой — ждём. */
async function waitForExternalSetup() {
  while (!quitting) {
    await new Promise((r) => setTimeout(r, 5000))
    const st = readSetupStatus()
    if (statusIsLive(st)) continue
    if (st && st.state === 'done') return existsSync(COMFY_PY)
    return false
  }
  return false
}

function startWebServer() {
  // Node самого Electron: ELECTRON_RUN_AS_NODE превращает electron.exe в
  // обычный node — системный Node для рантайма не нужен (нужен только для
  // npm install/build, что делает start.bat до запуска окна).
  return spawnChild(process.execPath, [path.join(APP_ROOT, 'server.js')], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      NODE_ENV: 'production',
      // (правка 587) Родитель-страж: server.js проверяет этот PID каждые 5 с
      // и сам завершается (со своими питон-детьми через exit-хуки раннеров),
      // если Electron умер и его before-quit-очистка не выполнилась.
      MINIMAX_PARENT_PID: String(process.pid),
    },
  })
}

/** Ждать ответа HTTP от web-сервера (splash отдаётся сразу после старта). */
async function waitHttp(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) })
      if (res.ok) return true
    } catch { /* ещё не поднялся */ }
    await new Promise((r) => setTimeout(r, 500))
  }
  return false
}

/* ── Окно ── */
let win = null

/* (правка 790) Дочерний web-сервер (server.js) — PID нужен apply_update.ps1,
 * чтобы дождаться полной остановки приложения перед заменой файлов. */
let webServerChild = null

/* (правка 563) Кнопки окна из рендерера (preload → IPC): свои HTML-кнопки
 * в DesktopTitleBar вместо нативных. */
ipcMain.on('h3:window-minimize', () => win?.minimize())
ipcMain.on('h3:window-maximize-toggle', () => {
  if (!win) return
  if (win.isMaximized()) win.unmaximize()
  else win.maximize()
})
ipcMain.on('h3:window-close', () => win?.close())

/* (правка 868) «Просмотр на весь экран (F)» во вкладке «Монтаж»: CSS-оверлей
 * покрывает только вьюпорт окна, а таскбар (в Win11 в частности) maximized-окно
 * не пускает поверх себя. В Electron просим настоящий window.setFullScreen —
 * таскбар скрывается; рендерер синхронизируется через
 * 'h3:window-fullscreen-changed' (внешний выход из фулскрина тоже гасит оверлей). */
ipcMain.on('h3:window-fullscreen', (_e, on) => {
  if (win) win.setFullScreen(Boolean(on))
})

/* (правка 567) Панель «Консоль»: полный буфер + сохранение в файл
 * через нативный диалог выбора места. */
ipcMain.handle('h3:console-get', () => consoleBuf)
ipcMain.handle('h3:console-save', async (_e, text) => {
  if (typeof text !== 'string' || !text.length) return { ok: false, error: 'Пустой лог' }
  try {
    const r = await dialog.showSaveDialog(win, {
      title: 'Сохранить лог консоли',
      defaultPath: `h3-studio-console-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.txt`,
      filters: [{ name: 'Текстовый файл', extensions: ['txt'] }],
    })
    if (r.canceled || !r.filePath) return { ok: false, canceled: true }
    await fsPromises.writeFile(r.filePath, text, 'utf8')
    console.log(`[desktop] лог консоли сохранён: ${r.filePath}`)
    return { ok: true, path: r.filePath }
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) }
  }
})

/* (правка 1178) «Сохранить стоп-кадр» из видеоплеера. Рендерер снимает текущий
 * кадр <video> в canvas и присылает его data: URL; мы показываем нативный
 * диалог «Сохранить как» и пишем файл КУДА ПОПРОСИЛ пользователь, а не в
 * папку студии (именно этого просили: «окно выбора куда сохранить на ПК»).
 * Ограничители: только JPEG data-URL и вменяемый размер — обработчик вызывает
 * сам рендерер, а он в студии свой, но защищаемся на всякий случай. */
ipcMain.handle('h3:save-image', async (_e, payload) => {
  const dataUrl = payload && typeof payload.dataUrl === 'string' ? payload.dataUrl : ''
  const PREFIX = 'data:image/jpeg;base64,'
  if (!dataUrl.startsWith(PREFIX)) return { ok: false, error: 'нет данных кадра (JPEG)' }
  // 24 МБ base64 ≈ 18 МБ JPEG'а — кадр 4K с запасом; всё больше считаем мусором.
  if (dataUrl.length > 24 * 1024 * 1024) return { ok: false, error: 'кадр слишком большой' }
  try {
    // Имя по умолчанию: из исходника видео + позиция кадра. Сепараторы пути
    // вырезаем — defaultPath не должен утащить диалог в чужую папку.
    let name = String((payload && payload.name) || 'frame.jpg')
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
      .slice(0, 180)
    if (!/\.jpe?g$/i.test(name)) name += '.jpg'
    const r = await dialog.showSaveDialog(win, {
      title: 'Сохранить стоп-кадр',
      defaultPath: name,
      filters: [{ name: 'Изображение JPEG', extensions: ['jpg', 'jpeg'] }],
    })
    if (r.canceled || !r.filePath) return { ok: false, canceled: true }
    const buf = Buffer.from(dataUrl.slice(PREFIX.length), 'base64')
    await fsPromises.writeFile(r.filePath, buf)
    console.log(`[desktop] стоп-кадр сохранён: ${r.filePath} (${buf.length} байт)`)
    return { ok: true, path: r.filePath }
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) }
  }
})

/* (правка 1265) «Копировать кадр/картинку» — Ctrl+C в просмотрщике. Рендерер
 * снимает кадр <video> или <img> в canvas и присылает PNG data URL; мы кладём
 * его в СИСТЕМНЫЙ буфер обмена. Именно через clipboard.writeImage, а не через
 * буфер рендерера: так картинка уходит в Telegram/Paint/проводник как настоящий
 * образ, а не как файл или HTML-текст.
 * PNG, а не JPEG: это единственный формат, который стабильно принимают
 * потребители буфера на Windows, и он без потерь качества. */
ipcMain.handle('h3:copy-image', async (_e, payload) => {
  const dataUrl = payload && typeof payload.dataUrl === 'string' ? payload.dataUrl : ''
  const PREFIX = 'data:image/png;base64,'
  // (правка 1353) Каждый отказ несёт код и строку в консоль: без этого Ctrl+C
  // в приложении умирал с голым «не удалось скопировать кадр», и не было видно,
  // какое звено цепочки отбилось (буфер занят, PNG пуст, writeImage кинул).
  const fail = (code, error) => {
    console.log(`[desktop] copy-image не сработал: ${code} — ${error}`)
    return { ok: false, code, error }
  }
  if (!dataUrl.startsWith(PREFIX)) return fail('no-png', 'нет данных кадра (PNG)')
  // 64 МБ base64 ≈ 48 МБ PNG: хватает и кадра 4K с шумом (10–15 МБ), и
  // апскейлнутого в 4K+ изображения; больше считаем мусором.
  if (dataUrl.length > 64 * 1024 * 1024) return fail('too-big', 'кадр слишком большой')
  try {
    const image = nativeImage.createFromDataURL(dataUrl)
    // Битый/пустой base64 nativeImage превращает в пустое изображение без
    // ошибки — проверяем сами, иначе тост скажет «скопировано», а в буфере пусто.
    if (image.isEmpty()) return fail('empty-png', 'не удалось прочитать PNG')
    clipboard.writeImage(image)
    const size = image.getSize()
    console.log(`[desktop] кадр скопирован в буфер обмена: ${size.width}×${size.height}`)
    return { ok: true, width: size.width, height: size.height }
  } catch (err) {
    return fail('write-failed', String(err && err.message ? err.message : err))
  }
})

/* (правка 950) «Перезапустить ComfyUI» из панели «Консоль». Единственное
 * лечение по-настоящему зависшего процесса: интеррапт и удаление из очереди
 * не помогают, если сэмплер встал внутри CUDA/C-вызова. Убиваем дерево
 * процессов ComfyUI (killTree — как before-quit), ждём освобождения порта и
 * запускаем заново через тот же startComfy(), затем ждём /system_stats. */
ipcMain.handle('h3:comfy-restart', async () => {
  if (quitting) return { ok: false, error: 'Приложение завершается' }
  if (!existsSync(COMFY_PY)) return { ok: false, error: 'ComfyUI не установлен (python_embeded не найден)' }
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const responds = async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${COMFY_PORT}/system_stats`, { signal: AbortSignal.timeout(3000) })
      return res.ok
    } catch { return false }
  }
  try {
    const old = comfyChild
    comfyChild = null
    if (old && old.pid) {
      console.log(`[desktop] перезапуск ComfyUI: останавливаю PID ${old.pid}`)
      appendConsole(`[desktop] перезапуск ComfyUI по кнопке: останавливаю PID ${old.pid}\n`)
      killTree(old.pid)
      const until = Date.now() + 15000
      while (Date.now() < until && await responds()) await sleep(300)
      if (await responds()) {
        return { ok: false, error: 'Старый ComfyUI не остановился за 15 с — закройте приложение и запустите снова' }
      }
    }
    console.log('[desktop] перезапуск ComfyUI: запускаю заново')
    appendConsole('[desktop] перезапуск ComfyUI по кнопке: запускаю заново\n')
    const child = startComfy()
    if (!child) return { ok: false, error: 'ComfyUI не запустился (python_embeded не найден)' }
    const deadline = Date.now() + 180_000
    while (Date.now() < deadline) {
      if (await responds()) {
        console.log('[desktop] ComfyUI перезапущен и отвечает')
        return { ok: true }
      }
      if (!comfyChild) return { ok: false, error: 'ComfyUI завершился сразу после запуска — подробности в «Консоли»' }
      await sleep(1000)
    }
    return { ok: false, error: 'ComfyUI не поднялся за 180 с — подробности в «Консоли»' }
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) }
  }
})

/* (правка 1080) Смена поколения ядра ComfyUI прямо из студии.
 *
 * Зачем: на картах 8-12 ГБ связка «ядро 0.44 + comfy-aimdo 0.6.0» не удерживает
 * веса в host-памяти и перечитывает модель с диска на каждом шаге; откатное
 * ядро 0.33.x с aimdo 0.4.13 такие разрешения и длины доводит до конца.
 *
 * Реализация — не свой «своп» папок, а существующий установщик: он уже умеет
 * менять ядро на другую версию (данные уходят в ComfyUI.keep и возвращаются
 * слиянием, при сбое — откат), проверяет контрольные суммы архива и ставит
 * Python-пины нового поколения. Ключ -SkipApp нужен, чтобы ремонт не трогал
 * node_modules/.next работающего приложения, -CoreRollback/-CoreCurrent —
 * чтобы выбрать поколение. Перед запуском обязательно убивается дерево
 * ComfyUI: python держит файлы ядра, и Move-Item не смог бы их перенести. */
let coreSwitchBusy = false
ipcMain.handle('h3:core-switch', async (_e, to) => {
  if (quitting) return { ok: false, error: 'Приложение завершается' }
  if (to !== 'rollback' && to !== 'current') return { ok: false, error: 'Неизвестное поколение ядра' }
  const ps1 = path.join(APP_ROOT, 'install', 'install.ps1')
  if (!existsSync(ps1)) {
    return { ok: false, error: 'Не найден install\\install.ps1 — смена ядра недоступна, обновите студию' }
  }
  if (coreSwitchBusy) return { ok: false, error: 'Смена ядра уже идёт' }
  const st = readSetupStatus()
  if (statusIsLive(st)) {
    return { ok: false, error: 'Установка или ремонт уже идут (шаг ' + (st.step || 0) + ') — дождитесь их окончания' }
  }
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const responds = async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${COMFY_PORT}/system_stats`, { signal: AbortSignal.timeout(3000) })
      return res.ok
    } catch { return false }
  }
  coreSwitchBusy = true
  try {
    // 1) остановить ComfyUI — иначе файлы ядра заняты и перенос не получится
    // (правка 1114) Прогресс смены ядра виден в настройках: перед каждым этапом
    // пишем статус в .install-cache\setup_status.json (его читает
    // /api/setup-status). Дальше по шагу 4/9 статус пишет сам установщик —
    // распаковка, замена файлов, база ассетов, Python-пины.
    writeSetupStatus('running', 1, 9,
      to === 'rollback' ? 'Откат ядра: останавливаю ComfyUI…' : 'Возврат ядра 0.44: останавливаю ComfyUI…',
      'Python держит файлы ядра — сначала гасим бэкенд, потом меняем файлы.')
    const old = comfyChild
    comfyChild = null
    if (old && old.pid) {
      appendConsole(`[desktop] смена ядра: останавливаю ComfyUI (PID ${old.pid})\n`)
      killTree(old.pid)
      const until = Date.now() + 20000
      while (Date.now() < until && await responds()) await sleep(300)
      if (await responds()) {
        return { ok: false, error: 'ComfyUI не остановился за 20 с — закройте студию и запустите установщик вручную' }
      }
    }
    // 2) канал ставим ДО запуска установщика: если ремонт оборвётся, следующая
    //    попытка (обычный запуск студии) продолжит в выбранную сторону
    try {
      const cfgDir = path.join(APP_ROOT, 'config')
      mkdirSync(cfgDir, { recursive: true })
      writeFileSync(path.join(cfgDir, 'comfy_core_channel.txt'), to, 'utf8')
    } catch (err) {
      console.log(`[desktop] не удалось записать канал ядра: ${err && err.message ? err.message : err}`)
    }
    const switchFlag = to === 'rollback' ? '-CoreRollback' : '-CoreCurrent'
    appendConsole(`[desktop] смена ядра ComfyUI: запускаю install\\install.ps1 ${switchFlag} -SkipApp\n`)
    writeSetupStatus('running', 1, 9,
      to === 'rollback' ? 'Откат ядра ComfyUI до 0.33…' : 'Возврат ядра ComfyUI 0.44…',
      'Меняется только ядро: модели, custom_nodes, user, output и input остаются на месте. Окно можно свернуть, не закрывайте его.')
    const inst = spawnChild(POWERSHELL, [
      '-NoProfile', '-NoLogo', '-ExecutionPolicy', 'Bypass',
      '-File', ps1, '-Root', APP_ROOT, '-NoPause', '-SkipApp', switchFlag,
    ])
    const code = await new Promise((resolve) => inst.on('exit', (c) => resolve(c)))
    const ok = code === 0
    appendConsole(`[desktop] смена ядра: установщик завершился с кодом ${code}\n`)
    // (правка 1114) Статус держим «running» до реального запуска бэкенда:
    // иначе карточка в настройках показывала «готово» ещё до старта ComfyUI.
    if (!ok) {
      writeSetupStatus('error', 9, 9,
        'Смена ядра не завершилась',
        'Подробности в install.log; можно запустить install.bat вручную или нажать кнопку ещё раз.')
      return { ok: false, error: `Установщик завершился с кодом ${code} — подробности в «Консоли» и install.log`, version: comfyCoreVersion(resolveComfyCore(COMFY_ROOT)) }
    }
    // 3) поднять ComfyUI заново (startComfy сам синхронизирует патчи того набора,
    //    который соответствует новой версии ядра)
    writeSetupStatus('running', 9, 9,
      'Запускаю ComfyUI на новом ядре…',
      'Обычно 20–60 с: загрузка модулей и sync патчей. Окно можно свернуть.')
    const child = startComfy()
    let up = false
    if (child) {
      const deadline = Date.now() + 240_000
      while (Date.now() < deadline) {
        if (await responds()) {
          up = true
          break
        }
        if (!comfyChild) break
        await sleep(1000)
      }
    }
    const ver = comfyCoreVersion(resolveComfyCore(COMFY_ROOT))
    // Раньше сюда возвращался ok даже когда ComfyUI не поднялся: UI писал
    // «ядро обновлено, ComfyUI перезапущен», а бэкенд лежал. Честно сообщаем.
    if (!up) {
      writeSetupStatus('error', 9, 9,
        'Ядро установлено, но ComfyUI не запустился',
        `Версия ${ver || '?'}: подробности в «Консоли».`)
      return { ok: false, error: `Ядро ${ver || '?'} установлено, но ComfyUI не поднялся за 240 с — подробности в «Консоли»`, version: ver }
    }
    writeSetupStatus('done', 9, 9,
      to === 'rollback' ? 'Ядро ComfyUI откатилось на 0.33' : 'Ядро ComfyUI вернулось на 0.44',
      'ComfyUI перезапущен на новом ядре; версия видна в баннере сверху.')
    return { ok: true, version: ver }
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) }
  } finally {
    coreSwitchBusy = false
  }
})

/* (правка 790) «Перезапустить и установить»: web-сервер уже разложил staged-
 * файлы в .update\staging и записал .update\armed.json. Здесь запускаем
 * install\apply_update.ps1 ПРЯМЫМ spawn (НЕ spawnChild!) — before-quit убивает
 * всё дерево children, а апдейтер обязан пережить выход Electron. На Windows
 * дочерний процесс переживает родителя сам, отдельный (detached) процесс для
 * этого не нужен — более того, powershell с detached вообще не стартует
 * (правка 797). Скрипт ждёт завершения перечисленных PID (Electron, web-сервер,
 * cmd-родитель), делает бэкап подменяемых файлов и при срыве откатывается из
 * .update\backup. */
/* (правка 796) Все шаги апдейтера пишутся в тот же .update\apply_update.log,
 * что и сам PowerShell-скрипт. Без этого сорванное обновление выглядело как
 * «ничего не произошло»: ни одной строки в логе, ни ошибки — spawn() падает
 * асинхронно (исключение не ловится try/catch), а процесс-апдейтер мог быть
 * убит ещё до первой строки своего лога. */
function updateDiag(msg) {
  try {
    const dir = path.join(APP_ROOT, '.update')
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    appendFileSync(path.join(dir, 'apply_update.log'),
      new Date().toISOString() + ' [electron] ' + msg + '\n')
  } catch { /* лог диагностики не важнее работы */ }
}

ipcMain.handle('h3:apply-update', () => {
  const armedFile = path.join(APP_ROOT, '.update', 'armed.json')
  let armed = null
  try {
    armed = JSON.parse(readFileSync(armedFile, 'utf8'))
  } catch { /* нет armed.json — применять нечего */ }
  if (!armed || !armed.version) return { ok: false, error: 'Обновление не подготовлено' }
  const staging = path.join(APP_ROOT, '.update', 'staging')
  if (!existsSync(staging)) return { ok: false, error: 'Папка staging не найдена — подготовка обновления потеряна' }
  const psScript = path.join(APP_ROOT, 'install', 'apply_update.ps1')
  if (!existsSync(psScript)) {
    updateDiag('apply_update.ps1 NOT FOUND: ' + psScript)
    return { ok: false, error: 'Файл установщика apply_update.ps1 не найден' }
  }

  const waitPids = [String(process.pid)]
  if (webServerChild && webServerChild.pid) waitPids.push(String(webServerChild.pid))
  // Скрытая cmd-оболочка от start_hidden.vbs/start.bat — родитель node-cli.
  if (process.ppid) waitPids.push(String(process.ppid))

  updateDiag('apply requested: version=' + armed.version +
    ' depsChanged=' + Boolean(armed.depsChanged) + ' waitPids=' + waitPids.join(','))

  const psArgs = [
    '-NoProfile',
    '-ExecutionPolicy', 'Bypass',
    '-WindowStyle', 'Hidden',
    '-File', psScript,
    '-Root', APP_ROOT,
    '-Version', String(armed.version),
    '-DepsChanged', String(Boolean(armed.depsChanged)),
    '-WaitPids', waitPids.join(','),
  ]

  try {
    /* (правка 798) Настоящая причина срыва: Electron (Chromium) держит свой
     * процесс в Windows Job Object с kill-on-close, и ЛЮБОЙ прямой потомок
     * (spawn/powershell) наследует этот job и умирает вместе с приложением —
     * на живой машине апдейтер успевал записать только «apply_update start»
     * и гиб, не заменив ни одного файла. Замер: ps в job (inJob=True),
     * живёт ровно 2 с = момент выхода Electron.
     * Обход: explorer.exe передаёт .vbs уже работающей оболочке, PowerShell
     * стартует вне job'а (inJob=False) и переживает выход приложения; проверено
     * полным проходом скрипта при закрытом Electron. Команда передаётся через
     * .update\apply_cmd.txt (UTF-16LE), сам .vbs окно не показывает. */
    const cmdFile = path.join(APP_ROOT, '.update', 'apply_cmd.txt')
    const vbsLauncher = path.join(APP_ROOT, 'install', 'run_apply_update.vbs')
    let updater = null
    let how = 'powershell'
    if (existsSync(vbsLauncher)) {
      try {
        const cmdLine = [POWERSHELL, ...psArgs]
          .map((a) => '"' + String(a).replace(/"/g, '""') + '"')
          .join(' ')
        writeFileSync(cmdFile, cmdLine, 'utf16le')
        updater = spawn('explorer.exe', [vbsLauncher], {
          cwd: APP_ROOT,
          stdio: 'ignore',
          windowsHide: true,
        })
        how = 'explorer+vbs'
      } catch (e) {
        updateDiag('explorer dispatch failed, falling back to direct spawn: ' + String(e && e.message ? e.message : e))
        updater = null
      }
    }
    if (!updater) {
      // Fallback (старый payload без run_apply_update.vbs): прямой запуск.
      // Работает, только если приложение не в job'е — лучше, чем ничего.
      updater = spawn(POWERSHELL, psArgs, {
        cwd: APP_ROOT,
        // (правка 797) detached — причина мгновенной «тихой» смерти powershell.
        stdio: 'ignore',
        windowsHide: true,
      })
    }
    // (правка 796) Ошибки spawn приходят АСИНХРОННО: без слушателя 'error'
    // приложение молча выходило, а апдейтер так и не стартовал.
    updater.on('error', (e) => updateDiag('updater spawn error: ' + (e && e.message ? e.message : String(e))))
    updater.on('exit', (code, signal) => updateDiag('updater exited: code=' + code + ' signal=' + signal))
    updater.unref()
    // (правка 795) Апдейтер живёт в нашем дереве процессов — запрещаем
    // before-quit убивать предка-cmd.exe вместе со всем деревом.
    applyingUpdate = true
    updateDiag('updater spawned: pid=' + updater.pid + ' via=' + how)
  } catch (err) {
    updateDiag('spawn threw: ' + String(err && err.message ? err.message : err))
    return { ok: false, error: String(err && err.message ? err.message : err) }
  }

  // Штатный выход: before-quit само убьёт сервер/ComfyUI/дочерние.
  quitting = true
  app.quit()
  return { ok: true }
})

function createWindow() {
  win = new BrowserWindow({
    width: 1600,
    height: 900,
    minWidth: 1200,
    minHeight: 700,
    backgroundColor: '#1c1c20', // фон до загрузки — без белой вспышки
    icon: ICON,
    title: 'MiniMax H3 Studio 7',
    autoHideMenuBar: true,
    show: false,
    // (правка 562/563) Свой окно-хром: нативный заголовок спрятан. Кнопки
    // свернуть/развернуть/закрыть рисует САМО приложение (DesktopTitleBar)
    // через preload-IPC — без фоновой плашки нативного titleBarOverlay,
    // на заставке только закрытие, в приложении все три.
    titleBarStyle: 'hidden',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  })
  // Настоящее десктоп-ощущение: без меню-бара (Alt показывать не нужно).
  Menu.setApplicationMenu(null)

  // Контекстное меню по правому клику (правка 779): в приложении контекстного
  // меню не было вообще — были недоступны «Вырезать/Копировать/Вставить» в
  // полях ввода; плюс «Сохранить картинку как…» для изображений (галерея).
  win.webContents.on('context-menu', (_event, params) => {
    const menu = new Menu()
    if (params.mediaType === 'image') {
      menu.append(new MenuItem({
        label: 'Сохранить картинку как…',
        click: () => { win.webContents.downloadURL(params.srcURL) },
      }))
      menu.append(new MenuItem({ type: 'separator' }))
    }
    if (params.isEditable) {
      menu.append(new MenuItem({ label: 'Вырезать', role: 'cut' }))
      menu.append(new MenuItem({ label: 'Копировать', role: 'copy' }))
      menu.append(new MenuItem({ label: 'Вставить', role: 'paste' }))
      menu.append(new MenuItem({ type: 'separator' }))
      menu.append(new MenuItem({ label: 'Выделить всё', role: 'selectAll' }))
    } else if (params.selectionText) {
      menu.append(new MenuItem({ label: 'Копировать', role: 'copy' }))
    }
    if (menu.items.length > 0) menu.popup()
  })

  // Заставка открывается в обычном размере (правка 565 — НЕ максимизируем
  // при показе). Окно разворачивается на весь экран только при входе в САМО
  // приложение (splash → /), т.е. когда ComfyUI готов и заставка ушла.
  win.once('ready-to-show', () => win.show())

  // (правка 565) Переход splash → '/': Next.js App Router ходит через
  // History API → событие did-navigate-in-page; полный переход (перезагрузка
  // уже в приложении) — did-navigate. Ловим оба, максимизируем один раз.
  let maximizedForApp = false
  const maximizeWhenApp = (_e, url) => {
    if (maximizedForApp || !win) return
    let pathname = ''
    try {
      pathname = new URL(url).pathname
    } catch { return }
    if (!pathname.startsWith('/splash')) {
      maximizedForApp = true
      win.maximize()
    }
  }
  win.webContents.on('did-navigate', maximizeWhenApp)
  win.webContents.on('did-navigate-in-page', maximizeWhenApp)

  // Внешние ссылки — в системный браузер; новых окон приложения не плодим.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url) && !url.includes(`127.0.0.1:${PORT}`) && !url.includes(`localhost:${PORT}`)) {
      // (правка 716) .catch обязателен: openExternal отклоняется, если ОС не
      // знает обработчика (нет браузера). Без обработчика это unhandled
      // rejection → падение main-процесса → осиротевший ComfyUI.
      void shell.openExternal(url).catch((err) => {
        console.log(`[desktop] не удалось открыть внешнюю ссылку: ${err && err.message ? err.message : err}`)
      })
    }
    return { action: 'deny' }
  })

  // (правка 716) Запрет навигации на посторонние origin. setWindowOpenHandler
  // покрывает только window.open()/target="_blank"; навигация основного фрейма
  // (location.href, <a href>, отправка формы, XSS) шла без ограничений, и
  // удалённая страница наследовала preload-мост (console.get() с локальными
  // путями, console.save(), управление окном). Плюс Electron по умолчанию
  // АВТООДОБРЯЕТ запросы на микрофон, а приложение его использует.
  win.webContents.on('will-navigate', (event, url) => {
    if (!isLocalAppUrl(url)) {
      event.preventDefault()
      console.log(`[desktop] навигация на посторонний origin заблокирована: ${url}`)
    }
  })
  win.webContents.on('will-redirect', (event, url) => {
    if (!isLocalAppUrl(url)) {
      event.preventDefault()
      console.log(`[desktop] редирект на посторонний origin заблокирован: ${url}`)
    }
  })
  // Микрофон и буфер обмена — только для локального origin приложения.
  // Chromium запрашивает clipboard-sanitized-write для navigator.clipboard.writeText()
  // (кнопка «Скопировать всё» в консоли, копирование промптов/путей).
  // Раньше разрешение выдавалось только для media, поэтому копирование в
  // Electron стабильно падало с «запрос разрешения отклонён».
  const CLIPBOARD_PERMISSIONS = new Set([
    'clipboard-read',
    'clipboard-write',
    'clipboard-sanitized-write',
  ])
  win.webContents.session.setPermissionRequestHandler((_wc, permission, callback) => {
    const local = isLocalAppUrl(win && win.webContents.getURL())
    const allowed = local && (permission === 'media' || CLIPBOARD_PERMISSIONS.has(permission))
    if (!allowed) console.log(`[desktop] запрос разрешения отклонён: ${permission}`)
    callback(allowed)
  })

  // F12 — DevTools (диагностика локального приложения)
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') {
      win.webContents.toggleDevTools()
      e.preventDefault()
    }
  })

  win.on('closed', () => { win = null })
  // (правка 868) статус полноэкранного режима → рендерер (вход/выход, в т.ч. внешний).
  win.on('enter-full-screen', () => { if (win) win.webContents.send('h3:window-fullscreen-changed', true) })
  win.on('leave-full-screen', () => { if (win) win.webContents.send('h3:window-fullscreen-changed', false) })
  // (правка 716) .catch обязателен: loadURL отклоняется при ERR_CONNECTION_REFUSED
  // (сервер не поднялся) или ERR_ABORTED. Без обработчика — unhandled
  // rejection → падение main-процесса → осиротевшие ComfyUI/python-процессы
  // (before-quit не выполнится, killTree() не вызовется).
  void win.loadURL(`http://127.0.0.1:${PORT}/splash`).catch((err) => {
    console.error(`[desktop] не удалось загрузить окно: ${err && err.message ? err.message : err}`)
    try {
      dialog.showErrorBox(
        'MiniMax H3 Studio — ошибка загрузки',
        `Не удалось открыть интерфейс:\n${err && err.message ? err.message : String(err)}\n` +
          'Приложение будет закрыто.',
      )
    } catch { /* ignore */ }
    app.quit()
  })
}

/** (правка 716) URL принадлежит локальному приложению? */
function isLocalAppUrl(url) {
  if (!url) return false
  try {
    const u = new URL(url)
    // (правка 927) file: убран из «локальных»: окно живёт только на
    // http://127.0.0.1:3000, а пропуск ЛЮБОГО file: означал, что при XSS
    // в рендерере можно открыть локальный файл с подключённым preload-мостом.
    if (u.protocol !== 'http:') return false
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1'
  } catch {
    return false
  }
}

/* ── Жизненный цикл ── */

// (правка 716) before-quit регистрируется ДО проверки single-instance lock.
// Раньше app.quit() в ветке «вторая копия» вызывался до регистрации
// обработчика, и скрытая консоль cmd.exe, созданная start_hidden.vbs для
// ЭТОГО запуска, оставалась висеть навсегда (невидимый осиротевший процесс).
app.on('before-quit', (event) => {
  quitting = true
  // (правка 796) Видимый след выхода: по нему видно, дошёл ли апдейтер.
  updateDiag('before-quit: applyingUpdate=' + applyingUpdate + ' ppid=' + process.ppid)
  // (правка 804) Chromium пишет localStorage на диск асинхронно, а ниже мы
  // сами убиваем своё дерево процессов (killAncestorCmd → taskkill /T /F).
  // Последние изменения настроек (например, выключенный Sol-Attn) не успевали
  // записаться и после перезапуска возвращались к заводским. Схема: первый
  // before-quit отменяется, main-процесс принудительно сбрасывает хранилище
  // сессии на диск (flushStorageData) и даёт renderer'у долю секунды на
  // sendBeacon из pagehide, затем повторяет app.quit() — второй заход уже
  // убивает всё как раньше. Во время установки обновления не вмешиваемся
  // (ветка applyingUpdate и так ничего не убивает, апдейтер сам всё чистит).
  if (!storageFlushDone && !applyingUpdate) {
    storageFlushDone = true
    event.preventDefault()
    updateDiag('before-quit: flush storage, quit again shortly')
    let flush = Promise.resolve()
    try {
      flush = session.defaultSession.flushStorageData().catch(() => { /* ignore */ })
    } catch { /* ignore */ }
    const floor = new Promise((r) => setTimeout(r, 250)) // beacon'ам из pagehide
    const ceiling = new Promise((r) => setTimeout(r, 800)) // но не вечность
    Promise.race([Promise.all([flush, floor]), ceiling]).finally(() => {
      try { app.quit() } catch { /* ignore */ }
    })
    return
  }
  for (const c of children) killTree(c.pid)
  children.clear()
  // (правка 748) Установщик, запущенный НАМИ (spawnChild), уже убит выше.
  // Если установка шла СНАРУЖИ (install.bat из меню ПУСК или прошлый запуск,
  // статус-файл с чужим pid) — прикрываем и её: «закрыть» = стоп всё.
  try {
    const st = readSetupStatus()
    if (st && st.state === 'running' && st.pid && Number(st.pid) !== process.pid) {
      killTree(Number(st.pid))
    }
  } catch { /* ignore */ }
  // (правка 570/587) Убить родительский cmd-процесс (скрытая консоль от
  // start_hidden.vbs / start.bat). process.ppid — НЕ cmd: в штатной цепочке
  // запуска (start.bat → node electron\cli.js → electron.exe) родителем
  // Electron является node.exe (cli.js), а cmd.exe — его родитель. Старая
  // проверка «ppid — это cmd.exe» всегда проваливалась, и скрытая консоль
  // оставалась висеть. Поднимаемся по дереву предков (до 6 уровней) и убиваем
  // ближайший cmd.exe деревом (/T /F).
  // (правка 795) При применении обновления НЕ убиваем: PowerShell-апдейтер
  // порождён нами и висит в этом же дереве — taskkill /T снёс бы его вместе
  // с нами. Cmd-предок после нашей гибели сам завершает start.bat.
  if (applyingUpdate) {
    console.log('[desktop] применяем обновление — родительский cmd не убиваем')
    updateDiag('ancestor cmd NOT killed (update in progress)')
  } else {
    killAncestorCmd()
  }
})

// Вторая копия — фокусирует существующее окно вместо нового процесса.
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore()
      win.focus()
    }
  })

  void (async () => {
    // Ждём готовности app (ready); в packaged-режиме путь к иконке/ресурсам
    // не меняется — запускаемся только из папки проекта.
    await app.whenReady()

    // (релиз) Идентичность приложения в Windows. Без неё иконка в таскбаре
    // и группировка окон идут под именем «Electron» (оно берётся из
    // productName = name в package.json) и после переустановки/обновления
    // Windows может «размножить» ярлыки. Явный AppUserModelID привязывает
    // окно к нашему приложению.
    try {
      app.setAppUserModelId('com.minimax.h3studio')
    } catch {
      /* старые Windows — не критично */
    }

    // (правка 586) Оставляем только безопасную очистку слушателей портов 3000/8188.
    killPortListeners(PORT)
    killPortListeners(COMFY_PORT)

    // (правка 1174) Чистим устаревшие файлы студии до старта сервера:
    // install\apply_update.ps1 выполняет ТОТ апдейтер, что уже установлен,
    // поэтому шаг 4c (снос старых роликов заставки tile_*.mp4) до пользователей
    // 7.3.3/7.3.4 не доехал. Список OBSOLETE_FILES в scripts\sync_custom_nodes.js
    // работает при каждом запуске, независимо от версии апдейтера.
    try {
      const pruned = pruneObsoleteFiles(APP_ROOT)
      for (const rel of pruned) appendConsole(`[desktop] удалён устаревший файл: ${rel}\n`)
      if (pruned.length) console.log(`[desktop] чистка устаревших файлов: ${pruned.join(', ')}`)
    } catch (err) {
      console.log(`[desktop] чистка устаревших файлов не удалась: ${err && err.message ? err.message : err}`)
    }

    const server = (webServerChild = startWebServer())
    if (existsSync(COMFY_PY)) {
      startComfy()
    } else {
      // (правка 748) Первый запуск: окно и заставка открываются СРАЗУ,
      // установка зависимостей идёт скрыто на фоне, заставка показывает
      // шаги; ComfyUI стартует после успешного завершения установки.
      void runSetupIfNeeded().then((ok) => {
        if (ok && !quitting) startComfy()
      })
    }

    // Крах сервера (не our quit) — честно сообщаем и выходим.
    server.on('exit', (code) => {
      if (quitting) return
      dialog.showErrorBox(
        'MiniMax H3 Studio — сервер остановлен',
        `Веб-сервер завершился с кодом ${code}.\n` +
          'Подробности — в консоли запуска (start.bat).\n' +
          'Приложение будет закрыто.',
      )
      app.quit()
    })

    const up = await waitHttp(`http://127.0.0.1:${PORT}/splash`, 120_000)
    if (!up) {
      dialog.showErrorBox(
        'MiniMax H3 Studio — сервер не поднялся',
        `Веб-сервер не ответил за 120 с (порт ${PORT}).\n` +
          'Возможно, идёт первая сборка — перезапустите start.bat.',
      )
      app.quit()
      return
    }
    createWindow()
  })().catch((err) => {
    // (правка 716) Раньше IIFE был «void» без обработчика: любое исключение
    // (например, new BrowserWindow() не удался) давало unhandled rejection →
    // падение main-процесса → app.on('before-quit') НЕ выполнялся →
    // killTree() не вызывался → ComfyUI/python оставались жить (порт 8188,
    // VRAM) до следующего запуска.
    console.error(`[desktop] критическая ошибка запуска: ${err && err.stack ? err.stack : err}`)
    try {
      dialog.showErrorBox(
        'MiniMax H3 Studio — ошибка запуска',
        `Не удалось запустить приложение:\n${err && err.message ? err.message : String(err)}`,
      )
    } catch { /* ignore */ }
    app.quit()
  })
}

// (правка 716) Обработчики необработанных ошибок: без них Node завершает
// процесс, а падение main-процесса оставляет ВСЕ дочерние процессы
// (ComfyUI, LLM, STT, upscale-мост) сиротами — они держат порты и VRAM.
process.on('unhandledRejection', (reason) => {
  console.error(`[desktop] unhandledRejection: ${reason && reason.stack ? reason.stack : reason}`)
  try { app.quit() } catch { /* ignore */ }
})
process.on('uncaughtException', (err) => {
  console.error(`[desktop] uncaughtException: ${err && err.stack ? err.stack : err}`)
  try { app.quit() } catch { /* ignore */ }
})

// (правка 716) Обработчик before-quit зарегистрирован ВЫШЕ — до проверки
// single-instance lock (иначе app.quit() в ветке «вторая копия» оставлял
// скрытую консоль cmd.exe висеть).

/** (правка 587) Найти среди предков текущего процесса cmd.exe и убить его. */
function killAncestorCmd() {
  let pid = process.ppid
  for (let hop = 0; pid && pid > 0 && hop < 6; hop++) {
    let name = ''
    let ppid = 0
    try {
      const out = spawnSync(
        'powershell', ['-NoProfile', '-Command',
          `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').Name;` +
          `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').ParentProcessId`],
        { encoding: 'utf8', windowsHide: true },
      ).stdout || ''
      const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
      if (lines.length >= 2) {
        name = (lines[0] || '').toLowerCase()
        ppid = parseInt(lines[1], 10) || 0
      }
    } catch { /* PowerShell недоступен — выходим из цикла */ }
    if (!name) {
      console.log(`[desktop] предок PID ${pid} не найден (уже завершён) — остановка поиска cmd`)
      return
    }
    if (name === 'cmd.exe') {
      try {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
        console.log(`[desktop] родительский cmd-процесс (PID ${pid}) завершён`)
      } catch {
        console.log(`[desktop] родительский cmd-процесс (PID ${pid}) уже завершён`)
      }
      return
    }
    pid = ppid
  }
  console.log('[desktop] cmd.exe среди ближайших предков не найден — родителя не трогаем')
}
app.on('window-all-closed', () => app.quit())
