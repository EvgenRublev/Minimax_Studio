// Проверка инварианта «ноды ComfyUI доезжают до пользователя».
//
// Внутрипрограммный апдейт (install/apply_update.ps1) заменяет только файлы
// студии и НЕ трогает ComfyUI. Поэтому install/comfy-patches и custom nodes
// должны синхронизироваться при каждом запуске ComfyUI. Если эту связку
// случайно уберут из electron/main.js или start.bat, у обновившихся
// пользователей снова начнутся HTTP 400 missing_node_type / IndexError.
//
// Скрипт запускается из scripts/release.mjs на шаге verify и валит релиз,
// если связка нарушена. Ничего не пишет, только читает файлы.

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'

const ROOT = resolve(process.cwd())
const problems = []
const ok = []

function read(rel) {
  const p = join(ROOT, rel)
  if (!existsSync(p)) {
    problems.push(`нет файла ${rel}`)
    return ''
  }
  return readFileSync(p, 'utf-8')
}

function expect(cond, label) {
  if (cond) ok.push(label)
  else problems.push(label)
}

// 1. Синхронизатор умеет и custom nodes, и патчи ядра.
const sync = read('scripts/sync_custom_nodes.js')
expect(/function\s+syncStudioNodes\s*\(/.test(sync), 'sync_custom_nodes.js: есть syncStudioNodes()')
expect(/function\s+syncCorePatches\s*\(/.test(sync), 'sync_custom_nodes.js: есть syncCorePatches()')
expect(/join\(\s*appRoot,\s*'install',\s*set\.dir\s*\)/.test(sync) && /dir:\s*'comfy-patches'/.test(sync),
  "sync_custom_nodes.js: патчи берутся из install/comfy-patches (через CORE_PATCH_SETS)")
expect(/['"]custom nodes['"]/.test(sync), 'sync_custom_nodes.js: custom nodes берутся из папки «custom nodes»')
expect(/module\.exports\s*=\s*\{[^}]*syncStudioNodes[^}]*syncCorePatches/.test(sync),
  'sync_custom_nodes.js: экспортирует обе функции')

// 2. Electron вызывает синхронизацию ДО старта Python.
const main = read('electron/main.js')
expect(/require\(['"]\.\.\/scripts\/sync_custom_nodes['"]\)/.test(main), 'electron/main.js: импортирует sync_custom_nodes')
expect(/syncStudioNodes\s*\(\s*APP_ROOT\s*,\s*COMFY_ROOT\s*\)/.test(main), 'electron/main.js: вызывает syncStudioNodes(APP_ROOT, COMFY_ROOT)')
expect(/syncCorePatches\s*\(\s*APP_ROOT\s*,\s*COMFY_ROOT\s*\)/.test(main), 'electron/main.js: вызывает syncCorePatches(APP_ROOT, COMFY_ROOT)')
expect(/function\s+startComfy\s*\(/.test(main), 'electron/main.js: есть startComfy()')
if (/function\s+startComfy\s*\(/.test(main)) {
  const start = main.indexOf('function startComfy(')
  const body = main.slice(start, start + 6000)
  expect(body.includes('syncStudioNodes(APP_ROOT, COMFY_ROOT)'), 'electron/main.js: syncStudioNodes вызывается внутри startComfy')
  expect(body.includes('syncCorePatches(APP_ROOT, COMFY_ROOT)'), 'electron/main.js: syncCorePatches вызывается внутри startComfy')
}

// 3. CLI-запуск (start.bat) тоже синхронизирует.
const bat = read('start.bat')
expect(/scripts\\sync_custom_nodes\.js/.test(bat), 'start.bat: вызывает scripts\\sync_custom_nodes.js')

// 4. В бандле custom nodes каждая папка — валидный python-пакет.
const cnDir = join(ROOT, 'custom nodes')
expect(existsSync(cnDir), 'есть папка «custom nodes»')
if (existsSync(cnDir)) {
  const dirs = readdirSync(cnDir).filter((n) => statSync(join(cnDir, n)).isDirectory())
  expect(dirs.length > 0, 'в «custom nodes» есть хотя бы одна нода')
  for (const d of dirs) {
    expect(existsSync(join(cnDir, d, '__init__.py')), `нода ${d}: есть __init__.py`)
  }
  // (правка 1013) Патч FaceRefine: точка и identity_reference должны работать
  // вместе. Проверяем, что бандл не откатился на upstream-версию без патча.
  const faceNode = join(cnDir, 'ComfyUI-H3-FaceRefine', 'nodes.py')
  if (existsSync(faceNode)) {
    const faceSrc = readFileSync(faceNode, 'utf8')
    expect(faceSrc.includes('point_seg') && faceSrc.includes('point_here'),
      'FaceRefine: точка + референс совмещены (патч 1013)')
  }
}

// 4b. (правка 924) Frame-Interpolation не импортируется без config.yaml:
//    ComfyUI отвечает HTTP 400 missing_node_type, и вкладка «FPS» мертва.
//    Файл обязан быть в бандле, а синхронизатор - восстанавливать его, не
//    затирая пользовательскую копию.
{
  const fiDir = join(cnDir, 'ComfyUI-Frame-Interpolation')
  const fiConfig = join(fiDir, 'config.yaml')
  expect(existsSync(fiConfig), 'нода ComfyUI-Frame-Interpolation: config.yaml есть в бандле')
  if (existsSync(fiConfig)) {
    const yml = readFileSync(fiConfig, 'utf-8')
    expect(/^ckpts_path:/m.test(yml), 'Frame-Interpolation config.yaml: задан ckpts_path')
    expect(/^ops_backend:/m.test(yml), 'Frame-Interpolation config.yaml: задан ops_backend')
  }
  expect(/SEED_ONLY/.test(sync) && /ComfyUI-Frame-Interpolation\/config\.yaml/.test(sync),
    'sync_custom_nodes.js: config.yaml кладётся только если его нет (SEED_ONLY)')
  const vfiUtils = read('custom nodes/ComfyUI-Frame-Interpolation/vfi_utils.py')
  expect(/DEFAULT_CONFIG\s*=/.test(vfiUtils) && !/raise Exception\(["']config\.yaml/.test(vfiUtils),
    'vfi_utils.py: без config.yaml не падает, а создаёт файл с дефолтами')
}

// 5. Патчи ядра на месте (файл с MiniMaxH3AddGuide — ключевой для аудио-гайда).
const patchDir = join(ROOT, 'install', 'comfy-patches')
expect(existsSync(patchDir), 'есть папка install/comfy-patches')
const nodePatch = join(patchDir, 'comfy_extras', 'nodes_minimax_h3.py')
expect(existsSync(nodePatch), 'патч comfy_extras/nodes_minimax_h3.py на месте')
// (правка 967) без патча main.py ползунок «Запас свободной VRAM» мёртв:
// ядро 0.44 парсит --vram-headroom, но в comfy-aimdo передаёт только reserve.
// (правка 1131) headroom идёт ТОЛЬКО per-device extra_vram_headroom
// (init_devices), а простой бюджет получает один reserve: иначе память
// удерживалась дважды, и на 8 ГБ генерации оставалось 3 ГБ.
const mainPatch = join(patchDir, 'main.py')
expect(existsSync(mainPatch), 'патч main.py (vram-headroom) на месте')
if (existsSync(mainPatch)) {
  const py = readFileSync(mainPatch, 'utf-8')
  expect(/simple_vram_headroom = int\(_reserve_gb \* 1024 \*\* 3\)/.test(py) &&
    !/_keep_free_gb = _reserve_gb \+ _headroom_gb/.test(py),
    'main.py не дублирует headroom (reserve — в простой бюджет, headroom — per-device)')
}
if (existsSync(nodePatch)) {
  const py = readFileSync(nodePatch, 'utf-8')
  expect(/node_id\s*=\s*["']MiniMaxH3AddGuide["']/.test(py), 'патч содержит MiniMaxH3AddGuide')
  expect(/io\.Latent\.Output\(display_name=["']latent["']\)/.test(py),
    'MiniMaxH3AddGuide отдаёт выход latent (иначе аудио-гайд падает на av_latent)')
}
// (правка 1137) между окнами контекста чистим aimdo (#117): без колбэка второе
// окно Refine «Частями» ловит OOM/дедлок при полной VRAM.
const cwPatch = join(patchDir, 'comfy_extras', 'nodes_context_windows.py')
expect(existsSync(cwPatch), 'патч comfy_extras/nodes_context_windows.py на месте')
if (existsSync(cwPatch)) {
  const py = readFileSync(cwPatch, 'utf-8')
  expect(/_studio_window_vram_cleanup\(\)/.test(py) &&
    /window_vram_cleanup = True/.test(py) &&
    /EVALUATE_CONTEXT_WINDOWS/.test(py) &&
    /minimax_context_window/.test(py),
    'context windows: очистка VRAM между окнами + статус окна (правки 1137/1145)')
}

// 6. (правки 904, 951) Ядро 0.44 пиновано. Режим «Изображение» удалён вместе с
//    его патчами ядра — в патчах снова не должно быть подмены comfy/*.py.
const legacyCore = [
  'comfy/ldm/minimax/model.py',
  'comfy/ldm/minimax/vae.py',
  'comfy/model_base.py',
  'comfy/model_detection.py',
  'comfy/supported_models.py',
  'comfy/sd.py',
]
for (const rel of legacyCore) {
  expect(!existsSync(join(patchDir, rel)),
    `ядро 0.44: нет патча ${rel} (образ «Изображение» удалён — правка 951)`)
}
expect(/function\s+readComfyVersion\s*\(/.test(sync),
  'sync_custom_nodes.js: читает версию ядра (readComfyVersion)')

// (правка 1080) Студия поддерживает два поколения ядра, и у каждого свой набор
// патчей. Класс ошибок 866/901: апдейтер ComfyUI не трогает, поэтому оба набора
// обязаны лежать в поставке и выбираться по версии ядра.
expect(/const CORE_PATCH_SETS = \[/.test(sync),
  'sync_custom_nodes.js: есть таблица CORE_PATCH_SETS (наборы патчей по версиям)')
expect(/function\s+pickCorePatchSet\s*\(/.test(sync),
  'sync_custom_nodes.js: есть pickCorePatchSet()')
{
  const sets = [
    ['install/comfy-patches', 'ядро 0.44+'],
    ['install/comfy-patches-0.33', 'откатное ядро 0.33.x'],
  ]
  for (const [dir, label] of sets) {
    const d = join(ROOT, ...dir.split('/'))
    expect(existsSync(d), `${label}: набор ${dir} на месте`)
  }
  const rb = join(ROOT, 'install', 'comfy-patches-0.33')
  if (existsSync(rb)) {
    for (const rel of ['main.py', 'comfy/audio.py', 'comfy/model_prefetch.py',
      'comfy_extras/nodes_minimax_h3.py', 'comfy_extras/nodes_context_windows.py']) {
      expect(existsSync(join(rb, ...rel.split('/'))),
        `набор comfy-patches-0.33: нет ${rel} (без него патч-ноды H3 на 0.33 не импортируются)`)
    }
    const mp = readFileSync(join(rb, 'comfy', 'model_prefetch.py'), 'utf-8')
    expect(/def pause_malloc_graph/.test(mp),
      'comfy-patches-0.33: model_prefetch.py содержит shim pause_malloc_graph')
    const main033 = readFileSync(join(rb, 'main.py'), 'utf-8')
    expect(/_reserve_gb = args\.reserve_vram or 0/.test(main033) &&
      /simple_vram_headroom = int\(_reserve_gb \* 1024 \*\* 3\)/.test(main033) &&
      !/_keep_free_gb = _reserve_gb \+ _headroom_gb/.test(main033),
      'comfy-patches-0.33: main.py не дублирует headroom (патч 967 + правка 1131)')
    // (правка 1116) keyframe-гиды в context windows: без методов 0.44 якорь
    // головы продления остаётся на абсолютной позиции в каждом окне, и первые
    // кадры клипа пересвечиваются (видно только на откатном ядре).
    const mb033 = readFileSync(join(rb, 'comfy', 'model_base.py'), 'utf-8')
    for (const fn of ['def _window_payload', 'def map_context_window_to_modalities',
      'def resize_cond_for_context_window', 'def context_window_modality_dims']) {
      expect(mb033.includes(fn),
        `comfy-patches-0.33: model_base.py без ${fn} — keyframes не режутся по контекстному окну`)
    }
  }
}
// версия из core-version.ts (баннер) обязана совпадать с таблицей наборов
{
  const mRollback = /CORE_ROLLBACK_MIN\s*=\s*['"]([^'"]+)['"]/.exec(read('src/lib/comfy/core-version.ts') || '')
  const mCur = /CORE_CURRENT_MIN\s*=\s*['"]([^'"]+)['"]/.exec(read('src/lib/comfy/core-version.ts') || '')
  expect(!!mRollback && !!mCur, 'core-version.ts: есть CORE_ROLLBACK_MIN и CORE_CURRENT_MIN')
  const syncSrc = sync
  const setRollback = /dir:\s*'comfy-patches-0\.33',\s*min:\s*'([\d.]+)'/.exec(syncSrc)
  const setCur = /dir:\s*'comfy-patches',\s*min:\s*'([\d.]+)'/.exec(syncSrc)
  if (mRollback && setRollback) {
    expect(mRollback[1] === setRollback[1],
      `CORE_ROLLBACK_MIN (${mRollback[1]}) != нижняя граница набора 0.33 (${setRollback[1]})`)
  }
  if (mCur && setCur) {
    expect(mCur[1] === setCur[1],
      `CORE_CURRENT_MIN (${mCur[1]}) != нижняя граница основного набора (${setCur[1]})`)
  }
}
// electron и start.bat: у ядра 0.33 нет флага --disable-fast-disk, argparse
// падает на неизвестном аргументе и ComfyUI не стартует
expect(/require\(['"]\.\.\/scripts\/comfy-launch-args['"]\)/.test(main),
  'electron/main.js: флаги собирает scripts/comfy-launch-args.js')
expect(/--disable-fast-disk/.test(bat) && /compareVersions\(v,'0\.34\.0'\)/.test(bat),
  'start.bat: --disable-fast-disk убирается для ядра 0.33')
// (правка 1081) сборку аргументов именно ИСПОЛНЯЕМ: inline-реализация в
// electron/main.js уже уронила приложение на старте («branch is not defined»),
// а node --check такую опечатку не видит
{
  const { comfyFlags, comfyCoreVersion } = (await import('./comfy-launch-args.js')).default
  const { readComfyVersion } = (await import('./sync_custom_nodes.js')).default
  const v = {
    reserveGb: '1', dynamicVram: '1', asyncOffload: '0', pinnedMemory: '1',
    nvmlPressure: '1', vramHeadroom: '1', fastDisk: '0',
  }
  const f33 = comfyFlags(v, '0.33.0')
  const f44 = comfyFlags(v, '0.44.0')
  const has = (r, f) => r.flags.includes(f)
  expect(!has(f33, '--disable-fast-disk') && f33.skipped.includes('--disable-fast-disk'),
    'comfy-launch-args: ядро 0.33.0 не получает --disable-fast-disk (argparse упал бы на нём)')
  expect(has(f44, '--disable-fast-disk') && !f44.skipped.length,
    'comfy-launch-args: ядро 0.44.0 получает весь набор флагов')
  for (const [ver, r] of [['0.33.0', f33], ['0.44.0', f44]]) {
    for (const f of ['--windows-standalone-build', '--use-ck-attention', '--disable-auto-launch',
      '--reserve-vram', '--disable-async-offload', '--vram-headroom']) {
      expect(has(r, f), `comfy-launch-args: ядро ${ver} теряет нужный флаг ${f}`)
    }
  }
  const fUnknown = comfyFlags(v, '')
  expect(has(fUnknown, '--disable-fast-disk'),
    'comfy-launch-args: неизвестная версия ядра ничего не обрезает (прежнее поведение)')
  const off = comfyFlags({ ...v, vramHeadroom: '0', nvmlPressure: '0', pinnedMemory: '0', dynamicVram: '0', fastDisk: '1' }, '0.44.0')
  expect(!has(off, '--vram-headroom') && has(off, '--disable-nvml-pressure') &&
    has(off, '--disable-pinned-memory') && has(off, '--disable-dynamic-vram') && has(off, '--fast-disk'),
    'comfy-launch-args: ключи config.ini переводятся во флаги правильно')
  expect(comfyCoreVersion(join(ROOT, 'ComfyUI')) === readComfyVersion(join(ROOT, 'ComfyUI')),
    'comfy-launch-args: версию ядра читает тот же модуль, что выбирает наборы патчей')
}
// (правка 1080) смена поколения ядра из интерфейса: renderer → preload → main,
// а саму работу делает установщик (он умеет переносить данные и откатываться)
expect(/ipcMain\.handle\('h3:core-switch'/.test(main), "electron/main.js: есть обработчик 'h3:core-switch'")
expect(/-SkipApp/.test(main) && /'-CoreRollback'/.test(main) && /'-CoreCurrent'/.test(main),
  'electron/main.js: смена ядра запускает install.ps1 с -SkipApp и ключом поколения')
expect(/killTree\(old\.pid\)/.test(main), 'electron/main.js: перед сменой ядра останавливается ComfyUI')
expect(/comfy_core_channel\.txt/.test(main), 'electron/main.js: канал ядра пишется до запуска установщика')
const preload = read('electron/preload.js')
expect(/switchCore: \(to\) => ipcRenderer\.invoke\('h3:core-switch'/.test(preload),
  'electron/preload.js: мост h3desktop.comfy.switchCore')

// (правка 1040) «Refine частями» использует встроенную ноду ядра
// MiniMaxH3ContextWindows. Её нет в старых ядрах, поэтому релиз должен
// собираться только с ядром, где она действительно есть.
{
  const ctxCore = join(ROOT, 'ComfyUI', 'comfy_extras', 'nodes_context_windows.py')
  expect(existsSync(ctxCore), 'ядро 0.44: nodes_context_windows.py на месте')
  if (existsSync(ctxCore)) {
    const ctxSrc = readFileSync(ctxCore, 'utf-8')
    expect(/class\s+MiniMaxH3ContextWindowsNode\b/.test(ctxSrc),
      'ядро 0.44: есть MiniMaxH3ContextWindows (нужна для Refine «частями»)')
  }
}

// (правка 1052) Патч ноды контекстных окон: у MiniMaxH3 свой «фазовый»
// статический график окон (выравнивание по концу клипа + сдвиг на 5 токенов
// каждый шаг). Без него хвост длинного Refine «частями» мерцает. Патч
// доезжает через install/comfy-patches при каждом запуске ComfyUI.
{
  const ctxPatch = join(patchDir, 'comfy_extras', 'nodes_context_windows.py')
  expect(existsSync(ctxPatch), 'патч comfy_extras/nodes_context_windows.py на месте')
  if (existsSync(ctxPatch)) {
    const py = readFileSync(ctxPatch, 'utf-8')
    expect(/_h3_static_phased_windows/.test(py) && /h3_static_phased/.test(py),
      'nodes_context_windows.py: MiniMaxH3 использует фазовый график окон (правка 1052)')
  }
}

const installPs1 = read('install/install.ps1')
expect(/\$ComfyVersion\s*=\s*['"]0\.44\.0['"]/.test(installPs1),
  'install.ps1: ядро пиновано на 0.44.0')
expect(/v0\.44\.0\.zip/.test(installPs1), 'install.ps1: качает тег v0.44.0')
expect(/function\s+Get-ComfyCoreVersion\s*[({]/.test(installPs1),
  'install.ps1: умеет определять установленную версию ядра')
expect(/ComfyUI\.old/.test(installPs1),
  'install.ps1: при смене ядра сохраняет данные пользователя (ComfyUI.old)')

const lock = read('install/requirements.lock.txt')
expect(/^comfy-aimdo==0\.6\.0$/m.test(lock), 'requirements.lock.txt: comfy-aimdo 0.6.0')
expect(/^comfy-kitchen==0\.2\.40$/m.test(lock), 'requirements.lock.txt: comfy-kitchen 0.2.40')
expect(/^comfyui_frontend_package==1\.57\.6$/m.test(lock), 'requirements.lock.txt: фронтенд 1.57.6')
expect(/^comfyui_workflow_templates==0\.11\.101$/m.test(lock), 'requirements.lock.txt: шаблоны 0.11.101')

if (existsSync(nodePatch)) {
  const py = readFileSync(nodePatch, 'utf-8')
  expect(/node_id\s*=\s*["']MiniMaxH3AudioOrSilent["']/.test(py),
    'патч содержит MiniMaxH3AudioOrSilent (рефайн/продление на видео без звука)')
  expect(/node_id\s*=\s*["']MiniMaxH3AudioSliceFrom["']/.test(py),
    'патч содержит MiniMaxH3AudioSliceFrom (хвост аудио для продления)')
  expect(/_install_h3_flf_fix/.test(py), 'патч содержит flf-фикс (два прохода, правка 149)')
  expect(/_resize\(first_frame\[:1\],\s*width,\s*height,\s*"center"\)/.test(py),
    'first_frame ресайзится через center (без растяжения, правка 154)')
}

// 7. (правка 905) Плоская раскладка бэкенда: папка ComfyUI, ядро = корень.
expect(/function\s+resolveComfyCore\s*\(/.test(sync),
  'sync_custom_nodes.js: есть resolveComfyCore() (каталог ядра)')
expect(/resolveComfyCore\(comfyRoot\)/.test(sync),
  'sync_custom_nodes.js: ноды и патчи пишутся в каталог ядра, а не в <root>\\ComfyUI')
expect(/main\.py/.test(main) && /resolveComfyCore\(COMFY_ROOT\)/.test(main),
  'electron/main.js: main.py ищется через resolveComfyCore')
const appCfg = read('src/lib/app-config.ts')
expect(/export function resolveComfyCore\s*\(/.test(appCfg),
  'app-config.ts: есть resolveComfyCore()')
expect(/comfyCore,\s*\n/.test(appCfg) && /join\(comfyCore, 'output'\)/.test(appCfg),
  'app-config.ts: output/input строятся от comfyCore')
// нигде в коде не должно остаться жёсткого <comfyRoot>\ComfyUI\...
const srcFiles = ['src/lib', 'src/app', 'electron', 'scripts']
let scanned = 0
for (const dir of srcFiles) {
  const abs = join(ROOT, dir)
  if (!existsSync(abs)) continue
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.(ts|tsx|js|mjs)$/.test(e.name)) {
        scanned++
        const txt = readFileSync(p, 'utf-8')
        if (/(?:cfg|config)\.comfyRoot,\s*['"]ComfyUI['"]/.test(txt)) problems.push(`${dir}: путь зашит как cfg.comfyRoot + 'ComfyUI' — нужен cfg.comfyCore (${e.name})`)
      }
    }
  }
  walk(abs)
}
expect(scanned > 0, `путь к ядрам не зашит как comfyRoot/ComfyUI (просмотрено ${scanned} файлов)`)
expect(/\$comfyRootNew = Join-Path \$Root 'ComfyUI'/.test(installPs1),
  'install.ps1: новая папка бэкенда называется ComfyUI')
expect(/ComfyUI-Easy-Install/.test(installPs1),
  'install.ps1: старая папка ComfyUI-Easy-Install по-прежнему распознаётся')
expect(/if \(\$flat\) \{ \$keep \+= 'python_embeded' \}/.test(installPs1),
  'install.ps1: при смене ядра python_embeded сохраняется')
expect(/coreRel = if \(\$flat\) \{ '\.\.' \}/.test(installPs1),
  'install.ps1: python312._pth настраивается под раскладку (.. или ..\\ComfyUI)')
expect(/set "COMFY_CORE=/.test(bat) && /"%COMFY_CORE%\\main\.py"/.test(bat),
  'start.bat: ядро ищется через COMFY_CORE и запускается %COMFY_CORE%\\main.py')
const startComfyBat = read('scripts/start_comfy.bat')
expect(/"%COMFY_CORE%\\main\.py"/.test(startComfyBat),
  'scripts/start_comfy.bat: запускает %COMFY_CORE%\\main.py')
expect(/^COMFY_ROOT=\.\/ComfyUI$/m.test(read('.env')),
  '.env: COMFY_ROOT=./ComfyUI')

// 9. (правка 911 → 1080) Диапазоны поддерживаемых ядер — ОДНИ на синхронизатор
//    и на UI. Синхронизатор по ним выбирает набор патчей, а баннер —
//    предупреждает пользователя. Разъедутся — баннер будет молчать там, где
//    патчи уже не кладутся (или наоборот). Ловим это на verify релиза.
{
  const coreTs = read('src/lib/comfy/core-version.ts')
  for (const name of ['CORE_MIN_VERSION', 'CORE_CURRENT_MIN', 'CORE_ROLLBACK_MIN', 'CORE_ROLLBACK_MAX']) {
    expect(new RegExp(`export const ${name}\\b`).test(coreTs), `core-version.ts: объявлен ${name}`)
    expect(new RegExp(`const ${name}\\b`).test(sync), `sync_custom_nodes.js: объявлен ${name}`)
  }
  expect(/const CORE_MIN_VERSION = CORE_ROLLBACK_MIN/.test(sync),
    'sync_custom_nodes.js: CORE_MIN_VERSION привязан к CORE_ROLLBACK_MIN')
  expect(/export const CORE_MIN_VERSION = CORE_ROLLBACK_MIN/.test(coreTs),
    'core-version.ts: CORE_MIN_VERSION привязан к CORE_ROLLBACK_MIN')
  const maxTs = /CORE_ROLLBACK_MAX\s*=\s*['"]([^'"]+)['"]/.exec(coreTs)?.[1]
  const maxJs = /max:\s*'([\d.]+)'/.exec(sync)?.[1]
  expect(!!maxTs && !!maxJs && maxTs === maxJs,
    `верхняя граница откатного ядра совпадает (${maxTs ?? '?'} / ${maxJs ?? '?'})`)
}

// 10. (правка 917) Патч VideoHelperSuite: доезжает и через установщик, и через
//     запуск ComfyUI. manifest знает эталонную версию файла, чтобы не затирать
//     чужой VHS.
{
  expect(/function\s+syncVhsPatches\s*\(/.test(sync), 'sync_custom_nodes.js: функция syncVhsPatches()')
  expect(/module\.exports\s*=\s*\{[^}]*syncVhsPatches/.test(sync),
    'sync_custom_nodes.js: syncVhsPatches экспортируется')
  expect(/const vhs = syncVhsPatches\(appRoot, comfyRoot\)/.test(sync),
    'sync_custom_nodes.js: CLI-вызов syncVhsPatches')
  expect(/require\(['"]\.\.\/scripts\/sync_custom_nodes['"]\)/.test(main) &&
    /syncVhsPatches[,}]/.test(main), 'electron/main.js: импортирует syncVhsPatches')
  if (/function startComfy\s*\(/.test(main)) {
    const body = main.slice(main.indexOf('function startComfy('), main.indexOf('function startComfy(') + 8000)
    expect(body.includes('syncVhsPatches(APP_ROOT, COMFY_ROOT)'),
      'electron/main.js: syncVhsPatches вызывается внутри startComfy')
  }
  const vhsManifest = read('install/vhs-patches/manifest.json')
  let vhsMan = null
  try { vhsMan = JSON.parse(vhsManifest) } catch { /* ниже сообщим */ }
  expect(!!vhsMan, 'install/vhs-patches/manifest.json читается')
  expect(!!vhsMan && typeof vhsMan.node_dir === 'string',
    'install/vhs-patches/manifest.json: задан node_dir')
  const utilsKey = vhsMan && vhsMan.upstream ? vhsMan.upstream['videohelpersuite/utils.py'] : null
  expect(!!utilsKey && /^[0-9a-f]{64}$/.test(utilsKey),
    'install/vhs-patches/manifest.json: эталонный sha256 для videohelpersuite/utils.py')
  const vhsUtils = read('install/vhs-patches/videohelpersuite/utils.py')
  expect(vhsUtils.includes('[H3-STUDIO PATCH 917]'),
    'install/vhs-patches: utils.py содержит маркер патча 917')
  expect(/def\s+_load\(self\)\s*:/.test(vhsUtils) && /except Exception/.test(vhsUtils) &&
    /self\._dict = \{\}/.test(vhsUtils),
    'install/vhs-patches: LazyAudioMap не бросает исключение, а кэширует пусто')
  expect(/vhs-patches/.test(read('install/install.ps1')),
    'install/install.ps1: применяет install\\vhs-patches')
}

// 11. (правка 920) Старый Visual C++ redist — причина WinError 1114 у torch.
//     Проверка обязана быть на шаге 1 и не прерывать установку при неудаче.
{
  const ps = read('install/install.ps1')
  expect(/function\s+Ensure-VcRedist\s*\{/.test(ps), 'install/install.ps1: функция Ensure-VcRedist()')
  expect(/function\s+Get-VcRuntimeVersion\s*\{/.test(ps),
    'install/install.ps1: функция Get-VcRuntimeVersion()')
  expect(/msvcp140\.dll/.test(ps) && /vcruntime140_1\.dll/.test(ps),
    'install/install.ps1: VC-проверка смотрит msvcp140.dll и vcruntime140_1.dll')
  expect(/aka\.ms\/vs\/17\/release\/vc_redist\.x64\.exe/.test(ps),
    'install/install.ps1: качает официальный vc_redist.x64.exe')
  expect(/Ensure-VcRedist/.test(ps) && /Start-Process[^\n]*vc_redist|ArgumentList\s+'\/install'/.test(ps),
    'install/install.ps1: ставит redist тихо (/install /quiet /norestart)')
  expect(/try\s*\{\s*Ensure-VcRedist\s*\}\s*catch/.test(ps),
    'install/install.ps1: ошибка VC-проверки не прерывает установку')
}

// 12. (правка 951) Режим «Изображение» удалён полностью: нет вкладки, роутов,
//     сторов, шаблона и пунктов моделей. Держим регресс, чтобы он не вернулся
//     случайно (качество официальной image-модели не устроило).
{
  const gone = [
    'src/components/h3/image-view.tsx',
    'src/components/h3/image-results-grid.tsx',
    'src/lib/image-store.ts',
    'src/lib/image-job-store.ts',
    'src/lib/comfy/image-template.ts',
    'src/lib/comfy/image-pe.ts',
    'src/app/api/comfy/image/route.ts',
    'src/app/api/comfy/image-assets/route.ts',
  ]
  for (const rel of gone) expect(!existsSync(join(ROOT, rel)), `удалён файл режима «Изображение»: ${rel}`)
  const sidebar = read('src/components/h3/sidebar.tsx')
  expect(!/label: 'Изображение'/.test(sidebar), 'sidebar: вкладки «Изображение» нет')
  const models = read('src/lib/models-config.ts')
  expect(!/id: 'image_model'/.test(models), 'models-config: нет image_model')
  expect(!/id: 'image_vae'/.test(models), 'models-config: нет image_vae')
  expect(!/id: 'image_prompt_enhancer'/.test(models), 'models-config: нет image_prompt_enhancer')
  const queue = read('src/lib/gen-queue-store.ts')
  expect(!/\|\s*'image'/.test(queue), 'очередь: тип image удалён')
}

// 13. (правка 1055) Нода-сброс VRAM обязана доезжать до ComfyUI
//     (custom nodes/minimax_studio_vram_reset) и использоваться в H3-шаблонах:
//     генерация/продление/refine. Шаблоны без ноды или нода без шаблонов —
//     тот же класс рассинхрона, что правка 866 (missing_node_type у юзера).
{
  const reset = read('custom nodes/minimax_studio_vram_reset/__init__.py')
  expect(/"MiniMaxStudioVRAMReset"\s*:\s*MiniMaxStudioVRAMReset/.test(reset),
    'minimax_studio_vram_reset: нода зарегистрирована в NODE_CLASS_MAPPINGS')
  for (const t of ['src/lib/comfy/minimax-h3-template.ts', 'src/lib/comfy/refine-template.ts']) {
    expect(/class_type: 'MiniMaxStudioVRAMReset'/.test(read(t)),
      `${t}: шаблон использует MiniMaxStudioVRAMReset`)
  }
  // (правка 1061) Нода обязана воспроизводить finally-блок ядра: именно
  // cleanup_prefetch_queues доказанно снимает пин VBAR-страниц (comfy-aimdo#117).
  expect(/cleanup_prefetch_queues/.test(reset) && /reset_cast_buffers/.test(reset) &&
    /vbars_reset_watermark_limits/.test(reset),
    'minimax_studio_vram_reset: есть тройная очистка prefetch/cast-buffers/watermark')
  // Refine обязан ставить сброс ПЕРЕД тяжёлым прогоном (иначе re-fault после
  // генерации вешает прогон на 0% «Model Initializing»).
  const refineTpl = read('src/lib/comfy/refine-template.ts')
  expect(/'r_rst_pre':\s*\{/.test(refineTpl),
    'refine-template: узел сброса r_rst_pre (перед сэмплером) на месте')
  expect(refineTpl.includes("latent_image: ['r_rst_pre', 0]") &&
    refineTpl.includes("latent: ['r_rst_pre', 0]"),
    'refine-template: сэмплер и TesseraRefine запитаны от r_rst_pre')
}

// 13b. (правка 1057) Тайловый тракт Refine «Частями» (Tessera): пак забандлен
//      в custom nodes/, регистрирует нужные ноды и шаблоны их вызывают.
{
  const tessera = read('custom nodes/ComfyUI-Tessera/tessera/nodes.py')
  for (const c of ['TesseraEncode', 'TesseraRefine', 'TesseraPlan', 'TesseraDecode']) {
    expect(tessera.includes('class ' + c), `ComfyUI-Tessera: нода ${c} на месте`)
  }
  const rt = read('src/lib/comfy/refine-template.ts')
  for (const c of ['TesseraEncode', 'TesseraRefine', 'TesseraPlan']) {
    expect(rt.includes(`class_type: '${c}'`), `refine-template: тракт использует ${c}`)
  }
}

// 13c. (правка 1089) Bounded attention (правка 1088) обязана стоять во всех
//      H3-цепочках: «Генерация» и «Продление» (один файл — два билдера), Refine
//      «Целым»/«Частями», Tile Upscale, Face Refine; ControlNet прокидывает
//      флаг в стандартный билдер. Плюс настройка auto/on/off доходит до роутов.
{
  const node = read('custom nodes/minimax_studio_bounded_attn/__init__.py')
  expect(/"MiniMaxStudioBoundedAttention"\s*:\s*MiniMaxStudioBoundedAttention/.test(node),
    'minimax_studio_bounded_attn: нода зарегистрирована в NODE_CLASS_MAPPINGS')
  for (const t of [
    'src/lib/comfy/minimax-h3-template.ts',
    'src/lib/comfy/refine-template.ts',
    'src/lib/comfy/tile-upscale-template.ts',
    'src/lib/comfy/face-refine-template.ts',
  ]) {
    expect(read(t).includes("class_type: 'MiniMaxStudioBoundedAttention'"),
      `${t}: model-цепочка использует MiniMaxStudioBoundedAttention`)
  }
  // Две независимые цепочки в одном файле: основной билдер + buildExtendWorkflow.
  expect((read('src/lib/comfy/minimax-h3-template.ts').match(/class_type: 'MiniMaxStudioBoundedAttention'/g) || []).length >= 2,
    'minimax-h3-template: bounded стоит и в «Генерации», и в «Продлении»')
  const cn = read('src/lib/comfy/controlnet-template.ts')
  expect(cn.includes('boundedAttention: p.boundedAttention'),
    'controlnet-template: boundedAttention прокидывается в стандартные параметры')
  for (const r of [
    'src/app/api/comfy/generate/route.ts',
    'src/app/api/comfy/refine/route.ts',
    'src/app/api/comfy/controlnet/route.ts',
    'src/app/api/comfy/face-refine/route.ts',
    'src/app/api/comfy/tile-upscale/route.ts',
  ]) {
    expect(read(r).includes('resolveBoundedAttention('),
      `${r}: роут решает bounded через общий хелпер (настройка auto/on/off работает везде)`)
  }
}

// 13d. (правка 1095) Sol-Attn: на ядре 0.44+ наша нода делегирует родному
//      узлу ядра (BlockSparseAttention) — только он защищает строки кондёра
//      (sink_conditioning) и совместим с MiniMaxLowVRAMAttention. Порт остаётся
//      запасным путём для откатного ядра 0.33, где узла ядра нет.
{
  const sparse = read('custom nodes/MiniMaxSparseAttn/__init__.py')
  expect(/from comfy_extras\.nodes_sparse_attention import apply_block_sparse_attention/.test(sparse),
    'MiniMaxSparseAttn: делегирование узлу ядра (sink_conditioning + sol_take_forward)')
  expect(/except ImportError/.test(sparse) && /_core_sparse = None/.test(sparse),
    'MiniMaxSparseAttn: путь для откатного ядра 0.33 сохранён')
  // Размеры кусков больше не зашиты: head_chunks/token_chunk берутся из настроек
  // (или авторазмера), иначе настройка в «Оптимизации» ничего бы не меняла.
  const gen = read('src/lib/comfy/minimax-h3-template.ts')
  const refine = read('src/lib/comfy/refine-template.ts')
  for (const [f, src] of [['minimax-h3-template', gen], ['refine-template', refine]]) {
    expect((src.match(/head_chunks: headChunks/g) || []).length >= 2,
      `${f}: head_chunks из настройки в обеих model-цепочках (без зашитого 4)`)
    expect((src.match(/token_chunk: tokenChunk/g) || []).length >= 2,
      `${f}: token_chunk из настройки/авторазмера в обеих model-цепочках`)
  }
  // Настройка должна доходить из хука и очередей Refine до шаблонов.
  expect(read('src/hooks/use-video-gen.ts').includes('lowVramHeadChunks: params.lowVramHeadChunks'),
    'use-video-gen: head_chunks уходит в /api/comfy/generate')
  const rq = read('src/lib/refine-queue.ts')
  expect(rq.includes('lowVramHeadChunks: task.lowVramHeadChunks') && rq.includes('boundedTokenChunk: task.boundedTokenChunk'),
    'refine-queue: размеры кусков прокидываются в очередь Refine')
  const store = read('src/lib/gen-store.ts')
  expect(store.includes('lowVramHeadChunks: 0') && store.includes('boundedTokenChunk: 0') &&
    store.includes("boundedAttention: 'auto'") && store.includes('autoContextWindows: true'),
    'gen-store: дефолты (auto-группы / авто-кусок / bounded auto / авто-окна)')
  // (правка 1095) auto на малых картах больше не ставит узел вслепую: роуты
  // передают длину последовательности, а порог живёт в gpu-vram.ts.
  const gv = read('src/lib/comfy/gpu-vram.ts')
  expect(/BOUNDED_ATTN_MIN_SEQ_TOKENS/.test(gv) && /seqTokens\?: number/.test(gv),
    'gpu-vram: авто-решение bounded учитывает длину последовательности')
  for (const r of [
    'src/app/api/comfy/generate/route.ts',
    'src/app/api/comfy/refine/route.ts',
    'src/app/api/comfy/controlnet/route.ts',
  ]) {
    expect(read(r).includes('seqTokens:'),
      `${r}: роут считает seqTokens для авто-решения bounded (иначе на 480p узел тормозит впустую)`)
  }
}

// 13e. (правка 1096) Продление: потолок одного клипа = 150 с, и он упирается в
//      hard-лимит ноды (MiniMaxH3ReferenceToVideo: length ≤ 3600 кадров). Если
//      кламп в билдере потеряют, длинная карточка соберёт граф с length
//      3656+ и ComfyUI отвергнет его на валидации — юзер увидит пустой 400.
{
  const gen = read('src/lib/comfy/minimax-h3-template.ts')
  expect(/export const EXTEND_CLIP_MAX_SECONDS = 150/.test(gen) && /export const EXTEND_CLIP_MAX_FRAMES = 3592/.test(gen),
    'minimax-h3-template: EXTEND_CLIP_MAX_SECONDS/EXTEND_CLIP_MAX_FRAMES на месте')
  expect(/const clipNewFrames = /.test(gen) && /snapUp\(overlap \+ x\) > EXTEND_CLIP_MAX_FRAMES/.test(gen),
    'minimax-h3-template: содержимое клипа клампится потолком ноды (clipNewFrames)')
  expect(/const totalFrames = clipTotalFrames\(i\)/.test(gen),
    'minimax-h3-template: цикл цепочки берёт длину из clipTotalFrames, а не из duration')
  const route = read('src/app/api/comfy/generate/route.ts')
  expect(/cd > EXTEND_CLIP_MAX_SECONDS/.test(route),
    'generate/route: клип продления проверяется лимитом 150 с, а не MAX_GEN_FRAMES (30 с)')
  expect(read('src/components/h3/extend-view.tsx').includes('max={EXTEND_CLIP_MAX_SECONDS}'),
    'extend-view: верхняя граница поля длительности клипа берётся из константы')
}


// 13f. (правка 1129 + 1130) KJNodes lowmem-блок и ядро 0.44: у DiTBlock.forward
//      появился kwarg attention=, а патченный forward KJNodes его не принимал —
//      генерация падала с «minimax_block_lowmem_forward() got an unexpected
//      keyword argument 'attention'». Второй слой той же связки (1130): KJNodes
//      отдаёт вход аттенте СПИСКОМ, и когда ядро подставляет свой Sol-Attn, он
//      падает уже на «'list' object has no attribute 'shape'». Синхронизатор
//      обязан править этот файл при каждом запуске (апдейт не трогает ComfyUI),
//      идемпотентно и с апгрейдом уже пропатченных (1129) установок.
{
  const syncJs = read('scripts/sync_custom_nodes.js')
  expect(/function\s+patchKjnodesLowmemCompat\s*\(/.test(syncJs),
    'sync_custom_nodes.js: есть patchKjnodesLowmemCompat()')
  expect(syncJs.includes('attention=None'), 'sync_custom_nodes.js: патч добавляет kwarg attention в lowmem forward')
  expect(syncJs.includes('external_attention = attention is not None'),
    'sync_custom_nodes.js: патч различает свою и наружную (Sol-Attn) аттенту')
  expect(syncJs.includes('KJ_LOWMEM_LIST_RE') && syncJs.includes('KJ_LOWMEM_HOOK_RE'),
    'sync_custom_nodes.js: патч KJNodes идёт регулярками (не зависит от пробелов и CRLF)')
  expect(/patchKjnodesLowmemCompat\(comfyRoot\)/.test(syncJs),
    'sync_custom_nodes.js: патч применяется внутри syncStudioNodes (апдейт + start.bat)')

  const require = createRequire(import.meta.url)
  const { patchKjnodesLowmemCompat } = require('./sync_custom_nodes.js')
  const KJ_REL = join('custom_nodes', 'comfyui-kjnodes', 'nodes', 'minimax_nodes.py')
  const oldFn = [
    'def minimax_block_lowmem_forward(self, x, t_emb, mod_segments, rope_freqs, transformer_options={}):',
    '    # DiTBlock.forward, but hands h to attn in a list',
    '    h = [_mod_scale_shift(self.norm1(x), shift_msa, scale_msa, mod_segments)]',
    '    x = _mod_gate(x, gate_msa, self.attn(h, rope_freqs=rope_freqs, transformer_options=transformer_options), mod_segments)',
    '    return _mod_gate(x, gate_mlp, self.mlp(h), mod_segments)',
    '',
    'class MiniMaxLowVRAMAttention(io.ComfyNode):',
    '    pass',
    '',
  ].join('\n')
  // Как выглядит файл у тех, кому уже доехала правка 1129 (kwarg есть, h всё
  // ещё списком) — их установка обязана быть обновлена, а не пропущена.
  const v1129Fn = oldFn
    .replace('transformer_options={}):', 'transformer_options={}, attention=None):')
    .replace('    # DiTBlock.forward, but hands h to attn in a list',
      '    attention = self.attn if attention is None else attention\n    # DiTBlock.forward, but hands h to attn in a list')
    .replace('self.attn(h, rope_freqs', 'attention(h, rope_freqs')
  const tmp = mkdtempSync(join(tmpdir(), 'kjcompat-'))
  try {
    writeFileSync(join(tmp, 'main.py'), '')
    mkdirSync(dirname(join(tmp, KJ_REL)), { recursive: true })

    // апстрим без наших правок
    writeFileSync(join(tmp, KJ_REL), oldFn)
    expect(patchKjnodesLowmemCompat(tmp) === true, 'kjnodes compat: старый файл патчится')
    let patched = readFileSync(join(tmp, KJ_REL), 'utf8')
    expect(patched.includes('transformer_options={}, attention=None):'), 'kjnodes compat: kwarg attention добавлен')
    expect(patched.includes('external_attention = attention is not None'), 'kjnodes compat: наружный attention помечен')
    expect(patched.includes('attention([h] if not external_attention else h, rope_freqs=rope_freqs'),
      'kjnodes compat: Sol-Attn получает тензор, а не список h (правка 1130)')
    expect(!patched.includes('h = [_mod_scale_shift('), 'kjnodes compat: h больше не список по умолчанию')
    expect(patched.includes('class MiniMaxLowVRAMAttention'), 'kjnodes compat: остальной файл не пострадал')
    expect(patchKjnodesLowmemCompat(tmp) === false, 'kjnodes compat: повторный запуск ничего не меняет')

    // уже пропатчено правкой 1129 — апгрейдим до 1130 и только один раз
    writeFileSync(join(tmp, KJ_REL), v1129Fn)
    expect(patchKjnodesLowmemCompat(tmp) === true, 'kjnodes compat: версия правки 1129 апгрейдится')
    patched = readFileSync(join(tmp, KJ_REL), 'utf8')
    expect(patched.includes('attention([h] if not external_attention else h, rope_freqs=rope_freqs'),
      'kjnodes compat: 1129 → 1130, список только для своей аттенти')
    expect(patchKjnodesLowmemCompat(tmp) === false, 'kjnodes compat: апгрейд идемпотентен')

    // чужой файл без список-трюка — не трогаем
    writeFileSync(join(tmp, KJ_REL), oldFn.replace('h = [_mod_scale_shift(self.norm1(x), shift_msa, scale_msa, mod_segments)]',
      'h = something_else(self.norm1(x))'))
    expect(patchKjnodesLowmemCompat(tmp) === false, 'kjnodes compat: чужую/новую версию не трогает')

    // CRLF + гуляющие пробелы (KJNodes на windows-сборках, разные версии) —
    // пропустить патч = оставить юзера с падением, поэтому регулярки, а не строки
    const crlfFn = oldFn
      .replace(/\n/g, '\r\n')
      .replace('h = [_mod_scale_shift(self.norm1(x), shift_msa, scale_msa, mod_segments)]',
        'h = [ _mod_scale_shift( self.norm1(x), shift_msa, scale_msa, mod_segments ) ]')
    writeFileSync(join(tmp, KJ_REL), crlfFn)
    expect(patchKjnodesLowmemCompat(tmp) === true, 'kjnodes compat: CRLF-файл с другими пробелами тоже патчится')
    patched = readFileSync(join(tmp, KJ_REL), 'utf8')
    expect(patched.includes('attention([h] if not external_attention else h, rope_freqs=rope_freqs'),
      'kjnodes compat: CRLF-вариант починен')
    expect(!patched.includes('h = [ _mod_scale_shift('), 'kjnodes compat: список h убран и в CRLF-варианте')
    expect(patched.split('\r\n').length === crlfFn.split('\r\n').length + 2,
      'kjnodes compat: добавлены ровно две строки, переводы строк не смешаны')
    expect(patchKjnodesLowmemCompat(tmp) === false, 'kjnodes compat: CRLF-вариант идемпотентен')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}


// 13g. (правка 1148) Битая БД ассетов ComfyUI (user/comfyui.db) валит каждый
//      запуск потоком sqlite3 disk I/O error. Синхронизатор обязан удалять
//      такой файл ДО старта ComfyUI (апдейт не трогает ComfyUI), но валидную
//      БД не трогать.
{
  const syncJs = read('scripts/sync_custom_nodes.js')
  expect(/function\s+repairComfyDb\s*\(/.test(syncJs), 'sync_custom_nodes.js: есть repairComfyDb()')
  expect(/repairComfyDb\(comfyRoot\)/.test(syncJs), 'sync_custom_nodes.js: repairComfyDb вызывается в syncStudioNodes')
  expect(/SQLite format 3/.test(syncJs), 'sync_custom_nodes.js: проверяет заголовок SQLite')

  const require2 = createRequire(import.meta.url)
  const { repairComfyDb } = require2('./sync_custom_nodes.js')
  const tmp = mkdtempSync(join(tmpdir(), 'comfydb-'))
  try {
    const userDir = join(tmp, 'user')
    mkdirSync(userDir, { recursive: true })
    writeFileSync(join(tmp, 'main.py'), '')
    const db = join(userDir, 'comfyui.db')

    // 1) нулевой файл (как в реальном отчёте) + осиротевшие wal/shm/lock
    writeFileSync(db, '')
    writeFileSync(db + '-wal', '')
    writeFileSync(db + '-shm', Buffer.alloc(32768))
    writeFileSync(db + '.lock', '')
    expect(repairComfyDb(tmp) === true, 'comfy-db: нулевая БД удаляется')
    expect(!existsSync(db) && !existsSync(db + '-wal') && !existsSync(db + '-shm') && !existsSync(db + '.lock'),
      'comfy-db: вместе с БД удаляются -wal/-shm/.lock')

    // 2) валидная БД не трогается
    const valid = Buffer.alloc(1024)
    valid.write('SQLite format 3\u0000', 0, 'latin1')
    writeFileSync(db, valid)
    expect(repairComfyDb(tmp) === false, 'comfy-db: валидная БД не трогается')
    expect(existsSync(db), 'comfy-db: валидный файл остался на месте')

    // 3) битый заголовок удаляется
    writeFileSync(db, Buffer.from('not a database at all, but long enough to pass size check'.repeat(20)))
    expect(repairComfyDb(tmp) === true, 'comfy-db: битый заголовок удаляется')

    // 4) нет файла — ничего не делает
    expect(repairComfyDb(tmp) === false, 'comfy-db: отсутствие файла не ошибка')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}


// 13h. (правки 1153, 1158) Refiner-LoRA Open-Regenerate 2K: Refine (целиком и
//      «Частями»), Pass 2 двухпроходной генерации и Tile Upscale. Сила —
//      ползунок «Детализация», у каждого режима СВОЁ значение (иначе режимы
//      тянули бы настройки друг друга). Если LoRA случайно попадёт в обычный
//      customLoras-список или в шаблоны Face/ControlNet — она начнёт влиять на
//      обычную генерацию, где её быть не должно.
{
  const gen = read('src/lib/comfy/minimax-h3-template.ts')
  expect(/REFINER_LORA_NAME/.test(gen), 'minimax-h3-template: импортирует REFINER_LORA_NAME')
  expect(/const pass2ModelTail: \[string, number\] = !draft && refinerStrength > 0/.test(gen),
    'minimax-h3-template: pass2ModelTail включается только в full-режиме и при силе > 0')
  expect(/'46:39r': \{/.test(gen), 'minimax-h3-template: отдельный узел refiner-LoRA (46:39r)')
  expect(/model: pass2ModelTail/.test(gen), 'minimax-h3-template: Pass 2 гуидер/превью берут цепочку с LoRA')
  expect(/class_type: 'LoraLoaderModelOnly',\s*\n\s*_meta: \{ title: `Refiner LoRA/.test(gen),
    'minimax-h3-template: узел refiner-LoRA — LoraLoaderModelOnly')

  const refine = read('src/app/api/comfy/refine/route.ts')
  expect(/REFINER_LORA_NAME/.test(refine) && /refinerOn/.test(refine),
    'refine/route: refiner-LoRA добавляется в customLoras (Refine целиком и «Частями»)')
  expect(/refinerDetail/.test(refine), 'refine/route: принимает refinerDetail')

  const generate = read('src/app/api/comfy/generate/route.ts')
  expect(/body\.refinerLoraStrength/.test(generate) && /body\.pipeline !== 'draft'/.test(generate),
    'generate/route: refiner-LoRA только для pipeline !== draft')
  expect(/refinerDetail/.test(generate), 'generate/route: принимает refinerDetail')

  // (правка 1158) Tile Upscale: отдельный узел tu_refiner в model-цепочке.
  const tileTpl = read('src/lib/comfy/tile-upscale-template.ts')
  expect(/import \{ REFINER_LORA_NAME, clampRefinerStrength \}/.test(tileTpl),
    'tile-upscale-template: импортирует REFINER_LORA_NAME/clampRefinerStrength')
  expect(/refinerLoraStrength\?: number/.test(tileTpl),
    'tile-upscale-template: параметр refinerLoraStrength опционален (старые вызовы не ломаются)')
  expect(/if \(refinerStrength > 0\) \{/.test(tileTpl) && /modelNodes\['tu_refiner'\] = \{/.test(tileTpl),
    'tile-upscale-template: узел tu_refiner ставится только при силе > 0')
  expect(/modelSrc = \['tu_refiner', 0\]/.test(tileTpl),
    'tile-upscale-template: цепочка модели идёт через tu_refiner (иначе LoRA не применится)')
  const tile = read('src/app/api/comfy/tile-upscale/route.ts')
  expect(/refinerDetail/.test(tile) && /clampRefinerStrength/.test(tile),
    'tile-upscale/route: принимает силу «Детализации»')
  expect(/modelExists\('lora_open_regenerate_2k'\)/.test(tile),
    'tile-upscale/route: refiner-LoRA только если файл есть на диске')
  expect(/refinerLoraStrength: refinerStrength/.test(tile),
    'tile-upscale/route: сила передаётся в шаблон')

  // (правка 1158) Значения силы — отдельные на каждый режим.
  // (правка 1170) Заводская сила: 0 в генерации и Refine, 0.5 в Tile Upscale.
  expect(/refinerDetail: REFINER_LORA_STRENGTH_DEFAULT/.test(read('src/lib/gen-store.ts')),
    'gen-store: дефолт «Детализации» берётся из REFINER_LORA_STRENGTH_DEFAULT')
  expect(/\bdetail: REFINER_LORA_STRENGTH_DEFAULT/.test(read('src/lib/refine-target-store.ts')),
    'refine-target-store: своя «Детализация» вкладки Refine')
  expect(/\bdetail: REFINER_LORA_STRENGTH_TILE_DEFAULT/.test(read('src/lib/tile-upscale-target-store.ts')),
    'tile-upscale-target-store: «Детализация» Tile Upscale обязана брать TILE_DEFAULT (0.5), а не общий дефолт 0')
  expect(/export const REFINER_LORA_STRENGTH_DEFAULT = 0\b/.test(read('src/lib/comfy/refiner-lora.ts')),
    'refiner-lora: заводская сила по умолчанию обязана быть 0 (правка 1170: лора не легла сама)')
  expect(/export const REFINER_LORA_STRENGTH_TILE_DEFAULT = 0\.5/.test(read('src/lib/comfy/refiner-lora.ts')),
    'refiner-lora: нет REFINER_LORA_STRENGTH_TILE_DEFAULT = 0.5 для Tile Upscale')
  // (правка 1170) Миграция gen-store: старый дефолт 0.5 → 0, но тронутые вручную
  // значения не трогаем. Литерал 0.5 в миграции 13 обязателен: константа с тех
  // пор 0, а миграция должна помнить ИСТОРИЧЕСКОЕ значение.
  const genStore = read('src/lib/gen-store.ts')
  expect(/if \(oldVersion < 13 && state\?\.video && state\.video\.refinerDetail === 1\) \{\s*\n\s*state\.video = \{ \.\.\.state\.video, refinerDetail: 0\.5 \}/.test(genStore),
    'gen-store: миграция 13 обязана ставить литерал 0.5, а не константу дефолта')
  expect(/if \(oldVersion < 15 && state\?\.video && state\.video\.refinerDetail === 0\.5\)/.test(genStore),
    'gen-store: нет миграции 15 (правка 1170) — кто-то останется с самовключённой «Детализацией» 50%')
  expect(/version: 15,/.test(genStore), 'gen-store: версия стора не поднята до 15')
  // Ползунки — в основных параметрах, а не в «Дополнительных» (правка 1158):
  // ищем слайдер ДО переключателя showAdvanced.
  const tileView = read('src/components/h3/tile-upscale-view.tsx')
  const iDetail = tileView.indexOf('label={t("Детализация")}')
  const iAdv = tileView.indexOf('setShowAdvanced(!showAdvanced)')
  expect(iDetail > 0 && iAdv > 0 && iDetail < iAdv,
    'tile-upscale-view: ползунок «Детализация» уехал в «Дополнительные параметры»')
  expect(/refinerDetail: params\.detail/.test(tileView),
    'tile-upscale-view: сила не уходит в запрос')

  // Запрет: в остальных режимах refiner-LoRA быть не должно
  for (const f of ['src/lib/comfy/face-refine-template.ts', 'src/lib/comfy/controlnet-template.ts']) {
    expect(!/REFINER_LORA_NAME|refinerLoraStrength/.test(read(f)), `${f}: refiner-LoRA не подключена (режим не поддерживает)`)
  }
  // refiner-LoRA не должна попадать в обычный список loras.json: там она
  // управлялась бы свитчем, а не ползунком (и легла бы в Face/ControlNet).
  // Фильтр стоит на точках чтения (loras.json + авто-обход models/loras),
  // поэтому enabledCustomLoras() получает уже чистый список.
  const lorasCfg = read('src/lib/loras-config.ts')
  expect(/export function isRefinerLoraName/.test(lorasCfg),
    'loras-config: нет фильтра isRefinerLoraName')
  expect((lorasCfg.match(/!isRefinerLoraName/g) || []).length >= 2,
    'loras-config: refiner-LoRA фильтруется только в одном месте (loras.json ИЛИ обход папки), значит из второго она протечёт в Tile/Face/ControlNet')

  // 13i. (правки 1162, 1170) Базовая модель — FastH3 VSA DataFree (4-step int8
  //      convrot), мердж PRISM — альтернатива с optional: true. Встроенных лор
  //      в студии нет (1162): ни одна лора не включается сама.
  //      Имена файлов обязаны жить только в model-defaults.ts: иначе где-то
  //      останется зашитый дефолт UNETLoader и ComfyUI упадёт на отсутствующем
  //      файле, а реестр и шаблоны разъедутся.
  {
    const BASE_DIFFUSION = 'minimax_h3_fastvideo_vsa_datafree_1300step_4step_int8_convrot.safetensors'
    const ALT_DIFFUSION = 'Minimax-h3_Singularity_x_10Eros-Max_PRISM_int8.safetensors'
    const md = read('src/lib/comfy/model-defaults.ts')
    expect(new RegExp(`export const DEFAULT_DIFFUSION_MODEL =\\s*\\n?\\s*'${BASE_DIFFUSION}'`).test(md),
      'model-defaults: базовая модель не FastH3 VSA DataFree (правка 1170)')
    expect(new RegExp(`export const ALT_DIFFUSION_MODEL = '${ALT_DIFFUSION}'`).test(md),
      'model-defaults: нет ALT_DIFFUSION_MODEL — мердж PRISM должен остаться альтернативой')
    expect(!/RETIRED_LORA_FILES|isRetiredLoraName/.test(md),
      'model-defaults: в справочнике снова появился список «выведенных» лор — студия не должна молча прятать файлы пользователя')

    // Имена файлов вне model-defaults запрещены (реестр обязан интерполировать
    // константы), иначе дефолты разъедутся.
    for (const f of [
      'src/lib/models-config.ts',
      'src/lib/loras-config.ts',
      'src/app/api/comfy/diffusion-models/route.ts',
      'src/app/api/comfy/generate/route.ts',
      'src/app/api/comfy/face-refine/route.ts',
      'src/lib/comfy/minimax-h3-template.ts',
      'src/lib/comfy/refine-template.ts',
      'src/lib/comfy/tile-upscale-template.ts',
      'src/lib/comfy/face-refine-template.ts',
    ]) {
      const src = read(f)
      expect(!src.includes(BASE_DIFFUSION), `${f}: имя базовой модели зашито в обход model-defaults`)
      expect(!src.includes(ALT_DIFFUSION), `${f}: имя модели PRISM зашито в обход model-defaults`)
    }

    for (const f of [
      'src/lib/comfy/minimax-h3-template.ts',
      'src/lib/comfy/refine-template.ts',
      'src/lib/comfy/tile-upscale-template.ts',
      'src/lib/comfy/face-refine-template.ts',
    ]) {
      expect(/DEFAULT_DIFFUSION_MODEL/.test(read(f)), `${f}: дефолт UNETLoader не из model-defaults`)
    }
    expect(/DEFAULT_MODEL = DEFAULT_DIFFUSION_MODEL/.test(read('src/app/api/comfy/diffusion-models/route.ts')),
      'diffusion-models/route: дефолт селектора не из model-defaults')

    const reg = read('src/lib/models-config.ts')
    expect(/id: 'lora_open_regenerate_2k'/.test(reg),
      'models-config: refiner-LoRA пропала из реестра — режимы с «Детализацией» не найдут файл')
    expect(/id: 'diffusion'[\s\S]{0,900}diffusion_models\/\$\{DEFAULT_DIFFUSION_MODEL\}/.test(reg),
      'models-config: базовая модель в реестре не берёт имя из model-defaults')
    // (правка 1170) PRISM в реестре обязана быть альтернативой: иначе «Скачать
    // всё» и жёлтый баннер снова требуют 20.3 ГБ у всех подряд.
    expect(/id: 'diffusion_prism'[\s\S]{0,900}diffusion_models\/\$\{ALT_DIFFUSION_MODEL\}[\s\S]{0,400}optional: true/.test(reg),
      'models-config: модель PRISM есть в реестре, но не помечена optional: true (её начнут качать все)')
    expect(/import \{ ALT_DIFFUSION_MODEL, DEFAULT_DIFFUSION_MODEL \}/.test(reg),
      'models-config: ALT_DIFFUSION_MODEL не импортируется из model-defaults')

    // (правка 1162) Студия не включает ни одну лору автоматически: в loras-config
    // нет записей с enabled: true, а в сторах — поля силы встроенной лоры.
    expect(!/enabled:\s*true/.test(lorasCfg),
      'loras-config: появилась лора, которую программа включает сама')
    expect((lorasCfg.match(/isRefinerLoraName/g) || []).length >= 2,
      'loras-config: refiner-LoRA фильтруется только в одном месте — она протечёт в Tile/Face/ControlNet')
  }
}

// ── 13j) (правка 1172) апдейтер: подмена .update\\staging обязана блокировать
//      обновление. Возврат функции в PowerShell 5.1 — ВЕСЬ выходной поток, а Log()
//      пишет в него строки: без '| Out-Null' Test-StagingManifest возвращала массив
//      ['STAGING TAMPERED…', $false], который всегда truthy, и защита (правка 925)
//      срабатывала только в логе. Регресс-тест обязан существовать и запускаться.
{
  const updater = read('install/apply_update.ps1')
  expect(/\$manifestOk = \[bool\]\(@\(Test-StagingManifest\)\[-1\]\)/.test(updater),
    'apply_update.ps1: вердикт Test-StagingManifest берётся из последнего элемента вывода')
  expect(!/(if|elseif)\s*\(\s*-not\s+\(Test-StagingManifest/.test(updater),
    'apply_update.ps1: вызов Test-StagingManifest не должен стоять в скобках условия')
  expect(/Log \('STAGING TAMPERED[^\r\n]*\| Out-Null/.test(updater),
    'apply_update.ps1: Log() внутри Test-StagingManifest заглушён (| Out-Null)')
  const tamperTest = read('scripts/installer-staging-tamper-test.ps1')
  expect(/STAGING TAMPERED/.test(tamperTest), 'scripts/installer-staging-tamper-test.ps1: тест проверяет подмену staging')
  const rel = read('scripts/release.mjs')
  expect(/installer-staging-tamper-test\.ps1/.test(rel), 'scripts/release.mjs: тест подмены staging запускается при релизе')
}

// ── 13k) (правка 1173) заставка: работы идут во весь экран по очереди.
//      Подмена плитки 9:16 на клипы 16:9 не должна потеряться: файл обязан быть
//      в git (update.zip и setup.exe делаются из git-дерева, «untracked» до
//      пользователей не доезжает → чёрная заставка), а логика очереди не должна
//      возвращать src в пропсы — иначе React пишет тот же src второй раз,
//      Chromium обрывает загрузку (AbortError), `playing` не приходит и страховка
//      гоняет клипы каждые 4 с вместо их реальной длины.
{
  const splash = read('src/app/splash/page.tsx')
  const clips = [...splash.matchAll(/['"`](\/splash-videos\/([A-Za-z0-9_-]+\.mp4))['"`]/g)]
  expect(clips.length >= 1, 'splash: в src/app/splash/page.tsx нет списка клипов')
  for (const [, url, file] of clips) {
    expect(existsSync(join(ROOT, 'public', 'splash-videos', file)),
      `splash: ${url} нет на диске — заставка покажет чёрный экран`)
    const tracked = spawnSync('git', ['ls-files', `public/splash-videos/${file}`],
      { cwd: ROOT, encoding: 'utf8' }).stdout || ''
    expect(tracked.trim().length > 0,
      `splash: public/splash-videos/${file} не в git — не попадёт в update.zip и setup.exe`)
  }
  expect(/ref=\{clipRef\}/.test(splash) && !/src=\{SPLASH_CLIPS\[.*index.*\]\}/.test(splash),
    'splash: src клипа должен быть императивным (не из состояния) — иначе AbortError и провал очереди')
  expect(/el\.src = SPLASH_CLIPS\[next\]/.test(splash),
    'splash: смена клипа идёт через src на живом <video> (без пересоздания элемента)')

  // (правка 1173) у каждой работы — свой автор и ссылка; пары ищутся в
  // SPLASH_WORKS, чтобы «видео есть, а подписи нет» не уехало в релиз.
  const credits = [...splash.matchAll(/src:\s*['"`]\/splash-videos\/[A-Za-z0-9_-]+\.mp4['"`]\s*,\s*author:\s*['"`]([^'"]*)['"`]\s*,\s*url:\s*['"`]([^'"]*)['"`]/g)]
  expect(credits.length === clips.length,
    `splash: работ ${clips.length}, а подписей с автором и ссылкой — ${credits.length} (объекты вида { src, author, url })`)
  for (const [, author] of credits) {
    expect(author.trim().length > 0, 'splash: у работы пустой author — в углу будет пусто')
  }
}

if (problems.length) {
  console.error('\n[comfy-sync] ПРОВАЛ — связка обновления нод нарушена:')
  for (const p of problems) console.error('  FAIL  ' + p)
  console.error('\nПравило: любое изменение custom nodes или install/comfy-patches обязано')
  console.error('доезжать до ComfyUI при запуске (электрон и start.bat). Подробности —')
  console.error('в AGENTS.md, раздел «Обновления и ноды ComfyUI».')
  process.exit(1)
}

console.log(`[comfy-sync] OK — проверено ${ok.length} пунктов связки нод и патчей.`)
