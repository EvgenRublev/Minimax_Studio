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
import Module, { createRequire } from 'node:module'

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

// TS-модули через require-хуки: у H3/Refine-шаблонов относительные импорты БЕЗ
// расширения ('../video-format'), а ESM-импорт .ts их не тянет.
async function loadTs(...rels) {
  const tsMod = await import('typescript')
  const ts = tsMod.default ?? tsMod
  const reqTs = createRequire(import.meta.url)
  const origResolve = Module._resolveFilename
  Module._resolveFilename = function (request, ...rest) {
    if (request.startsWith('@/')) request = join(ROOT, 'src', request.slice(2))
    return origResolve.call(this, request, ...rest)
  }
  reqTs.extensions['.ts'] = function (mod, filename) {
    const out = ts.transpileModule(readFileSync(filename, 'utf-8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
      fileName: filename,
    }).outputText
    mod._compile(out, filename)
  }
  // (правка 1211) Спека ассистента импортирует prompt-guide.md — в тестах он
  // нужен просто строкой, как его собирает Next.
  reqTs.extensions['.md'] = function (mod, filename) {
    mod._compile(`module.exports = ${JSON.stringify(readFileSync(filename, 'utf-8'))}`, filename)
  }
  try {
    return rels.map((r) => reqTs(join(ROOT, r)))
  } finally {
    Module._resolveFilename = origResolve
    delete reqTs.extensions['.ts']
    delete reqTs.extensions['.md']
  }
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
  // (правка 1262) Папка-ОВЕРРЕЙД чужой ноды — НЕ пакет целиком, а только
  // изменённые файлы: syncStudioNodes() кладёт их ПОСЛЕГО того, что скачал
  // установщик (install/nodes.json). Кладать сюда __init__.py нельзя: он
  // перезатрёт регистрацию нод у пользователя, если upstream позже поменяет
  // список нод, а пин мы не поднимем. Значит требование «валидный пакет» к
  // такой папке неприменимо, но она обязана сама себя назвать: OVERRIDE.txt с
  // пином и объяснением, откуда файл и почему он локальный.
  const noInit = dirs.filter((d) => !existsSync(join(cnDir, d, '__init__.py')))
  for (const d of noInit) {
    expect(existsSync(join(cnDir, d, 'OVERRIDE.txt')),
      `нода ${d}: нет __init__.py и нет OVERRIDE.txt — непонятно, оверрайд это или битый пакет`)
  }
  for (const d of dirs) {
    if (noInit.includes(d)) continue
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
  // (правка 1337) Потолок загрузки: оба поддерживаемых ядра получают 1 ГиБ
  expect(has(f33, '--max-upload-size') && has(f44, '--max-upload-size'),
    'comfy-launch-args: ядра 0.33/0.44 получают --max-upload-size (потолок 10/100 МиБ → 1 ГиБ)')
  for (const [ver, r] of [['0.33.0', f33], ['0.44.0', f44]]) {
    for (const f of ['--windows-standalone-build', '--use-ck-attention', '--disable-auto-launch',
      '--reserve-vram', '--disable-async-offload', '--vram-headroom']) {
      expect(has(r, f), `comfy-launch-args: ядро ${ver} теряет нужный флаг ${f}`)
    }
  }
  const fUnknown = comfyFlags(v, '')
  expect(has(fUnknown, '--disable-fast-disk'),
    'comfy-launch-args: неизвестная версия ядра ничего не обрезает (прежнее поведение)')
  expect(!has(fUnknown, '--max-upload-size') && fUnknown.skipped.includes('--max-upload-size'),
    'comfy-launch-args: неизвестное/старое ядро --max-upload-size не получает (argparse упал бы)')
  const off = comfyFlags({ ...v, vramHeadroom: '0', nvmlPressure: '0', pinnedMemory: '0', dynamicVram: '0', fastDisk: '1' }, '0.44.0')
  expect(!has(off, '--vram-headroom') && has(off, '--disable-nvml-pressure') &&
    has(off, '--disable-pinned-memory') && has(off, '--disable-dynamic-vram') && has(off, '--fast-disk'),
    'comfy-launch-args: ключи config.ini переводятся во флаги правильно')
  expect(comfyCoreVersion(join(ROOT, 'ComfyUI')) === readComfyVersion(join(ROOT, 'ComfyUI')),
    'comfy-launch-args: версию ядра читает тот же модуль, что выбирает наборы патчей')
}
// (правка 1337) Потолок загрузки ComfyUI (413 «Maximum request body size…»):
// роут не стейджит 413 в ловушку, клиент жмёт картинки, start.bat знает про флаг
{
  const upRoute = read('src/app/api/comfy/upload/route.ts')
  const genRoute = read('src/app/api/comfy/generate/route.ts')
  const genView = read('src/components/h3/generate-view.tsx')
  const upLib = read('src/lib/upload.ts')
  // (в исходнике роутов регэксп написан как \\(413\\) — ищем литералом)
  expect(upRoute.includes('\\(413\\)') && /status: 413/.test(upRoute),
    'upload route: 413 отдаётся честно (стейдж — ловушка, файл отобьётся при генерации)')
  expect(/compressImageFile/.test(upLib) && /res\.status === 413/.test(upLib),
    'upload.ts: 413 на картинке = авто-упаковка и повтор загрузки')
  expect(genRoute.includes('\\(413\\)'),
    'generate route: 413 превращается в человеческий текст')
  expect(/compressed/.test(genView),
    'generate-view: говорит, что картинка ужата автоматически')
  expect(/MAXUPLOAD_FLAG/.test(bat) && /compareVersions\(v,'0\.33\.0'\)/.test(bat),
    'start.bat: --max-upload-size только для известного ядра 0.33+')
  const views1337 = JSON.parse(read('src/lib/i18n/messages/en/views.json'))
  for (const k of ['Файл слишком большой для ComfyUI',
    'Картинка сжата автоматически, чтобы влезть в лимит загрузки']) {
    expect(k in views1337, `views.json: нет строки правки 1337: ${k}`)
  }
}
// (правка 1338) Редактирование стандартных И своих пресетов через ПКМ:
// override-стор → третья карта resolvePresetFragments → роут → редактор с целью
{
  const ovLib = read('src/lib/comfy/preset-overrides.ts')
  const ppLib = read('src/lib/comfy/prompt-presets.ts')
  const genRoute1338 = read('src/app/api/comfy/generate/route.ts')
  const picker = read('src/components/h3/preset-picker.tsx')
  const editor = read('src/components/h3/preset-editor.tsx')
  const genView1338 = read('src/components/h3/generate-view.tsx')
  const photoView = read('src/components/h3/photo-view.tsx')
  const hook1338 = read('src/hooks/use-video-gen.ts')

  expect(/h3-preset-overrides/.test(ovLib) && /overrideFragmentMap/.test(ovLib),
    'preset-overrides: персист «h3-preset-overrides» и карта «id → правленый фрагмент»')
  expect(/overrides\?: Record<string, string>/.test(ppLib) && /overrides\?\.\[id\]/.test(ppLib),
    'prompt-presets: правка пользователя ставится выше фрагмента каталога')
  expect(genRoute1338.includes('promptPresetsOverrides'),
    'generate route: тело принимает promptPresetsOverrides')
  expect(genRoute1338.includes('resolvePresetFragments(body.promptPresets, body.promptPresetsCustom, body.promptPresetsOverrides)'),
    'generate route: карта override\'ов уходит в resolvePresetFragments')
  expect(/promptPresetsOverrides\?: Record<string, string>/.test(read('src/lib/comfy/video-config.ts')),
    'video-config: тип запроса знает promptPresetsOverrides')
  expect(/promptPresetsOverrides/.test(hook1338),
    'use-video-gen: прокидывает карту правок в тело запроса')
  expect(/onContextMenu/.test(picker) && /onEdit\?/.test(picker),
    'preset-picker: ПКМ на карточках открывает меню с пунктом «Редактировать»')
  expect(/PresetEditTarget/.test(editor) && /setOverride\(editBuiltin/.test(editor) && /resetOverride/.test(editor),
    'preset-editor: цель правки custom/builtin, сохранение в override-стор, сброс к оригиналу')
  expect(/overrideFragmentMap\(usePresetOverrides\.getState\(\)\.byId/.test(genView1338) &&
    /overrideFragmentMap\(usePresetOverrides\.getState\(\)\.byId/.test(photoView),
    'обе вкладки шлют карту правок встроенных пресетов')
  const views1338 = JSON.parse(read('src/lib/i18n/messages/en/views.json'))
  for (const k of ['Редактировать', 'Сбросить к оригиналу', 'изменён',
    'Пресет возвращён к оригиналу',
    'Правка встроенного пресета хранится отдельно — каталог кода не меняется']) {
    expect(k in views1338, `views.json: нет строки правки 1338: ${k}`)
  }
}
// (правка 1339) Пан фото-редактора — «как grab»: содержимое следует за курсором
// (правка 1345: scroll-ветка убрана, пан одна — трансформ; знак сохранён)
{
  const pe = read('src/components/h3/photo-editor.tsx')
  expect(/p\.startOffsetX \+ dx/.test(pe) && /p\.startOffsetY \+ dy/.test(pe),
    'photo-editor: transform-пан следует за курсором (знак grab, не инверсия)')
  expect(/setPanOffset\(\{/.test(pe),
    'photo-editor: пан сдвигает холст трансформом на любом зуме (знак grab, правка 1339)')
  expect(/isPanning \? 'grabbing' : 'grab'/.test(pe),
    'photo-editor: курсор grab/grabbing на месте')
}
// (правка 1340) пустые папки «Ассетов» видны: каталоги едут с диска
// (listRefmodFolders), а не выводятся из полей folder ассетов
{
  const cfg = read('src/lib/refmod-config.ts')
  const route1340 = read('src/app/api/refmods/route.ts')
  const store = read('src/lib/refmods-store.ts')
  const view = read('src/components/h3/assets-view.tsx')
  expect(/export function listRefmodFolders\(\): string\[\]/.test(cfg),
    'refmod-config: обход каталогов models/refmods (рекурсивно, с диска)')
  expect((route1340.match(/folders: listRefmodFolders\(\)/g) ?? []).length >= 5,
    'refmods route: GET и все операции с папками отдают свежий список каталогов')
  expect(/folders: Array\.isArray\(data\.folders\)/.test(store) && /folders: \[\]/.test(store),
    'refmods-store: стор держит каталоги и обновляет их из ответа')
  expect(/for \(const f of folders\)/.test(view) && /map\.set\(seg, 0\)/.test(view),
    'assets-view: плитки строятся из каталогов с диска; пустая папка = счётчик 0')
  expect(/\[assets, folders, folderPath\]/.test(view),
    'assets-view: пересчёт плиток подписан и на каталоги')
}
// (правка 1342) папки «Ассетов» — карточки в сетке, а не плитки в строке
{
  const view1342 = read('src/components/h3/assets-view.tsx')
  expect(/function FolderCard\(/.test(view1342) && /function NewFolderCard\(/.test(view1342),
    'assets-view: карточка папки и карточка «Новая папка»')
  expect(/<FolderCard/.test(view1342) && /<NewFolderCard/.test(view1342),
    'assets-view: папки рисуются в сетке рядом с ассетами')
  expect(/onDragOver=\{\(e\) => \{ if \(dragIsAsset\(e\)\) e\.preventDefault\(\) \}\}/.test(view1342),
    'assets-view: сетка принимает drag&drop карточек ассета')
  expect(!/FolderPlusIcon className="h-3\.5 w-3\.5"[^\n]*\n[^\n]*Новая папка/.test(view1342),
    'assets-view: старой кнопки-«плитки» «Новая папка» в строке больше нет')
  const views1342 = JSON.parse(read('src/lib/i18n/messages/en/views.json'))
  for (const k of ['Пустая папка', 'ассет', 'ассетов']) {
    expect(k in views1342, `views.json: нет строки правки 1342: ${k}`)
  }
}
// (правка 1341) 409 «Ассистент уже генерирует»: heartbeat мультимодального
// префила — клиент не обрывается своим сторжом тишины, а сервер видит мёртвый
// сокет за секунды и снимает gen_lock (иначе зомби-генерация держит его часами)
{
  const llmPy = read('tools/llm_server.py')
  expect(/:hb/.test(llmPy) && /def _heartbeat\(/.test(llmPy),
    'llm_server: SSE-heartbeat (:hb) во время префила')
  expect(/def _open_prefill\(/.test(llmPy) && /hb_stop\.wait\(15/.test(llmPy),
    'llm_server: префилл в потоке, heartbeat раз в 15 с')
  expect(/hb_broken = True/.test(llmPy) && /abort_flag\.set\(\)/.test(llmPy),
    'llm_server: мёртвый сокет = abort-флаг (адресный), лок освобождается после префила')
  expect(/or hb_broken/.test(llmPy) && /nonlocal hb_broken/.test(llmPy),
    'llm_server: циклу чанков виден hb_broken (nonlocal, условие break)')
  expect(/t_prefill\.join\(timeout=5\.0\)/.test(llmPy) && /touch\(\)/.test(llmPy),
    'llm_server: пока префилл жив — активность отмечается (idle не срабатывает)')
}
// (правка 1343) диалог «Удалить папку?»: три кнопки не умещались в 520 px —
// шире 640 px и переносимый ряд кнопок
{
  const view1343 = read('src/components/h3/assets-view.tsx')
  const dStart = view1343.indexOf('<Dialog open={confirmFolder !== null}')
  expect(dStart >= 0, 'assets-view: диалог удаления папки существует')
  const dSeg = view1343.slice(dStart, dStart + 2500)
  expect(/w-\[640px\] max-w-\[94vw\] sm:max-w-\[640px\]/.test(dSeg),
    'assets-view: ширина диалога удаления — 640px')
  expect(!/w-\[520px\]/.test(dSeg),
    'assets-view: старой ширины 520px в диалоге удаления нет')
  expect(/flex flex-wrap justify-end gap-2/.test(dSeg),
    'assets-view: ряд кнопок переносится (flex-wrap)')
}
// (правка 1344) Bonsai 2.5 27B — третий вариант ассистента: СВОЙ движок
// (пин PrismML b12368), MTP draft-head, --min-p 0, reasoning_effort=medium
{
  const runner1344 = read('src/lib/llm-runner.ts')
  expect(/LLM_MODEL_BONSAI25 = 'bonsai25'/.test(runner1344),
    'llm-runner: маркер bonsai25 существует')
  expect(/LLM_MODEL_BONSAI25\) \? 'bonsai'/.test(runner1344),
    'llm-runner: bonsai25 включает bonsai-бэкенд')
  expect(/llama\.cpp-2\.5/.test(runner1344),
    'llm-runner: движок 2.5 живёт в отдельной подпапке (Bonsai 2 не перезаписывается)')
  expect(/'--spec-type', 'draft-mtp'/.test(runner1344) && /'--spec-draft-n-max', '3'/.test(runner1344) && /'--spec-draft-p-min', '0'/.test(runner1344),
    'llm-runner: MTP draft-head включён (n-max 3, p-min 0 — consumer-профиль карточки)')
  expect(/'--min-p', '0'/.test(runner1344),
    'llm-runner: --min-p 0 (дефолт 0.05 режет тернарные хвосты 2.5)')
  expect(/'llm_assistant_bonsai25'/.test(runner1344),
    'llm-runner: активная модель 2.5 отдаёт свой виртуальный id')
  const models1344 = read('src/lib/models-config.ts')
  for (const id of ['bonsai25_engine_bin', 'bonsai25_engine_cudart', 'bonsai25_model', 'bonsai25_mmproj']) {
    expect(models1344.includes(`id: '${id}'`), `models-config: запись ${id}`)
  }
  expect(/prism-b12368-cefef7c/.test(models1344),
    'models-config: движок 2.5 запинен на prism-b12368-cefef7c')
  expect(/Ternary-Bonsai-2\.5-27B-PTQ1_0-mtp\.gguf/.test(models1344),
    'models-config: модель 2.5 — PTQ1_0-mtp (встроенный draft-head)')
  const dl1344 = read('src/lib/model-downloader.ts')
  expect(/llm_assistant_bonsai25: \['bonsai25_engine_bin'/.test(dl1344),
    'model-downloader: бандл докачки 2.5')
  const sel1344 = read('src/components/h3/llm-model-selector.tsx')
  expect(/id: 'llm_assistant_bonsai25'/.test(sel1344) && /filename: 'bonsai25'/.test(sel1344),
    'llm-model-selector: пункт Bonsai 2.5 с маркером bonsai25')
  const panel1344 = read('src/components/h3/models-panel.tsx')
  expect(/startsWith\('bonsai25_'\)/.test(panel1344),
    'models-panel: записи 2.5 видимы (префикс bonsai25_ проверен отдельно)')
  expect(/selectedLlm === 'bonsai25'/.test(panel1344),
    'models-panel: семья 2.5 отдельная — «Скачать все» не тянет набор Bonsai 2 при выбранной 2.5')
  const sampling1344 = read('src/lib/llm-sampling.ts')
  expect(/BONSAI25_PRESET: SamplingParams/.test(sampling1344) && /temperature: 1\.0/.test(sampling1344),
    'llm-sampling: thinking-пресет 2.5 (temp 1.0 / top_p 0.95 / min_p 0) существует')
  expect(/modelId === 'llm_assistant_bonsai25'[\s\S]{0,200}BONSAI25_PRESET/.test(sampling1344),
    'llm-sampling: активная модель 2.5 получает свой пресет до generic-bonsai ветки')
  expect(/'--temp', '1\.0', '--top-p', '0\.95'/.test(runner1344),
    'llm-runner: серверные дефолты 2.5 — thinking-строка с --min-p 0')
  const routeCap1344 = read('src/app/api/llm/chat/route.ts')
  expect(/Math\.max\(cfg\.llmMaxOutputTokens, 8192\)/.test(routeCap1344),
    'chat route: пол output-лимита 8192 для 2.5 (thinking не обрывается внутри reasoning)')
  const digest1344 = read('src/lib/llm-ref-digest.ts')
  expect(/'llm_assistant_bonsai25' \? 4096 : DIGEST_MAX_TOKENS/.test(digest1344),
    'llm-ref-digest: cap дайджеста 2.5 поднят (4096 вместо 420)')
  const banner1344 = read('src/components/h3/models-warning-banner.tsx')
  expect(/isBonsai25Selected/.test(banner1344) && /startsWith\('bonsai25_'\)/.test(banner1344),
    'models-warning-banner: записи 2.5 учитываются только при выбранной 2.5 (без фантомов у Qwen/Bonsai 2)')
  expect(/startsWith\('bonsai25_'\)/.test(read('src/app/api/models/delete/route.ts')),
    'models delete: набор 2.5 под замком, когда Bonsai выбрана ассистентом')
  expect(/export const BONSAI_DOWNLOAD_BUNDLES/.test(dl1344) && /sizeBytes: model\.sizeBytes/.test(dl1344),
    'model-downloader: карта наборов экспортируется, статус несёт sizeBytes')
  expect(/llmBundles/.test(read('src/app/api/models/status/route.ts')),
    'models/status: карта наборов отдаётся клиенту')
  expect(/md\.llmBundles/.test(read('src/components/h3/assistant/assistant-view.tsx')),
    'assistant-view: жёлтая плашка агрегирует прогресс и размер набора Bonsai 2.5')
  expect(/modelDirRel/.test(read('src/app/api/llm/status/route.ts')) && /status\?\.modelDirRel/.test(read('src/components/h3/assistant/assistant-view.tsx')),
    'llm status + карточка: показывается реальный каталог загрузки (Bonsai — папка сборки, не ComfyUI/models/llm)')

  // ── Правка 1345: фоторедактор — пан на всех зумах + разрешение холста/экспорта ──
  const pe1345 = read('src/components/h3/photo-editor.tsx')
  expect(!/useScroll/.test(pe1345) && /e\.buttons & 4/.test(pe1345),
    'photo-editor: пан одним трансформ-путём на всех зумах (scroll-ветка убрана, стоп-гард по кнопке)')
  expect(/const resizeCanvas = useCallback/.test(pe1345) && /imageSmoothingQuality = 'high'/.test(pe1345),
    'photo-editor: ресайз холста resample-ит все слои (качество high)')
  expect(/buildExportCanvas/.test(pe1345) && /exportScale/.test(pe1345)
    && /buildExportCanvas\(exportScale\)/.test(pe1345),
    'photo-editor: экспорт и «в галерею» в выбранном разрешении (×1/×2/×4)')
  expect(/ScalingIcon/.test(pe1345) && /setSizeDialogOpen\(true\)/.test(pe1345),
    'photo-editor: кнопка «Размер холста» с диалогом в тулбаре')

  // ── Правка 1346: фоторедактор — кроп, поворот/зеркало, коррекция, резкость ──
  const pep = read('src/lib/comfy/photo-editor-project.ts')
  expect(/'crop'/.test(pep) && /export function unsharpPixels/.test(pep)
    && /export function adjustmentFilterString/.test(pep),
    'photo-editor-project: инструмент кроп + чистые хелперы (unsharp, CSS-фильтр)')
  expect(/cropDragRef/.test(pe1345) && /applyCrop/.test(pe1345) && /paintCropOverlay/.test(pe1345),
    'photo-editor: кроп — превью выделения и «Применить кроп», режет холст и слои')
  expect(/rebuildAllLayers\(h, w/.test(pe1345) && /cx\.rotate\(Math\.PI \/ 2\)/.test(pe1345)
    && /cx\.scale\(-1, 1\)/.test(pe1345),
    'photo-editor: поворот 90° и зеркало перестраивают все слои (история — снапшот документа, правка 1349)')
  expect(/ctx\.filter = adjFilter/.test(pe1345) && /saturate\(/.test(pep) && /hue-rotate\(/.test(pep),
    'photo-editor: коррекция — CSS-фильтр по активному слою с живым превью')
  expect(/unsharpPixels\(img\.data/.test(pe1345) && /SHARPEN_AMOUNT/.test(pe1345),
    'photo-editor: резкость (unsharp) по активному слою')

  // ── Правка 1349: свободный зум к курсору, группа «Эффекты», сила резкости,
  //    граница канваса, сетка позади слоёв, Ctrl+Z после глобальных операций ──
  {
    const pep9mod = await import('../src/lib/comfy/photo-editor-project.ts')
    // Поведение привязки: мировая точка остаётся под курсором после зума.
    const z1 = pep9mod.zoomAroundPoint({ x: 0, y: 0 }, 1, 2, { x: 100, y: 50 })
    expect(z1.zoom === 2 && z1.pan.x === -100 && z1.pan.y === -50,
      `zoomAroundPoint: зум ×2 вокруг точки (100,50) → пан (−100,−50) — ${z1.pan.x},${z1.pan.y}`)
    expect(Math.abs((100 - z1.pan.x) / z1.zoom - 100) < 1e-9
      && Math.abs((50 - z1.pan.y) / z1.zoom - 50) < 1e-9,
      'zoomAroundPoint: мировая точка возвращается под курсор (якорь точен)')
    const z2 = pep9mod.zoomAroundPoint({ x: -40, y: 10 }, 0.5, 0.25, { x: 200, y: 120 })
    expect(Math.abs((200 - z2.pan.x) / z2.zoom - 480) < 1e-9
      && Math.abs((120 - z2.pan.y) / z2.zoom - 220) < 1e-9,
      'zoomAroundPoint: произвольные пан/зум — якорь точен')
    expect(/export function zoomAroundPoint/.test(pep),
      'photo-editor-project: чистая арифметика зума (исполняется стражей)')
  }
  expect(/transformOrigin: '0 0'/.test(pe1345) && /scale\(\$\{zoom\}\)/.test(pe1345)
    && /viewportRef/.test(pe1345) && !/scrollContainerRef/.test(pe1345) && !/wheelTargetRef/.test(pe1345),
    'photo-editor: вьюпорт — трансформ translate(pan) scale(zoom), скролл-ветка убрана')
  expect(/const applyZoomAt = useCallback/.test(pe1345)
    && /applyZoomAt\(zoomRef\.current \* factor/.test(pe1345)
    && /applyZoomAt\(zoomRef\.current \/ 1\.25\)/.test(pe1345)
    && /applyZoomAt\(zoomRef\.current \* 1\.25\)/.test(pe1345),
    'photo-editor: один путь зума на колесо и кнопки — якорь под курсором / в центре')
  expect(/zoomAroundPoint\(panOffsetRef\.current/.test(pe1345),
    'photo-editor: привязка зума — точная арифметика, не докрутка скролла после рендера')
  expect(/strokeRect\(0, 0, canvasW, canvasH\)/.test(pe1345)
    && /Рамка канваса — ВСЕГДА видна/.test(pe1345),
    'photo-editor: граница канваса рисуется всегда (любой инструмент, любой зум)')
  expect(pe1345.indexOf("backgroundSize: '50px 50px'") > 0
    && pe1345.indexOf("backgroundSize: '50px 50px'") < pe1345.indexOf('ref={mainCanvasRef}'),
    'photo-editor: сетка — первый ребёнок холста, ПОЗАДИ всех слоёв')
  expect(['onClick={rotateCanvas}', 'onClick={mirrorCanvas}', "showEffect('sharp')", "showEffect('light')"].every(s => pe1345.includes(s)),
    'photo-editor: поворот и зеркало на панели изображения, резкость и коррекция в инструментах')
  expect(/setSharpOpen\(kind === 'sharp'\)/.test(pe1345) && /sharpPreviewRef/.test(pe1345)
    && /<Dial [^>]*min=\{0\} max=\{200\} value=\{sharpAmount\}/.test(pe1345)
    && /type="range" min=\{min\} max=\{max\}/.test(read('src/components/h3/editor-controls.tsx')),
    'photo-editor: боковая панель резкости с ползунком 0–200 % и живым превью')
  expect(/snapshotDocument/.test(pe1345) && /kind === 'document'/.test(pe1345)
    && /restoreDocument/.test(pe1345)
    && !/undoStackRef\.current = \[\]\s*redoStackRef\.current = \[\]\s*setCropRect/.test(pe1345),
    'photo-editor: поворот/зеркало/кроп/ресайз снапшотят документ — Ctrl+Z откатывает их')
  expect(/isTextEntry/.test(pe1345) && /'range', 'checkbox'/.test(pe1345),
    'photo-editor: Ctrl+Z глотают только текстовые поля — ползунок не блокирует undo')
  {
    const views1349 = JSON.parse(read('src/lib/i18n/messages/en/views.json'))
    expect('Эффекты' in views1349, 'i18n: «Эффекты» есть в en/views.json')
  }

  // ── Правка 1350: создание ассета — в общей очереди и под FIFO-ходом ──
  {
    const gqs = read('src/lib/gen-queue-store.ts')
    expect(/\| 'refmod'/.test(gqs) && /refmod: MODE_COLOR\.assets/.test(gqs)
      && /refmod: 'Ассет'/.test(gqs) && /'refmod',\s*\/\/ \(правка 1350\)/.test(gqs),
      'queue-store: тип «refmod» — цвет вкладки «Ассеты», подпись, KNOWN_TYPES (переживает reload)')
    const ct = read('src/lib/comfy-turn.ts')
    expect(/'face-refine',\s*\n[\s\S]{0,300}?'refmod',/.test(ct) && /COMFY_GATED_TYPES/.test(ct),
      'comfy-turn: «refmod» под FIFO-ходом — ассет ждёт генерации, а не идёт параллельно')
    const rms = read('src/lib/refmods-store.ts')
    expect(/enqueue\('refmod', req\.title\)/.test(rms)
      && /await acquireComfyTurn\(qid\)/.test(rms)
      && rms.indexOf('acquireComfyTurn') < rms.indexOf("/api/refmods/create'"),
      'refmods-store: сборка ассета встаёт в очередь и ждёт хода ДО отправки в ComfyUI')
    expect(/!gotTurn/.test(rms) && /setStatus\(qid, 'cancelled'\)/.test(rms),
      'refmods-store: отмена во время ожидания хода — чистый выход, без запроса в ComfyUI')
    expect(/setStatus\(qid, 'error', msg\)/.test(rms)
      && /setPromptId\(qid, data\.promptId\)/.test(rms)
      && /queueId: qid/.test(rms),
      'refmods-store: promptId и terminal-статус пишутся в карточку очереди (ход не залипает)')
    expect(/markRefmodCancelRequested/.test(rms)
      && /cancelMarked/.test(rms) && /q\.setStatus\(job\.queueId/.test(rms),
      'refmods-store: pollJobs переносит состояние джоба в очередь; отмена не «прервалось»')
    const qi = read('src/components/queue-indicator.tsx')
    expect(/refmod: BoxesIcon/.test(qi)
      && /item\.type === 'refmod' && item\.promptId/.test(qi),
      'queue-indicator: иконка и ветка отмены для «refmod»')
    const views1350 = JSON.parse(read('src/lib/i18n/messages/en/views.json'))
    expect('Ассет' in views1350 && 'Создание ассета отменено' in views1350,
      'i18n: «Ассет» и «Создание ассета отменено» есть в en/views.json')
  }

  // ── Правка 1351: новый ассет из папки — внутри неё, а не в корне ──
  {
    const route = read('src/app/api/refmods/create/route.ts')
    expect(/normalizeFolderPath\(body\.folder\)/.test(route)
      && /folder \? `\$\{folder\}\/\$\{base\}` : base/.test(route)
      && /id = folder \? `\$\{folder\}\/\$\{base\}_\$\{n\}`/.test(route),
      'refmods/create: новый ассет получает id «folder/name» — номерная версия тоже в папке')
    const rms = read('src/lib/refmods-store.ts')
    expect(/folder\?: string/.test(rms),
      'refmods-store: RefModCreateRequest несёт папку')
    const dlg = read('src/components/h3/asset-create-dialog.tsx')
    expect(/folder\?: string/.test(dlg) && /\.\.\.\(folder \? \{ folder \} : \{\}\)/.test(dlg)
      && /t\('в папке'\)/.test(dlg),
      'asset-create-dialog: папка уходит в запрос и видна в заголовке')
    const av = read('src/components/h3/assets-view.tsx')
    expect(/folder=\{folderPath\}/.test(av),
      'assets-view: открытая папка вкладки передаётся диалогу')
    const views1351 = JSON.parse(read('src/lib/i18n/messages/en/views.json'))
    expect('в папке' in views1351, 'i18n: «в папке» есть в en/views.json')
  }

  // ── Правка 1352: вкладка «Киноблиотека» — локальная библиотека кадров фильмов ──
  {
    const sb = read('src/components/h3/sidebar.tsx')
    expect(/'assets' \| 'library' \| 'gallery'/.test(sb),
      'sidebar: TabType расширен вкладкой «library»')
    // (правка 1357) вкладка переименована в «Кинотеку»
    expect(/t\('Кинотека'\)/.test(sb) && /ProjectorIcon/.test(sb),
      'sidebar: пункт «Кинотека» с иконкой проектора')
    // (правка 1412) цвет режима — либо хекс, либо тема-зависимая константа
    // MODE_ACCENT (var(--mode-accent)): важно, что ключ library вообще имеет цвет
    expect(/library: ('#|MODE_ACCENT)/.test(read('src/lib/mode-colors.ts')),
      'mode-colors: у «Киноблиотеки» свой цвет')
    expect(/library: LibraryView/.test(read('src/app/page.tsx')),
      'page: вкладка library ведёт в LibraryView')
    const lib = read('src/lib/film-library.ts')
    expect(/export function filmLibraryRoot/.test(lib) && /export async function listFilms/.test(lib)
      && /export function filmFramePath/.test(lib),
      'film-library: корень data/film-library, список фильмов, безопасный путь кадра')
    const route = read('src/app/api/films/route.ts')
    expect(/export async function GET/.test(route) && /export async function POST/.test(route)
      && /force-dynamic/.test(route),
      'api/films: список + добавление, роут всегда живой')
    expect(/req\.formData\(\)/.test(route) && /form\.get\('title'\)/.test(route)
      && /form\.getAll\('frames'\)/.test(route),
      'api/films: POST — редактор (правка 1353): название + кадры multipart с компьютера')
    expect(/serveLocalFile/.test(read('src/app/api/films/image/route.ts')),
      'api/films/image: отдача кадра с Range')
    const view = read('src/components/h3/library-view.tsx')
    expect(/fetch\('\/api\/films'/.test(view) && /RefViewerDialog/.test(view),
      'library-view: список фильмов и просмотрщик кадров (правка 1353: галерейный RefViewerDialog)')
    expect(/h3:films-refresh/.test(view),
      'library-view: событие обновления списка после добавления фильма')
    {
      const meta = JSON.parse(read('data/film-library/Dark Shadows (2012)/meta.json'))
      expect(meta.year === 2012 && meta.credits.length === 4 && meta.images.length === 65,
        'кинобиблиотека: Dark Shadows (2012) — 65 кадров, 4 кредита')
      const frames = readdirSync(join(ROOT, 'data', 'film-library', 'Dark Shadows (2012)')).filter((f) => f.endsWith('.jpg'))
      expect(frames.length === 65, `кинобиблиотека: на диске 65 jpg (нашли ${frames.length})`)
    }
    const views1352 = JSON.parse(read('src/lib/i18n/messages/en/views.json'))
    expect('Кинотека' in views1352 && 'Добавить фильм' in views1352
      && 'Кадры с компьютера' in views1352 && 'Название фильма, мультика, клипа или видео' in views1352,
      'i18n: ключи «Кинотека»/«Добавить фильм»/«Кадры с компьютера» есть в en/views.json')

    // (правка 1352) Dev-сборка: Next 16 компилирует instrumentation.ts под все
    // рантаймы, а она тянет Node-only модули — в браузерных компиляциях они
    // должны резолвиться, иначе оверлей Build Error валил каждый маршрут.
    const cfg = read('next.config.ts')
    expect(/fs: false/.test(cfg) && /path: false/.test(cfg),
      'next.config: fallback заглушает fs/path в браузерных компиляциях (dev-маршруты живы)')
    const purge = read('src/lib/refmod-purge.ts')
    expect(!/from 'node:/.test(purge) && /import fs from 'fs'/.test(purge),
      'refmod-purge: импорты без «node:»-префикса — схема «node:» в браузерных компиляциях не резолвится')
  }

  // ── Правка 1353: киноблиотека по feedback юзера — ширина, редактор, галерейный просмотрщик ──
  {
    const view = read('src/components/h3/library-view.tsx')
    expect(!/max-w-6xl/.test(view),
      'library-view: сетки на всю ширину — без узкого max-w-6xl')
    expect(!/film-grab/.test(view),
      'library-view: в интерфейсе нет film-grab и ссылок на внешний ресурс')
    // (правка 1353) Корень вкладки — flex-элемент строки в page.tsx
    // (motion.div «h-full flex»): без явной ширины он сжимается до контента,
    // и на широком экране сетка кадров встаёт полосой слева с пустой
    // правой половиной (скриншот юзера 15.12.2026).
    expect(/className="h-full w-full min-w-0 min-h-0 overflow-y-auto"/.test(view),
      'library-view: корень вкладки берёт ширину области (w-full min-w-0) — иначе на широком экране сетка полосой')
    expect(/RefViewerDialog/.test(view) && /kind: 'image'/.test(view) && !/function Lightbox/.test(view),
      'library-view: кадр открывается галерейным просмотрщиком, самодельного лайтбокса нет')
    const route = read('src/app/api/films/route.ts')
    expect(!/wp-json/.test(route) && /IMAGE_EXT/.test(route),
      'api/films: REST film-grab убран — кадры это файлы с компьютера')
    const views = JSON.parse(read('src/lib/i18n/messages/en/views.json'))
    expect('Укажите название' in views && 'Добавьте хотя бы один кадр' in views,
      'i18n: ключи редактора «Укажите название»/«Добавьте хотя бы один кадр» есть в en/views.json')
    // (правка 1353) Ctrl+C в приложении: системный мост может отказать буферу —
    // хелпер обязан попробовать буфер рендерера, а main оставить диагностику.
    const svf = read('src/lib/save-video-frame.ts')
    expect(/writeImageToClipboard\(/.test(svf) && /code: r\.code/.test(svf),
      'буфер обмена: после отказа моста пробуем буфер рендерера (Ctrl+C в приложении)')
    const mainCopy = read('electron/main.js')
    expect(/fail\('write-failed'/.test(mainCopy) && /\[desktop\] copy-image/.test(mainCopy),
      'буфер обмена: main пишет код отказа в консоль — иначе Ctrl+C умирает молча')
    const ui = JSON.parse(read('src/lib/i18n/messages/en/ui.json'))
    expect('Буфер обмена не принял картинку — попробуйте ещё раз' in ui,
      'i18n: ключ отказа буфера есть в en/ui.json')
  }

  // ── Правка 1355: киноблиотека — регулируемый размер карточек и кадров ──
  {
    const view = read('src/components/h3/library-view.tsx')
    expect(/GridSizeSlider/.test(view) && /minmax\(\$\{cardSize\}px/.test(view)
      && /minmax\(\$\{frameSize\}px/.test(view),
      'library-view: слайдеры размера + живые minmax-сетки из состояния')
    expect(!/minmax\(230px|minmax\(150px/.test(view),
      'library-view: жёсткие ширины колонок убраны — размер приходит из слайдера')
    // (правка 1358) обёртка поиска теперь «relative min-w-0 shrink»
    expect(/!openFilm && \(\s*<>\s*<div className="relative min-w-0 shrink">/.test(view)
      && /GridSizeSlider/.test(view.slice(view.indexOf('<div className="ml-auto'))),
      'library-view: поиск и слайдер карточек скрыты на экране фильма — внутри один ползунок (кадры)')
    expect(!/\{value\} px/.test(view),
      'library-view: число px не показывается — только ползунок (диапазон в подсказке)')
    const size = read('src/lib/film-library-size.ts')
    expect(/minimax\.films\.card-size-v2/.test(size) && /minimax\.films\.frame-size-v2/.test(size)
      && /CARD_SIZE_DEFAULT = 400/.test(size) && /FRAME_SIZE_DEFAULT = 400/.test(size)
      && /CARD_SIZE_MAX = 1200/.test(size) && /FRAME_SIZE_MAX = 1200/.test(size),
      'film-library-size: дефолты 400/400, максимум ×3 (1200), ключи v2')
    const views1355 = JSON.parse(read('src/lib/i18n/messages/en/views.json'))
    expect('Размер карточек' in views1355 && 'Размер кадров' in views1355,
      'i18n: ключи «Размер карточек»/«Размер кадров» есть в en/views.json')
  }

  // ── Правка 1356: киноблиотека — поиск по фильмам и тэгам, тэги фильма ──
  {
    const view = read('src/components/h3/library-view.tsx')
    expect(/SearchIcon/.test(view) && /Поиск по фильмам и тэгам/.test(view)
      && /visibleFilms/.test(view),
      'library-view: поиск в шапке вкладки — название + тэги, фильтр списка')
    expect(/FilmTags/.test(view) && /onTagsChange/.test(view),
      'library-view: тэги фильма редактируются на экране фильма (чипы + поле)')
    expect(/method: 'PATCH'/.test(view),
      'library-view: запись тэгов идёт через PATCH /api/films')
    const lib = read('src/lib/film-library.ts')
    expect(/export function normalizeTags/.test(lib) && /meta\.tags = normalizeTags/.test(lib),
      'film-library: нормализация тэгов и поле tags в метаданных')
    const route = read('src/app/api/films/route.ts')
    expect(/export async function PATCH/.test(route) && /normalizeTags/.test(route),
      'api/films: PATCH — запись тэгов в meta.json')
    const views1356 = JSON.parse(read('src/lib/i18n/messages/en/views.json'))
    expect('Поиск по фильмам и тэгам' in views1356 && 'Тэги' in views1356
      && 'Добавить тэг' in views1356 && 'Убрать тэг' in views1356
      && 'Ничего не найдено' in views1356,
      'i18n: ключи поиска и тэгов есть в en/views.json')
  }

  // ── Правка 1357: кинотека — редактор фильма, удаление, переименование ──
  {
    const view = read('src/components/h3/library-view.tsx')
    expect(/t\('Кинотека'\)/.test(view),
      'library-view: вкладка называется «Кинотека»')
    expect(/Редактировать/.test(view) && /onSaveMeta/.test(view)
      && /onFramesChange/.test(view) && /onAddFrames/.test(view) && /onDeleteFilm/.test(view),
      'library-view: редактор фильма — поля, кадры (сдвиг/убрать/добор), удаление')
    expect(/api\/films\/frames/.test(view),
      'library-view: добор кадров идёт через /api/films/frames')
    const route = read('src/app/api/films/route.ts')
    expect(/export async function DELETE/.test(route) && /export async function PATCH/.test(route)
      && /description/.test(route) && /images/.test(route),
      'api/films: PATCH (поля+кадры) и DELETE (удаление фильма)')
    const framesRoute = read('src/app/api/films/frames/route.ts')
    expect(/export async function POST/.test(framesRoute) && /safeFileName/.test(framesRoute)
      && /force-dynamic/.test(framesRoute),
      'api/films/frames: добор кадров существующего фильма')
    const lib = read('src/lib/film-library.ts')
    expect(/description: string/.test(lib) && /export function safeFileName/.test(lib),
      'film-library: поле description и общий safeFileName')
    const views1357 = JSON.parse(read('src/lib/i18n/messages/en/views.json'))
    expect('Кинотека' in views1357 && 'Удалить' in views1357
      && 'Добавить кадры' in views1357
      && 'Название' in views1357 && 'Год' in views1357,
      'i18n: ключи «Кинотека» и редактора есть в en/views.json')
    const sidebar = read('src/components/h3/sidebar.tsx')
    expect(/t\('Кинотека'\)/.test(sidebar),
      'sidebar: подпись вкладки — «Кинотека»')
  }

  // ── Правка 1358: тулбар фильма в одну строку, кнопка «Редактировать» ──
  {
    const view = read('src/components/h3/library-view.tsx')
    // Строка тулбара экрана фильма без flex-wrap — иначе слайдер уходит
    // на вторую строку (жалоба юзера по скриншоту).
    expect(/flex items-center gap-2">\s*<Button variant="ghost" size="sm" onClick=\{onBack\}/.test(view),
      'library-view: тулбар экрана фильма — одна строка (без flex-wrap)')
    expect(/sliderClassName/.test(view) && /t\('Редактировать'\)/.test(view),
      'library-view: кнопка «Редактировать» (нейтральная подпись) + компактный слайдер')
    // Шапка вкладки (правый блок) — тоже без переноса: поиск и слайдер
    // сжимаются, а не падают на вторую строку (скриншот юзера).
    expect(/ml-auto flex items-center gap-2/.test(view)
      && /w-40 min-w-0 rounded-lg/.test(view) && /sliderClassName="w-24 sm:w-36"/.test(view),
      'library-view: шапка — одна строка, поиск и слайдер карточек сжимаемые')
    // (правка 1358) В шапке только список: «Обновить» и «Добавить фильм»
    // скрыты на экране фильма; внутри фильма обновить стоит РЯДОМ со
    // слайдером размера (в тулбаре, проп onRefresh).
    expect(/!openFilm && \(\s*<>\s*<Button variant="ghost" size="sm" onClick=\{\(\) => void load\(\)\}/.test(view)
      && /onClick=\{onRefresh\}/.test(view) && /onRefresh: \(\) => void/.test(view),
      'library-view: обновить+добавить скрыты внутри фильма; обновить рядом со слайдером (onRefresh)')
    const views1358 = JSON.parse(read('src/lib/i18n/messages/en/views.json'))
    expect('Редактировать' in views1358 && !('Редактировать фильм' in views1358),
      'i18n: ключ «Редактировать» есть, «Редактировать фильм» убран')
    // (правка 1358, обобщение по слову юзера) Удаление названо нейтрально:
    // в кинотеке могут быть клипы и видео, не только фильмы.
    expect('Удалить' in views1358 && !('Удалить фильм' in views1358)
      && 'Удалить «{{p1}}» целиком? Кадры и данные исчезнут из кинотеки.' in views1358
      && !('Фильм удалён' in views1358) && !('Фильм сохранён' in views1358)
      && 'Сохранено' in views1358,
      'i18n: удаление/сохранение — нейтральные подписи, старых ключей «…фильм» нет')
    expect(!/Удалить фильм/.test(view) && /t\('Удалить'\)/.test(view),
      'library-view: кнопка и диалог удаления — «Удалить», слова «фильм» в подписях нет')
  }

  // ── Правка 1359: кинотека — без кредитов, описание редактируется на месте ──
  {
    const view = read('src/components/h3/library-view.tsx')
    expect(!/creditLabel/.test(view) && !/ROLE_LABEL/.test(view),
      'library-view: кредиты (режиссёры и роли) с экрана фильма убраны')
    expect(!/t\('Режиссёр'\)/.test(view) && !/film\.credits\.find/.test(view),
      'library-view: режиссёр убран и с карточек в сетке (правка 1359)')
    expect(/onClick=\{startEdit\}[\s\S]{0,1200}Описание не заполнено/.test(view),
      'library-view: описание кликабельно — клик включает режим редактирования')
    const views1359 = JSON.parse(read('src/lib/i18n/messages/en/views.json'))
    expect('Описание не заполнено — нажмите, чтобы написать' in views1359
      && 'Нажмите, чтобы отредактировать описание' in views1359,
      'i18n: ключи редактируемого описания есть в en/views.json')
  }

  // ── Правка 1360: карточки-кадры без обводки, как в галерее ──
  {
    const view = read('src/components/h3/library-view.tsx')
    expect(/aspect-video overflow-hidden rounded-lg bg-\[var\(--surface-2\)\]/.test(view)
      && !/aspect-video overflow-hidden rounded-md border border-border/.test(view),
      'library-view: плитки кадров — rounded-lg без обводки (стиль галереи)')
  }

  // ── Правка 1361: промпт-описание каждого кадра (4 отдельных поля) ──
  {
    const lib = read('src/lib/film-library.ts')
    expect(/export interface FrameInfo/.test(lib)
      && /normalizeFrameInfoMap/.test(lib)
      && /frameInfo\?: Record<string, FrameInfo>/.test(lib),
      'film-library: FrameInfo (4 поля) и нормализация карты описаний')
    const route = read('src/app/api/films/route.ts')
    expect(/body\.frameInfo/.test(route) && /normalizeFrameInfoMap/.test(route),
      'api/films: PATCH принимает frameInfo (точечная запись по кадрам)')
    const view = read('src/components/h3/library-view.tsx')
    expect(/saveFrameInfo/.test(view) && /FrameInfoFields/.test(view)
      && /setInfoTarget/.test(view),
      'library-view: описание кадра — клик по кадру, поля, диалог')
    expect(!/FileTextIcon/.test(view) && !/infoBadge/.test(view) && !/hasFrameInfo/.test(view),
      'library-view: бейдж «есть описание» убран с плиток (правка 1364)')
    expect(/FrameInfoPanel/.test(view) && /infoPanel=/.test(view)
      && /t\('Не заполнено'\)/.test(view),
      'library-view: панель описания кадра в просмотре (кадр слева, категории справа)')
    const viewer = read('src/components/h3/ref-viewer-dialog.tsx')
    expect(/infoPanel\?: ReactNode/.test(viewer)
      && /shrink-0 px-6 py-5/.test(viewer) && /style=\{\{ width: 360 \}\}/.test(viewer)
      && !/border-l border-white\/10 bg-/.test(viewer)
      && !/infoSummary/.test(viewer) && !/onInfoEdit/.test(viewer),
      'ref-viewer: колонка описания справа (infoPanel), ширина инлайн-стилем')
    // (правка 1368) Два режима размера: кинотека растягивает (fillArea,
    // инлайн-ветка как в 1361), остальное — pixelFitSize() с 1:1-пределом.
    expect(/fillArea\?: boolean/.test(viewer)
      && /pixelFitSize\(mediaPx\.w, mediaPx\.h/.test(viewer)
      && /from '@\/lib\/pixel-fit'/.test(viewer)
      && /area\.clientWidth \/ mediaPx\.w/.test(viewer)
      && /\[mediaPx, fillArea\]/.test(viewer),
      'ref-viewer: fillArea растягивает (1361), иначе pixelFitSize 1:1 (1367)')
    const panel = read('src/components/h3/library-view.tsx')
    expect(/flex-1 min-h-0 overflow-y-auto/.test(panel) && /min-h-full flex flex-col justify-center/.test(panel)
      && /CopyIcon/.test(panel) && /group-hover:opacity-100/.test(panel) && /t\('Скопировать'\)/.test(panel),
      'library-view: текст по центру по высоте, иконка «Скопировать» у категорий')
    expect(/^\s*fillArea$/m.test(panel),
      'library-view: кинотека включает fillArea (растягивание кадра)')
    const views1361c = JSON.parse(read('src/lib/i18n/messages/en/views.json'))
    expect('Скопировать' in views1361c && 'Скопировано' in views1361c && 'Не заполнено' in views1361c,
      'i18n: ключи копирования описания кадра')
    expect(/t\('Стиль'\)/.test(view) && /t\('Колор-грейд'\)/.test(view)
      && /t\('Освещение'\)/.test(view) && /t\('Композиция'\)/.test(view),
      'library-view: все четыре аспекта кадра — отдельными полями')
    const views1361 = JSON.parse(read('src/lib/i18n/messages/en/views.json'))
    expect('Освещение' in views1361 && 'Композиция' in views1361
      && 'Описание кадра' in views1361 && 'Описание кадра заполнено' in views1361,
      'i18n: ключи описания кадра есть в en/views.json')
  }

  // ── Правка 1362: «Содержание кадра» + описания на английском ──
  {
    const lib = read('src/lib/film-library.ts')
    expect(/content: string/.test(lib) && /content: s\(r\.content\)/.test(lib)
      && /info\.content \|\|/.test(lib),
      'film-library: поле content (содержание кадра) в FrameInfo и нормализации')
    const route = read('src/app/api/films/route.ts')
    expect(/info\.content \|\|/.test(route),
      'api/films: PATCH учитывает content при записи/стирании описания')
    const view = read('src/components/h3/library-view.tsx')
    expect(/t\('Содержание кадра'\)/.test(view) && /setContent/.test(view)
      && /onSave\(\{ content,/.test(view) && /value: info\?\.content/.test(view),
      'library-view: пятое поле «Содержание кадра» — редактор и панель')
    expect(/по-английски/.test(view),
      'library-view: подсказки полей — описания на английском (идут в промпт)')
    const views1362 = JSON.parse(read('src/lib/i18n/messages/en/views.json'))
    expect('Содержание кадра' in views1362
      && 'Содержание кадра: что происходит — герои, действие, обстановка; по-английски, пойдёт в промпт' in views1362
      && 'Содержание кадра и три аспекта — каждое поле отдельно; описания на английском, всё вместе складывается в промпт кадра.' in views1362,
      'i18n: ключи «Содержание кадра» и английского текста')
  }

  // ── Правка 1365: описания всех кадров и краткие описания фильмов ──
  // (данные кинотеки data/film-library; новое папка проходит свободно,
  //  но начатое описание должно быть полным — иначе бейджи/панель врут)
  {
    const libDir = 'data/film-library'
    if (existsSync(libDir)) {
      for (const folder of readdirSync(libDir)) {
        const metaRel = `${libDir}/${folder}/meta.json`
        if (!existsSync(metaRel)) continue
        const meta = JSON.parse(read(metaRel))
        const names = Array.isArray(meta.images) ? meta.images : []
        const fi = (meta.frameInfo && typeof meta.frameInfo === 'object') ? meta.frameInfo : {}
        const started = Object.keys(fi).length > 0
        const covered = names.every((n) => {
          const f = fi[n]
          return !!(f && f.content && f.style && f.colorGrading && f.lighting && f.composition)
        })
        expect(!started || covered,
          `film-library/${folder}: начатые описания покрывают все кадры (5 полей)`)
        expect((meta.description ?? '').trim().length > 0,
          `film-library/${folder}: у фильма есть краткое описание`)
      }
    }
  }

  // ── Правка 1366: «Скопировать всё» у заголовка панели описания ──
  {
    const view = read('src/components/h3/library-view.tsx')
    expect(/t\('Скопировать всё'\)/.test(view) && /join\('\\n\\n'\)/.test(view)
      && /disabled={!allText}/.test(view),
      'library-view: кнопка «Скопировать всё» — все категории одним текстом')
    const views1366 = JSON.parse(read('src/lib/i18n/messages/en/views.json'))
    expect('Скопировать всё' in views1366,
      'i18n: ключ «Скопировать всё»')
  }

  // ── Правка 1347: движок 2.5 — CPU-бэкенд b12368 расщеплён по ISA ──
  {
    const mc = read('src/lib/models-config.ts')
    const m25 = mc.slice(mc.indexOf("id: 'bonsai25_engine_bin'"), mc.indexOf("id: 'bonsai25_engine_cudart'"))
    expect(/'ggml-cpu-haswell\.dll'/.test(m25) && /'ggml-cpu-x64\.dll'/.test(m25)
      && !/'ggml-cpu\.dll'/.test(m25),
      'models-config: движок 2.5 — per-ISA ggml-cpu-* вместо несуществующего ggml-cpu.dll')
    const m2 = mc.slice(mc.indexOf("id: 'bonsai_engine_bin'"), mc.indexOf("id: 'bonsai_engine_cudart'"))
    expect(/'ggml-cpu\.dll'/.test(m2),
      'models-config: движок Bonsai 2 (b10709) — монолитный ggml-cpu.dll остаётся (он есть в том архиве)')
    expect(/timeout: 1_800_000/.test(read('src/lib/model-downloader.ts')),
      'model-downloader: таймаут распаковки зипа — 30 минут (антивирус/медленный диск)')
  }
  const route1344 = read('src/app/api/llm/chat/route.ts')
  expect(/reasoning_effort: 'medium'/.test(route1344),
    'chat route: 2.5 получает reasoning_effort=medium (верхнеуровневое поле OpenAI-тела)')
  const views1344 = JSON.parse(read('src/lib/i18n/messages/en/views.json'))
  expect(Object.keys(views1344).some((k) => k.includes('Bonsai 2.5 27B — умная агентная')),
    'views.json: футер селектора с упоминанием Bonsai 2.5')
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

// 12. (правка 951) Старый режим «Изображение» на официальной image-модели
//     (p-h3-image) удалён полностью и возвращать его не нужно: его качество не
//     устроило. (правка 1181) Вместо него — «Изображения» на ВИДЕО-модели:
//     кадр из 5-кадрового клипа. Регресс держит и то, и другое: старые файлы/
//     пункты реестра моделей обязаны отсутствовать, а новый тракт — присутствовать.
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
  for (const rel of gone) expect(!existsSync(join(ROOT, rel)), `удалён файл режима «Изображение» (image-модель): ${rel}`)
  const sidebar = read('src/components/h3/sidebar.tsx')
  expect(!/label: 'Изображение'/.test(sidebar), 'sidebar: вкладки «Изображение» (image-модель) нет')
  const models = read('src/lib/models-config.ts')
  expect(!/id: 'image_model'/.test(models), 'models-config: нет image_model')
  expect(!/id: 'image_vae'/.test(models), 'models-config: нет image_vae')
  expect(!/id: 'image_prompt_enhancer'/.test(models), 'models-config: нет image_prompt_enhancer')
  const queue = read('src/lib/gen-queue-store.ts')
  expect(!/\|\s*'image'/.test(queue), 'очередь: тип image удалён')

  // (правка 1181) новый режим: своя вкладка, свой стор, SaveImage в графе и
  // служебная подпапка вывода. Всё это ездит в апдейт-зипе, поэтому проверяем
  // текстом — как и остальные инварианты файла.
  for (const rel of [
    'src/components/h3/photo-view.tsx',
    'src/lib/photo-store.ts',
    'src/app/api/comfy/photo-to-ref/route.ts',
  ]) {
    expect(existsSync(join(ROOT, rel)), `photo: есть ${rel}`)
  }
  expect(/id: 'photo' as TabType/.test(sidebar), 'sidebar: вкладка «Изображения» зарегистрирована')
  const page = read('src/app/page.tsx')
  expect(/photo: PhotoView/.test(page), 'page: вкладка photo ведёт в PhotoView')
  expect(/MODE_COLOR = \{[\s\S]*photo:/.test(read('src/lib/mode-colors.ts')), 'mode-colors: у photo свой цвет')
  const tpl = read('src/lib/comfy/minimax-h3-template.ts')
  expect(/class_type: 'SaveImage'/.test(tpl), 'photo: граф сохраняет кадр нодой SaveImage')
  expect(/class_type: 'ImageFromBatch'/.test(tpl), 'photo: кадр берётся ImageFromBatch')
  expect(/export const PHOTO_FRAMES = 22/.test(tpl), 'photo: клип картинки = 22 кадра (сетка 17n+5, правка 1186)')
  // двухпроходная цепочка: картинка идёт тем же полным путём, что и
  // «Референсы · Полное» (pass 1 6 шагов → 3D-апскейл латента → pass 2 3 шага).
  // (правка 1181) «Драфт» разрешён как ЯВНЫЙ выбор пользователя — но дефолт
  // обязан оставаться 'full', иначе картин по умолчанию снова даст мыло.
  expect(/pipeline: p\.pipeline === 'draft' \? 'draft' : 'full'/.test(tpl)
    && /DEFAULT_PHOTO_SIGMA_VARIANT = '5step'/.test(tpl)
    && /DEFAULT_PHOTO_STEPS = \d+/.test(tpl),
    'photo: цепочка двухпроходная (в «Изображениях» draft не выбирается — правка 1190); sigma-профиль pass 2 — 5step (правка 1290)')
  // (правка 1290) заводской второй проход картинок — 5 шагов, не видеошные 3.
  // Клиент (photo-store v8) и сервер (DEFAULT_PHOTO_SIGMA_VARIANT) обязаны
  // стартовать одинаково, иначе сайдкар и UI разъедутся.
  {
    const pStore1290 = read('src/lib/photo-store.ts')
    expect(/export const PHOTO_DEFAULT_SIGMA_VARIANT = '5step'/.test(pStore1290)
      && /sigmaVariant: PHOTO_DEFAULT_SIGMA_VARIANT,/.test(pStore1290),
      'photo-store: заводской sigma-профиль pass 2 снова не «5step» (правка 1290)')
    expect(/version < 8 && raw\.sigmaVariant === '3step'/.test(pStore1290),
      'photo-store: старый персист с «3step» больше не подтягивается к новому дефолту в migrate (правка 1290)')
    const prStore = read('src/lib/photo-refine-store.ts')
    expect(/const PHOTO_REFINE_DEFAULT_STEPS = '5'/.test(prStore)
      && /steps: PHOTO_REFINE_DEFAULT_STEPS/.test(prStore)
      && /strength: PHOTO_REFINE_DEFAULT_SIGMA/.test(prStore)
      && /PHOTO_REFINE_DEFAULT_SIGMA = 0\.9231/.test(prStore),
      'photo-refine-store: Refine картинок снова стартует с видеошних 3 шагов (правка 1290)')
    // видеоссыл дефолт не поехал
    const rStore = read('src/lib/refine-target-store.ts')
    expect(/steps: String\(REFINE_PASS2_STEPS\)/.test(rStore) && /strength: REFINE_PASS2_SIGMA,/.test(rStore),
      'refine-target-store: дефолт видео-Refine (3 шага / 0.9035) затронут правкой 1290 — так нельзя')
  }
  // (правка 1190) В «Изображениях» больше НЕТ однопроходного («Драфт») режима и
  // НЕТ референсов/ассетов в режиме «Текст» — и в UI, и на сервере, и в хуке.
  {
    const photoView = read('src/components/h3/photo-view.tsx') + read('src/components/h3/photo-gallery.tsx')
    const pStore = read('src/lib/photo-store.ts')
    const route = read('src/app/api/comfy/generate/route.ts')
    const hook = read('src/hooks/use-video-gen.ts')
    expect(!/setPipeline\(/.test(photoView) && !/["']Драфт["']/.test(photoView)
      && /pipeline: 'full'/.test(photoView),
      'photo: переключателя «Драфт/Полное» нет, запрос всегда двухпроходный')
    expect(!/pipeline: s\.pipeline/.test(pStore) && !/setPipeline/.test(pStore)
      && /version: 8/.test(pStore) && /delete raw\.pipeline/.test(pStore),
      'photo-store: поле pipeline удалено из стора, персист (v4 → v5) его выбрасывает')
    expect(/body\.pipeline = 'full'/.test(route)
      && /body\.mode !== 'ref'/.test(route) && /body\.refImages = \[\]/.test(route)
      && /body\.refMods = undefined/.test(route),
      'generate: photoMode всегда full; в «Текст» референсы и ассеты чистятся на сервере')
    expect(/photoMode && genMode === 't2v'/.test(hook),
      'use-video-gen: ассеты не уходят в картинках режима «Текст»')
    expect(/\{mode === 'ref' && <RefModStrip mode="photo" \/>/.test(photoView)
      && /\{mode === 'ref' && \(/.test(photoView) && !/Референсы не участвуют/.test(photoView),
      'photo: секции референсов и ассетов скрыты целиком в режиме «Текст»')
  }
  /* ── правка 1273: пресеты-добавки к промпту на «Изображениях» ──
     По умолчанию «Не применять» во всех списках — в промпт не уходит ничего.
     Выбор едет id, английский фрагмент знает только справочник; сервер
     доклеивает его сам, до суффикса «стоп-кадра». Проверки поведенческие:
     справочник реально грузится и резолвер реально фильтрует. */
  {
    const pStore = read('src/lib/photo-store.ts')
    const photoView = read('src/components/h3/photo-view.tsx') + read('src/components/h3/photo-gallery.tsx')
    const route = read('src/app/api/comfy/generate/route.ts')
    const hook = read('src/hooks/use-video-gen.ts')
    expect(/presetStyle: PRESET_NONE/.test(pStore) && /presetCamera: PRESET_NONE/.test(pStore)
      && /presetStyle: s\.presetStyle/.test(pStore)
      && /presetStyle: preset\('style', raw\.presetStyle\)/.test(pStore),
      'presets: в сторе дефолт «не применять», поля в персисте и migrate распознаются')
    expect(/params\.promptPresets/.test(hook),
      'presets: хук передаёт promptPresets в тело запроса')
    expect(/resolvePresetFragments\(body\.promptPresets, body\.promptPresetsCustom, body\.promptPresetsOverrides\)/.test(route)
      && route.indexOf('resolvePresetFragments(body.promptPresets, body.promptPresetsCustom, body.promptPresetsOverrides)') < route.indexOf('${PHOTO_PROMPT_SUFFIX}'),
      'presets: сервер доклеивает фрагменты (встроенные, свои и правки) до суффикса «стоп-кадра»')
    expect(/some\(\(v\) => v !== PRESET_NONE\)/.test(photoView),
      'presets: promptPresets уходит ТОЛЬКО когда что-то выбрано (пустой выбор = прежнее тело)')
    const [pp] = await loadTs('src/lib/comfy/prompt-presets.ts')
    const cats = ['camera', 'motion', 'style', 'grade', 'film']
    const seen = new Set()
    for (const cat of cats) {
      expect(Array.isArray(pp.PROMPT_PRESETS?.[cat]) && pp.PROMPT_PRESETS[cat].length > 0,
        `presets: категория справочника ${cat} существует и непуста`)
      for (const p of pp.PROMPT_PRESETS[cat]) {
        expect(!seen.has(`${cat}:${p.id}`), `presets: дубль id ${cat}:${p.id}`)
        seen.add(`${cat}:${p.id}`)
        expect(p.label?.trim() && p.fragment?.trim(), `presets: у ${cat}:${p.id} пустая подпись или фрагмент`)
      }
    }
    const ord = pp.resolvePresetFragments({ camera: 'closeup', motion: pp.PROMPT_PRESETS.motion[0].id, style: pp.PROMPT_PRESETS.style[0].id, grade: 'tealorange', film: 'portra' })
    expect(ord.map((x) => x.category).join(',') === cats.join(','),
      `presets: порядок доклейки ракурс→движение→стиль→грейд→плёнка, а не ${ord.map((x) => x.category).join(',')}`)
    expect(pp.resolvePresetFragments({ style: 'no-such-id' }).length === 0
      && pp.resolvePresetFragments({ style: pp.PRESET_NONE }).length === 0
      && pp.resolvePresetFragments(undefined).length === 0,
      'presets: неизвестный id / «none» / пустой выбор не добавляют в промпт ничего')
    expect(!pp.PROMPT_PRESETS.camera.some((p) => /push in|pull out|tracking|zoom|pan (left|right)|tilt (up|down)|arc shot|truck/i.test(p.fragment)),
      'presets: фотосписок камеры без движений — они противоречат «still frame, no motion»')
    // (правка 1274) «Генерация»: свои поля в gen-store, свой submit, motion-список
    const gStore = read('src/lib/gen-store.ts')
    const genView = read('src/components/h3/generate-view.tsx')
    expect(/presetMotion: PRESET_NONE/.test(gStore) && /presetMotion/.test(genView)
      && /version: 20,/.test(gStore),
      'presets: gen-store держит пресеты «Генерации» с дефолтом «не применять» (версия персиста актуальна)')
    expect(/promptPresets:/.test(genView) && /v\.mode !== 'extend'/.test(genView),
      "presets: submit «Генерации» шлёт promptPresets и НЕ шлёт их в extend")
    expect(pp.PROMPT_PRESETS.motion.some((p) => /The camera (pushes in|pulls out|pans|tilts|trucks|pedestals up|performs an arc shot)/i.test(p.fragment)),
      'presets: motion-фрагменты построены по официальной формуле H3 («The camera <тип> ... amplitude ... speed»)')
    const views = JSON.parse(read('src/lib/i18n/messages/en/views.json'))
    const missing = cats.flatMap((c) => pp.PROMPT_PRESETS[c].map((p) => p.label)).filter((l) => !(l in views))
    expect(missing.length === 0,
      `presets: в en/views.json нет ${missing.length} подписей: ${missing.slice(0, 5).join('; ')}`)
    // (правка 1331) мини-превью: у каждого встроенного пресета — валидная палитра,
    // у своих — детерминированная (одно название — одна палитра навсегда)
    const [pt, pc] = await loadTs('src/lib/comfy/preset-thumbs.ts', 'src/lib/comfy/preset-custom.ts')
    let thumbMissing = 0
    let thumbBad = 0
    for (const cat of cats) {
      for (const p of pp.PROMPT_PRESETS[cat]) {
        const spec = pt.thumbFor(cat, p.id)
        if (!spec) thumbMissing++
        else if (!(spec.palette.length >= 2 && spec.palette.every((c) => pt.HEX_RE.test(c)))) thumbBad++
      }
    }
    expect(thumbMissing === 0 && thumbBad === 0,
      `presets: у каждого встроенного пресета валидная палитра превью (нет: ${thumbMissing}, битых: ${thumbBad})`)
    expect(pt.PRESET_NONE_THUMB.palette.every((c) => pt.HEX_RE.test(c)) && pt.categoryDefaultThumb('style').palette.length >= 2,
      'presets: превью «Не применять» и фолбэк категории валидны')
    expect(pt.customThumb('Тёплый рассвет').palette.join() === pt.customThumb('Тёплый рассвет').palette.join(),
      'presets: превью своих пресетов детерминировано — одно название, одна палитра')
    // (правка 1332) свои пресеты: разбор сервером по карте, нормализация, карта отправки
    expect(pp.resolvePresetFragments({ style: 'custom-1' }, { 'custom-1': 'Warm light, brushed look' }).length === 1
      && pp.resolvePresetFragments({ style: 'custom-1' }).length === 0
      && pp.resolvePresetFragments({ style: 'custom-1' }, { 'custom-2': 'Other' }).length === 0,
      'presets: свой пресет доклеивается по карте; без карты и по чужому id — молча пропускается')
    expect(pc.normalizeCustom('  Мой   пресет ', ' Warm light ').label === 'Мой пресет'
      && pc.normalizeCustom('Мой пресет', 'ab') === null
      && pc.normalizeCustom('', 'Warm light') === null
      && pc.normalizeCustom('Мой пресет', 'x'.repeat(401)) === null,
      'presets: нормализация редактора — пробелы схлопываются, границы режутся')
    const fragMap = pc.customFragmentMap(
      [{ id: 'custom-1', fragment: 'Warm light' }, { id: 'custom-2', fragment: 'Second' }],
      { style: 'custom-1', grade: 'tealorange', film: pp.PRESET_NONE },
    )
    expect(fragMap['custom-1'] === 'Warm light' && !('custom-2' in fragMap) && !('tealorange' in fragMap),
      'presets: карта своих фрагментов содержит только выбранные свои id')
    expect(/params\.promptPresetsCustom/.test(hook)
      && /promptPresetsCustom\?: Record<string, string>/.test(read('src/lib/comfy/video-config.ts')),
      'presets: хук и тип запроса передают promptPresetsCustom (id → фрагмент)')
    expect(/id\.startsWith\('custom-'\)/.test(pStore) && /v\.startsWith\('custom-'\)/.test(pStore)
      && /v\.startsWith\('custom-'\)/.test(gStore),
      'presets: сторы обеих вкладок принимают свои id и не гасят их в «не применять»')
    expect(/PresetPicker/.test(genView) && /PresetEditor/.test(genView) && /customFragmentMap/.test(genView)
      && /PresetPicker/.test(photoView) && /PresetEditor/.test(photoView) && /customFragmentMap/.test(photoView),
      'presets: обе вкладки рисуют грид карточек-превью и шлют свои фрагменты')
    expect(/Сбросить все пресеты/.test(genView) && /Сбросить все пресеты/.test(photoView),
      'presets: в обеих вкладках есть кнопка сброса выбора пресетов')
    expect(/useState<Record<string, boolean>>/.test(read('src/components/h3/preset-picker.tsx'))
      && /toggle\(cat\)/.test(read('src/components/h3/preset-picker.tsx'))
      && /!isCollapsed && mode === 'grid' && \(/.test(read('src/components/h3/preset-picker.tsx')),
      'presets: каждая категория пресетов сворачивается отдельно (правка 1333)')
    // (правка 1334) второй вид отображения: список-аккордеон с превью
    expect(/h3-preset-view/.test(read('src/lib/comfy/preset-view-store.ts'))
      && /usePresetView/.test(read('src/components/h3/preset-picker.tsx')),
      'presets: вид отображения (плитка/список) хранится в сторе и читается гридом')
    expect(/PresetRow/.test(read('src/components/h3/preset-picker.tsx'))
      && /mode === 'list'/.test(read('src/components/h3/preset-picker.tsx')),
      'presets: второй вид — список-аккордеон: строки пресетов с превью')
    const needUi = ['Сбросить', 'Сбросить все пресеты', 'Свой пресет', 'Редактор пресета', 'Категория',
      'Взять за основу', 'Название пресета', 'Фрагмент промпта (английский)', 'Мои пресеты',
      'Обновить пресет', 'Сохранить пресет', 'Пресет добавлен', 'Пресет обновлён',
      'Название 2–60 символов, фрагмент 3–400 символов',
      'Свой пресет хранится в программе — переживает перезапуск',
      'Плитка', 'Список']
    const missingUi = needUi.filter((k) => !(k in views))
    expect(missingUi.length === 0,
      `presets: в en/views.json нет строк нового интерфейса: ${missingUi.slice(0, 6).join('; ')}`)

    // ── правка 1335: фоторедактор — подвкладка «Изображения → Редактор» ──
    const sidebarSrc = read('src/components/h3/sidebar.tsx')
    expect(/PhotoSubType = 'generate' \| 'refine' \| 'editor'/.test(sidebarSrc)
      && /id: 'editor' as PhotoSubType/.test(sidebarSrc),
      'editor: подвкладка «Редактор» есть в типе и списке подвкладок «Изображений»')
    const pageSrc = read('src/app/page.tsx')
    expect(/import \{ PhotoEditorView \}/.test(pageSrc)
      && /editor: PhotoEditorView/.test(pageSrc),
      'editor: PHOTO_SUB_CONTENT ведёт подвкладку на PhotoEditorView')
    const editorSrc = read('src/components/h3/photo-editor.tsx')
    // Ядро архитектуры перенесено как есть: пиксели вне React-state.
    expect(/layerCanvasesRef = useRef<Map<string, LayerCanvas>>/.test(editorSrc)
      && /useReducer\(\(x: number\) => x \+ 1, 0\)/.test(editorSrc)
      && /compositeLayers\(/.test(editorSrc),
      'editor: пиксели слоёв в ref-карте, пересчёт через тик, композит — как в демо')
    expect(/\/api\/comfy\/save-to-gallery/.test(editorSrc)
      && /useGalleryRefresh\.getState\(\)\.bump\(\)/.test(editorSrc),
      'editor: «В галерею» шлёт PNG на роут и дёргает сигнал обновления галерей')
    const saveGallerySrc = read('src/app/api/comfy/save-to-gallery/route.ts')
    expect(/getAppConfig\(\)\.outputDir/.test(saveGallerySrc)
      && /png\|jpeg\|jpg\|webp\|bmp/.test(saveGallerySrc)
      && /base64/.test(saveGallerySrc),
      'editor: роут save-to-gallery пишет в output от comfyCore и принимает data-URL картинки')
    // Живучесть (правка 1390): основной проект — IndexedDB, localStorage —
    // совместимое чтение для миграции существующих сохранений.
    expect(/loadStoredProject\(\)/.test(editorSrc)
      && /saveStoredProject\(project\)/.test(editorSrc)
      && /clearStoredProject\(\)/.test(editorSrc)
      && /export async function loadStoredProject/.test(read('src/lib/comfy/photo-editor-project.ts'))
      && /PROJECT_DB_NAME/.test(read('src/lib/comfy/photo-editor-project.ts'))
      && /h3-photo-editor-v1/.test(read('src/lib/comfy/photo-editor-project.ts')),
      'editor: проект живёт в IndexedDB с миграцией из localStorage (h3-photo-editor-v1)')
    expect(/historyDepthFor\(historyEntryBytes\(entry\)\)/.test(editorSrc)
      && /function historyEntryBytes/.test(editorSrc)
      && /HISTORY_SINGLE_SNAPSHOT_MAX_BYTES/.test(editorSrc)
      && /lastSnapshotSkippedRef/.test(editorSrc)
      && /export const HISTORY_MIN_STEPS = 1/.test(read('src/lib/comfy/photo-editor-project.ts')),
      'editor: глубина undo/redo — по фактическим байтам записи (включая все слои), тяжёлый снимок не создаётся')
    expect(/\(e\.clientX - rect\.left\) \/ rect\.width\) \* canvasW/.test(editorSrc),
      'editor: экранные координаты — через измеренное отношение rect, масштаб не ломается ни на зуме, ни на масштабе UI (правка 1200, трансформ-вьюпорт 1349)')
    const needEditor = ['Редактор', 'Графический редактор', 'В галерею', 'Сохранение…',
      'Кисть', 'Ластик', 'Пипетка', 'Нормальный', 'Яркость', 'Слои', 'Режим наложения',
      'Новый холст', 'Активный слой скрыт — сделайте его видимым', 'Фон']
    const missingEditor = needEditor.filter((k) => !(k in views))
    expect(missingEditor.length === 0,
      `editor: в en/views.json нет строк редактора: ${missingEditor.slice(0, 6).join('; ')}`)

    // ── правка 1336: персист по id, пан без переполнения, импорт из галереи ──
    expect(/layerCanvasesRef\.current\.set\(meta\.id,/.test(editorSrc)
      && /restoreLayerCanvas\(l\.png\)/.test(editorSrc),
      'editor: восстановленный canvas ключуется по id мета-данных — композит и инструменты его видят')
    expect(/setPointerCapture\(e\.pointerId\)\s*\n\s*\} catch/.test(editorSrc),
      'editor: pointer capture не фатальна — штрих живёт и без захвата')
    expect(/panOffsetRef/.test(editorSrc)
      && /limX = canvasSizeRef\.current\.w \* zoomRef\.current/.test(editorSrc),
      'editor: пан средней кнопкой — трансформ холста на любом зуме (правка 1345)')
    expect(/onAuxClick/.test(editorSrc)
      && /api\/comfy\/files\?type=image/.test(editorSrc)
      && /addImageAsLayer/.test(editorSrc),
      'editor: импорт из галереи через /api/comfy/files; один путь слоя для файла и галереи')
    const needEditor2 = ['Выбери картинку из галереи', 'В галереи пока нет картинок',
      'Средняя кнопка — перемещение, колесо — масштаб', 'Загрузка…']
    const missingEditor2 = needEditor2.filter((k) => !(k in views))
    expect(missingEditor2.length === 0,
      `editor: в en/views.json нет строк правки 1336: ${missingEditor2.slice(0, 4).join('; ')}`)
  }

  // ── Правки 1388–1395: фоторедактор — трансформы, импорт, undo слоёв,
  //    сохранение в галерею, превью и модальные хоткеи ──
  {
    const peNew = read('src/components/h3/photo-editor.tsx')
    const pepNew = read('src/lib/comfy/photo-editor-project.ts')
    expect(/function drawLayerAtDocument/.test(peNew)
      && /drawLayerAtDocument\(cx, old, meta, oldW, oldH\)/.test(peNew)
      && /offsetX: 0, offsetY: 0, scale: 1/.test(peNew),
      'photo-editor: поворот/зеркало/кроп/ресайз запекают offset/scale слоёв и сбрасывают их')
    expect(/function canvasSizeForImage/.test(pepNew)
      && /isCanvasEmpty\(\)/.test(peNew)
      && /canvasSizeForImage\(imgW, imgH\)/.test(peNew)
      && /Холст подстроен под картинку/.test(peNew),
      'photo-editor: импорт в пустой холст берёт размер картинки (16–8192, с пропорциями)')
    expect(/kind: 'meta'/.test(peNew) && /snapshotMeta/.test(peNew)
      && /updateLayerWithHistory/.test(peNew) && /saveDocumentUndo\(\)/.test(peNew)
      && /activeLayerId/.test(peNew),
      'photo-editor: undo покрывает слои (meta-снимки) и структурные операции (снимок документа)')
    expect(/isCanvasEmpty\(\)/.test(peNew)
      && /Текущий проект останется/.test(peNew) && /await archiveCurrent\(\)/.test(peNew),
      'photo-editor: «Новый холст» спрашивает подтверждение при непустом документе')
    expect(/const modalOpen = newDialogOpen \|\| sizeDialogOpen/.test(peNew)
      && /if \(textOverlay \|\| modalOpen\) return/.test(peNew),
      'photo-editor: глобальные хоткеи выключены при открытых диалогах')
    expect(/renderPreviewLayers\(/.test(peNew) && /c\.filter = adjFilter/.test(peNew) && /activeLayerId, activePixels: temp/.test(peNew)
      && /activePixels/.test(peNew),
      'photo-editor: превью коррекции/резкости меняет только активный слой')
    expect(/mainStart/.test(peNew) && /brushSize \* layerScale/.test(peNew)
      && /fontSize \* \(activeLayerMeta\?\.scale \?\? 1\)/.test(peNew),
      'photo-editor: превью фигур и текста учитывает трансформ активного слоя')
    expect(/Math\.min\(5, t\.startScale \* ratio\)/.test(peNew)
      && /clamp\(num\(m\.scale, 1\), 0\.05, 5\)/.test(pepNew),
      'photo-editor: масштаб слоя ограничен 5× и в ручках, и при загрузке')
    expect(/export function floodFill/.test(pepNew) && /Scanline-заливка/.test(pepNew)
      && /Uint8Array\(width \* height\)/.test(pepNew),
      'photo-editor-project: scanline-заливка без повторной обработки пикселей')
    expect(/galleryPreviewUrl\(/.test(peNew) && /\.\.\.width=320|width=320/.test(peNew),
      'photo-editor: пикер галереи грузит превью шириной 320 px')
    const saveToGallery = read('src/app/api/comfy/save-to-gallery/route.ts')
    const proxyNew = read('src/proxy.ts')
    expect(/localRequestGuard\(req\)/.test(saveToGallery)
      && /comfy\/save-to-gallery/.test(proxyNew)
      && /flag: 'wx'/.test(saveToGallery)
      && /comfy\/save-to-gallery/.test(read('scripts/check-upload-guard.mjs')),
      'editor: save-to-gallery вне proxy, со своим guard, уникальным именем и в upload-guard')
    const viewsNew = JSON.parse(read('src/lib/i18n/messages/en/views.json'))
    const needNow = [
      'Не удалось сохранить проект — работа может пропасть после перезагрузки',
      'Холст подстроен под картинку: {{p1}} × {{p2}}',
      'Не удалось экспортировать PNG',
      'Текущая работа будет потеряна. Создать новый холст?',
      'Создать всё равно',
      'Холст слишком большой для отмены — история для этой операции не сохранена',
    ]
    const missingNow = needNow.filter((k) => !(k in viewsNew))
    expect(missingNow.length === 0,
      `editor: в en/views.json нет новых строк: ${missingNow.slice(0, 4).join('; ')}`)
  }

  // ── Правка 1396: вид редактора (zoom/pan) переживает смену подвкладки ──
  {
    const peView = read('src/components/h3/photo-editor.tsx')
    const pepView = read('src/lib/comfy/photo-editor-project.ts')
    expect(/loadEditorView\(\)/.test(peView)
      && /saveEditorView\(view\)/.test(peView)
      && /editorViewCache/.test(peView)
      && /persistViewNow/.test(peView)
      && /savedViewRef/.test(peView)
      && /lastViewSizeRef/.test(peView)
      && /viewForCanvas\(savedViewRef\.current, dims\.w, dims\.h\)/.test(peView)
      && /setTimeout\(persistViewNow, 250\)/.test(peView),
      'photo-editor: вид (zoom/pan) пишется и восстанавливается при повторном входе')
    expect(/export const EDITOR_VIEW_STORAGE_KEY = 'h3-photo-editor-view-v1'/.test(pepView)
      && /export function parseEditorView/.test(pepView)
      && /export function viewForCanvas/.test(pepView)
      && /export function saveEditorView/.test(pepView),
      'photo-editor-project: чистые функции вида и ключ h3-photo-editor-view-v1')
    expect(!/useEffect\(\(\) => \{\s*fitToView\(\)\s*\}, \[canvasW, canvasH, fitToView\]\)/.test(peView),
      'photo-editor: безусловная автоподгонка при каждом входе убрана')
  }
  /* ── правки 1257/1258: картинка живёт там же, где видео ──
     Раньше фото-тракт писал PNG только в служебную output/photos, а вкладка
     «Галерея» знала только видео. Теперь у «Изображений» есть выбор папки
     (тот же OutputFolderPicker, что у «Генерации»), папка photos перестаёт быть
     служебной (прежние работы обязаны находиться в дереве), а «Галерея»
     показывает оба типа в одной папке. Проверяем текстом — всё это ездит в
     апдейт-зипе. */
  {
    const tplPhoto = read('src/lib/comfy/minimax-h3-template.ts')
    const saveAt = tplPhoto.indexOf("class_type: 'SaveImage'")
    const prefixAt = saveAt > 0 ? tplPhoto.lastIndexOf('filename_prefix', saveAt) : -1
    expect(saveAt > 0 && prefixAt > 0 && tplPhoto.slice(prefixAt, saveAt).includes('p.outputSubfolder'),
      'photo: SaveImage пишет в выбранную папку проекта, а не только в photos')
    expect(!tplPhoto.includes("filename_prefix: PHOTO_OUTPUT_SUBFOLDER + '/Minimax_Studio'"),
      'photo: жёсткой привязки картинки к output/photos больше нет')
    const filesRoute = read('src/app/api/comfy/files/route.ts')
    expect(!/PHOTO_OUTPUT_SUBFOLDER/.test(filesRoute) && /const uiFolders = folders/.test(filesRoute),
      'files: папка photos больше не скрыта из списка папок галереи (там лежат прежние картинки)')
    const pStore = read('src/lib/photo-store.ts')
    expect(/outputFolder: string/.test(pStore) && /outputFolder: s\.outputFolder/.test(pStore)
      && /outputFolder: typeof raw\.outputFolder/.test(pStore),
      'photo-store: папка вывода картинки — настройка, она персистится и мигрирует')
    expect(!/\(f\.subfolder \|\| ''\) === 'photos'/.test(pStore),
      'photo-store: галерея картинок не привязана к папке photos')
    const photoView = read('src/components/h3/photo-view.tsx') + read('src/components/h3/photo-gallery.tsx')
    expect(/outputSubfolder: s\.outputFolder \|\| ''/.test(photoView)
      && /outputFolder=\{outputFolder \|\| ''\}/.test(photoView)
      && /onOutputFolderChange=\{\(f\) => usePhotoStore\.setState\(\{ outputFolder: f \}\)\}/.test(photoView),
      'photo: выбор папки вывода есть и в запросе, и в панели (тот же пикер, что у «Генерации»))')
    const photoRegen = read('src/lib/board-regen.ts')
    expect(!/outputSubfolder: photo \? '' :/.test(photoRegen),
      'board-regen: перегенерация картинки возвращается в ту же папку, что оригинал')
    const photoRefRoute = read('src/app/api/comfy/photo-to-ref/route.ts')
    expect(!/sub\.split\('\/'\)\[0\] !== PHOTO_OUTPUT_SUBFOLDER/.test(photoRefRoute)
      && /IMAGE_EXTS\.has\(path\.extname\(safeName\)/.test(photoRefRoute),
      'photo-to-ref: править можно картинку из любой папки output (путь ограничен выходом за output/)')
  }
  /* ── правка 1258: «Галерея» показывает и видео, и картинки ── */
  {
    const hook = read('src/components/h3/use-video-gallery.ts')
    const grid = read('src/components/h3/video-gallery-grid.tsx')
    const view = read('src/components/h3/gallery-view.tsx')
    const lightbox = read('src/components/h3/video-lightbox.tsx')
    expect(/includeImages\?: boolean/.test(hook) && /kind: isVideo \? 'video' : 'image'/.test(hook),
      'use-video-gallery: список умеет оба типа и помечает kind')
    expect(/export function isImageGalleryFile/.test(grid)
      && /isImageGalleryFile\(file\) \? \(\s*<img/.test(grid),
      'gallery-grid: карточка картинки рисуется <img>, а не постером ffmpeg')
    expect(/kindFilter\?: 'all' \| 'video' \| 'image'/.test(grid)
      && /onKindFilterChange && \(/.test(grid) && /imageCount\?: number/.test(grid),
      'gallery-grid: чипы «Все / Видео / Картинки» есть только там, где их обслуживает родитель')
    expect(/!isImageGalleryFile\(file\) && \(<>/.test(grid)
      && /pendingDelete\?\.image \? tt\("Удалить картинку\?"\)/.test(grid),
      'gallery-grid: видео-действия (апскейл/рефайн/монтаж/обрезка…) скрыты у картинок')
    expect(/useVideoGallery\(\{ includeImages: true \}\)/.test(view)
      && /kindFilter=\{kindFilter\}/.test(view) && /videoCount=\{kindCounts\.video\}/.test(view),
      'gallery-view: галерея просит оба типа и держит фильтр типа')
    expect(/kind\?: 'video' \| 'image'/.test(lightbox)
      && /file\.kind === 'image' \?\s*\(\s*<img/.test(lightbox),
      'lightbox: просмотрщик картинки показывает <img> по законам вписания ролика')
    expect(/if \(isImage\) break/.test(lightbox) && /file\.kind !== 'image' && \(<>/.test(lightbox),
      'lightbox: у картинки нет паузы/звука/стоп-кадра и полос таймлайна')
    /* (правка 1258) «Повторить генерацию» в галерее — только у файлов с
       сайдкаром, как на Доске (правка 1256): без .meta.json повтор нечем
       собрать, и кнопка только раздражала отказом. */
    expect(/hasMeta\?: boolean/.test(grid) && /file\.hasMeta !== false && \(<>/.test(grid)
      && /hasMeta: f\.hasMeta === true/.test(hook),
      'gallery: без метаданных «Повторить генерацию» скрыта и у видео, и у картинок')
  }
  // (правка 1189) Карточка картинки обязана повторять ФОРМУ самой картинки, а
  // не обрезаться квадратом: размеры файла читаются из заголовка на сервере
  // (без декодирования) и уходят в листинг, а галерея ставит aspectRatio и
  // раскладывает карточки мультиколонками.
  {
    const filesRoute = read('src/app/api/comfy/files/route.ts')
    expect(/async function readImageDims\(/.test(filesRoute)
      && /buf\.toString\('latin1', 12, 16\) !== 'IHDR'/.test(filesRoute)
      && /\.png'/.test(filesRoute),
      'files: размеры PNG читаются из IHDR (заголовок, без декодирования)')
    expect(filesRoute.includes('width: dims?.width ?? null') && /isImage \? readImageDims\(filePath, ext\)/.test(filesRoute),
      'files: листинг отдаёт width/height изображений')
    const pStore = read('src/lib/photo-store.ts')
    expect(/width: number \| null/.test(pStore) && /typeof f\.width === 'number'/.test(pStore),
      'photo-store: пропорция файла доехала до стора галереи')
    const pView = read('src/components/h3/photo-view.tsx') + read('src/components/h3/photo-gallery.tsx')
    // (правка 1228) карточка картинки — кадр 16:9, как превью в видеогалерее:
    // одна сетка на обе галереи, ряды одной высоты, пропорции файлов в
    // раскладке не участвуют.
    // (правка 1297 + MINIMAL) рамка и rounded-xl — новый плоский стиль;
    // 16:9 + object-contain сохранены, портретную не режет «до головы».
    expect(/'group relative aspect-video overflow-hidden rounded-xl border border-border bg-\[var\(--surface-2\)\] cursor-pointer transition-shadow'/.test(pView)
      && /className="w-full h-full object-contain pointer-events-none rounded-xl"/.test(pView),
      'photo: карточка картинки — кадр 16:9 + object-contain (оболочка MINIMAL: rounded-xl + border)')
    expect(!/aspect-square w-full object-cover/.test(pView),
      'photo: карточка картинки больше не обрезается квадратом (полоска рефов осталась квадратной)')
    const grid = read('src/components/h3/video-gallery-grid.tsx')
    // (правка 1228) и живой кадр прогона держит общий кадр 16:9: inline-пропорция
    // ломала бы ряды сетки
    expect(/LiveGenerationCard\(\{ aspectRatio \}/.test(grid)
      && /<LiveGenerationCard \/>/.test(pView),
      'photo: живая карточка превью держит кадр 16:9 вместе с остальными')
    // (правка 1189) тот же баг, что уронил вкладку при первом же прогоне:
    // хуки раскладки встали ПОСЛЕ раннего return гидратации → React #310
    // «Rendered fewer hooks than expected», весь экран «Изображений» падал.
    const photoViewOnly = read('src/components/h3/photo-view.tsx')
    const body = photoViewOnly.slice(photoViewOnly.indexOf('export function PhotoView'))
    const guard = body.indexOf('if (!mounted)')
    const afterGuard = [...body.matchAll(/\buse[A-Z]\w*\(/g)].filter((m) => m.index > guard).length
    expect(guard > 0 && afterGuard === 0,
      `photo-view: ни одного хука после раннего return гидратации (после guard их ${afterGuard})`)
  }
  // (правка 1191) Просмотрщик обязан показывать медиа в ПОЛНОМ размере
  // из настоящих пикселей файла. (правка 1361.3) В кинотеке просмотрщик
  // вписывает кадр ВВЕСЬ в область и увеличивает маленькие кадры — общий
  // pixelFitSize() с дpr-пределом остался у видеоплеера (video-lightbox),
  // а ref-viewer считает масштаб инлайн (стража 1361 ниже).
  {
    const dialog = read('src/components/h3/ref-viewer-dialog.tsx')
    const lightbox = read('src/components/h3/video-lightbox.tsx')
    expect(/from '@\/lib\/pixel-fit'/.test(lightbox),
      'видеоплеер: реальный масштаб считается общим pixelFitSize()')
    expect(/mediaPx\.w/.test(dialog)
      && /el\.naturalWidth > 0 && el\.naturalHeight > 0/.test(dialog)
      && /el\.videoWidth > 0 && el\.videoHeight > 0/.test(dialog),
      'ref-viewer: размер берётся из настоящих пикселей файла, а не из вписывания')
    const fit = await import('../src/lib/pixel-fit.ts')
    const full = fit.pixelFitSize(1920, 1080, 4000, 2200, 1)
    expect(Math.abs(full.scale - 1) < 1e-9 && full.w === 1920 && full.h === 1080,
      `pixel-fit: UI 100% и большое окно → ровно 1:1 (получено ${full.w}×${full.h})`)
    const scaled = fit.pixelFitSize(1920, 1080, 4800, 2700, 0.8)
    expect(Math.abs(scaled.scale - 1.25) < 1e-9 && scaled.w === 2400 && scaled.h === 1350,
      `pixel-fit: UI 80% → 2400×1350 CSS px = физические 1920×1080 (получено ${scaled.w}×${scaled.h})`)
    const small = fit.pixelFitSize(2048, 2048, 1000, 800, 1)
    expect(small.w <= 1000 && small.h <= 800 && small.scale < 1,
      `pixel-fit: кадр больше окна — вписывается (${small.w}×${small.h})`)
    const unknown = fit.pixelFitSize(0, 0, 100, 100, 1)
    expect(unknown.w === 0 && unknown.h === 0,
      'pixel-fit: размеры медиа ещё неизвестны → нули (UI оставляет прежнее вписывание)')
  }
  /* (правки 1192, 1220, 1226, 1228) Галерея картинок: карточки отсортированы по
   * ДАТЕ генерации, и жалоба та же — «картинки не по порядку». CSS-мультиколонки
   * заполняются сверху-вниз; masonry (правки 1192, 1220) и «полосы» (правка 1226)
   * держали порядок ценой измерения ширины и пересчёта карточек — из-за этого
   * галерея подёргивалась. С правки 1228 сетка та же, что у видеогалереи: grid +
   * класс ступени (auto-fill) и карточка 16:9, а порядок задаёт порядок DOM. */
  {
    const photoView = read('src/components/h3/photo-view.tsx') + read('src/components/h3/photo-gallery.tsx')
    const pStore = read('src/lib/photo-store.ts')
    // порядок сортировки — дата генерации, со стабильным вторичным ключом
    expect(/b\.mtime - a\.mtime/.test(pStore) && /localeCompare/.test(pStore),
      'photo-store: сортировка по дате генерации + стабильный вторичный ключ')
    // (правка 1456) выводим окно без перегруппировки; индекс в полном списке
    // совпадает с индексом для просмотра и номера прогона.
    const gallery = read('src/components/h3/gallery-window.tsx')
    expect(photoView.includes('<GalleryWindow items={photos}') && gallery.includes('const file = items[i]')
      && gallery.includes('file={file} index={i}') && gallery.includes('return render(file, index, state)')
      && !/photoRows|packPhotoRows|distributeIntoColumns|photo-masonry/.test(photoView),
      'photo: карточки раскладываются прямо по списку сортировки, без перегруппировки')
    expect(photoView.includes('live={queueActive && <LiveGenerationCard />}')
      && /\{range\?\.showLive && live\}\s*\{cells\}/.test(gallery),
      'photo: живая карточка — первая ячейка сетки, в нумерацию файлов не входит')
    // карточка 16:9 без пересчётов: ряды одинаковой высоты (как видео);
    // (MINIMAL) оболочка — rounded-xl + border, вписывание — object-contain
    expect(/'group relative aspect-video overflow-hidden rounded-xl border border-border bg-\[var\(--surface-2\)\] cursor-pointer transition-shadow'/.test(photoView)
      && /className="w-full h-full object-contain pointer-events-none rounded-xl"/.test(photoView),
      'photo: карточка картинки — оболочка MINIMAL 16:9 + contain')
    // пересчётов больше нет: ни ResizeObserver, ни замера ширины, ни inline-пропорций
    expect(!/new ResizeObserver/.test(photoView) && !/clientWidth/.test(photoView)
      && !/aspectRatio:/.test(photoView) && !/gridTemplateColumns/.test(photoView)
      && !/columns-2/.test(photoView) && !/break-inside-avoid/.test(photoView),
      'photo: галерея не измеряет ширину и не пересчитывает карточки под пропорции')
    // (правка 1210) номер на карточке считается от того же списка, что и сетка:
    // фильтр «Избранное» и сортировка по дате не разъезжаются с нумерацией
    expect(/String\((visiblePhotos|photos)\.length - i\)\.padStart\(3, '0'\)/.test(photoView),
      'photo: нумерация карточек идёт от того же списка, что и сетка')
  }
  /* ── (правка 1001, исправление правки 1266) грид картинок фильтруется по
       выбранной папке так же, как гриды всех остальных вкладок ── */
  {
    const grid = read('src/components/h3/video-gallery-grid.tsx')
    const pView = read('src/components/h3/photo-view.tsx') + read('src/components/h3/photo-gallery.tsx')
    const rule = read('src/lib/gallery-folder-filter.ts')
    expect(rule.length > 0, 'галереи: общий модуль правила папки не найден')
    expect(/from '@\/lib\/gallery-folder-filter'/.test(grid) && /filterBySelectedFolder\(files, folder\)/.test(grid),
      'галереи: видеогрид больше не берёт правило папки из общего модуля')
    expect(!/startsWith\(folder \+ '\/'\)/.test(grid),
      'галереи: старое INLINE-правило папки вернулось в видеогрид — оно разъедется с картинками')
    expect(/from '@\/lib\/gallery-folder-filter'/.test(pView) && /filterBySelectedFolder\(photos, outputFolder\)/.test(pView),
      'photo: грид картинок не фильтруется по выбранной папке — в «Изображениях» снова показываются все работы')
    expect(/const visiblePhotos = useMemo\(\s*\(\) => \(onlyLiked \? folderPhotos\.filter/.test(pView),
      'photo: фильтр «только избранные» обязан идти по списку выбранной папки, а не по всем картинкам')
    expect(/folderPhotos\.length/.test(pView),
      'photo: счётчик «Картинки: N» считает не тот список, что показывает сетка')
    expect(/В папке «\{\{p1\}\}» пока нет картинок/.test(pView),
      'photo: при выбранной папке пустая сетка обязана объяснять, что картинок нет именно в ней')

    // Правило исполняется, а не ищется текстом: «Общая папка» = всё, конкретная
    // папка = она и её ПОДПАПКИ, и только они (префикс без слэша — мимо).
    const [GF] = await loadTs('src/lib/gallery-folder-filter.ts')
    const rows = [
      { filename: 'a', subfolder: '' },
      { filename: 'b', subfolder: 'pro' },
      { filename: 'c', subfolder: 'pro/deep' },
      { filename: 'd', subfolder: 'projects' },
    ]
    expect(GF.filterBySelectedFolder(rows, '').length === 4
      && GF.filterBySelectedFolder(rows, undefined).length === 4,
      'галереи: «Общая папка» обязана показывать ВСЕ работы')
    expect(GF.filterBySelectedFolder(rows, 'pro').map((f) => f.filename).join(',') === 'b,c',
      'галереи: выбранная папка обязана показывать её работы и подпапки')
    expect(GF.inSelectedFolder('projects', 'pro') === false
      && GF.inSelectedFolder(undefined, 'pro') === false,
      'галереи: папка «pro» затягивает чужую «projects» (или работу без папки)')
    expect(GF.inSelectedFolder('pro/deep/inner', 'pro') === true
      && GF.inSelectedFolder('anything', '') === true,
      'галереи: вложенность подпапок или режим общей папки сломаны')
  }
  // (правка 1193) Галерея картинок получила те же режимы размера превью, что
  // видеогалерея (правка 981): один модуль, один ключ хранилища, три ступени.
  {
    const grid = read('src/components/h3/video-gallery-grid.tsx')
    const pView = read('src/components/h3/photo-view.tsx') + read('src/components/h3/photo-gallery.tsx')
    expect(/PREVIEW_SIZE_KEY = 'minimax\.gallery\.preview-size'/.test(read('src/lib/preview-size.ts'))
      && /large: 450/.test(read('src/lib/preview-size.ts'))
      && /small: 270/.test(read('src/lib/preview-size.ts')),
      'preview-size: общая настройка — один ключ и ступени 450/330/270')
    expect(/from '@\/lib\/preview-size'/.test(grid) && /from '@\/lib\/preview-size'/.test(pView),
      'галереи: обе берут режимы превью из общего модуля')
    expect(!/minimax\.gallery\.preview-size/.test(grid) && !/minimax\.gallery\.preview-size/.test(pView),
      'галереи: ключ хранилища не продублирован в компонентах')
    // (правка 1228) масштаб карточек задаёт та же CSS-сетка, что у видеогалереи:
    // auto-fill по минимальной ширине ступени. Разница ступеней видна на любых
    // окнах, и пересчёта колонок в JS больше нет.
    expect(/className=\{cn\('grid gap-3', previewColumnClass\(previewSize\)\)\}/.test(pView)
      && /const gridCols = previewColumnClass\(previewSize\)/.test(grid)
      // (правка 1213) сам сегмент уехал в общий компонент — вкладка обязана его рендерить
      // (правка 1279) рисует его общий photo-gallery: там колбэк onPreviewSizeChange
      && /<PreviewSizeSegment value=\{previewSize\} onChange=\{(changePreviewSize|onPreviewSizeChange)\} \/>/.test(pView),
      'photo: сетка картинок берёт класс колонок из общего модуля превью')
    const pvLib = await import('../src/lib/preview-size.ts')
    expect(pvLib.PREVIEW_COLUMN_CLASS.large.includes('minmax(min(100%,450px)')
      && pvLib.PREVIEW_COLUMN_CLASS.medium.includes('minmax(min(100%,330px)')
      && pvLib.PREVIEW_COLUMN_CLASS.small.includes('minmax(min(100%,270px)')
      && pvLib.PREVIEW_COLUMN_CLASS.large !== pvLib.PREVIEW_COLUMN_CLASS.medium
      && pvLib.PREVIEW_COLUMN_CLASS.medium !== pvLib.PREVIEW_COLUMN_CLASS.small,
      'preview-size: ступени дают три разных класса сетки — колонки считает auto-fill')
    expect(/PHOTO_THUMB_WIDTH\[previewSize\]/.test(pView),
      'photo: ширина серверной миниатюры следует за режимом превью')
    const pv = await import('../src/lib/preview-size.ts')
    expect(pv.previewColumnClass('small').includes('minmax(min(100%,270px)')
      && pv.readPreviewSize() === 'medium'
      && pv.normalizePreviewSize('huge') === null,
      'preview-size: классы сетки, дефолт и кламп значений работают')
    // (правка 1194) классы должны быть ЛИТРАЛАМИ в исходнике: Tailwind сканирует
    // текст файлов, а имя класса, собранное из переменной, в CSS не попадает —
    // так видеогалерея осталась без grid-cols (одна колонка на всю ширину).
    const psLib = read('src/lib/preview-size.ts')
    for (const px of [450, 330, 270]) {
      expect(psLib.includes(`'grid-cols-[repeat(auto-fill,minmax(min(100%,${px}px),1fr))]'`),
        `preview-size: класс grid-cols для ${px}px записан литералом (Tailwind его видит)`)
    }
    expect(!/minmax\(\$\{/.test(psLib),
      'preview-size: имя класса не собирается из переменной')
  }
  // (правка 1456) Не зависим от размера папки, не теряем последнюю строку
  // при прыжке полосой прокрутки и не смещаем индексы из-за живого превью.
  {
    const {galleryLayout, galleryWindow, galleryAnchor, galleryScrollTop} = await import('../src/lib/gallery-window.ts')
    const wide = galleryLayout('320px 320px 320px 320px', 12)
    const narrow = galleryLayout('480.25px 480.25px 480.25px', 12)
    expect(wide.columns === 4 && wide.step === 192 && narrow.columns === 3 && galleryLayout('none', 12) === null,
      'галереи: колонки, зазор и пропорция 16:9 берутся из CSS-сетки')
    const first = galleryWindow(wide, 10001, true, 0, 768)
    const mid = galleryWindow(wide, 10001, true, 1920, 768)
    const last = galleryWindow(wide, 10001, false, 1e7, 768)
    expect(first.start === 0 && first.end === 23 && first.showLive && !mid.showLive
      && mid.start === 31 && mid.end === 63 && mid.paddingTop === 8 * 192 && mid.height === first.height,
      'галереи: окно из 4 рядов и запас по 2 с каждой стороны, место прогона учтено')
    expect(last.end === 10001 && last.start % 4 === 0 && last.end - last.start <= 32 && last.height === 2501 * 192 - 12,
      'галереи: последняя неполная строка из 10 001 файла достижима')
    const filtered = galleryWindow(wide, 2, false, 1e7, 768)
    const onlyLive = galleryWindow(wide, 0, true, 0, 768)
    expect(filtered.start === 0 && filtered.end === 2 && filtered.paddingTop === 0 && filtered.height === 180
      && onlyLive.showLive && onlyLive.end === 0 && onlyLive.height === 180 && galleryWindow(wide, 0, false, 0, 768).height === 0,
      'галереи: фильтр в конце папки, пустая папка и одиночная карточка генерации')
    const anchor = galleryAnchor(2016, wide)
    expect(anchor.first === 40 && galleryScrollTop(anchor, narrow) === narrow.step * 13.5 && galleryScrollTop(anchor, wide) === 2016,
      'галереи: смена размера сохраняет верхнюю карточку и смещение внутри ряда')
    const grid = read('src/components/h3/video-gallery-grid.tsx')
    expect(grid.includes('<GalleryWindow items={shownFiles}') && grid.includes('playing && <HoverVideo')
      && grid.includes('src={thumbUrl(file)}') && !grid.includes('videoRefs') && !grid.includes('shownFiles.map((file, index)'),
      'галереи: в покое видны JPEG-постеры, плеер только при наведении')
  }
  // (правка 1197) Каркас вкладок: токен-слой и примитивы. Разнобой программы
  // шёл от того, что компоненты зашивали палитру Tailwind (`text-cyan-400`,
  // `bg-amber-500/10`, …) вместо токенов темы: в «Студии» с тёплым акцентом
  // половина интерфейса оставалась бирюзовой. Провераем, что слой на месте и
  // пилотные вкладки правда через него ходят.
  {
    const css = read('src/app/globals.css')
    for (const cls of ['.ui-panel', '.ui-view-head', '.ui-stack', '.ui-pill', '.ui-seg__item', '.ui-meter', '.ui-btn--go']) {
      expect(css.includes(cls), `globals.css: класс каркаса ${cls} объявлен`)
    }
    expect(/--color-mode:\s*var\(--mode/.test(css) && /--color-surface-2:\s*var\(--surface-2\)/.test(css)
      && /--color-warning:\s*var\(--warning\)/.test(css),
      'globals.css: @theme отдаёт классы mode/surface-N/warning из токенов темы')
    expect(/input\[type="checkbox"\][^}]*accent-color:\s*var\(--primary\)/s.test(css),
      'globals.css: акцент чекбоксов берётся из темы, а не зашит #8b5cf6')
    expect(/^\.dark, \.dark-gray, \.dark-calm \{\s*color-scheme: dark;/m.test(css),
      'globals.css: цветовая схема документа ставится по теме (нативные контролы и скроллбар)')

    const kit = read('src/components/h3/kit/view.tsx')
    const kitMode = read('src/components/h3/kit/mode.ts')
    expect(/export function ViewHeader/.test(kit) && /export function Segmented/.test(kit)
      && /export function Pill/.test(kit) && /export function Meter/.test(kit),
      'kit/view.tsx: примитивы каркаса экспортируются')
    expect(/MODE_COLOR/.test(kitMode), 'kit/mode.ts: цветовой код вкладок — из MODE_COLOR (правка 1069)')

    const refine = read('src/components/h3/refine-view.tsx')
    const gallery = read('src/components/h3/gallery-view.tsx')
    const grid = read('src/components/h3/video-gallery-grid.tsx')
    expect(/from '@\/components\/h3\/kit\/view'/.test(refine) && /<ViewHeader/.test(refine)
      && /<Segmented/.test(refine),
      'refine-view: шапка и переключатели идут через примитивы каркаса')
    expect(/<ViewHeader[\s\S]*mode="gallery"/.test(gallery) && !/aurora-bg/.test(gallery),
      'gallery-view: шапка через ViewHeader, декоративный aurora-bg убран')
    expect(/GALLERY_BADGES/.test(grid) && !/text-cyan-300|text-fuchsia-300|text-lime-300|text-sky-300/.test(grid),
      'галерея: бейджи источников собраны в одну таблицу без зашитных оттенков')
    const status = read('src/components/h3/generation-status.tsx')
    expect(!/bg-gradient-to-r from-cyan-500 to-blue-600/.test(status),
      'generation-status: кнопка запуска больше не рисуется сине-фиолетовым градиентом')

    // (правка 1197, этап 2/3) вкладки переведены на каркас, а их палитра — на
    // токены. Считаем зашивки оттенками Tailwind: они снова ломают темы (в
    // «Студии» cyan переопределён в янтарь, и половина зашивок живёт мимо темы).
    const HUE = /\b(?:text|bg|border|ring|shadow|fill|from|to|via|accent)-(?:cyan|violet|purple|blue|emerald|green|amber|yellow|orange|rose|pink|fuchsia|indigo|sky|teal|lime|red)-\d{2,3}(?:\/\d+)?\b/g
    const MIGRATED = [
      'src/components/h3/generate-view.tsx',
      'src/components/h3/photo-view.tsx',
      'src/components/h3/extend-view.tsx',
      'src/components/h3/refine-view.tsx',
      'src/components/h3/gallery-view.tsx',
      'src/components/h3/video-gallery-grid.tsx',
      'src/components/h3/upscale-view.tsx',
      'src/components/h3/tile-upscale-view.tsx',
      'src/components/h3/fps-view.tsx',
      'src/components/h3/face-refine-view.tsx',
      'src/components/h3/controlnet-view.tsx',
      'src/components/h3/mention-textarea.tsx',
      'src/components/h3/refmod-strip.tsx',
      'src/components/h3/sidebar.tsx',
      'src/components/h3/system-stats-bar.tsx',
      // (правка 1197, этап 4) последние два «острова»: туториал и чат
      'src/components/h3/learn/learn-view.tsx',
      'src/components/h3/learn/learn-steps.tsx',
      'src/components/h3/learn/learn-quickstart.tsx',
      'src/components/h3/learn/learn-mockups.tsx',
      'src/components/h3/learn/prompt-guide.tsx',
      'src/components/h3/learn/learn-recipes.tsx',
      'src/components/h3/assistant/assistant-view.tsx',
      'src/components/h3/assistant/assistant-panel.tsx',
      'src/components/h3/assistant/markdown-text.tsx',
    ]
    for (const f of MIGRATED) {
      const s = read(f).replace(/\/\/.*$/gm, '')
      const n = (s.match(HUE) || []).length
      expect(n === 0, `${f}: нет зашитных оттенков Tailwind (найдено ${n})`)
    }
    // размытые цветные пятна за шапками убраны из всех вкладок: они не несут
    // информации и дают светящийся край у карточек
    const aurora = []
    for (const f of readdirSync(join(ROOT, 'src/components'), { recursive: true })) {
      const rel = String(f)
      if (!/\.tsx$/.test(rel)) continue
      if (read(join('src/components', rel)).includes('aurora-bg')) aurora.push(rel)
    }
    expect(aurora.length === 0, `aurora-bg не используется в компонентах (осталось: ${aurora.join(', ')})`)
    // (правка 1199) заливки-градиенты из семантических токенов forbidden: ровно
    // так правка 1197 тихо превратила яркую полосу прогресса в полупрозрачную
    // пустоту. Чёрные подложки подписей поверх кадра (from-black/…) — легальны.
    for (const f of readdirSync(join(ROOT, 'src/components'), { recursive: true })) {
      const rel = String(f)
      if (!/\.tsx$/.test(rel)) continue
      const hits = read(join('src/components', rel)).match(/bg-gradient-to-[a-z]+ [^"'`\n]*/g)
        ?.filter((g) => /\b(?:from|via|to)-(?:mode|success|warning|destructive|assistant|info|primary)\b/.test(g)) || []
      expect(hits.length === 0, `${rel}: заливки токенами — сплошной цвет, а не градиент (найдено: ${[...new Set(hits)].slice(0, 2).join(' ;; ')})`)
    }
    const topbar = read('src/components/h3/app-top-bar.tsx')
    expect(/<Meter/.test(topbar) && !/from-mode\/\d+/.test(topbar),
      'app-top-bar: прогресс генерации — общий индикатор каркаса со сплошной заливкой')

    // (правка 1198) референсы в «Изображениях» добавляются ровно тем же
    // механизмом, что в «Генерации»: общая карточка, вставка по Ctrl+V и
    // перенумерация тегов <Picture N> в промпте.
    // (правка 1279) грид и карточка картинок переехали в общий photo-gallery
    // (его рисуют и «Генерация», и «Refine»), поэтому инварианты правок 1198/1206/
    // 1210/1228 сверяются по обоим файлам.
    const photo = read('src/components/h3/photo-view.tsx') + read('src/components/h3/photo-gallery.tsx')
    const gen = read('src/components/h3/generate-view.tsx')
    const card = read('src/components/h3/ref-card.tsx')
    const tags = read('src/lib/ref-tags.ts')
    expect(/<RefCard/.test(photo) && /<RefCard/.test(gen) && !/motion\.div/.test(gen.slice(gen.indexOf('renderRefCard'), gen.indexOf('renderRefCard') + 1200)),
      'ref-card: карточка референса одна на «Генерацию» и «Изображения»')
    expect(/usePasteImageFiles\(/.test(gen) && /usePasteImageFiles\(/.test(photo),
      'Ctrl+V в картинку-референс работает на обеих вкладках одним хуком')
    expect(/tagsForRefs|rewritePromptTags/.test(photo) && /from '@\/lib\/ref-tags'/.test(gen),
      'ref-tags: перенумерация тегов <Picture N> — общий модуль, а не копия во вкладке')
    expect(/moveRef:/.test(read('src/lib/photo-store.ts')),
      'photo-store: есть moveRef — порядок референсов задаёт нумерацию тегов')
    expect(/PHOTO_DND_MIME/.test(photo) && /addPhotoAsRef/.test(photo),
      '«Изображения»: карточку галереи можно перетащить в зону референсов, как видео в «Генерации»')
    // (правка 1200) превью прикреплённого ассета: 40 CSS-px с учётом масштаба
    // интерфейса 0.8 давали 32 px на экране — лицо персонажа не разобрать.
    const strip = read('src/components/h3/refmod-strip.tsx')
    expect(/h-\[88px\] w-\[88px\]/.test(strip) && /assetPreviewUrl\(asset, 3\d\d\)/.test(strip)
      && /assetPreviewUrl\(a, 3\d\d\)/.test(strip),
      'refmod-strip: превью ассетов крупное (88 px), запрос ресайза ≥300 px')
    expect(/Картинка/.test(card) && /кроп/.test(card),
      'ref-card: чип типа референса и метка кропа на месте')
    expect(tags.length > 0, 'src/lib/ref-tags.ts существует')

    // (правка 1201) Задача в очереди обязана нести ПАРАМЕТРЫ КЛИКА. И «Генерация»,
    // и «Изображения» ставят прогоны в общий FIFO (acquireComfyTurn), и раньше
    // выбор ассетов (RefMod) читался из стора уже ПОСЛЕ получения хода: ассет,
    // снятый во время первой генерации, молча исчезал из прогонов №2 и №3.
    const genHook = read('src/hooks/use-video-gen.ts')
    const bodyStart = genHook.indexOf('const generate = useCallback')
    const grabAt = genHook.indexOf('acquireComfyTurn(queueId)', bodyStart)
    const modsAt = genHook.indexOf('refModsForSubmit(', bodyStart)
    expect(grabAt > 0 && modsAt > 0 && modsAt < grabAt,
      'use-video-gen: выбор ассетов снимается ДО ожидания своей очереди')
    expect(/refMods: refModsSnapshot/.test(genHook) && /refModHint: refModHintSnapshot/.test(genHook)
      && !/refModsForSubmit\(photoMode \? 'photo' : 'generate'\)/.test(genHook.slice(genHook.indexOf('const body = {'))),
      'use-video-gen: в воркфлоу уходят снимки refMods/refModHint, а не live-стор')
    // (правка 1203) заставка: подпись автора — в верхнем центре, счётчика
    // очереди («NN / MM · название режима») больше нет вовсе. Комментарии
    // вырезаны, чтобы негативные проверки не спотыкались о собственные
    // объяснения в коде.
    const splashView = read('src/app/splash/page.tsx')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^'":])\/\/[^\n]*/g, '$1')
    expect(/absolute left-1\/2 top-\[18px\] z-20 -translate-x-1\/2/.test(splashView) && /\{w\.author\}/.test(splashView),
      'splash: имя автора и ссылка на него — в верхнем центре')
    expect(!/работа в программе/.test(splashView) && !/work-\$\{active\}/.test(splashView) && !/orderRef/.test(splashView),
      'splash: счётчик позиции в очереди с заставки убран совсем')
    expect(!/absolute bottom-6 right-8/.test(splashView),
      'splash: подписи автора в правом нижнем углу больше нет')
    // (правка 1202) живая карточка превью держит форму СВОЕГО прогона: пропорция
    // канвы пишется в элемент очереди в момент нажатия и берётся оттуда, иначе
    // смена соотношения сторон во время генерации перекашивала карточку.
    const qStore = read('src/lib/gen-queue-store.ts')
    const liveCard = read('src/components/h3/video-gallery-grid.tsx')
    expect(/previewAspect\?: number/.test(qStore) && /enqueue: \(type, label, previewAspect\)/.test(qStore),
      'gen-queue-store: задача хранит свою пропорцию канвы (previewAspect)')
    expect(/params\.previewAspect,/.test(genHook) && /previewAspect: previewAspectFromResolution\(/.test(photo)
      && /export function previewAspectFromResolution\(/.test(read('src/components/h3/video-shared.tsx')),
      '«Изображения»: пропорция канвы снимается в момент клика и уходит в очередь')
    expect(/current\.previewAspect \?\? aspectRatio/.test(liveCard),
      'живая карточка превью: форма берётся из задачи, а не из панели параметров')
    // (правка 1202) поведенческая проверка той же функции: тело берётся из
    // исходника и исполняется — пресет даёт пропорцию своих WxH, свободный
    // режим — пропорцию расчёта канвы, мусор → 16:9, а не NaN (иначе карточка
    // превью схлопнулась бы в линию).
    const vsSrc = read('src/components/h3/video-shared.tsx')
    const sigAt = vsSrc.indexOf('previewAspectFromResolution(')
    const braceAt = sigAt > 0 ? vsSrc.indexOf('{', sigAt) : -1
    const fnBody = braceAt > 0 ? vsSrc.slice(braceAt + 1, vsSrc.indexOf('\n}', braceAt)) : ''
    let aspectPreset = 0, aspectFree = 0, aspectJunk = 0
    try {
      const calc = new Function('resolution', 'freeResolution', 'finalResolution', 'presets',
        'parseResolution', 'finalDimsFromMegapixels', fnBody)
      const stubParse = () => ({ quality: '720p', aspect: '9:16' })
      const stubDims = () => ({ genW: 384, genH: 688 })
      aspectPreset = calc('1280x768', false, undefined, {}, stubParse, stubDims)
      aspectFree = calc('1280x720', true, 0.7, {}, stubParse, stubDims)
      aspectJunk = calc('не-разрешение', false, undefined, {}, stubParse, stubDims)
    } catch { /* функция переписана — провалим проверку ниже */ }
    expect(
      fnBody.length > 0
        && Math.abs(aspectPreset - 1280 / 768) < 1e-9
        && Math.abs(aspectFree - 384 / 688) < 1e-9
        && Math.abs(aspectJunk - 16 / 9) < 1e-9,
      `previewAspectFromResolution: пресет ${aspectPreset.toFixed(3)}, свободный ${aspectFree.toFixed(3)}, мусор ${aspectJunk.toFixed(3)}`,
    )

    // (правка 1205) Refine «Частями» стартует с σ 0.70, а не с Pass 2: окна
    // пересобираются независимо, и на 0.9035 они заметно расходятся на стыках.
    // «Целый» обязан остаться на эталонном пресете Pass 2.
    // (правка 1281) слайдер силы и пресеты переехали в общую панель RefineSettings
    const refineView = read('src/components/h3/refine-view.tsx') + read('src/components/h3/refine-settings.tsx')
    const refineStore1205 = read('src/lib/refine-target-store.ts')
    expect(/strength: m === 'chunks' \? REFINE_CHUNKS_SIGMA : REFINE_PASS2_SIGMA/.test(refineView),
      'Refine: сила при смене режима ставится под режим — «Частями» σ 0.70, «Целый» Pass 2')
    expect(/onClick=\{\(\) => patchParams\(\{ strength: REFINE_CHUNKS_SIGMA \}\)\}/.test(refineView),
      'Refine: в «Частями» рядом с лестницей есть пресет 70%')
    expect(/strength: REFINE_PASS2_SIGMA,/.test(refineStore1205),
      'Refine: дефолт вкладки («Целый») остался на пресете Pass 2')
    try {
      const sg = await import('../src/lib/comfy/refine-sigmas.ts')
      expect(sg.REFINE_CHUNKS_SIGMA === 0.7 && sg.REFINE_PASS2_SIGMA === 0.9035,
        `refine-sigmas: REFINE_CHUNKS_SIGMA = ${sg.REFINE_CHUNKS_SIGMA}, REFINE_PASS2_SIGMA = ${sg.REFINE_PASS2_SIGMA}`)
      const soft = sg.refineSigmaLadder(3, sg.REFINE_CHUNKS_SIGMA)
      const pass2 = sg.refineSigmaLadder(3, sg.REFINE_PASS2_SIGMA)
      expect(soft.startsWith('0.7000') && soft !== pass2,
        `refine-sigmas: лестница «Частями» начинается с 0.7 и не равна Pass 2 (${soft})`)
    } catch {
      expect(false, 'refine-sigmas.ts: модуль не импортируется (сила «Частями» не проверена)')
    }

    // (правка 1206) Метаданные картинки должны быть такими же, как у видео:
    // тот же сайдкар .meta.json, тот же диалог и «Повторить». Раньше картинка
    // получала сайдкар, но открыть его было нечем, а «Повторить» уводил
    // пиксельный прогон в форму «Генерации». Цепочка проверяется целиком:
    // поля ассетов записаны → прочитаны → применены в своём стору.
    const pendingMetaSrc = read('src/lib/pending-meta.ts')
    const genRouteSrc = read('src/app/api/comfy/generate/route.ts')
    const metaRefmodsSrc = read('src/lib/meta-refmods.ts')
    const restorePhotoSrc = read('src/lib/restore-from-meta.ts')
    const photoViewSrc = read('src/components/h3/photo-view.tsx') + read('src/components/h3/photo-gallery.tsx')
    const photoStoreSrc = read('src/lib/photo-store.ts')
    const metaDlgSrc = read('src/components/h3/meta-dialog.tsx')
    expect(/export function metaAppliedRefMods\(/.test(metaRefmodsSrc),
      'мета: сбор полей applied_refmods вынесен в чистый src/lib/meta-refmods.ts')
    expect(/\.\.\.metaAppliedRefMods\(\s*body\.refMods,/.test(pendingMetaSrc)
      && /extra\?: Record<string, unknown>/.test(pendingMetaSrc),
      'pending-meta: серверный сайдкар генерации несёт ассеты (роут дописывает их цену)')
    expect(/appliedRefModTokens: refModsSkipped \? 0 : resolvedMods\.tokens/.test(genRouteSrc),
      'generate: роут передаёт разрешённую стоимость ассетов в запись меты')
    expect(/\.\.\.metaAppliedRefMods\(data\.applied_refmods,/.test(genHook),
      'use-video-gen: клиентский писатель меты использует ту же функцию, что и сервер')
    expect(/if \(params\.photo === true \|\| params\.photo === 'true'\)/.test(restorePhotoSrc)
      && /async function restorePhotoFromMeta\(params: MetaJson\)/.test(restorePhotoSrc)
      && /window\.dispatchEvent\(new CustomEvent\('h3:goto-photo'\)\)/.test(restorePhotoSrc),
      'restore-from-meta: photo-сайдкар распознаётся ДО видео-ветки и уходит в «Изображения»')
    expect(/usePhotoStore/.test(restorePhotoSrc)
      && /applyInherited\('photo', mods\)/.test(restorePhotoSrc)
      && /photo\.clearRefs\(\)/.test(restorePhotoSrc)
      && /photo\.addRef\(\{ id: genId\(\), name, path: name \}\)/.test(restorePhotoSrc),
      'restore-from-meta: картинка восстанавливается в свой стор — референсы списком, ассеты в photo-выбор')
    expect(/<MetaDialog/.test(photoViewSrc) && /restoreFromMeta\(photoPath\(f\)\)/.test(photoViewSrc),
      'галерея картинок: «Метаданные» и «Повторить» на карточке')
    expect(/togglePhotoLike/.test(photoViewSrc) && /toggleLike: async \(f\)/.test(photoStoreSrc)
      && /fetch\('\/api\/comfy\/like'/.test(photoStoreSrc),
      'галерея картинок: звёздочка избранного пишется в тот же сайдкар, что и у видео')
    expect(/const isPhoto = params\?\.photo === true/.test(metaDlgSrc)
      && /usePhotoStore\.getState\(\)/.test(metaDlgSrc),
      'meta-dialog: картинка не врёт про длительность, «В редактор» ведёт в «Изображения»')
    expect(/\(appliedMods\.length > 0 \|\| params\?\.refmods_skipped === true\)/.test(metaDlgSrc)
      && /delete p\.applied_refmods/.test(metaDlgSrc),
      'meta-dialog: ассеты показаны блоком (и не дублируются в «Ещё»)')
    // Поведенческая проверка: те же поля реально собираются (и не пишут
    // пустой applied_refmods, который «Повторить» прочитал бы как «ассетов не
    // было» и снял бы выбор пользователя).
    try {
      const mr = await import('../src/lib/meta-refmods.ts')
      const one = mr.metaAppliedRefMods([{ id: 'Леший', strength: 0.5, copies: 2 }, null, { id: '  ' }], 1024)
      expect(one.applied_refmods?.length === 1
        && one.applied_refmods[0].id === 'Леший'
        && one.applied_refmods[0].strength === 0.5
        && one.applied_refmods[0].copies === 2
        && one.applied_refmods_tokens === 1024,
        `metaAppliedRefMods: список чистится и цена пишется (${JSON.stringify(one)})`)
      expect(Object.keys(mr.metaAppliedRefMods(undefined)).length === 0
        && Object.keys(mr.metaAppliedRefMods([])).length === 0,
        'metaAppliedRefMods: без ассетов в мете нет ни applied_refmods, ни tokens')
      expect(mr.metaAppliedRefMods([], 0, true).refmods_skipped === true
        && mr.metaAppliedRefMods([{ id: 'a' }]).applied_refmods[0].strength === 1,
        'metaAppliedRefMods: снятые ядром ассеты помечены, strength без числа = 1')
    } catch {
      expect(false, 'src/lib/meta-refmods.ts: модуль не импортируется (поля ассетов не проверены)')
    }

    // (правка 1207) Вкладка «Ассеты»: обёртка вкладок в page.tsx — flex-РЯД, и
    // корень вьюхи без flex-1 сжимается до собственной ширики. На широком окне
    // это ломало сетку: колонки считались по узкому контейнеру, карточки уезжали
    // на вторую строку, а справа оставалась пустая чёрная область.
    const assetsLayoutSrc = read('src/components/h3/assets-view.tsx')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^'":])\/\/[^\n]*/g, '$1')
    expect(/className="flex h-full flex-1 min-w-0 flex-col"/.test(assetsLayoutSrc),
      '«Ассеты»: корень вкладки тянется на всю ширину (иначе сетка сжимается до пол-экрана)')
    expect((assetsLayoutSrc.match(/grid grid-cols-\[repeat\(auto-fill,minmax\(300px,1fr\)\)\] gap-3/g) || []).length >= 2,
      '«Ассеты»: карточки и заглушки загрузки живут в растягивающейся сетке auto-fill')
    // (правка 1309) гейт уточнён: запрещаем рисовать ПУТЬ к models/refmods в
    // шапке (селектор s.dir и {dir} в разметке), но не само слово «папка» —
    // с папками библиотеки оно легально в подписях и диалогах.
    expect(!/useRefModLibrary\(\(s\) => s\.dir\)/.test(assetsLayoutSrc)
      && !/>\s*\{dir\}/.test(assetsLayoutSrc),
      '«Ассеты»: путь к models/refmods убран из шапки (он уже в подписи заголовка)')

    const quick = read('src/components/h3/learn/learn-quickstart.tsx')
    expect(/MODE_COLOR\[t\.tab/.test(quick),
      'learn-quickstart: подсвеченные вкладки берут цвет из той же кодировки, что сайдбар')

    // (правка 1197, этап 4) hex-акценты: «Монтаж» красил таймлайн своими
    // #A78BFA/#7C3AED, из-за чего в тёплой теме оставался фиолетовым. Кроме
    // рамки окна и консоли логов (они всегда тёмные) hex-классов нет.
    const HEX = /\b(?:text|bg|border|ring|fill|stroke)-\[#[0-9a-fA-F]{3,8}\](?:\/\d+)?/g
    const HEX_ALLOW = new Set(['h3\\console-dialog.tsx', 'h3\\desktop-titlebar.tsx'])
    for (const f of readdirSync(join(ROOT, 'src/components'), { recursive: true })) {
      const rel = String(f)
      if (!/\.tsx$/.test(rel) || HEX_ALLOW.has(rel)) continue
      const hits = read(join('src/components', rel)).replace(/\/\/.*$/gm, '').match(HEX) || []
      expect(hits.length === 0, `${rel}: нет hex-акцентов в классах (найдено ${hits.length}: ${[...new Set(hits)].slice(0, 3).join(', ')})`)
    }
    // hex остаётся только там, где цвет уходит в canvas-2D (кривые R/G/B —
    // var() там не работает); классы и тени — из токенов
    // (правка 1197, этап 5) класс `*-assistant` означает только одно: чат
    // локальной LLM. Своп по цвету почти превратил его в «вообще фиолетовый»,
    // поэтому проверяем, что в остальных разделах он не появляется.
    const ASSISTANT_OK = new Set([
      'h3\\assistant\\assistant-view.tsx',
      'h3\\assistant\\assistant-panel.tsx',
      'h3\\assistant\\markdown-text.tsx',
      // UI той же функции: «улучшить промпт» и выбор LLM
      'h3\\prompt-editor-dialog.tsx',
      'h3\\models-panel.tsx',
    ])
    for (const f of readdirSync(join(ROOT, 'src/components'), { recursive: true })) {
      const rel = String(f)
      if (!/\.tsx$/.test(rel) || ASSISTANT_OK.has(rel) || rel.includes('learn')) continue
      const hits = read(join('src/components', rel)).replace(/\/\/.*$/gm, '').match(/(?:text|bg|border|ring|fill)-assistant(?:\/\d+)?/g) || []
      expect(hits.length === 0, `${rel}: класс assistant не используется вне чата (найдено ${hits.length}: ${[...new Set(hits)].slice(0, 3).join(', ')})`)
    }

    const montage = read('src/components/h3/montage-view.tsx')
    expect(!/#(?:7C3AED|6D28D9|C4B5FD)/i.test(montage) && !/\[#A78BFA\]/.test(montage)
      && !/shadow-\[0_0_8px_#A78BFA\]/.test(montage) && /colorVar\(MODE_COLOR\.montage\)/.test(montage),
      'montage-view: таймлайн красится кодом вкладки и акцентом темы')

    /* ── правка 1235: киношный шум обязан выживать в файле, а не только в превью ──
       Жалоба: «в превью зерно выглядит киношным, а после сохранения — как
       некачественные артефакты, хотя качество высокое». Причин было четыре, и
       все они живучие, поэтому проверки обязательные. */
    {
      const route = read('src/app/api/montage/render/route.ts')
      // 1) шум ставится ПОСЛЕ геометрии канвы: до scale/fps bilinear усредняет
      //    одноточечное зерно в кашу, а ресемпл кадров часть его выбрасывает
      expect(/fps=\$\{FPS\},format=yuv420p\$\{grain \? `,\$\{grain\}` : ''\}\[v\$\{i\}\]/.test(route)
        && /fps=\$\{FPS\},format=yuv420p\$\{lgrain \? `,\$\{lgrain\}` : ''\}/.test(route),
        'montage: зерно идёт после scale/fps канвы (базовая дорожка и слои)')
      // 2) только яркостная плоскость: шум по U/V в 4:2:0 рисует цветные блобы
      expect(!/noise=alls=/.test(route),
        'montage: в рендере нет шума по всем плоскостям (alls) — только Y')
      // 3) кодек: для видеокарты зерно приходится подпирать (замер: NVENC при
      //    cq 19 оставляет σ зерна 30.2 против 34.1 у x264), для x264 — НЕ
      //    трогать: -tune grain стоил +24 % битрейта при +0.4 σ, т.е. проблему
      //    он не решал (решает порядок фильтра выше)
      expect(/videoCodecArgs\(kind, QUAL_KEY, HAS_GRAIN\)/.test(route)
        && /timelineHasGrain\(items\.map\(\(x\) => x\.fx\), layerItems\.map\(\(x\) => x\.fx\)\)/.test(route)
        && /'-spatial_aq', '1'/.test(route) && /Number\(q\.cq\) - 2/.test(route)
        && !/-tune', 'grain'/.test(route) && !/QUALITY_GRAIN\b/.test(route),
        'montage: зерно подпирает NVENC (cq −2 + AQ), но не раздувает x264')
      // 4) сила и форма — общие с превью, иначе «превью одно, файл другое»
      expect(/grainOverlayOpacity\(g\.grain\)/.test(montage) && !/Math\.min\(0\.78, \(g\.grain/.test(montage),
        'montage-view: сила зерна в превью считается из общей функции')
      // подпись в UI не должна врать про прежний фильтр
      expect(!/allf=t\+u/.test(montage),
        'montage-view: подсказка про зерно описывает текущий фильтр, а не старый alls+u')
      try {
        const mg = await import('../src/lib/montage-grain.ts')
        expect(mg.renderGrainFilter(0) === '' && mg.renderGrainFilter(-5) === ''
          && mg.renderGrainFilter(undefined) === '' && mg.renderGrainFilter(NaN) === '',
          'montage-grain: нулевой и мусорный grain не добавляют фильтр вовсе')
        for (const g of [1, 20, 50, 100, 1000, -1]) {
          const n = mg.renderGrainStrength(g)
          expect(n >= 1 && n <= 100, `montage-grain: сила для grain=${g} вне диапазона фильтра: ${n}`)
        }
        expect(mg.renderGrainStrength(100) === 70 && mg.renderGrainStrength(40) === 28
          && mg.GRAIN_STRENGTH_K === 0.7,
          `montage-grain: сила = 0.7 на процент ползунка (калибровка по выживанию σ), получено ${mg.renderGrainStrength(100)}`)
        const f100 = mg.renderGrainFilter(100)
        expect(/^noise=c0s=\d+:c0f=t$/.test(f100) && !f100.includes('u') && !f100.includes('alls'),
          `montage-grain: фильтр яркостный, по кадрам, без uniform — получено ${f100}`)
        expect(mg.grainOverlayOpacity(100) === 0.72 && mg.grainOverlayOpacity(0) === 0
          && mg.grainOverlayOpacity(50) < mg.grainOverlayOpacity(100),
          'montage-grain: opacity превью монотонна и совпадает с прежней формулой (0.72 при 100 %)')
        expect(mg.timelineHasGrain([{ grain: 0 }], [{ grain: null }, { grain: 35 }]) === true
          && mg.timelineHasGrain([{ grain: 0 }], [{ grain: null }]) === false,
          'montage-grain: timelineHasGrain видит зерно и в базе, и в слоях')
        /* ── правка 1252: превью догоняет файл по зерну ──
           Замер: overlay@0.72 даёт σ(Y) 9.4 на базе 32 и 37.6 на базе 128, то
           есть в тенях зерно задавлено вчетверо, а ffmpeg в файле добавляет
           постоянное σ по всему кадру. Поэтому у клипа ДВА слоя: overlay плюс
           soft-light-компаньон (он плоский по σ и почти не трогает среднее). */
        expect(mg.grainOverlaySoftOpacity(0) === 0 && mg.grainOverlaySoftOpacity(100) === 0.9
          && mg.grainOverlaySoftOpacity(50) > 0.4 && mg.grainOverlaySoftOpacity(1000) === 0.9,
          'montage-grain: у превью есть слой-компаньон soft-light со своей кривой силы')
        {
          const msrc = read('src/components/h3/montage-view.tsx')
          expect(/mixBlendMode: 'overlay'/.test(msrc) && /mixBlendMode: 'soft-light'/.test(msrc)
            && /grainOverlaySoftOpacity\(g\.grain\)/.test(msrc),
            'montage: превью рисует оба слоя зерна на один клип — иначе файл шумнее превью')
        }
      } catch (e) {
        expect(false, `montage-grain.ts не импортируется — ${e instanceof Error ? e.message : e}`)
      }
    }
    for (const [f, m] of [
      ['src/components/h3/upscale-view.tsx', 'upscale'],
      ['src/components/h3/tile-upscale-view.tsx', 'tile-upscale'],
      ['src/components/h3/fps-view.tsx', 'fps'],
      ['src/components/h3/face-refine-view.tsx', 'face-refine'],
      ['src/components/h3/controlnet-view.tsx', 'controlnet'],
    ]) {
      const s = read(f)
      expect(/<ViewHeader/.test(s) && /colorVar\(MODE_COLOR/.test(s) && /ui-stack/.test(s),
        `${f}: шапка/цвет вкладки/стек групп идут через каркас (правка 1197)`)
      expect(s.includes(`mode="${m}"`), `${f}: ViewHeader получает режим ${m}`)
    }
  }
  // (правка 1195) «Refine частями»/окна H3: нахлёст обязан быть не меньше шага
  // окна, иначе внутри клипа остаются токены, которые делает ОДНО окно. Их
  // границы идут чередой ~16–18 кадров — это и есть жалоба «картинка меняется
  // каждые 17 кадров». Плюс: окно и нахлёст на сетке 17n+5, шаг кратен 5
  // латентным токенам (иначе старты окон не на границах «родных» кусков H3),
  // а план «частями» берёт ТУ ЖЕ геометрию, что и узел MiniMaxH3ContextWindows.
  {
    const [h3tpl, refineTpl] = await loadTs('src/lib/comfy/minimax-h3-template.ts', 'src/lib/comfy/refine-template.ts')
    const latentT = (fc) => (fc <= 5 ? 2 : Math.floor((fc - 5) / 17) * 5 + 2)
    let bad = 0
    let worstRatio = 2
    for (let sec = 2; sec <= 15; sec++) {
      // Плотный нахлёст — только у Refine (windowedH3Geometry). У «Генерации»
      // (h3WindowGeometry без флага) нахлёст остаётся лёгким: там окна включает
      // h3-vram-plan, и удвоение числа прогонов DiT на слабых картах дороже
      // самих швов (рефайн при σ 0.9035 перерисовывает кадр почти целиком).
      const g = refineTpl.windowedH3Geometry(sec)
      if (g.context_length % 17 !== 5 || g.context_overlap % 17 !== 5) bad++
      const L = latentT(g.context_length)
      const O = Math.min(latentT(g.context_overlap), L - 5)
      const stride = L - O
      if (stride % 5 !== 0) bad++
      if (O < stride) bad++
      worstRatio = Math.min(worstRatio, O / L)
      const lite = h3tpl.h3WindowGeometry(sec)
      if (lite.context_length !== g.context_length) bad++
      if (lite.context_overlap >= g.context_overlap) bad++
    }
    expect(bad === 0,
      `окна Refine: сетка 17n+5, шаг кратен 5 токенам, нахлёст ≥ шага; у «Генерации» нахлёст легче (нарушений ${bad}, худшая доля нахлёста ${worstRatio.toFixed(2)})`)
    const g5 = refineTpl.windowedH3Geometry(5)
    expect(g5.context_length === 124 && g5.context_overlap === 73,
      `окна Refine: 5 с → окно 124 кадра, нахлёст 73 (получено ${g5.context_length}/${g5.context_overlap})`)
    const g5lite = h3tpl.h3WindowGeometry(5)
    expect(g5lite.context_length === 124 && g5lite.context_overlap === 39,
      `окна «Генерации» (правка 1131) без изменений: 124/39 (получено ${g5lite.context_length}/${g5lite.context_overlap})`)
    let planBad = 0
    for (const sec of [2, 3, 5, 8]) {
      const g = refineTpl.windowedH3Geometry(sec)
      for (const frames of [294, 714]) {
        const w = refineTpl.planChunkWindows(frames, sec)
        if (frames > g.context_length + g.context_overlap && w.length < 2) planBad++
        for (let i = 1; i < w.length; i++) {
          if (w[i - 1].cap !== g.context_length) planBad++
          if (w[i - 1].cap - (w[i].skip - w[i - 1].skip) !== g.context_overlap) planBad++
        }
        const lastW = w[w.length - 1]
        const end = lastW.skip + lastW.cap
        // (правка 1285) Дефолт плана — токен-ветка, округление ВНИЗ (как 7.4.2):
        // хвост до 16 кадров может не покрываться (известное ограничение, чинится
        // отдельно через добивку латента), но окно НЕ вылезает за frames и
        // держится сетки. Пиксельная ветка (alignUp=true) обязана закрывать
        // все кадры: `want` добивает хвост, наружу торчит не больше шага сетки
        // (16 кадров доборки), и это срезается couttrim/cfvt.
        const want = lastW.want ?? lastW.cap
        if (lastW.skip + want > frames) planBad++
        if (frames - (lastW.skip + want) >= 17) planBad++
        const up = refineTpl.planChunkWindows(frames, sec, true)
        const lastUp = up[up.length - 1]
        if (lastUp.skip + lastUp.want !== frames) planBad++
        const gridUp = frames < 5 ? Math.max(1, frames) : 5 + 17 * Math.ceil((frames - 5) / 17)
        if (lastUp.skip + lastUp.cap > gridUp + 1) planBad++
      }
    }
    expect(planBad === 0,
      `planChunkWindows: те же окно и нахлёст, что у MiniMaxH3ContextWindows, без вылезания за сетку (расхождений ${planBad})`)
    // Сетка окон исполняется по-настоящему (не поиск текстом): патч берётся
    // из обоих наборов, функции проверяются на инварианты покрытия.
    const pyCandidates = [
      join(ROOT, 'ComfyUI', 'python_embeded', 'python.exe'),
      join(ROOT, 'ComfyUI-Easy-Install', 'python_embeded', 'python.exe'),
    ]
    const py = pyCandidates.find((p) => existsSync(p))
    if (!py) {
      problems.push('нет ComfyUI/python_embeded — нечем исполнить scripts/context-windows-schedule-test.py')
    } else {
      const r = spawnSync(py, ['-I', join(ROOT, 'scripts', 'context-windows-schedule-test.py')],
        { encoding: 'utf-8', cwd: ROOT })
      expect(r.status === 0,
        `context-windows-schedule-test.py: инварианты сетки окон (выход ${r.status}) ` +
        `${(r.stdout || r.stderr || '').trim().split(/\r?\n/).slice(0, 3).join(' / ').slice(0, 200)}`)
    }
    for (const set of ['comfy-patches', 'comfy-patches-0.33']) {
      const patch = read(`install/${set}/comfy_extras/nodes_context_windows.py`)
      expect(/def _h3_static_phased_windows/.test(patch) && /unit = base \+/.test(patch),
        `${set}: фазовая сетка окон правки 1196 (единицы по 5 токенов) на месте`)
    }
  }
  // (правка 1185) Математика разрешений выше 1080p. Канва pass 1 не должна
  // отставать от финальной больше чем в ×2 линейно: 3D-апскейлер латента
  // (MinimaxH3LatentUpscaler3D) при бо́льшем стретче растягивает латент в
  // 5–10 раз, а pass 2 (3 шага, стартовый sigma 0.9035) обязан «дорисовать»
  // детали — на практике это сетка латентных патчей и мыло. Прежний поиск по
  // пресетам оптимизировал только равность множителей по осям: 1440p 16:9 давал
  // pass 1 512×288 (×5), 1:1 2160p — 224×224 (×9.7).
  {
    // Импорт TS-модулей через require-хуки: у H3-шаблона есть относительные
    // импорты БЕЗ расширения ('../video-format'), а ESM-импорт .ts их не тянет.
    const [tpl, tiers] = await loadTs('src/lib/comfy/minimax-h3-template.ts', 'src/lib/comfy/resolution-tiers.ts')
    let worst = 0
    let worstLabel = ''
    let below = 0
    for (const tier of tiers.H3_RESOLUTION_TIERS) {
      for (const [aspect, value] of Object.entries(tiers.H3_RESOLUTION_PRESETS[tier])) {
        const [w, h] = value.split('x').map((n) => Number.parseInt(n, 10))
        const final = tpl.computeFinalDimensions(w, h)
        for (const slider of [0.2, 0.5, 2]) {
          const p1 = tpl.computePass1Canvas(
            tiers.ASPECT_RATIO_LABELS[aspect] ?? aspect,
            final,
            slider,
            { width: w, height: h },
            false,
          )
          const lin = Math.max(final.genW / p1.w, final.genH / p1.h)
          if (lin > worst) {
            worst = lin
            worstLabel = `${tier} ${aspect} (ползунок ${slider}): ${p1.w}×${p1.h} из ${final.genW}×${final.genH}`
          }
          if (p1.w > final.genW || p1.h > final.genH) below++
        }
      }
    }
    // (правка 1209) Предел стретча снижен ×2 → ×1.5: на ×2 у 3D-апскейлера
    // появляется «чешуя» латентных клеток на мелкой фактуре. Допуск 0.06 —
    // округление канвы до кратного 32.
    const cap = tpl.PASS1_MAX_STRETCH + 0.06
    expect(worst <= cap, `разрешения: худший стретч pass 1 ×${worst.toFixed(2)} в пределах ×${tpl.PASS1_MAX_STRETCH} (${worstLabel})`)
    expect(below === 0, `разрешения: pass 1 нигде не больше финальной канвы (нарушений ${below})`)
    // свободное разрешение (MP-путь) — тот же предел
    let worstFree = 0
    for (const mp of [0.7, 2, 4, 8.3]) {
      const final = tpl.finalDimsFromMegapixels('16:9 (Widescreen)', mp)
      const p1 = tpl.computePass1Canvas('16:9 (Widescreen)', final, 0.2, undefined, false)
      worstFree = Math.max(worstFree, Math.max(final.genW / p1.w, final.genH / p1.h))
    }
    expect(worstFree <= cap, `разрешения: MP-путь, худший стретч ×${worstFree.toFixed(2)} в пределах ×${tpl.PASS1_MAX_STRETCH}`)
    // (правка 1209) Ползунок «Low-res разрешение» — нижняя граница, а не мёртвый
    // «потолок»: раньше 0.2 и 2 Мп давали одну и ту же канву (поиск выбирал
    // минимальную по MP точку диапазона), поэтому поднять детализацию первого
    // прохода было нельзя. И заводской минимум ½ Мп действует даже на мелких
    // пресетах.
    {
      const f = tpl.computeFinalDimensions(1920, 1080)
      const low = tpl.computePass1Canvas('16:9 (Widescreen)', f, 0.2, { width: 1920, height: 1080 }, false)
      const high = tpl.computePass1Canvas('16:9 (Widescreen)', f, 2, { width: 1920, height: 1080 }, false)
      expect(high.w > low.w && high.h > low.h,
        `разрешения: ползунок поднимает канву pass 1 (0.2 → ${low.w}×${low.h}, 2 → ${high.w}×${high.h})`)
      const mid = tpl.computeFinalDimensions(1280, 720)
      const p1 = tpl.computePass1Canvas('16:9 (Widescreen)', mid, 0.2, { width: 1280, height: 720 }, false)
      expect((p1.w * p1.h) / (1024 * 1024) >= tpl.PASS1_MIN_MP - 0.01,
        `разрешения: pass 1 не меньше ½ Мп на 720p с ползунком 0.2 (${p1.w}×${p1.h})`)
    }
    // (правка 1408) UI-авто Low-res = тот же безопасный floor, который раньше
    // применялся скрыто. Ручной выбор из «Генерации» применяется как есть,
    // картинки и запросы без lowResMP по-прежнему получают жёсткий floor.
    {
      const target1080 = tpl.autoPass1Target('1920x1080')
      expect(target1080.finalMP > 1.9 && target1080.finalMP < 2.1
        && Math.abs(target1080.lowResMP - tpl.pass1FloorMP(target1080.finalMP)) < 1e-9,
        `разрешения: авто-Low-res 1080p = floor (${target1080.lowResMP.toFixed(3)} MP от ${target1080.finalMP.toFixed(3)})`)
      const freeTarget = tpl.autoPass1Target('1920x1080', 2)
      expect(freeTarget.finalMP > 1.8 && freeTarget.finalMP < 2.2
        && Math.abs(freeTarget.lowResMP - tpl.pass1FloorMP(freeTarget.finalMP)) < 1e-9,
        `разрешения: авто-Low-res свободных 2 MP совпадает с floor (${freeTarget.lowResMP.toFixed(3)})`)
      expect(tpl.lowResCapMP(target1080.finalMP) >= target1080.lowResMP,
        'разрешения: потолок ползунка не ниже авто-Low-res')
      expect(tpl.pass1EnforcesFloor({ lowResMP: 0.2 }) === false
        && tpl.pass1EnforcesFloor({ photoMode: true, lowResMP: 0.2 }) === true
        && tpl.pass1EnforcesFloor({}) === true,
        'разрешения: floor жёсткий для картинок и запросов без lowResMP')
      const f = tpl.computeFinalDimensions(1920, 1080)
      const autoP1 = tpl.computePass1Canvas('16:9 (Widescreen)', f, 0.2, { width: 1920, height: 1080 }, false, true)
      const manualP1 = tpl.computePass1Canvas('16:9 (Widescreen)', f, 0.2, { width: 1920, height: 1080 }, false, false)
      expect(manualP1.w < autoP1.w && manualP1.h < autoP1.h,
        `разрешения: ручной 0.2 MP ниже floor (${manualP1.w}×${manualP1.h} против ${autoP1.w}×${autoP1.h})`)

      const genViewSrc = read('src/components/h3/generate-view.tsx')
      const genStoreSrc = read('src/lib/gen-store.ts')
      expect(/autoPass1Target\(video\.resolution, video\.finalResolution\)/.test(genViewSrc)
        && /lowResMPManual:\s*true/.test(genViewSrc)
        && /lowResMPManual:\s*false/.test(genViewSrc)
        && /lowResMPManual = true/.test(read('src/lib/restore-from-meta.ts')),
        'генерация: авто-Low-res, ручной выбор и «Повторить» не перебивают друг друга')
      expect(/autoPass1Target\(video\.resolution, video\.finalResolution\)/.test(genViewSrc)
        && /lowResCapMP\(pass1Target\.finalMP\)/.test(genViewSrc),
        'генерация: потолок Low-res считается от фактического финального MP')
      expect(/lowResMPManual: boolean/.test(genStoreSrc)
        && /lowResMPManual: false/.test(genStoreSrc)
        && /oldVersion < 19 && state\?\.video[\s\S]{0,300}lowResMPManual/.test(genStoreSrc),
        'генерация: ручной Low-res сохраняется и мигрируется из старого персиста')
      const tplSrc = read('src/lib/comfy/minimax-h3-template.ts')
      expect(/pass1EnforcesFloor\(p\)/.test(tplSrc)
        && /pass1EnforcesFloor\(\{ lowResMP: params\.lowResMP \?\? 0\.2, photoMode \}\)/.test(read('src/hooks/use-video-gen.ts'))
        && /pass1EnforcesFloor\(\{ lowResMP: body\.lowResMP, photoMode: body\.photoMode === true \}\)/.test(read('src/lib/pending-meta.ts')),
        'генерация: workflow и метаданные одинаково решают, применять ли floor')
    }
    // (правка 1209) Заводская канва картинки 0.6 Мп: ниже неё мелкая фактура
    // (борода, шерсть, ткань) не рисуется в первом проходе, а второй её
    // «дорисовывает» сеткой. Старые персисты v4 и ниже поднимаются в migrate.
    expect(/export const PHOTO_DEFAULT_LOW_RES_MP = 0\.6/.test(read('src/lib/photo-store.ts'))
      && /lowResMP: PHOTO_DEFAULT_LOW_RES_MP,/.test(read('src/lib/photo-store.ts'))
      && /version: 8,/.test(read('src/lib/photo-store.ts'))
      && /version < 5 \? PHOTO_DEFAULT_LOW_RES_MP/.test(read('src/lib/photo-store.ts')),
      'photo: заводская канва pass 1 = 0.6 Мп, старый персист 0.2 поднимается в migrate')
    // (правка 1186) Клип картинки: 22 кадра — легальная ступень сетки 17n+5, и
    // служебная длительность обязана давать РОВНО столько кадров и в TS, и в
    // ноде '46:19' (иначе молча вырастет до 39 или упадёт до 5).
    const frames = tpl.framesForDuration(tpl.PHOTO_DURATION_SECONDS)
    // (правка 1414) Полная заготовка AV остаётся на сетке H3; длительности
    // проходов задаются срезами видео и соответствующего участка аудио.
    const photoGraph = (photoQuality, mode = 't2v', photoMode = true) => tpl.buildMiniMaxH3Workflow({
      prompt: 'test', mode, photoMode, photoQuality, pipeline: 'full', seed: 7,
      aspectRatio: '16:9', targetDimensions: { width: 1280, height: 720 },
      refImages: mode === 'ref' ? ['test.png'] : [],
    })
    const lengths = [1, 5, 9, 13, 17, 18, 22]
    function matchesPasses(g, first, second) {
      const isCut = (input, src, port, dim, count) => {
        const node = g[input[0]]
        return node?.class_type === 'LatentCut' && node.inputs.samples[0] === src && node.inputs.samples[1] === port
          && node.inputs.dim === dim && node.inputs.index === 0 && node.inputs.amount === count
      }
      // (правка 1433) Аудио-поток фото уже пустой (MiniMaxH3DropAudio): его не режут,
      // передают исходный zero-length audio-латент без LatentCut.
      const emptyAudio = (inputs, a) => inputs.audio_latent?.[0] === a && inputs.audio_latent?.[1] === 1
      const pair = (inputs, v, a, n) => isCut(inputs.video_latent, v, 0, 't', lengths.indexOf(n) + 1)
        && emptyAudio(inputs, a)
      const p1 = g['46:21'].inputs.latent_image[0]
      const p2 = g[g['46:16'].inputs.latent_image[0]].inputs
      return g.photo_noaudio?.class_type === 'MiniMaxH3DropAudio'
        && g.photo_noaudio.inputs.av_latent[0] === '46:11' && g.photo_noaudio.inputs.av_latent[1] === 1
        && (first === 22 ? p1 === 'photo_noaudio' : g.photo_split?.inputs.av_latent[0] === 'photo_noaudio'
          && pair(g[p1].inputs, 'photo_split', 'photo_split', first))
        && (second === first ? p2.video_latent[0] === '46:26' && p2.video_latent[1] === 0
          && p2.audio_latent[0] === '46:35' && p2.audio_latent[1] === 1
          : pair(p2, '46:26', '46:35', second))
    }
expect([undefined, 'custom:5-13', 'custom:0-0', 'custom:17-8'].every(q => matchesPasses(photoGraph(q), 22, 22)),
'photo: без настройки и при ошибке используется новый заводской Максимальный (22 → 22)')
expect(/export const DEFAULT_PHOTO_QUALITY = '22-22'/.test(read('src/lib/comfy/photo-quality.ts'))
  && /export const DEFAULT_REFINE_PHOTO_QUALITY = '1'/.test(read('src/lib/comfy/photo-quality.ts')),
  'photo: заводское качество генерации — 22→22, Refine фото не затронут (правка 1441)')
    expect([[1,1],[5,5],[9,9],[22,9],[22,22]].every(([a,b]) => matchesPasses(photoGraph(`${a}-${b}`), a, b)),
      'photo: все пять пресетов управляют длинами проходов')
    expect(lengths.every(a => lengths.filter(b => b <= a).every(b => ['ref', 't2v'].every(mode =>
      matchesPasses(photoGraph(`custom:${a}-${b}`, mode), a, b)))), 'photo: 28 пар длин AV в режимах текста и референсов')
    const photoRefGraph = photoGraph('22-22', 'ref')
    expect(photoRefGraph['46:11'].inputs.audio_vae === undefined && photoRefGraph['46:4'] === undefined
      && !Object.values(photoRefGraph).some(n => n.class_type !== 'MiniMaxH3DropAudio'
        && /Audio|AddGuide/.test(n.class_type)),
      'photo: H3 получает беззвучный AV-латент через MiniMaxH3DropAudio; audio-VAE и аудио-ноды в граф не ставятся')
    expect(!Object.values(photoGraph('1-1', 'ref')).some(n => n.class_type === 'LatentCut' && n.inputs.dim === 'x')
      && /class MiniMaxH3DropAudio\(io\.ComfyNode\)/.test(read('install/comfy-patches/comfy_extras/nodes_minimax_h3.py')),
      'photo: пустой аудио-латент не режется LatentCut (amount >= 1), нода MiniMaxH3DropAudio есть в патче')
    expect(!Object.values(photoGraph('1-1', 't2v', false)).some(n => n.class_type === 'LatentCut'),
      'photo: настройка качества не обрезает видео')
    expect(tpl.PHOTO_FRAMES % 17 === 5 && frames === tpl.PHOTO_FRAMES,
      `photo: длительность ${tpl.PHOTO_DURATION_SECONDS.toFixed(3)} с даёт ${frames} кадров, константа PHOTO_FRAMES = ${tpl.PHOTO_FRAMES} (сетка 17n+5)`)
  }
  // (правка 1181) Кадр ВСЕГДА один: тумблер «Все 5 кадров» убран из режима, и
  // возвращать его нельзя — пять почти одинаковых PNG засоряют галерею.
  // (правка 1186) Кадр снова ПЕРВЫЙ: на живых прогонах последний кадр короткого
  // клипа оказался хуже (к концу клипа плывёт поза/фон), вместо смены кадра
  // удлинён сам клип до 22 кадров.
  expect(!/photoAllFrames/.test(tpl)
    && !/photoAllFrames/.test(read('src/app/api/comfy/generate/route.ts'))
    && !/photoAllFrames/.test(read('src/lib/photo-store.ts'))
    && /batch_index: PHOTO_FRAME_INDEX/.test(tpl)
    && /export const PHOTO_FRAME_INDEX = 0/.test(tpl)
    && /_meta: \{ title: PHOTO_FRAME_INDEX < 0 \? 'Save Image \(последний кадр\)'/.test(tpl),
    'photo: сохраняется ровно один кадр (параметра «все кадры» нет), сейчас — первый')
  // (правка 1187) Очередь картинок: кнопка не должна гаснуть во время прогона,
  // иначе «поставить ещё одну в очередь» невозможно (в «Генерации» это работает
  // правкой 553, панель картинок скопировала её с `&& !busy` в canGenerate).
  expect(/const canGenerate = prompt\.trim\(\)\.length > 0\s*$/m.test(read('src/components/h3/photo-view.tsx')),
    'photo: во время прогона картинку можно добавить в очередь')
  // (правка 1188) Живое превью картинки — ОДИН статичный кадр. KJ-нода делает
  // `animate_video = preview_frames > 1`, т.е. при 1 кадре отправляет одиночный
  // JPEG; для картинок это и есть тот кадр, что станет PNG. У видео-ветки
  // бюджет (min(кадры, ~40)) менять нельзя — там превью показывает движение.
  expect(/export const PHOTO_PREVIEW_FRAMES = 1/.test(tpl)
    && /frames: PHOTO_PREVIEW_FRAMES/.test(tpl),
    'photo: живое превью картинки = 1 кадр, без анимации')
  // (правка 1181) Галерея картинок: файл можно забрать на диск, а открытый
  // просмотр листается по галерее. Без этого картинку нельзя ни скачать, ни
  // сравнить с соседней — жалобы именно на это.
  const photoView = read('src/components/h3/photo-view.tsx') + read('src/components/h3/photo-gallery.tsx')
  expect(/download=\{f\.filename\}/.test(photoView) && /href=\{photoOutputUrl\(f\)\}/.test(photoView),
    'photo: на карточке есть ссылка «Скачать»')
  expect(/stepPhoto\(-1\)/.test(photoView) && /stepPhoto\(1\)/.test(photoView),
    'photo: просмотр листается по галерее (←/→ и кнопки)')
  // (правка 1210) Подпись карточки картинки — порядковый номер, как в сетке
  // видео, а не имя файла. Имя остаётся только в подсказке и в ссылке «Скачать».
  // (правка 1279) карточка переехала в photo-gallery, а список, от которого
  // считается номер, приходит пропом `photos` (= visiblePhotos вкладки).
  expect(/String\((visiblePhotos|photos)\.length - i\)\.padStart\(3, '0'\)/.test(photoView)
    && !/<span[^>]*>\s*\{f\.filename\}\s*<\/span>/.test(photoView)
    && /String\(shownFiles\.length - index\)\.padStart\(3, '0'\)/.test(read('src/components/h3/video-gallery-grid.tsx')),
    'photo: карточка картинки показывает порядковый номер (тот же формат, что у видео)')
  expect(/case 'ArrowLeft'|e\.key === 'ArrowLeft'/.test(read('src/components/h3/ref-viewer-dialog.tsx'))
    && /nav\?: RefViewerNav/.test(read('src/components/h3/ref-viewer-dialog.tsx')),
    'viewer: просмотрщик умеет nav и стрелки клавиатуры')
  expect(/photoMode/.test(read('src/app/api/comfy/generate/route.ts')),
    'generate: роут знает режим photoMode')
  // (правка 1181) Ассистент картинок: режим чата 'photo' должен быть прописан
  // во всех четырёх местах — иначе чат вкладки молча становится generate-чатом
  // (гарды персистов) или пишет промпт по видеоправилам.
  const chatsStore = read('src/lib/assistant-chats-store.ts')
  expect(/export const ASSISTANT_CHAT_MODES[\s\S]{0,160}'photo'/.test(chatsStore)
    && /export type AssistantChatMode = [^;]*'photo'/.test(chatsStore),
    'assistant: режим чата photo в типе и в whitelist гардов')
  expect(/if \(chatMode === 'photo'\)/.test(read('src/lib/assistant-refs.ts')),
    'assistant: референсы photo-чата собираются из панели «Изображения»')
  const streamSrc = read('src/lib/assistant-stream.ts')
  expect(/function buildPhotoSystemMessage\(/.test(streamSrc)
    && /chatMode === 'photo'\) return buildPhotoSystemMessage\(/.test(streamSrc),
    'assistant: у photo-чата свой системный промпт')
  expect(/byMode\[selMode\]/.test(streamSrc) && /chatMode === 'photo' \? 'photo'/.test(streamSrc),
    'assistant: photo-чат берёт ассеты из byMode.photo')
  expect(/<AssistantPanel mode="photo" \/>/.test(read('src/components/h3/photo-view.tsx')),
    'photo: панель ассистента примонтирована на вкладке')
  expect(/h3:goto-photo/.test(page), 'page: вставка из photo-чата ведёт на вкладку')
  // (правка 1208) «Стоп-кадр» дописывается только к промпту, который реально
  // уходит в воркфлоу: поле ввода, история промптов и .meta.json остаются
  // чистыми, иначе «Повторить» наращивал бы хвост с каждым прогоном.
  expect(/export const PHOTO_PROMPT_SUFFIX = '[^']*still frame/.test(tpl),
    'photo: есть суффикс «стоп-кадр» для промпта генерации')
  {
    const routeSrc = read('src/app/api/comfy/generate/route.ts')
    const metaIdx = routeSrc.indexOf('const promptForMeta = body.prompt')
    const suffixIdx = routeSrc.lastIndexOf('PHOTO_PROMPT_SUFFIX')
    expect(metaIdx >= 0 && suffixIdx > metaIdx
      && /if \(body\.photoMode === true\) \{[\s\S]{0,300}?PHOTO_PROMPT_SUFFIX/.test(routeSrc),
      'photo: суффикс «стоп-кадр» дописывается после capture promptForMeta и только при photoMode (в мету не попадает)')
  }
  // (правка 1208) Ассистент photo-чата не должен знать, что картинка получается
  // из клипа: своя роль/спека без «клип», «22 кадра», видео-гайда. Иначе он
  // тащит в промпт таймкоды, второй шот, движение камеры и звук.
  {
    const specSrc = read('src/lib/h3-prompt-spec.ts')
    const photoStart = specSrc.indexOf('const PHOTO_ROLE =')
    const photoBlock = photoStart >= 0 ? specSrc.slice(photoStart) : ''
    expect(photoBlock.length > 0
      && /export const H3_SPEC_PHOTO_A =/.test(photoBlock)
      && /export const H3_SPEC_PHOTO_B =/.test(photoBlock)
      && !/клип|22 кадр|17n\+5/.test(photoBlock),
      'assistant: у photo-чата своя спека — без роли видео-модели и слов про клип/кадры')
    const photoFn = streamSrc.slice(
      streamSrc.indexOf('function buildPhotoSystemMessage('),
      streamSrc.indexOf('/** Ensure roles alternate'),
    )
    expect(/H3_SPEC_PHOTO_B : H3_SPEC_PHOTO_A/.test(streamSrc)
      && !/PHOTO_FRAMES|PHOTO_DURATION_SECONDS/.test(photoFn),
      'assistant: системный промпт картинок не рассказывает про кадры клипа')
    expect(!/клип/.test(read('src/hooks/use-improve-prompt.ts').slice(
      read('src/hooks/use-improve-prompt.ts').indexOf("mode === 'photo'"),
      read('src/hooks/use-improve-prompt.ts').indexOf("mode === 'photo'") + 900,
    )), 'assistant: «Исправить промпт» картинок говорит о картинке, а не о клипе')
  }
  // (правка 1211) «Карточка персонажа» по референсу: ассистент картинок обязан
  // выдавать фиксированный turnaround-шаблон с 3–5 идентификационными анкорами
  // из digest — и только когда запрос похож на ЛИСТ, а не на обычную сцену.
  {
    const [spec] = await loadTs('src/lib/h3-prompt-spec.ts')
    const yes = [
      'сделай карточку персонажа по этому рефу',
      'нужен лист персонажа: фас, профиль, полный рост и вид сзади',
      'сделай turnaround sheet',
      'покажи этого героя со всех сторон',
      'Карточка персонажа — 4 вида в ряд',
      'персонаж в 4 ракурса',
      'хочу справочный лист по герою',
      // (правка 1222) ровно та формулировка, на которой ассистент отказывал
      'ты можешь создать из одной картинки карточку персонажа',
      'сделай карточку персонажа из моего референса',
      'нужен reference sheet по этому ассету',
    ]
    const no = [
      'нарисуй персонажа в полный рост на закате',
      'поменяй фон у картинки с персонажем',
      'сделай портрет героини крупно',
      'персонаж держит лист бумаги',
      'убери фон с картинки персонажа',
      'нарисуй предмет на столе, свет сверху',
      'герой в локации на закате, один кадр',
      '',
    ]
    for (const t of yes) {
      expect(spec.wantsCharacterSheet(t) === true, `photo: «${t}» узнаётся как карточка-лист`)
    }
    for (const t of no) {
      expect(spec.wantsCharacterSheet(t) === false, `photo: «${t}» НЕ считается карточкой-листом`)
    }
    // (правка 1222) три ВИДА листа: персонаж, локация, предмет
    const kindCases = [
      ['character', 'сделай карточку персонажа по этому рефу'],
      ['character', 'карточка персонажа с его оружием в руках'],
      ['character', 'покажи этого героя со всех сторон'],
      ['location', 'сделай карточку локации'],
      ['location', 'нужен лист локации: несколько видов этого места'],
      ['location', 'location sheet из этой картинки'],
      ['location', 'покажи локацию с 4 сторон'],
      ['object', 'сделай карточку предмета'],
      ['object', 'лист объекта: спереди, сбоку, сзади и сверху'],
      ['object', 'object turnaround sheet из референса'],
      ['object', 'покажи эту вещь спереди, сбоку, сзади, сверху'],
    ]
    for (const [want, t] of kindCases) {
      expect(spec.sheetKindOf(t) === want, `photo: «${t}» → вид листа ${want}`)
    }
    const recipe = String(spec.PHOTO_SHEET_RECIPE || '')
    const sheet = String(spec.PHOTO_CHARACTER_SHEET || '')
    expect(sheet.includes('Ultra-realistic character turnaround reference sheet')
      && sheet.includes('Four clean isolated views arranged in a single horizontal row of four equal-width columns')
      && sheet.includes('IDENTITY ANCHORS')
      && sheet.includes('neutral medium gray studio backdrop')
      && sheet.includes('85mm lens'),
      'photo: есть фиксированный шаблон листа персонажа (4 колонки, серый фон, анкоры)')
    /* ── правка 1254: ассистент не должен превращать киберпанк-девушку в эльфа ──
       В инструкции был пример анкоров «long pointed ears, leaf-green leather
       armor…, silver-gray cloak» — локальная модель переносила его в лист
       дословно, и карточка персонажа уезжала эльфийкой в фэнтези-доспехах.
       Вторая жалоба: кожа на листе выходит полумокрой и пластиковой. */
    expect(!/pointed ears/.test(recipe) && !/leaf-green/.test(recipe)
      && !/silver-gray cloak/.test(recipe),
      'photo: из инструкции про анкоры убран эльфийский пример — модель копировала его в лист')
    expect(/ЛИСТ — КОПИЯ источника, а не редизайн/.test(recipe)
      && /заострённые \(эльфийские\) уши/.test(recipe)
      && /Кожа на листе — сухая, матовая, реалистичная/.test(recipe),
      'photo: рецепт листа запрещает добавлять признаки, которых нет на источнике')
    expect(sheet.includes('normal human ears and human anatomy exactly as shown')
      && sheet.includes('no pointed or prosthetic ears, no horns, no fangs, no tail, no wings')
      && sheet.includes('no costume, armor, cloak or props that the reference does not show'),
      'photo: шаблон листа персонажа держит анатомию и одежду источника')
    expect(sheet.includes('clean DRY matte human skin')
      && /no wet, sweaty, oiled, glossy or shiny-plastic look/.test(sheet)
      && /no airbrushed CGI skin/.test(sheet),
      'photo: кожа на листе сухая матовая, без мокрого блеска и пластика')
    const loc = String(spec.PHOTO_LOCATION_SHEET || '')
    expect(loc.includes('location reference sheet reproducing exactly the same place')
      && loc.includes('Four clean views of the SAME location')
      && loc.includes('wide establishing view')
      && loc.includes('elevated three-quarter overview')
      && loc.includes('no people and no moving action'),
      'photo: лист локации = четыре разных ракурса одного места, без людей и движения')
    const obj = String(spec.PHOTO_OBJECT_SHEET || '')
    expect(obj.includes('object turnaround reference sheet reproducing exactly the same object')
      && obj.includes('four equal square tiles in a 2x2 grid')
      && obj.includes('straight-on front view')
      && obj.includes('strict 90-degree side profile view')
      && obj.includes('rear view seen from exactly behind')
      && obj.includes('top-down view seen straight from above'),
      'photo: лист предмета = плитки 2×2: спереди, сбоку, сзади, сверху')
    const specSrc = read('src/lib/h3-prompt-spec.ts')
    const aStart = specSrc.indexOf('export const H3_SPEC_PHOTO_A')
    const bStart = specSrc.indexOf('export const H3_SPEC_PHOTO_B')
    const offStart = specSrc.indexOf('export const H3_OFFICIAL_PROMPT_SPEC')
    expect(aStart > 0 && bStart > aStart && offStart > bStart
      && !/PHOTO_CHARACTER_SHEET|Ultra-realistic character turnaround/.test(specSrc.slice(aStart, offStart)),
      'photo: шаблон листа НЕ вшит в спеку A/B — он подкладывается только под запрос')
    const photoFn = streamSrc.slice(
      streamSrc.indexOf('function buildPhotoSystemMessage('),
      streamSrc.indexOf('/** Ensure roles alternate'),
    )
    expect(/const sheetKind = sheetKindOf\(lastUserText\)/.test(photoFn)
      && !/images\.length > 0 && wantsCharacterSheet/.test(photoFn)
      && /\$\{sheetKind \? `\\n\\n\$\{PHOTO_SHEET_RECIPE\}\$\{sheetTemplate\}\$\{sheetSource\}` : ''\}/.test(photoFn)
      && /=== ИСТОЧНИК ЛИСТА \(вид листа: \$\{sheetKind\}\)/.test(photoFn)
      && /PHOTO_LOCATION_SHEET/.test(photoFn) && /PHOTO_OBJECT_SHEET/.test(photoFn)
      && /buildSystemMessage\(videoVisionOn, chatMode, ac\.signal, refs, assets, lastUserText\)/.test(streamSrc),
      'photo: рецепт листа подкладывается по самому запросу, вид листа (персонаж/локация/предмет) выбирает свой шаблон, а источник идентичности объясняет блок «ИСТОЧНИК ЛИСТА»')
    // (правка 1222) отказ модели «режим не может» — закрыт прямым правилом чата
    expect(/НЕ ОТКАЗЫВАЙСЯ от задачи/.test(photoFn)
      && /ОТКАЗЫВАТЬСЯ и просить «сначала приложи референс» нельзя/.test(photoFn),
      'photo: чат «Изображений» прямо запрещает отказываться от выполнимой задачи')
    expect(/ПРИОРИТЕТ/.test(recipe) && /ЭТА ЗАДАЧА ВЫПОЛНИМА/.test(recipe)
      && /FORMAT A/.test(recipe) && /integrated_multimodal_description/.test(recipe)
      && /локация — архитектурный стиль/.test(recipe) && /предмет — форма и пропорции/.test(recipe),
      'photo: рецепт объявляет приоритет над общими правилами, умеет FORMAT A и анкоры для всех трёх видов листа')
  }
  // (правка 1212) Отмена генерации картинки/видео не должна превращаться в
  // красную «ошибку» или в висящую кнопку «Остановить». ComfyUI за прерванный
  // прогон пишет status_str='error' + execution_interrupted
  // (ComfyUI/comfy_execution/jobs.py: error + was_interrupted = CANCELLED), а
  // элемент очереди при отмене удаляется → отметка об отмене обязана жить вне
  // элемента и вне вкладки (abortFlagsRef у хука умирает вместе с unmount).
  {
    const genHook = read('src/hooks/use-video-gen.ts')
    expect(/export function markGenCancelRequested/.test(genHook)
      && /export function wasGenCancelRequested/.test(genHook)
      && /const cancelRequestedPrompts = new Map/.test(genHook),
      'gen: отменённые prompt_id помечаются на уровне модуля — переживают смену вкладки')
    expect(/markGenCancelRequested\(current\.promptId\)/.test(genHook)
      && /markGenCancelRequested\(promptId\)/.test(genHook),
      'gen: и «Остановить», и отмена POST-в-полёте помечают задачу отменённой до /api/comfy/cancel')
    const interruptFn = genHook.slice(
      genHook.indexOf('const interrupt = useCallback'),
      genHook.indexOf('const reset = useCallback'),
    )
    expect(/if \(!current\) \{[\s\S]{0,500}resetVideoGen\(\)/.test(interruptFn),
      'gen: если активной задачи нет, а карточка занята — «Остановить» чистит карточку (кнопка не виснет)')
    const removeIdx = interruptFn.indexOf('useGenQueue.getState().remove(current.id)')
    const cancelIdx = interruptFn.indexOf("await fetch('/api/comfy/cancel'")
    expect(removeIdx > 0 && cancelIdx > removeIdx,
      'gen: карточка и очередь гасятся ДО /api/comfy/cancel — ComfyUI может думать секунды')
    const poll = genHook.slice(
      genHook.indexOf('const pollUntilDone = useCallback'),
      genHook.indexOf('const generate = useCallback'),
    )
    expect(/s\.status === 'error'[\s\S]{0,400}wasGenCancelRequested\(promptId\)/.test(poll)
      && /wasGenCancelRequested\(promptId\)\)\s*\{?\s*\n?\s*finishCancellation\(promptId, queueId\)/.test(poll)
      && /if \(wasGenCancelRequested\(it\.promptId\)\) continue/.test(genHook),
      'gen: прерывание своей задачи → чистая отмена, и поллинг не подхватывает её заново')
    expect(/markGenCancelRequested/.test(read('src/components/queue-indicator.tsx'))
      && /wasGenCancelRequested\(promptId\)/.test(read('src/components/h3/use-video-gallery.ts')),
      'gen: отмена из списка очереди и поллер галереи читают ту же отметку отмены')
  }
  // (правка 1213) Масштаб превью в двух галереях — один и тот же элемент.
  // Разъезд был такой: «Генерация» рендерит системный `.ui-icon-seg` (правка
  // 1197), а «Изображения» — свой tailwind-набор с зашитовой подсветкой
  // `bg-mode/20 text-mode`; рядом «Обновить» в одной вкладке со значком и
  // подписью, в другой только значок.
  {
    const seg = read('src/components/h3/preview-size-segment.tsx')
    // (правка 1279) сегмент масштаба теперь живёт в общем photo-gallery — читаем
    // и вкладку, и компонент, иначе проверка «одна разметка на все вкладки»
    // стала бы слепой
    const photo = read('src/components/h3/photo-view.tsx') + read('src/components/h3/photo-gallery.tsx')
    const vids = read('src/components/h3/video-gallery-grid.tsx')
    expect(/className="ui-icon-seg"/.test(seg) && /className="ui-icon-seg__item"/.test(seg)
      && /export function PreviewSizeSegment/.test(seg) && /export function GalleryRefreshButton/.test(seg),
      'gallery: переключатель масштаба и «Обновить» вынесены в общий компонент на системных классах')
    // (правка 1279) сегмент рисует общий photo-gallery, поэтому обработчик там
    // называется onPreviewSizeChange — суть та же: один компонент на вкладки
    expect(/<PreviewSizeSegment value=\{previewSize\} onChange=\{(changePreviewSize|onPreviewSizeChange)\} \/>/.test(photo)
      && /<PreviewSizeSegment value=\{previewSize\} onChange=\{changePreviewSize\} \/>/.test(vids),
      'gallery: обе вкладки рисуют один и тот же сегмент масштаба')
    expect(/<GalleryRefreshButton onClick=/.test(photo) && /<GalleryRefreshButton onClick=/.test(vids),
      'gallery: кнопка «Обновить» общая у двух вкладок')
    expect(!/bg-mode\/20 text-mode/.test(photo) && !/className="ui-icon-seg/.test(photo)
      && !/className="ui-icon-seg/.test(vids),
      'gallery: ни одна вкладка не держит свою разметку сегмента')
  }
  // (правка 1214) При создании/правке ассета картинку можно взять не только с
  // диска, но и из галереи программы (output/photos/). Копия в input/ делается
  // маршрутом photo-to-ref — тем же, что «Править эту картинку», с проверкой
  // пути и дедупом по размеру.
  {
    const copy = read('src/lib/photo-to-input.ts')
    const dialog = read('src/components/h3/asset-create-dialog.tsx')
    const prev = read('src/components/h3/asset-preview-picker.tsx')
    const picker = read('src/components/h3/photo-gallery-picker.tsx')
    expect(/api\/comfy\/photo-to-ref/.test(copy) && /export async function copyPhotoToInput/.test(copy)
      && /data\?\.name/.test(copy),
      'photo-to-input: копия картинки галереи в input/ идёт через общий маршрут и отдаёт имя файла')
    expect(/<PhotoGalleryPicker/.test(dialog) && /addFromGallery/.test(dialog)
      && /setExisting\(\(prev\) => \(prev\.some\(\(s\) => s\.name === name\)/.test(dialog),
      'assets: диалог ассета берёт картинку из галереи и кладёт её в состав одним файлом input/')
    expect(/if \(imageCount >= 16\)/.test(dialog),
      'assets: галерея не ломает потолок в 16 картинок ассета')
    expect(/<PhotoGalleryPicker/.test(prev) && /pickFromGallery/.test(prev),
      'assets: превью тоже можно взять из галереи (это только подпись карточки)')
    expect(/usePhotoGallery/.test(picker)
      && /\/api\/comfy\/file\?filename=\$\{encodeURIComponent\(f\.filename\)\}&subfolder=\$\{encodeURIComponent\(f\.subfolder\)\}&type=output/.test(picker),
      'picker: панель рисует те же серверные миниатюры, что и галерея картинок')
  }
  // (правка 1215) «Обучение» обязано описывать текущий интерфейс: тринадцать
  // вкладок, шаги тура для «Изображений» и «Ассетов», ассистент на четырёх
  // вкладках и пять сценариев. Это тот же класс рассинхрона, что правка 866:
  // UI уехал, а текст остался прежним и вводит новичка в заблуждение.
  {
    const steps = read('src/components/h3/learn/learn-steps.tsx')
    const quick = read('src/components/h3/learn/learn-quickstart.tsx')
    const recipes = read('src/components/h3/learn/learn-recipes.tsx')
    const guide = read('src/components/h3/learn/prompt-guide.tsx')
    const sidebar = read('src/components/h3/sidebar.tsx')
    // (правка 1242) сайдбар больше не перечисляет всё подряд: 8 разделов
    // (правка 1352: + «Киноблиотека»), а восемь видеорежимов — подвкладки «Видео»
    const tabs = [...sidebar.matchAll(/\{ id: '([a-z-]+)' as TabType/g)].map((m) => m[1])
    const subs = [...sidebar.matchAll(/\{ id: '([a-z-]+)' as VideoSubType/g)].map((m) => m[1])
    expect(tabs.length === 8 && subs.length === 8,
      `learn: сайдбар отдаёт 8 разделов и 8 подвкладок «Видео» (сейчас ${tabs.length}/${subs.length}) — по этому числу пишутся тексты обучения`)
    expect(tabs.join(',') === 'video,photo,assets,library,gallery,montage,board,learn',
      `sidebar: порядок разделов — Видео · Изображения · Ассеты · Киноблиотека · Галерея · Монтаж · Доска · Обучение (сейчас ${tabs.join(',')})`)
    expect(subs.join(',') === 'generate,extend,refine,upscale,controlnet,tile-upscale,fps,face-refine',
      `sidebar: порядок подвкладок «Видео» (сейчас ${subs.join(',')})`)
    expect(/^    id: 'photo',$/m.test(steps) && /^    id: 'assets',$/m.test(steps),
      'learn: в туре есть отдельные шаги для «Изображений» и «Ассетов»')
    expect(/Восемь разделов/.test(steps) && /Восемь разделов/.test(quick)
      && !/Четырнадцать вкладок|Тринадцать вкладок|Одиннадцать вкладок|Двенадцать вкладок|Семь разделов/.test(steps + quick),
      'learn: тексты описывают восемь разделов сайдбара (правка 1352), а не прежние числа вкладок')
    expect(/Подвкладки вверху окна|подвкладками вверху окна/.test(steps + quick),
      'learn: тексты говорят, где именно лежат подвкладки «Видео»')
    expect(/«Генерация», «Изображения», «Продление» и «ControlNet»/.test(guide)
      && /«Генерация», «Изображения», «Продление» и «ControlNet»/.test(steps),
      'learn: ассистент описан как правая панель на четырёх вкладках')
    const scenarioCount = [...recipes.matchAll(/title: 'Сценарий \d\./g)].length
    expect(scenarioCount === 5,
      `learn: сценариев пять (сейчас ${scenarioCount}) — «Картинка → ассет» и «Править картинку» добавлены в 1215`)
  }

  /* (правка 1310) «Обучение» сверено с интерфейсом целиком. Класс рассинхрона
   * тот же, что правка 1215: UI уехал, текст остался. Здесь ловятся три вещи:
   *  1) пропавшие разделы программы в турах и моках (было: «Монтаж» и «Доска»
   *     есть в сайдбаре, но шагов про них не было, а мок сайдбара рисовал
   *     прежние 13 плоских пунктов);
   *  2) протухшие числа (дефолты «Оптимизации», LLM по умолчанию);
   *  3) битая разметка шага: у пояснения нет подсвеченной зоны <Hl> — в
   *     «ФPS» так и было (callout 4 без Hl 4). */
  {
    const steps = read('src/components/h3/learn/learn-steps.tsx')
    const quick = read('src/components/h3/learn/learn-quickstart.tsx')
    const mocks = read('src/components/h3/learn/learn-mockups.tsx')
    const learnEn = JSON.parse(read('src/lib/i18n/messages/en/learn.json'))

    for (const id of ['montage', 'board', 'update']) {
      expect(new RegExp(`^    id: '${id}',$`, 'm').test(steps),
        `learn: в туре нет шага «${id}» — раздел программы без объяснения (правка 1310)`)
    }
    // инвариант каждого шага: множество номеров <Hl> = множество номеров callout
    const stepChunks = steps.split(/\n  \{\n    id: '/).slice(1)
    const broken = stepChunks
      .map((chunk) => {
        const id = chunk.slice(0, chunk.indexOf(',')).replace(/'$/, '')
        const hl = new Set([...chunk.matchAll(/<Hl n=\{(\d+)\}>/g)].map((m) => m[1]))
        const co = new Set([...chunk.matchAll(/\{ n: (\d+),/g)].map((m) => m[1]))
        const diff = [...new Set([...hl].filter((x) => !co.has(x)).concat([...co].filter((x) => !hl.has(x))))]
        return diff.length ? `${id}:[${diff.join(',')}]` : ''
      })
      .filter(Boolean)
    expect(broken.length === 0,
      `learn: у шагов подсказки без подсвеченной зоны (или наоборот): ${broken.join(' ')} — нумерация тура разъедется (правка 1310)`)

    // (правка 1357) подпись вкладки — «Кинотека»
    expect(/item\('Кинотека'/.test(mocks) && /item\('Доска'/.test(mocks) && !/item\('Продление'/.test(mocks),
      'learn: мок сайдбара рисует восемь разделов — с «Кинотекой» (правка 1357) и «Доской», а не прежний плоский список (правка 1310)')
    expect(/tt\("2 ГБ"\)/.test(mocks) && !/tt\("3 ГБ"\)/.test(mocks),
      'learn: в моке «Оптимизации» резерв VRAM 2 ГБ — дефолт правки 1131, а не прежние 3')
    expect(/Язык интерфейса/.test(mocks) && /язык интерфейса/i.test(steps),
      'learn: переключатель языка интерфейса описан и в тексте, и в моке настроек (правка 955)')
    expect(!/по умолчанию 3\)/.test(steps) && /по умолчанию 2\)/.test(steps) && /по умолчанию 1\)/.test(steps),
      'learn: дефолты «Оптимизации» в туре — резерв 2 ГБ и headroom 1 ГБ (правки 1131/1141)')
    expect(!/short: 'Локальная LLM \(Bonsai/.test(steps) && /Qwen3\.5 9B/.test(steps),
      'learn: LLM по умолчанию в турах — Qwen3.5 9B (правка 52), Bonsai больше не дефолт')
    expect(/Работает одинаково на всех вкладках|«FPS», «Upscale»/.test(steps) === false,
      'learn: тур не обещает референсы на «FPS» и «DLSS» — их там нет')
    expect(/Доска/.test(quick) && /Как обновить программу/.test(quick),
      'learn: «Быстрый старт» знает про «Доску» и про обновление программы (правка 1310)')
    // каждый заголовок и short шага обязан иметь перевод — иначе англоязычный
    // пользователь видит кириллицу в середине тура
    const ruTexts = [...steps.matchAll(/^\s{4}(?:title|short):\s*'((?:[^'\\]|\\.)*)',$/gm)]
      .map((m) => m[1]).filter((s) => /[А-Яа-яЁё]/.test(s))
    const noEn = ruTexts.filter((s) => !(s in learnEn))
    expect(noEn.length === 0,
      `learn: en/learn.json не хватает ${noEn.length} переводов шагов: ${noEn.slice(0, 2).map((s) => s.slice(0, 40)).join(' | ')} (правка 1310)`)
  }

  /* (правка 1312) Дробление DiT (bounded attention, группы голов, чанки FFN)
   * выбирается по бюджету КОНКРЕТНОЙ задачи. Класс регресса, из-за которого это
   * вообще понадобилось: на 8–12 ГБ узел ставился всегда, и 480p на RTX 3050
   * считался 25 минут вместо прежних 10 — при том что прогноз пика без
   * дробления влезает в карту. */
  {
    const tune = read('src/lib/comfy/h3-attention-autotune.ts')
    expect(/export function autotuneH3Chunks/.test(tune) && /export function formatH3Autotune/.test(tune),
      'autotune: модуль h3-attention-autotune.ts пропал или потерял экспорт — авто-профиль дробления негде брать')
    expect(/fitsWithoutBounded\?: boolean/.test(read('src/lib/comfy/gpu-vram.ts')),
      'autotune: resolveBoundedAttention больше не принимает вердикт «задача влезает» — bounded снова будет включаться по объёму карты')
    for (const rel of [
      'src/app/api/comfy/generate/route.ts',
      'src/app/api/comfy/refine/route.ts',
      'src/app/api/comfy/controlnet/route.ts',
      'src/app/api/comfy/face-refine/route.ts',
      'src/app/api/comfy/tile-upscale/route.ts',
    ]) {
      expect(rel.endsWith('/generate/route.ts')
        ? /planGeneration\(body, budget\)/.test(read(rel)) && /body\.boundedAttention = vramPlan\.bounded/.test(read(rel))
        : /fitsWithoutBounded/.test(read(rel)),
        `autotune: ${rel} больше не сверяет bounded-решение с бюджетом — регресс скорости на 8–12 ГБ вернётся`)
    }
    for (const rel of ['src/lib/comfy/minimax-h3-template.ts', 'src/lib/comfy/refine-template.ts']) {
      const t = read(rel)
      expect(/autoHeadChunks\([^)]*p\.vramFitsFull\)/.test(t),
        `autotune: ${rel} игнорирует флаг «влезает» — группы голов снова возьмутся только из объёма карты`)
      expect(/autoChunkFFChunks\([\s\S]{0,240}?p\.vramFitsFull === true \? 1\.4 : undefined\)/.test(t),
        `autotune: ${rel} игнорирует флаг «влезает» — FFN останется на цели слабой карты`)
    }
    expect(/fitsFull\?: boolean/.test(read('src/lib/comfy/h3-vram-plan.ts'))
      && /autoHeadChunks\(vramGb, seq, input\.fitsFull\)/.test(read('src/lib/comfy/h3-vram-plan.ts')),
      'autotune: VRAM-план больше не знает про профиль «влезает» — в логе и в графе поедут разные числа')
    expect(/attention-autotune-test\.mjs/.test(read('scripts/release.mjs')),
      'release: офлайн-тест авто-профиля дробления выпал из шагов verify')
  }

  /* (правка 1313) Общий выключатель дробления «Не дробить ничего». Класс регресса,
   * который он открывает: пользователь просит максимум скорости, а код молча
   * ставит защитные узлы, потому что они включены по умолчанию в трёх местах
   * (Gen Store → payload → шаблон). Если любое из трёх звеньев пропадает,
   * тумблер перестаёт на что-то влиять — и выглядит как «настройка не работает». */
  {
    const store = read('src/lib/gen-store.ts')
    expect(/h3Splitting: 'auto' \| 'off'/.test(store),
      'no-split: в Gen Store нет поля h3Splitting — настройка не сохранится между запусками')
    expect(/h3Splitting: 'auto',/.test(store),
      'no-split: нет дефолта «auto» — после обновления настройка стартует не с того значения')
    expect(/result\.video\.h3Splitting/.test(store),
      'no-split: старый персист без поля не мигрируется — в UI будет undefined')
    const hook = read('src/hooks/use-video-gen.ts')
    expect(/h3Splitting:\s*params\.h3Splitting/.test(hook),
      'no-split: payload «Генерации» не везёт выключатель — тумблер ничего не меняет на сервере')
    expect(/h3Splitting\?: 'auto' \| 'off'/.test(read('src/lib/refine-queue.ts'))
      && /h3Splitting:\s*task\.h3Splitting/.test(read('src/lib/refine-queue.ts')),
      'no-split: очередь Refine теряет выключатель — окна и узлы поедут, хотя пользователь их снял')
    for (const rel of [
      'src/app/api/comfy/generate/route.ts',
      'src/app/api/comfy/refine/route.ts',
      'src/app/api/comfy/controlnet/route.ts',
      'src/app/api/comfy/face-refine/route.ts',
      'src/app/api/comfy/tile-upscale/route.ts',
    ]) {
      expect(/h3Splitting/.test(read(rel)),
        `no-split: ${rel} не читает выключатель — в этом режиме «не дробить ничего» не работает`)
    }
    for (const rel of ['src/lib/comfy/minimax-h3-template.ts', 'src/lib/comfy/refine-template.ts']) {
      const t = read(rel)
      expect(/const noSplit = p\.h3Splitting === 'off'/.test(t),
        `no-split: ${rel} больше не снимает обвязку модели — тумблер в настройках бесполезен`)
      expect(/lowVram = !noSplit &&/.test(t) && /chunkFF = !noSplit &&/.test(t),
        `no-split: ${rel} оставляет часть ограничителей включённой при «не дробить ничего»`)
    }
    expect(/noSplitting\?: boolean/.test(read('src/lib/comfy/h3-vram-plan.ts'))
      && /autoWindowOn/.test(read('src/lib/comfy/h3-vram-plan.ts')),
      'no-split: VRAM-план по-прежнему сам нарезает окна, когда пользователь запретил дробление')
    for (const rel of [
      'src/components/h3/refine-view.tsx',
      'src/components/h3/photo-refine-view.tsx',
      'src/components/h3/controlnet-view.tsx',
      'src/components/h3/tile-upscale-view.tsx',
      'src/components/h3/face-refine-view.tsx',
    ]) {
      expect(/h3Splitting/.test(read(rel)),
        `no-split: ${rel} не передаёт выключатель — в этом режиме защита включится независимо от настройки`)
    }
    const sd = read('src/components/h3/settings-dialog.tsx')
    expect(/patchVideo\(\{ h3Splitting: next \? 'off' : 'auto' \}\)/.test(sd),
      'no-split: в «Оптимизации» нет тумблера — функцией нельзя воспользоваться')
    const tuneTest = read('scripts/attention-autotune-test.mjs')
    expect(/noSplitting: true/.test(tuneTest) && /profile === 'off'/.test(tuneTest),
      'autotune test: офлайн-тест не проверяет профиль «off» — регресс тумблера не поймать')
  }

  /* (правка 1315) Залипший держатель хода в FIFO-шлюзе ComfyUI. Жалоба:
   * «после окончания генерации нажимаю генерацию опять, через 2 секунды сигнал
   * окончания и ничего не происходит — помогает только перезапуск студии».
   * Элемент очереди с мёртвым поллером держал ход, и единственный выход был
   * через сторож «нет прогресса» = 3 часа. Теперь шлюз сам сверяет держателя с
   * ComfyUI; решение — в импорт-фри модуле, который исполняет офлайн-тест. */
  {
    const verdict = read('src/lib/comfy-turn-verdict.ts')
    expect(/export function decideHolderAction/.test(verdict)
      && /export function shouldVerifyHolder/.test(verdict)
      && /export function holderVerifyDelayMs/.test(verdict),
      'comfy-turn: модуль решения о залипшем держателе пропал — разблокировки очереди снова нет')
    expect(/case 'alive':\s*\n?\s*return \{ action: 'none'/.test(verdict.replace(/\r/g, '')),
      'comfy-turn: вердикт «задача в очереди ComfyUI» перестал быть защищающим — можно снять ход живой генерации')
    expect(/HOLDER_VERIFY_STALL_MS = \d+/.test(verdict),
      'comfy-turn: нет порога «молчит N» — шлюз начнёт дёргать ComfyUI на каждой задаче')
    expect(/export const HOLDER_DONE_RELEASE_MS = \d+/.test(verdict)
      && /if \(stalledMs < HOLDER_DONE_RELEASE_MS\)/.test(verdict),
      'comfy-turn: вердикт «done» снова отпускает ход без длинного порога — многопрогонные режимы (Refine «Частями», временные окна) будут роняться между окнами')

    const turn = read('src/lib/comfy-turn.ts')
    expect(/from '\.\/comfy-turn-verdict'/.test(turn),
      'comfy-turn: шлюз больше не берёт решение из модуля — тест его не покрывает')
    expect(/function verifyHolder\(/.test(turn) && /verifyHolder\(holderId\)/.test(turn),
      'comfy-turn: сверка держателя не вызывается при ожидании хода — фантом снова запрут очередь на 3 часа')
    expect(!/if \(item\.createdAt >= SESSION_STARTED_AT\) return/.test(turn),
      'comfy-turn: вернулась проверка только для задач прошлого запуска — фантом в текущей сессии не снять')
    expect(/Очередь разблокирована/.test(turn),
      'comfy-turn: снятие хода снова молчаливое — пользователь не узнает, почему очередь стояла')
    expect(/if \(!item\.promptId\)/.test(turn),
      'comfy-turn: не обрабатывается ход элемента, который так и не поставил задачу в ComfyUI')
    expect(/HOLDER_STALL_MS = 3 \* 60 \* 60 \* 1000/.test(turn),
      'comfy-turn: снят прежний сторож «нет прогресса 3 часа» — он последний backstop, убирать нельзя')

    const hook = read('src/hooks/use-video-gen.ts')
    const silent = (hook.match(/\[comfy-turn\] задача /g) || []).length
    expect(silent >= 2,
      `comfy-turn: молчаливые выходы из generate() снова не пишущие в лог (найдено ${silent}, нужно 2) — жалоба «ничего не происходит» нерасплетается`)
    expect(/comfy-turn-verdict-test\.mjs/.test(read('scripts/release.mjs')),
      'release: офлайн-тест решения о залипшем держателе выпал из шагов verify')
  }

  /* (правка 1316) Размер запроса для карточки медиа на «Доске». Жалоба: «на
   * доске как будто всё равно отображаются сжатые картинки при приближении»,
   * хотя порог оригинала уже опускали (1292, 1308). Причина, которую правки не
   * лечили: клиент просил превью до 1920 px хоть у какого файла, а ffmpeg для
   * видео честно растягивал кадр 854 px до 1920 — два ресемпла поверх mjpeg.
   * Арифметику держим в импорт-фри модуле и исполняем тестом: глазами её
   * правили уже дважды. */
  {
    const size = read('src/lib/board-media-size.ts')
    expect(/export function pickBoardMediaSource/.test(size)
      && /export function noteMediaSize/.test(size)
      && /export function mediaSizeKey/.test(size),
      'board-media: модуль выбора источника пропал — карточка снова берёт что попало')
    expect(/BOARD_ORIGINAL_MIN_PX = 480/.test(size),
      'board-media: порог «брать оригинал» уехал с 480 экранных px — регресс правки 1308')
    expect(/if \(req > 0 && Math\.round\(width\) >= req\) return false/.test(size),
      'board-media: снова запоминается ширина ПРЕВЬЮ как ширина файла — потолок запроса замораживается, качество уже не вырастет')
    expect(/natural\.width/.test(size) && /noGain|want >= natural\.width/.test(size),
      'board-media: нет перехода «превью не меньше файла → берём оригинал» — PNG опять перекодируется в JPEG 1-в-1')

    const item = read('src/components/h3/board/board-item.tsx')
    expect(/pickBoardMediaSource\(/.test(item) && /noteMediaSize\(/.test(item),
      'board-media: карточка не использует модуль — выбор источника опять зашит в компонент')
    expect(!/onScreenPx \* 2/.test(item) && !/>= 480/.test(item),
      'board-media: в компоненте вернулась ручная арифметика размера запроса — тест её не видит')

    const thumb = read('src/lib/thumb.ts')
    expect(/scale=trunc\(min\(iw/.test(thumb),
      'thumb: постер видео снова апскейлится ffmpeg до запрошенной ширины — на «Доске» кадр мылится при приближении')
    expect(/const THUMB_CODEC = 'j85x444nu'/.test(thumb),
      'thumb: фильтр постера поменяли, а версию кодировщика в ключе кэша — нет: старые раздутые .thumbs продолжат отдаваться')
    expect(/board-media-size-test\.mjs/.test(read('scripts/release.mjs')),
      'release: офлайн-тест выбора размера карточки выпал из шагов verify')
  }
  /* (правка 1327) Фиксированный стартовый размер карточки «Доски» при импорте.
   * Жалоба: карточки заводились разного размера в зависимости от текущего
   * масштаба доски — мировая ширина делилась на зум (`base / zoom`). Арифметику
   * держим в импорт-фри модуле и исполняем офлайн-тестом: глазами её правили
   * уже дважды и снова сломали. */
  {
    const start = read('src/lib/board-start-size.ts')
    expect(/export function boardStartWidth\(containerW: number\)/.test(start)
      && /export function boardStartSize/.test(start)
      && /START_SHARE = 0\.42/.test(start)
      && /START_MIN_W = 320/.test(start) && /START_MAX_W = 1100/.test(start)
      && /START_FALLBACK_W = 600/.test(start),
      'board-start-size: модуль фиксированного стартового размера пропал — карточки снова зависят от зума')
    /* Свой strip-хелпер: общий живёт ниже, в board-секции, и здесь не в скоупе. */
    const codeOf1327 = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^'":])\/\/[^\n]*/g, '$1')
    expect(!/zoom/.test(codeOf1327(start)),
      'board-start-size: в код модуля вернулся зум — регрессия «размер от масштаба» вернулась')
    const send1327 = read('src/lib/board-send.ts')
    /* В позиции карточки зум используется НАМЕРЕННО (центр текущего вида) —
       проверяем именно старую формулу размера, а не зум целиком. */
    expect(/boardStartSize\(\{ containerW: st\.container\.w, ratio \}\)/.test(send1327)
      && !/base \/ zoom/.test(codeOf1327(send1327))
      && !/START_SHARE/.test(codeOf1327(send1327)),
      'board-send: размер карточки считается модулем, старая формула «base / zoom» ушла')
    expect(/board-start-size-test\.mjs/.test(read('scripts/release.mjs')),
      'release: офлайн-тест фиксированного размера карточки выпал из шагов verify')
  }
  /* (правка 1329) Чип «Только избранные» на видеовкладке «Генерации»: грид
   * рисует его только когда родитель передаёт onToggleOnlyLiked (правка 793),
   * а список режет и считает родитель — грид по liked сам не фильтрует. */
  {
    const gv = read('src/components/h3/generate-view.tsx')
    expect(/const \[onlyLiked, setOnlyLiked\] = useState\(false\)/.test(gv)
      && /onToggleOnlyLiked=\{toggleOnlyLiked\}/.test(gv)
      && /likedCount=\{likedCount\}/.test(gv)
      && /files=\{visibleFiles\}/.test(gv),
      'generate-view: чип «Только избранные» не подключён (или грид получает неотфильтрованный список)')
    expect(/filterBySelectedFolder\(galleryFiles, outputFolder\)/.test(gv),
      'generate-view: счётчик чипа считается не по тому срезу, что показывает грид (папка + подпапки)')
    expect(/if \(onlyLiked && likedCount === 0\) setOnlyLiked\(false\)/.test(gv),
      'generate-view: когда избранное кончилось, фильтр не гасится сам — грид покажет пустоту без тулбара')
  }
  /* (правка 1330) «Удалить всё кроме избранного»: набор хранения = звёздочка
   * + работы под карточками «Доски»; удаление = файл + сайдкар + .latent +
   * кэш превью. Решение живёт в импорт-фри модуле, исполняет офлайн-тест. */
  {
    const prune = read('src/lib/gallery-prune.ts')
    expect(/export function planPrune/.test(prune)
      && /export function mediaKey/.test(prune)
      && /if \(e\.liked \|\| e\.onBoard\) keepKeys\.push\(e\.key\)/.test(prune),
      'gallery-prune: модуль набора хранения пропал — удаления снова станут «на глаз»')
    const route = read('src/app/api/comfy/delete-keep-liked/route.ts')
    expect(/planPrune\(entries\)/.test(route)
      && /deleteThumbsFor\(/.test(route)
      && /ent\.name === 'latents'/.test(route)
      && /\.meta\.json/.test(route)
      && /latent_file/.test(route),
      'delete-keep-liked: роут не использует модуль либо не убирает сайдкар/латент/кэш вместе с файлом')
    const sd = read('src/components/h3/settings-dialog.tsx')
    expect(/setConfirmAction\('keepLiked'\)/.test(sd)
      && /action === 'keepLiked'/.test(sd)
      && /useBoardStore\.getState\(\)\.items/.test(sd)
      && /useGalleryRefresh\.getState\(\)\.bump\(\)/.test(sd),
      'settings: строка «Удалить всё кроме избранного» не подключена (подтверждение, исполнение, список доски, перечитывание галереи)')
    expect(/gallery-prune-test\.mjs/.test(read('scripts/release.mjs')),
      'release: офлайн-тест набора хранения выпал из шагов verify')
  }

  /* (правка 1317) LoRA в подпапке. Жалоба: «ошибка загрузки лоры в настройках,
   * если она лежит в подпапке — приложение её видит, но не подключает».
   * Разрыв был в двух местах, и чинятся они только вместе: список локальной
   * папки снимался без вложенности, а PUT требовал плоское имя (basename) как
   * защиту от проходки наружу. Защита теперь по существу: имя — относительный
   * путь, а выход за корень отсекает resolveLoraFile/isInsideDir. */
  {
    const loraName = read('src/lib/lora-name.ts')
    expect(/export function normalizeLoraName/.test(loraName),
      'lora-name: нет проверки имени LoRA — у списка подпапок нет безопасной границы')
    expect(/if \(!seg \|\| seg === '\.' \|\| seg === '\.\.'\) return null/.test(loraName),
      'lora-name: сегменты «.»/«..» перестали отбиваться — имя снова может выйти за папку LoRA')
    expect(/if \(\/\^\[A-Za-z\]:\/\.test\(slashed\) \|\| slashed\.startsWith\('\/'\)\) return null/.test(loraName),
      'lora-name: абсолютный путь и буква диска перестали отбиваться')

    const cfg = read('src/lib/loras-config.ts')
    expect(/walkModelFiles\(lorasDir\(\), \['\.safetensors'\]\)/.test(cfg),
      'loras-config: список локальной папки LoRA снова не рекурсивен — лоры из подпапок не видны в настройках')
    expect(/export function resolveLoraFile/.test(cfg) && /export function loraFileIsStudioOwn/.test(cfg),
      'loras-config: нет разделения «файл найден» и «файл принадлежит студии» — удаление чужой внешней коллекции возможно')

    const route = read('src/app/api/loras/route.ts')
    // прежний запрет (правка 928) — ровно та строка условия; в комментариях он
    // может упоминаться, поэтому ищем именно код
    const oldFlatGuard = /if \(!name \|\| typeof name !== 'string' \|\| path\.basename\(name\) !== name\)/
    expect(/const normalized = normalizeLoraName\(name\)/.test(route) && !oldFlatGuard.test(route),
      'api/loras: PUT снова требует плоское имя — лору из подпапки нельзя включить (правка 1317)')
    expect(/loraFileIsStudioOwn\(name\)/.test(route) && /resolveLoraFile\(name\)/.test(route),
      'api/loras: удаление/размер снова идут по basename — лора из подпапки удаляет не свой файл')
    expect(/deleteFile: !lora\.external/.test(read('src/components/h3/lora-settings-panel.tsx')),
      'lora-settings-panel: «Удалить» снова сносит файл внешней коллекции пользователя')
    expect(/lora-name-test\.mjs/.test(read('scripts/release.mjs')),
      'release: офлайн-тест имени LoRA выпал из шагов verify')
  }

  /* (правка 1318) Ускорение видео-референсов CodecOPSD. Функция живёт по трём
   * инвариантам, и каждый из них уже был классической поломкой:
   *   1) по умолчанию ВЫКЛ и без видео-референса граф не меняется ни в одном
   *      режиме — иначе «ускорение» тихо переписывает генерацию у всех;
   *   2) узлы подставляются только по факту регистрации в ComfyUI (/object_info),
   *      а не по наличию папки: граф с неизвестным классом ComfyUI отклоняет
   *      целиком (правки 866, 1175);
   *   3) код пакета мы НЕ распространяем — его лицензия требует отдельного
   *      разрешения авторов на использование в продукте. */
  {
    const refs = read('src/lib/comfy/codec-refs.ts')
    expect(/export function decideCodecRefs/.test(refs)
      && /code: 'off' \| 'noVideoRef' \| 'noNodes' \| 'noReader' \| 'noLora' \| 'on'/.test(refs)
      && /warn\?: string/.test(refs),
      'codec-refs: нет единого решения о подмене — правила начнут расходиться по роутам')
    /* (правка 1326) Версия FFmpeg-читателя — предупреждение, а не условие:
       гасить ускорение из-за неё = выключать функцию там, где она работает. */
    expect(/f\.imageioReady !== true/.test(refs) === false
      && /use: true, code: 'on', why: 'видео-референсы прорежаются кодеком', warn/.test(refs),
      'codec-refs: версия FFmpeg снова стала условием подмены — на машине, где она работает, ускорение выключится само')

    const tpl = read('src/lib/comfy/minimax-h3-template.ts')
    expect(/p\.codecRefs === true && \(refVideoCount > 0 \|\| p\.codecRefsVideoRef === true\)/.test(tpl),
      'minimax-h3-template: подмена encode-узла больше не требует видео-референса — ускорение полезло бы в t2v/flf/картинки')
    expect(/class_type: CODEC_REFS_LORA_NODE/.test(tpl)
      && /model: codecRefsOn/.test(tpl),
      'minimax-h3-template: LoRA CodecOPSD выпала из цепочки модели (её токен-drop обязан идти до SigmaShift)')

    const cnet = read('src/lib/comfy/controlnet-template.ts')
    expect(/codecRefs: p\.codecRefs === true/.test(cnet)
      && /codecRefsVideoRef: p\.codecRefs === true/.test(cnet),
      'controlnet-template: флаг ускорения не прокинут в стандартный билдер — в ControlNet подмена не включится')

    const gen = read('src/app/api/comfy/generate/route.ts')
    const cnRoute = read('src/app/api/comfy/controlnet/route.ts')
    expect(/body\.codecRefs = codec\.use/.test(gen) && /codecRefsVerdict\(/.test(gen),
      'api/comfy/generate: решение о подмене принято не по вердикту готовности — возможен unknown_node_type')
    expect(/codec\.warn/.test(gen) && /codec\.warn/.test(cnRoute),
      'роуты: предупреждение о не-пин-версии FFmpeg не пишется в лог прогона — пользователь не узнает, почему стоит обновить (правка 1326)')
    expect(/codecRefs: codec\.use/.test(cnRoute) && /codecRefsVerdict\(1\)/.test(cnRoute),
      'api/comfy/controlnet: то же для ControlNet')

    const state = read('src/lib/comfy/codec-refs-state.ts')
    expect(/object_info\//.test(state) && !/join\([^)]*custom_nodes/.test(state),
      'codec-refs-state: готовность нод проверяется не по /object_info (появился путь к custom_nodes) — по папке можно поставить в граф несуществующий класс')
    expect(/codecRefsReaderReady\(\)/.test(state),
      'codec-refs-state: пропала проверка пакета-читателя кодека — ускорение включится и упадёт уже внутри запуска')
    expect(/codecRefsSageAvailable/.test(state) && /sage_available/.test(state),
      'codec-refs-state: перестал сообщаться наличие SageAttention — ручка в Настройках обещала бы то, чего в бэкенде нет')
    expect(/codecRefsImageioReady\(\)/.test(state) && /imageioReady: codecRefsImageioReady\(\)/.test(state)
      && /warn: verdict\.warn/.test(state),
      'codec-refs-state: версия imageio-ffmpeg выпала из статуса — предупреждение о не-пин-версии FFmpeg перестанет доходить до Настроек и лога')
    expect(/CODEC_REFS_STEP_ORDER: CodecRefsStep\[\] = \['weights', 'pack', 'reader', 'imageio'\]/.test(refs),
      'codec-refs: порядок установки сбит — веса перестали качаться первыми, и пользователь видит «установка зависла»')

    const appCfg = read('src/lib/app-config.ts')
    expect(/codecRefs: ini\['comfy\.codec_refs'\] === '1'/.test(appCfg),
      'app-config: ускорение референсов перестало быть выключенным по умолчанию')
    expect(/setConfigValue\('comfy', 'codec_refs'/.test(read('src/app/api/config/route.ts')),
      'api/config: настройка codec_refs не сохраняется — галочка в Настройках ничего не пишет')

    expect(/isCodecRefsLoraName/.test(read('src/lib/loras-config.ts'))
      && /isCodecRefsLoraName/.test(read('src/app/api/loras/route.ts')),
      'loras: веса CodecOPSD снова видны в панели LoRA — их можно включить вторым патчем поверх своих же')

    expect(!existsSync(join(process.cwd(), 'custom nodes', 'ComfyUI-CodecOPSD'))
      && !/CodecOPSD/i.test(read('install/nodes.json')),
      'в репозитории появились ноды CodecOPSD: их лицензия запрещает раздавать код в продукте — ставить должен пользователь')
    expect(/codec-refs-test\.mjs/.test(read('scripts/release.mjs')),
      'release: офлайн-тест ускорения видео-референсов выпал из шагов verify')
  }

  /* (правка 1319) Принцип новичка: пользователю нельзя отдавать установку.
   * Ускорение референсов — первый случай, где функции нужны чужие ноды,
   * pip-пакет и 2.6 ГБ весов, поэтому оно обязано ставиться одной кнопкой
   * внутри студии. Проверки держат и сам принцип, и его реализацию. */
  {
    expect(/Принцип новичка/.test(read('AGENTS.md')),
      'AGENTS.md: правило «пользователь не лезет под капот» пропало — следующие правки снова начнут выдавать установку человеку')

    const installer = read('src/lib/comfy/codec-refs-install.ts')
    expect(/CODEC_REFS_PACK_COMMIT/.test(installer) && /git\/trees\//.test(installer),
      'codec-refs-install: пакет нод качается не по запиненному коммиту — сборка перестанет быть воспроизводимой')
    expect(/CODEC_REFS_READER_WHEEL_SHA256/.test(installer) && /--no-deps/.test(installer),
      'codec-refs-install: pip качает без сверки sha256 или без --no-deps (последнее пересобирает окружение ComfyUI)')
    expect(/startDownload\(/.test(installer) && /CODEC_REFS_MODEL_ID/.test(installer),
      'codec-refs-install: веса больше не качает штатный загрузчик студии — у пользователя появится второй путь загрузки')
    expect(/imageioProbeCached\(/.test(installer) && /imageioIsGood\(/.test(installer)
      && /codecRefsImageioReady\(\)/.test(installer),
      'codec-refs-install: зависимость imageio снова проверяется только импортом — пропустит 0.6.0 из окружения ComfyUI')
    expect(/missing\.includes\('weights'\)[\s\S]*?missing\.includes\('pack'\)/.test(installer),
      'codec-refs-install: установщик снова начинает с мелочёвки — веса должны качаться первыми')
    expect(/CODEC_REFS_IMAGEIO_VERSION = '0\.7\.0'/.test(read('src/lib/comfy/codec-refs.ts')),
      'codec-refs: версия imageio-ffmpeg перестала быть запиненной — метод поедет на непроверенном читателе')

    expect(/accept === true/.test(read('src/app/api/config/codec-refs/install/route.ts')),
      'api/config/codec-refs/install: установка стороннего кода идёт без явного согласия пользователя')

    const dialog = read('src/components/h3/settings-dialog.tsx')
    expect(/Поставить всё автоматически/.test(dialog),
      'Настройки: кнопка автоустановки ускорения пропала — функция снова требует ручных шагов')
    expect(!/const agree = confirm\(/.test(dialog),
      'Настройки: установка ускорения снова спрашивается системным окном Electron (белое окно вместо темы приложения)')
    expect(dialog.indexOf('showAccelerators && (') < dialog.indexOf('Ускорять видео-референсы (CodecOPSD)'),
      'Настройки: переключатель ускорения референсов уехал из секции «Ускорители» в «Оптимизацию»')
    expect(!/CodecOPSD[^\n]{0,200}(вручную|скопируйте|положите)/.test(dialog)
      && !/(вручную|скопируйте)[^\n]{0,120}CodecOPSD/.test(dialog),
      'Настройки: подсказка CodecOPSD снова отправляет пользователя ставить что-то руками')
    expect(/h3desktop\?\.comfy/.test(dialog),
      'Настройки: перезапуск ComfyUI после установки нод снова делает пользователь, а не программа')
  }

  /* (правка 1322) Ручки ускорения референсов: всё, что умеют ноды автора, живёт
   * в Настройках и проходит путь config.ini → роут → шаблон → нода. Если звено
   * пропадает, настройка врёт: пользователь крутит ручку, а граф не меняется. */
  {
    const cfg = read('src/lib/app-config.ts')
    expect(/codec_refs_mode/.test(cfg) && /codec_refs_strength/.test(cfg) && /codec_refs_vlm_prec/.test(cfg),
      'app-config: ручки codec_refs_* перестали читаться из config.ini')
    expect(/codecRefsTuning: normalizeCodecRefsTuning/.test(cfg),
      'app-config: чтение ручек пошло мимо нормализации — в Combo-вход ноды может уехать мусор')

    const cfgRoute = read('src/app/api/config/route.ts')
    expect(/setConfigValue\('comfy', 'codec_refs_mode'/.test(cfgRoute)
      && /setConfigValue\('comfy', 'codec_refs_sage'/.test(cfgRoute),
      'api/config: ручки ускорения не сохраняются — Настройки показывают то, чего нет')

    const gen = read('src/app/api/comfy/generate/route.ts')
    const cnRoute = read('src/app/api/comfy/controlnet/route.ts')
    expect(/body\.codecRefsTuning = tune/.test(gen) && /codecRefsSageAvailable\(\)/.test(gen),
      'api/comfy/generate: ручки ускорения не доезжают до шаблона (или Sage включается без пакета в бэкенде)')
    expect(/codecRefsTuning: tune/.test(cnRoute),
      'api/comfy/controlnet: то же для ControlNet')

    const tpl = read('src/lib/comfy/minimax-h3-template.ts')
    expect(/codecRefsSwapEncodeInputs\(h3Inputs, p\.codecRefsTuning\)/.test(tpl)
      && /codecRefsLoRAInputs\(p\.codecRefsTuning\)/.test(tpl),
      'minimax-h3-template: выбор пользователя игнорируется — ноды строятся с заводскими параметрами')

    const dialog = read('src/components/h3/settings-dialog.tsx')
    expect(/Сколько убирать из референсов/.test(dialog) && /Сила LoRA ускорения/.test(dialog)
      && /Размер референсов/.test(dialog) && /patchCodecTune/.test(dialog),
      'Настройки: ручки ускорения снова спрятаны от пользователя под капот')
    expect(/codecStatus\.warn/.test(dialog),
      'Настройки: предупреждение о не-пин-версии FFmpeg не показывается — ускорение молча работает на «чужой» окружении (правка 1326)')
  }

  /* (правка 1311) «правка 1234» — внутренняя разметка для разработчика: в
   * комментариях она полезна (provenance), но в строке, которую видит
   * пользователь (тур, подсказка, тост, заголовок ноды, комментарий
   * config.ini), это мусор. Скан по AST: проверяем только содержимое
   * строковых литералов и JSX-текст, комментарии не трогаем. */
  {
    const require_ = createRequire(join(ROOT, 'scripts', 'noop.js'))
    const { parse } = require_('next/dist/compiled/babel/parser.js')
    const REF_RE = /правк[а-яё]*\s+\d{2,4}|прав\s+\d{2,4}|patches?\s+\d{2,4}/i
    const seen = []
    const walkPatch = (dir) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name)
        if (e.isDirectory()) walkPatch(p)
        else if (/\.(ts|tsx)$/.test(e.name)) {
          const src = readFileSync(p, 'utf-8')
          if (!REF_RE.test(src)) continue
          let ast
          try {
            ast = parse(src, {
              sourceType: 'module',
              errorRecovery: true,
              plugins: ['typescript', 'jsx', ['decorators', { decoratorsBeforeExport: true }], 'classProperties'],
            })
          } catch {
            continue // парсер не осилил файл — не валить из-за этого проверку связки
          }
          const hits = []
          const visit = (node) => {
            if (!node || typeof node !== 'object') return
            if (node.type === 'StringLiteral' && REF_RE.test(String(node.value ?? ''))) hits.push(String(node.value))
            if (node.type === 'TemplateElement' && REF_RE.test(node.value?.raw ?? '')) hits.push(node.value.raw)
            if (node.type === 'JSXText' && REF_RE.test(node.value ?? '')) hits.push(node.value)
            for (const key of Object.keys(node)) {
              if (key === 'loc' || key === 'leadingComments' || key === 'trailingComments' || key === 'innerComments') continue
              const v = node[key]
              if (Array.isArray(v)) v.forEach(visit)
              else if (v && typeof v === 'object' && v.type) visit(v)
            }
          }
          visit(ast.program)
          if (hits.length) seen.push(`${p.slice(ROOT.length + 1).replace(/\\/g, '/')}: ${hits.length} (${hits[0].slice(0, 60)})`)
        }
      }
    }
    walkPatch(join(ROOT, 'src'))
    expect(seen.length === 0,
      `user text: «правка NNNN» в пользовательских строках — в UI это мусор (правка 1311): ${seen.slice(0, 3).join(' | ')}`)
    // каталоги: ключ = русская строка из интерфейса, тоже обязан быть чистым
    const msgEn = join(ROOT, 'src/lib/i18n/messages/en')
    const dirty = readdirSync(msgEn).filter((f) => f.endsWith('.json'))
      .map((f) => {
        const raw = readFileSync(join(msgEn, f), 'utf-8')
        const n = (raw.match(REF_RE) || []).length
        return n ? `${f}:${n}` : ''
      })
      .filter(Boolean)
    expect(dirty.length === 0,
      `user text: в en-каталогах остались ключи/значения с «правка NNNN» — перевод обязан быть чистым (правка 1311): ${dirty.join(' ')}`)
  }

  /* (правка 1242) Группировка UI: сайдбар — 8 разделов (правка 1352: +
   * «Киноблиотека»), видеорежимы — подвкладки раздела «Видео» в верхней панели,
   * сводка генерации — в нижнем баре. Правки текстом, потому что это каркас
   * окна: если он разъедется, вкладки просто перестанут открываться, и никаких
   * ошибок в консоли не будет. */
  {
    const sidebar = read('src/components/h3/sidebar.tsx')
    const topbar = read('src/components/h3/app-top-bar.tsx')
    const page = read('src/app/page.tsx')

    expect(/export type TabType = 'video' \| 'photo' \| 'assets' \| 'library' \| 'gallery' \| 'montage' \| 'board' \| 'learn'/.test(sidebar),
      'sidebar: TabType — восемь разделов (правка 1352: «Киноблиотека»), видеорежимов в сайдбаре больше нет')
    expect(/export type VideoSubType = 'generate' \| 'extend' \| 'refine' \| 'upscale' \| 'controlnet' \| 'tile-upscale' \| 'fps' \| 'face-refine'/.test(sidebar),
      'sidebar: VideoSubType держит восемь видеорежимов')
    expect(/export function VideoSubTabs/.test(sidebar) && /export const videoSubItems/.test(sidebar),
      'sidebar: полоса подвкладок экспортируется — её рисует верхняя панель')
    /* ── правка 1244 + дизайн MINIMAL: чем помечена активная подвкладка ──
       Полоска bottom-0 под текстом ложилась на надпись и спорила с нижней
       кромкой шапки. MINIMAL заменил контур+иконку на полупрозрачную заливку
       цветом режима; линия под подписью по-прежнему запрещена. */
    expect(!/inset-x-2 bottom-0 h-\[3px\]/.test(sidebar)
      && /backgroundColor: `color-mix\(in srgb, \$\{item\.color\} 18%, transparent\)`/.test(sidebar)
      && /color: item\.color/.test(sidebar)
      && !/layoutId="video-sub-active"/.test(sidebar),
      'sidebar: активная подвкладка — полупрозрачная заливка цветом режима, без линии/иконок (MINIMAL)')
    expect(/MODE_COLOR\.generate/.test(sidebar) && /MODE_COLOR\.controlnet/.test(sidebar)
      && /MODE_COLOR\['face-refine'\]/.test(sidebar),
      'sidebar: подвкладки красятся теми же цветами режимов, что и раньше (правка 1197)')

    // верхняя панель: центр — подвкладки, прогресс уехал в низ
    expect(/<VideoSubTabs active=\{videoSub\} onChange=\{onVideoSub\}/.test(topbar),
      'app-top-bar: в центре верхней панели — подвкладки «Видео»')
    // (правка 1246) полоса по центру свободного участка, а не у блока бренда
    expect(/<div className="flex min-w-0 flex-1 items-center justify-center">/.test(topbar),
      'app-top-bar: контейнер подвкладок центрирован по ширине шапки')
    expect(/export function AppBottomBar/.test(topbar) && /<GenerationInfo \/>/.test(topbar),
      'app-top-bar: сводка генерации живёт в AppBottomBar')
    // (правка 1245 + MINIMAL + 1399) нижний бар — самостоятельная полоса на
    // фоне полотна: pt-0 pb-5 выравнивают верхний зазор до панели (20 px
    // отступов каркаса) с нижним зазором до кромки окна (20 px).
    expect(/relative z-40 flex w-full shrink-0 items-center bg-background px-5 pt-0 pb-5/.test(topbar),
      'app-top-bar: нижняя панель MINIMAL — на всю ширину, bg-background, px-5 pt-0 pb-5 (равные зазоры)')
    /* ── правка 1247: панель прогресса постоянна; MINIMAL вынес её под сайдбар
       на всю ширину окна, чтобы низ был единой плоской полосой. */
    expect(!/if \(!any\) return null/.test(topbar),
      'app-top-bar: нижняя панель не прячется, когда задачи нет — высота окна постоянна')
    expect(/if \(!current\) \{[\s\S]{0,900}state="idle"/.test(topbar),
      'app-top-bar: в простое панель рисует спокойную подпись и пустой трек тем же каркасом')
    const mainOpen = page.search(/<main[\s>]/)
    const mainClose = page.indexOf('</main>')
    const bottomAt = page.indexOf('<AppBottomBar />')
    expect(mainOpen >= 0 && mainClose > mainOpen && bottomAt > mainClose,
      'page: AppBottomBar — после main, на всю ширину окна (MINIMAL); сайдбар заканчивается выше')
const headerBody = topbar.slice(topbar.indexOf('export function AppTopBar'), topbar.indexOf('export function AppBottomBar'))
// (правка 1437) Верхняя панель — такая же ограниченная рамка-панель, как
// сайдбар/main, а не полоса во всю ширину с одной нижней линией. Без
// overflow-hidden: меню уведомлений/очереди — absolute поверх шапки.
expect(
  /<header className="[^"]*ml-4 mr-2 mt-2[^"]*rounded-xl border border-border[^"]*bg-\[var\(--surface-1\)\][^"]*">/.test(headerBody)
  && !/flex h-14 w-full shrink-0 items-center border-b border-border/.test(headerBody)
  && !/<header className="[^"]*overflow-hidden/.test(headerBody),
  'app-top-bar: верхняя панель в общей внешней рамке, без обрезки выпадающих меню',
)
expect(!/<GenerationInfo \/>/.test(headerBody),
  'app-top-bar: в шапке больше нет GenerationInfo — иначе прогресс займёт место подвкладок')
    expect(/const effectiveTab = activeTab === 'video' && videoSub \? videoSub : activeTab/.test(topbar)
      && /<QueueIndicator activeTab=\{effectiveTab\} embedded \/>/.test(topbar),
      'app-top-bar: очередь получает «эффективный» режим, иначе отступ ассистента сломается')

    // page: содержимое всех восьми режимов осталось прежним
    const subs = ['generate', 'extend', 'refine', 'upscale', 'controlnet', 'tile-upscale', 'fps', 'face-refine']
    const viewOf = {
      generate: 'GenerateView', extend: 'ExtendView', refine: 'RefineView', upscale: 'UpscaleView',
      controlnet: 'ControlNetView', 'tile-upscale': 'TileUpscaleView', fps: 'FpsView', 'face-refine': 'FaceRefineView',
    }
    for (const s of subs)
      expect(new RegExp(`\\n\\s*'?'?${s}'?: ${viewOf[s]},`).test(page),
        `page: подвкладка «${s}» ведёт в ${viewOf[s]} — содержимое вкладки не менялось`)
    // (правка 1278) ключ анимации и выбор контента различают НЕ только режимы
    // «Видео», но и подвкладки «Изображений» (Генерация / Refine)
    expect(/VIDEO_SUB_CONTENT\[videoSub\]/.test(page) && /PHOTO_SUB_CONTENT\[photoSub\]/.test(page)
      && /const contentKey = activeTab === 'video'[\s\S]{0,240}`video:\$\{videoSub\}`[\s\S]{0,240}`photo:\$\{photoSub\}`/.test(page),
      'page: контент выбирается по подвкладке, а ключ анимации различает режимы')
    expect(/<AppBottomBar \/>/.test(page) && /videoSub=\{videoSub\}\s*\n?\s*onVideoSub=\{setVideoSub\}/.test(page),
      'page: нижний бар прогресса примонтирован, подвкладки проброшены в шапку')
    // переходы «в редактор» из галерей/мета/ассистента обязаны попадать в нужную подвкладку
    for (const ev of ['generate', 'extend', 'refine', 'upscale', 'controlnet', 'tile-upscale', 'fps', 'face-refine'])
      expect(new RegExp(`goVideo\\('${ev}'\\)`).test(page),
        `page: событие h3:goto-${ev} ставит раздел «Видео» и подвкладку ${ev}`)

    /* ── правка 1278: Refine картинок (подвкладки «Изображений») ──
       Картинка = кадр 22-кадрового клипа, поэтому Refine идёт тем же трактом,
       что видео, только вход LoadImage+RepeatImageBatch, а выход SaveImage.
       Если это разъедется, сайдкар результата пишется как видео, а очередь
       не найдёт PNG. */
    const photoViewOf = { generate: 'PhotoView', refine: 'PhotoRefineView' }
    for (const [s, view] of Object.entries(photoViewOf))
      expect(new RegExp(`\\n\\s*'?${s}'?: ${view},`).test(page),
        `page: подвкладка «Изображения → ${s}» ведёт в ${view}`)
    expect(/<PhotoSubTabs active=\{photoSub\} onChange=\{onPhotoSub\}/.test(topbar),
      'app-top-bar: в центре верхней панели — подвкладки «Изображений»')
    expect(/export function PhotoSubTabs/.test(sidebar) && /id: 'refine' as PhotoSubType/.test(sidebar),
      'sidebar: полоса подвкладок «Изображения» исчезла')
    expect(/window\.addEventListener\('h3:goto-photo-refine'/.test(page),
      "page: кнопка «В Refine» на карточке картинки больше не переключает подвкладку")
    const refineTpl = read('src/lib/comfy/refine-template.ts')
    expect(/class_type: 'LoadImage'/.test(refineTpl) && /class_type: 'RepeatImageBatch'/.test(refineTpl),
      'refine-template: фото-ветка потеряла загрузку картинки (LoadImage + RepeatImageBatch)')
    // (правка 1288) в фото-ветке тишина подключается ЯВНО (EmptyAudio →
    // r_asafe.audio): на ядрах со старым патчем узла (execute(audio,
    // fallback_seconds), audio позиционно обязателен) вариант «вход не
    // подключён» падал в runtime, хотя валидация его пропускала.
    // Схема EmptyAudio (0.33 == 0.44): duration + sample_rate + channels —
    // все обязательны, дефолты схемы через API не подставляются.
    expect(/'r_sil'[\s\S]{0,320}class_type: 'EmptyAudio'/.test(refineTpl)
      && /inputs: \{\s*\n?\s*duration: Number\(\(PHOTO_FRAMES \/ 24\)\.toFixed\(4\)\),\s*\n\s*sample_rate: 44100,\s*\n\s*channels: 2,/.test(refineTpl)
      && /audio: photoMode \? \['r_sil', 0\] : \['r_src', 2\]/.test(refineTpl),
      'refine-template: фото-ветка снова без корректной явной тишины (EmptyAudio duration+sample_rate+channels → r_asafe.audio) — рефайн картинок сломается (правка 1288)')
    expect(/'45:pick'[\s\S]{0,400}class_type: 'SaveImage'/.test(refineTpl),
      'refine-template: выход фото-Refine больше не PNG (ImageFromBatch + SaveImage)')
    const refineRoute = read('src/app/api/comfy/refine/route.ts')
    expect(/photoMode: true/.test(refineRoute) && /workflow: 'refine-photo'/.test(refineRoute),
      'refine/route: фото-задача перестала помечаться (photoMode / refine-photo) — сайдкар и очередь разъедутся')
    // (правка 1417) Refine использует собственный режим независимо от генерации.
    {
      const [rt] = await loadTs('src/lib/comfy/refine-template.ts')
      const base = { sourceVideo: 'src.mp4', sourceWidth: 1280, sourceHeight: 720, seed: 7, targetShortSide: 'same' }
      const lengths = [1, 5, 9, 13, 17, 18, 22]
      const modes = [[undefined, 1], ['22-9', 1], ['1', 1], ['5', 5], ['9', 9], ['13', 13], ['22', 22],
        ...lengths.map(n => [`custom:${n}`, n])]
      for (const targetShortSide of ['same', 'x2']) {
        const src = targetShortSide === 'same' ? 'r_enc' : 'r_up'
        expect(modes.every(([photoRefineQuality, n]) => {
          const g = rt.buildRefineWorkflow({ ...base, targetShortSide, photoMode: true, sourceImage: 'src.png', photoQuality: '22-22', photoRefineQuality })
          const { video_latent: [v], audio_latent: [a] } = g.r_cat.inputs
          if (g.r_rst_pre.inputs.flow[0] !== 'r_cat' || g['45'].class_type !== 'SaveImage' || g.r_src.inputs.amount !== 22) return false
          if (n === 22) return v === src && a === 'r_aenc'
          const cut = (id, from, dim, count) => g[id].class_type === 'LatentCut' && g[id].inputs.samples[0] === from
            && g[id].inputs.dim === dim && g[id].inputs.index === 0 && g[id].inputs.amount === count
          return cut(v, src, 't', lengths.indexOf(n) + 1) && cut(a, 'r_aenc', 'x', Math.round(n * 40 / 24))
        }), `photo-refine: независимая длина для всех режимов (${targetShortSide})`)
      }
      expect(JSON.stringify(rt.buildRefineWorkflow(base)) === JSON.stringify(rt.buildRefineWorkflow({ ...base, photoRefineQuality: '9' })),
        'photo-refine: качество изображений не влияет на видео')
    }
    const refineQueue = read('src/lib/refine-queue.ts')
    expect(/PHOTO_REFINE_LABEL/.test(refineQueue) && /\[.\]png\$\/i/.test(refineQueue),
      'refine-queue: фото-задача больше не ищет PNG результата или потеряла свою метку')

    /* ── правка 1279: галерея картинок — ОДИН компонент на две подвкладки ──
       Жалоба юзера: в Refine нарисовали свою сетку карточек, и в одном разделе
       появились два разных вида. Грид живёт в photo-gallery.tsx; свой грид в
      любой из подвкладок — нарушение. */
    const photoGen = read('src/components/h3/photo-view.tsx')
    const photoRefine = read('src/components/h3/photo-refine-view.tsx')
    const photoGrid = read('src/components/h3/photo-gallery.tsx')
    for (const [name, f] of [['photo-view', photoGen], ['photo-refine-view', photoRefine]])
      expect(/from '.\/photo-gallery'/.test(f),
        `${name}: галерея картинок не берёт общий компонент photo-gallery`)
    expect(!/grid-cols-\[repeat\(auto-fill/.test(photoGen) && !/grid-cols-\[repeat\(auto-fill/.test(photoRefine),
      'в подвкладках «Изображений» появился собственный грид карточек — дизайн галереи должен быть один')
    expect(!/figcaption/.test(photoGen) && !/figcaption/.test(photoRefine) && /data-photo-actions-menu/.test(photoGrid),
      'разметка карточки картинки уехала из photo-gallery обратно во вкладку')
    expect(/PHOTO_DND_MIME/.test(read('src/lib/photo-store.ts')),
      "photo-store: MIME переноса картинки пропал — 'Доска' и зона референсов перестанут принимать drop")

    /* ── правка 1289: галерея Refine = галерея «Генерации», до кнопок и карточек ──
       Жалоба юзера: в Refine картинок галерея «своя, странно устроенная» (клик
       выбирал источник вместо просмотра, кнопок меньше), и нет живой карточки
       предпросмотра прогона. Проверяем одинаковое поведение обоих хостов. */
    expect(/onOpen=\{openPhoto\}/.test(photoRefine)
      && /<RefViewerDialog/.test(photoRefine),
      'photo-refine-view: галерея снова без просмотра по клику (правка 1289)')
    // (правка 1296) живая карточка предпросмотра — не привязана к вкладке:
    // грид картинок рисует её всегда (как видеогрид), а гейтит по общей очереди.
    expect(/useGenQueue/.test(photoGrid) && /queueActive/.test(photoGrid)
      && /<LiveGenerationCard \/>/.test(photoGrid) && !/\{busy && <LiveGenerationCard/.test(photoGrid),
      'photo-gallery: живая карточка снова гейтится хостом — в другой подвкладке прогон не виден (правка 1296)')
    expect(/pick=\{galleryPick\}/.test(photoRefine) && /selectedKey: source/.test(photoRefine) && /onPick: pickPhoto/.test(photoRefine),
      'photo-refine-view: выбранная картинка-источник перестала помечаться в галерее')
    expect(!/disabled=\{pickMode/.test(photoGrid),
      'photo-gallery: карточка снова блокируется на время прогона — в «Генерации» так нельзя (правка 1289)')
    expect(/actions\.onRefine \?\? pick\?\.onPick/.test(photoGrid),
      'photo-gallery: палочка на хосте Refine перестала назначать источник (правка 1289)')
    // (правки 1291, 1297) кадр — div, а не <button> (как в видеогриде): после
    // ←/→/Esc в просмотрщике на последней открытой карточке не залипает
    // :focus-visible обводка (старый blur() на кнопке больше не нужен).
    expect(!/className="block aspect-video/.test(photoGrid)
      && /onOpen \? onOpen\(i\) : pickMode \? pick\?\.onPick\(f\) : undefined/.test(photoGrid),
      'photo-gallery: карточка снова фокусируемая кнопка — после просмотра залипает голубая обводка (правки 1291, 1297)')
    /* ── правка 1297: карточка картинок = внешний вид карточки видео ──
       Меню «⋮» через portal (z-[300]) + звёздочка справа сверху + нижняя
       полоска без градиента + метка источника общей таблицей. */
    expect(/createPortal/.test(photoGrid) && /data-photo-actions-menu/.test(photoGrid) && /z-\[300\]/.test(photoGrid),
      'photo-gallery: у карточки картинок пропало меню «⋮» в стиле видеогалереи (правка 1297)')
    expect(/videoGalleryBadge/.test(photoGrid),
      'photo-gallery: карточка картинки потеряла метку источника (общая таблица с видео, правка 1297)')
    /* ── правка 1301: время генерации на карточке картинок — «минуты и секунды»
       (formatSeconds), как на видеокарточке, а не голые секунды ── */
    expect(/\{formatSeconds\(f\.generationTime\)\}/.test(photoGrid)
      && !/\{f\.generationTime\}\{tt\('с'\)\}/.test(photoGrid),
      'photo-gallery: карточка картинок снова показывает время голыми секундами (правка 1301)')
    /* ── правка 1302: строка статуса «Доски» (элементы/зум/горячие клавиши)
       — НАД холстом, а не под ним (иначе резала нижний край карточек) ── */
    {
      const bView = read('src/components/h3/board-view.tsx')
      const css = read('src/app/globals.css')
      expect(bView.indexOf('board-status') < bView.indexOf('<BoardCanvas'),
        'board-view: строка статуса доски снова внизу, под холстом (правка 1302)')
      expect(/\.board-status \{[^}]*border-bottom/.test(css),
        'globals.css: у переехавшей наверх строки статуса доски разделитель снова сверху (правка 1302)')
    }
    /* ── правка 1303: ассистент обязан прописывать видимый в кадре текст
       словами — без этого MiniMax рисует на вывесках нечитаемую кашу ── */
    {
      const spec = read('src/lib/h3-prompt-spec.ts')
      const uses = (spec.match(/\$\{VISIBLE_TEXT\}/g) || []).length
      expect(/const VISIBLE_TEXT = `/.test(spec)
        && /ВИДИМЫЙ ТЕКСТ И НАДПИСИ/.test(spec)
        && /нечитаемые каракули/.test(spec)
        && /no visible text or inscriptions/.test(spec)
        && uses === 5,
        `h3-prompt-spec: правило явного видимого текста пропало или вшито не во все 5 спек (сейчас ${uses}) — ассистент снова будет оставлять вывески без слов (правка 1303)`)
    }
    /* ── правка 1304: ассистент видит пресеты вкладки (стиль/грейд/плёнка/
       ракурс/движение), учитывает их, но НЕ дублирует в промпте — фрагменты
       доклеивает сервер. Без блока модель либо противоречит пресету, либо
       копирует его хвостом (дубль-конфликт). */
    {
      const aStream = read('src/lib/assistant-stream.ts')
      expect(/function buildPresetBlock\(/.test(aStream)
        && /resolvePresetFragments\(sel\)/.test(aStream)
        && /buildPresetBlock\('generate'\)/.test(aStream)
        && /buildPresetBlock\('photo'\)/.test(aStream)
        && /доклеивает их к промпту САМА/.test(aStream),
        'assistant-stream: пресеты вкладки снова не видны ассистенту (или вшиты без запрета дублировать) (правка 1304)')
    }
    /* ── правка 1305: сравнение A/B картинок — тот же жест, что у видео
       (Ctrl+клик пары + Enter), шторка в полноэкранном диалоге ── */
    {
      const pcd = read('src/components/h3/photo-compare-dialog.tsx')
      const pg = read('src/components/h3/photo-gallery.tsx')
      expect(/export function PhotoCompareDialog/.test(pcd)
        && /clipPath: `inset\(0 \$\{\(1 - split\) \* 100\}% 0 0\)`/.test(pcd),
        'photo-compare-dialog: диалог-шторка сравнения картинок повреждён (правка 1305)')
      expect(/e\.ctrlKey \|\| e\.metaKey/.test(pg)
        && /toggleSelect\(f\)/.test(pg)
        && /e\.key === 'Enter' && selectedKeys\.length === 2/.test(pg)
        && /<PhotoCompareDialog/.test(pg),
        'photo-gallery: A/B-сравнение картинок (Ctrl+клик + Enter) выпало из галереи (правка 1305)')
      /* ── правка 1306: удаление карточки картинки — с окном подтверждения,
         как в видеогалерее (раньше onDelete летел в хост сразу) ── */
      expect(/const \[pendingDelete, setPendingDelete\]/.test(pg)
        && /setPendingDelete\(f\); setMenu\(null\)/.test(pg)
        && /<Dialog open=\{!!pendingDelete\}/.test(pg)
        && /confirmPendingDelete\(\)/.test(pg)
        && /Удалить картинку\?/.test(pg)
        && !/actions\.onDelete\?\.\(f\); setMenu/.test(pg),
        'photo-gallery: у удаления карточки картинки снова нет окна подтверждения (правка 1306)')
    }

    /* ── правка 1298: текст на «Доске» — авторазмер по содержимому, и он не
       воюет с ручным ресайзом (падал React #185 при Enter в растянутом) ── */
    {
      const bStore = read('src/lib/board-store.ts')
      const bItem1298 = read('src/components/h3/board/board-item.tsx')
      expect(/autoSize\?: boolean/.test(bStore),
        'board-store: у текстового объекта пропал флаг autoSize (правка 1298)')
      expect(/item\.autoSize === false/.test(bItem1298) && /TEXT_AUTO_MAX_W/.test(bItem1298)
        && /patchItem\(id, \{ autoSize: false \}\)/.test(bItem1298),
        'board-item: эффект авторазмера текста снова трогает растянутый вручную объект — вертикальный ресайз/Enter роняют страницу доски (правка 1298)')
      /* ── правка 1299: рамка фигуры и штрих стрелки — постоянная ТОЛЩИНА НА
         ЭКРАНЕ: раньше borderWidth/strokeWidth были в world-px, при отдалении
         рамка становилась волосяной и пропадала (тот же класс, что у рамки
         выделения до правки 1255). */
expect(/borderWidth: strokeW/.test(bItem1298)
&& bItem1298.includes('const strokeW = useBoardStore(s => Math.max(1, boardUiPx(item.strokeWidth, s.viewport.zoom, s.uiScale)))')
&& /strokeWidth=\{lineW\}/.test(bItem1298)
&& bItem1298.includes('const lineW = useBoardStore(s => boardUiPx(Math.max(1, item.strokeWidth + (selected ? 1.5 : 0)), s.viewport.zoom, s.uiScale))'),
'board-item: рамка фигуры/штрих стрелки снова масштабируются вместе с зумом — при отдалении исчезают (правка 1299)')
/* ── правка 1439: заливка и прозрачность фигуры доступны руками, не только MCP.
   В toolbar выделенной фигуры — кнопка заливки и ползунок прозрачности;
   opacity хранится 0–100, старые доски получают 100 в normalize. ── */
expect(bStore.includes('opacity: number') && bStore.includes('opacity: 100')
  && read('src/lib/board-doc.ts').includes('opacity: Math.round(num(r.opacity, 100, 0, 100))')
  && read('src/lib/board-ops.ts').includes('opacity: s.opacity ?? 100')
  && /filled=\{item\.type === 'shape' \? item\.filled : undefined\}/.test(bItem1298)
  && /opacity=\{item\.type === 'shape' \? \(item\.opacity \?\? 100\) : undefined\}/.test(bItem1298)
  && bItem1298.includes('PaintBucketIcon') && bItem1298.includes("tt('Заливка фигуры')")
  && bItem1298.includes("tt('Прозрачность фигуры')")
  && /className="ui-icon-seg__item"[\s\S]{0,180}data-nogesture[\s\S]{0,180}aria-pressed=\{filled\}/.test(bItem1298)
  && bItem1298.includes('opacity: Math.max(0, Math.min(100, item.opacity ?? 100)) / 100'),
  'board-item: у фигуры нет ручных контролов заливки/прозрачности (правка 1439)')
}

    /* ── правка 1434 + 1435: обрезка идёт точно по кадрам; сырые .latent
       полностью удалены из программы (никаких SaveAVLatent / latent_file /
       lossless-веток). ── */
    {
      const trimRoute = read('src/app/api/comfy/trim/route.ts')
      const trimLib = read('src/lib/trim-frames.ts')
      const trimDialog = read('src/components/h3/video-trim-dialog.tsx')
      expect(/exactTrimFilters\(exact\)/.test(trimRoute)
        && /trim=start_frame=\$\{plan\.startFrame\}:end_frame=\$\{plan\.endFrame\}/.test(trimLib)
        && /atrim=start=\$\{plan\.startSec\.toFixed\(6\)\}:end=\$\{plan\.endSec\.toFixed\(6\)\}/.test(trimLib),
        'trim: точный рез по номерам кадров выпал — снова режутся округлённые секунды (правка 1434)')
      expect(/startFrame,/.test(trimDialog) && /endFrame,/.test(trimDialog)
        && /plan: true/.test(trimDialog)
        && !/setTrimEnd\(\s*pe\s*\)/.test(trimDialog) && !/setTrimStart\(\s*ps\s*\)/.test(trimDialog),
        'video-trim-dialog: маркер снова переставляет границы по ответу плана — «убегает» с выбранного кадра (правка 1434)')
      expect(/trim-frames-test\.mjs/.test(read('scripts/release.mjs')),
        'release: офлайн-тест точной кадровой обрезки выпал из шагов verify (правка 1434)')
      expect((read('src/app/api/comfy/refine/route.ts').match(/sourceFrames:\s*probe\.frames/g) || []).length >= 4,
        'refine/route: sourceFrames потерян в mp4-ветке — padOn отключится, и «Целый» Refine снова обрежет хвост (правка 1435)')
      const saveNodes = /MiniMaxStudioSaveAVLatent|MiniMaxStudioLoadAVLatent|latents\/Minimax/.test(
        read('src/lib/comfy/minimax-h3-template.ts')
        + read('src/lib/comfy/refine-template.ts')
        + read('src/lib/comfy/tile-upscale-template.ts')
        + read('src/lib/comfy/face-refine-template.ts'))
      expect(!saveNodes,
        'latent: в шаблоны вернулись узлы сохранения/загрузки сырого .latent — сохранение отключали навсегда (правка 1435)')
      expect(!read('src/lib/comfy/refine-template.ts').includes('MiniMaxStudioLoadAVLatent')
        && !read('src/lib/comfy/tile-upscale-template.ts').includes('MiniMaxStudioLoadAVLatent')
        && !/latent_file\s*:/.test(read('src/lib/pending-meta.ts'))
        && !/sourceLatent/.test(read('src/app/api/comfy/refine/route.ts'))
        && !/sourceLatent/.test(read('src/app/api/comfy/tile-upscale/route.ts'))
        && !/latent_available/.test(read('src/components/h3/refine-view.tsx')),
        'latent: роут/клиент снова пишут latent_file или читают латент — lossless-ветка вернулась (правка 1435)')
      expect(!existsSync(join(ROOT, 'src/lib/latent-slice.ts'))
        && !existsSync(join(ROOT, 'src/lib/latent-file.ts'))
        && !existsSync(join(ROOT, 'scripts/latent-slice-test.mjs')),
        'latent: удалённые модули нарезки/валидации латента и их тест снова в дереве (правка 1435)')
    }

    /* ── правка 1292: «Доска» не мыльнее галереи ──
       Жалоба юзера: картинки на доске мягче оригиналов. Причина: превью
       запрашивалось по world-ширине карточки (без зума и DPR) и резалось в
       JPEG 4:2:0. С правки 1316 арифметика живёт в src/lib/board-media-size.ts
       и исполняется офлайн-тестом, поэтому здесь проверяется вся цепочка:
       компонент зовёт модуль с зумом/DPR/фактором интерфейса, а модуль держит
       порог оригинала 480 экранных px и превью с 2× запасом. */
    const bItem = read('src/components/h3/board/board-item.tsx')
    const bSize = read('src/lib/board-media-size.ts')
    expect(/pickBoardMediaSource\(/.test(bItem)
      && /zoom,/.test(bItem) && /dpr,/.test(bItem) && /uiScale,/.test(bItem)
      && bItem.includes('useContext(BoardPreviewZoom)') && bItem.includes('preview.zoom')
      && read('src/components/h3/board/board-canvas.tsx').includes('setPreview({ zoom: targetViewport.zoom })'),
      'board-item: картинка карточки снова берётся без учёта зума/DPR (правка 1292)')
    expect(/BOARD_ORIGINAL_MIN_PX = 480/.test(bSize)
      && /BOARD_THUMB_OVERSAMPLE = 2/.test(bSize)
      && /ui \* dpr/.test(bSize),
      'board-item: картинка на рабочем зуме снова берётся с превью вместо оригинала — «Доска» мылит (правки 1308, 1316)')
    const thumbLib = read('src/lib/thumb.ts')
    expect(/chromaSubsampling: '4:4:4'/.test(thumbLib),
      'thumb: превью картинок вернулось на 4:2:0 — цветные границы снова мылятся (правка 1292)')
    expect((thumbLib.match(/THUMB_CODEC/g) || []).length >= 3,
      'thumb: версия кодека пропала из ключа кэша — старые мыльные превью не будут перегенерированы (правка 1292)')
    for (const [name, f] of [['photo-view', photoGen], ['photo-refine-view', photoRefine]]) {
      expect(/usePhotoCardActions/.test(f),
        `${name}: действия карточки картинок не идут через общий хук photo-card-actions (правка 1289)`)
      for (const a of ['onRepeat', 'onEdit', 'onAddRef'])
        expect(new RegExp(`\\b${a}:`).test(f),
          `${name}: в галерее пропала кнопка «${a}» — наборы действий подвкладок разъехались (правка 1289)`)
    }
    const cardActions = read('src/components/h3/photo-card-actions.ts')
    expect(/\/api\/comfy\/photo-to-ref/.test(cardActions) && /h3:goto-generate/.test(cardActions),
      'photo-card-actions: общая «Править» сломана — правка и «в референсы Генерации» не поедут ни в одной подвкладке')

    /* ── правка 1281: панель настроек Refine — одна на видео и картинку ── */
    const refineSettings = read('src/components/h3/refine-settings.tsx')
    const refineVideo = read('src/components/h3/refine-view.tsx')
    for (const [name, f] of [['refine-view', refineVideo], ['photo-refine-view', photoRefine]])
      expect(/from '@?\/?.*refine-settings'/.test(f),
        `${name}: панель настроек Refine не берёт общий компонент refine-settings`)
    for (const label of ['Влияние Refine', 'Целевое разрешение', 'Проход (шаги)', 'Детализация', 'Рефы: режим размера']) {
      expect(refineSettings.includes(label), `refine-settings: группа «${label}» потерялась из общей панели`)
      expect(!refineVideo.includes(`t("${label}")`) && !photoRefine.includes(`t("${label}")`),
        `в ${label ? 'вкладку' : ''} «${label}» вернулась собственная разметка — панель должна быть одна`)
    }
    // видеоспецифичные группы остались у вкладки (картинка их не получает)
    expect(/mode=\{mode\}/.test(refineVideo) && /Режим: целиком \/ частями/.test(refineVideo),
      'refine-view: режим «Целый/Частями» больше не передаётся children-ом в общую панель')
    expect(!/mode:|mode=\{/.test(photoRefine.match(/<RefineSettings[\s\S]*?\/>/)?.[0] || ''),
      'photo-refine-view: картинке передаётся режим видео-Refine — групп «Частями»/тайлов быть не должно')
    // источник/промпт/референсы тоже общие: свой textarea с подписью «Промпт для рефайна»
    // в вкладках не нужен
    expect(!/Запустить Refine/.test(refineSettings) && /Запустить Refine/.test(refineVideo) && /Запустить Refine/.test(photoRefine),
      'кнопка запуска уехала в общий компонент — у вкладок разный статус')
    expect(/refImages: userRefs\.map/.test(photoRefine) && /refMods: refModsSel/.test(photoRefine),
      'photo-refine-view: свои референсы или ассеты не доезжают в задачу')
    /* ── правка 1295: видео-Refine подсвечивает карточку-источник ──
       В Refine картинок источник обведён кольцом цвета вкладки; видеоссыл
       Refine обязан делать то же через общий проп VideoGalleryGrid. */
    expect(/sourceKey = null,/.test(read('src/components/h3/video-gallery-grid.tsx'))
      && /'ring-2 ring-mode\/75'/.test(read('src/components/h3/video-gallery-grid.tsx')),
      'video-gallery-grid: проп sourceKey/кольцо цвета режима пропало — источник видео-Refine снова не подсвечен (правка 1295)')
    expect(/sourceKey=\{source \?/.test(read('src/components/h3/refine-view.tsx')),
      'refine-view: галерея не получает карточку-источник — подсветка источника видео-Refine не рисуется (правка 1295)')
    // тексты, которые зависят от типа источника, параметризованы: в панели такая
    // строка встречается ровно один раз (это дефолт видео), а вкладка картинки
    // передаёт свои
    for (const s of ['Нужно видео', 'перетащенное видео', 'видео просто становится', 'только первый кадр', 'сохранённые в видео при генерации']) {
      const n = (refineSettings.split(s).length - 1)
      expect(n === 1, `refine-settings: формулировка «${s}» встречается ${n} раз(а) — должна быть одна (дефолт copy), остальное через copy.*`)
    }
    expect(/copy=\{\{/.test(photoRefine) && /sameTargetHint: tt\(/.test(photoRefine),
      'photo-refine-view: панель не переопределяет тексты под картинку — интерфейс будет обещать «видео»')

    /* ── правка 1280а: Refine не должен съедать хвост ролика ──
       Было: сетка 17k+5 округлялась ВНИЗ (67 кадров → 56), юзер получал
       2.33 с вместо 2.8 с. Стало: округление ВВЕРХ + доборка последними
       кадрами + обрезка выхода до фактической длины исходника. */
    const [refine1442] = await loadTs('src/lib/comfy/refine-template.ts')
    const gallery1454 = read('src/components/h3/video-gallery-grid.tsx')
    expect(gallery1454.includes("sendToRefine(file, 'audio')")
      && gallery1454.indexOf("return 'audioRefine'") >= 0
      && gallery1454.indexOf("return 'audioRefine'") < gallery1454.indexOf("return 'refined'")
      && gallery1454.includes('const promptId = sound ? null : current?.promptId'),
      'Refine звук: переход из галереи, отдельная метка и отключение запроса видеопревью (правка 1454)')
    for (const mode of ['fix', 'voice-over']) {
      const graph = refine1442.buildRefineWorkflow({ sourceVideo: 'clip.mp4', sourceWidth: 640,
        sourceHeight: 352, sourceFrames: 60, targetShortSide: 'same', prompt: 'voices', steps: 6,
        audio: { mode, sampler: 'euler', denoise: 0.4, refs: [], duration: 2.5, fromOutput: true } })
      expect(graph.a_mask.class_type === 'MiniMaxStudioAudioRefineMask'
        && graph.r_rst_pre.inputs.flow[0] === 'a_mask' && graph['46:21'].inputs.latent_image[0] === 'r_rst_pre'
        && graph['46:29'].class_type === 'BasicGuider' && graph['45'].class_type === 'MiniMaxStudioAudioSave'
        && graph['45'].inputs.audio[0] === '46:14' && graph['46:14'].class_type === 'VAEDecodeAudio'
        && !Object.values(graph).some(n => /^(VAEDecode|VHS_VideoCombine|ModelPreviewOverrideKJ|MiniMaxH3ContextWindows|.*LoraLoader.*)$/.test(n.class_type))
        && !JSON.stringify(graph).includes('allow_disk'), `Refine звук (${mode}): маска H3, CFG 1, только декод аудио и копия видео`)
    }
    for (const flag of ['vedaAttention', 'sparseAttention', 'boundedAttention', null]) {
      const g = refine1442.buildRefineWorkflow({ sourceVideo: 'clip.mp4', sourceWidth: 640, sourceHeight: 352,
        sourceFrames: 60, targetShortSide: 'same', prompt: 'voices', steps: 6, ...(flag && { [flag]: true }),
        audio: { mode: 'fix', sampler: 'euler', denoise: 0.4, refs: [], duration: 2.5, fromOutput: true, cache: true } })
      expect(Boolean(g.a_cache) === !flag && g['46:29'].inputs.model[0] === (flag ? '46:37' : 'a_cache'),
        `Refine звук: кэш в ОЗУ и режим внимания ${flag || 'dense'} (правка 1454)`)
    }
    const video1442 = { sourceVideo: 'a.mp4', sourceFrames: 240, sourceWidth: 640, sourceHeight: 352,
      targetShortSide: 'x2', windowed: true, loop: true, seed: 1 }
    const oldGraph = refine1442.buildRefineWorkflow({ ...video1442, streamVideo: false, tessera: true })
    for (const previewEnabled of [false, true]) {
      const g = refine1442.buildRefineWorkflow({ ...video1442, previewEnabled, chunkSeconds: 5 })
      const model = g['46:29'].inputs.model[0]
      expect(g['46:21'].class_type === 'SamplerCustomAdvanced' && g['46:21'].inputs.guider[0] === '46:29'
        && (previewEnabled ? g[model].inputs.model[0] : model) === '46:70'
        && g['46:70'].class_type === 'MiniMaxH3ContextWindows' && g['46:70'].inputs.context_overlap === 73
        && g.r_rst.inputs.flow[0] === '46:21' && !g.t_ref,
        `Refine «Частями»: сэмплер использует плотное перекрытие, превью=${previewEnabled} (правка 1448)`)
    }
    expect(oldGraph.t_res.inputs.image[0] === 'r_imgpad' && oldGraph.s_res.inputs.image[0] === 'r_imgpad'
      && oldGraph.r_outtrim.inputs.length[0] === 'r_cnt', 'Refine: старое ядро обязано сохранить хвост обоих входов Tessera')
    expect(/min\(3592, max\(5, a - \(\(a - 5\) % 17\)\)\)/.test(refineTpl) && /min\(3592, max\(17, a - \(a % 17\)\)\)/.test(refineTpl),
      'refine-template: длина conditioning не ограничена потолком ноды (3600) — длинный исходник снова упадёт с link out of range')
    expect(oldGraph.r_tail.inputs.amount[0] === 'r_repeat' && oldGraph.r_imgpad.inputs.length[0] === 'r_cap',
      'Refine: повтор короткого хвоста и срезка до сетки обязательны')
    for (const id of ['r_padn', 'r_pidx', 'r_padtake', 'r_imgpad', 'r_apdur', 'r_aptake', 'r_apadcat', 'r_outtrim'])
      expect(new RegExp(`'${id}': \\{`).test(refineTpl),
        `refine-template: узел доборки/обрезки '${id}' пропал из mp4-ветки`)
    expect(oldGraph.r_join.inputs.image1[0] === 'r_img' && oldGraph.r_join.inputs.image2[0] === 'r_tail',
      "refine-template: доборка не доклеивается к кадрам сетки ('r_imgpad')")
    expect(/images: padOn \? \['r_outtrim', 0\]/.test(refineTpl),
      'refine-template: выход больше не обрезается до кадров исходника — длина снова станет длиннее')
    // duration у TrimAudioDuration — FLOAT: ссылка обязана идти на сокет 0
    // (у ComfyMathExpression выходы FLOAT/INT/BOOL = 0/1/2)
    expect(/duration: \['r_apdur', 0\]/.test(refineTpl),
      'refine-template: доборка звука ссылается на INT-сокет математической ноды — ComfyUI отклонит воркфлоу')
    for (const tessera of [false, true]) {
      for (const vramTotalGb of [8, 12, 24]) {
        const g = refine1442.buildRefineWorkflow({ ...video1442, tessera, vramTotalGb, sourceFrames: 4320,
          tesseraParams: { temporalTile: '192' } })
        const save = g['45']
        expect(g.r_src.class_type === 'MiniMaxStudioRefineEncode' && save.class_type === 'MiniMaxStudioRefineSave'
          && save.inputs.frames.join() === 'r_src,3' && save.inputs.audio.join() === 'r_src,2'
          && g.r_ag.inputs.audio.join() === 'r_aenc,0' && g.r_aenc.inputs.audio.join() === 'r_src,5'
          && g.r_aenc.class_type === 'MiniMaxStudioRefineAudio' && g.r_aenc.inputs.grid.join() === 'r_src,4'
          && g[tessera ? 't_cat' : 'r_cat'].inputs.audio_latent.join() === 'r_aenc,0'
          && g['46:11r'].inputs.length === 5 && !g['46:60r'] && !g.r_img && !g.r_outtrim,
          `Refine: поток видео, обрезка и звук, tessera=${tessera}, VRAM=${vramTotalGb}`)
        expect(tessera ? (g.t_ref && g.t_plan.inputs.temporal_size === ({8:56,12:73,24:192})[vramTotalGb]
          && g.t_ref.inputs.temporal_size === g.t_plan.inputs.temporal_size && !g.t_ref.inputs.pixel_out
          && g.s_enc.class_type === 'MiniMaxStudioRefineEncode' && save.inputs.samples[0] === 't_ref')
          : (g['46:70'] && save.inputs.samples[0] === 'r_rst'), 'Refine: выбранный режим и лимит окна на малой VRAM')
        expect(Object.values(g).every(n => Object.values(n.inputs).every(v => !Array.isArray(v) || g[v[0]])),
          'Refine: потоковый граф без оборванных ссылок')
      }
    }
    const capUp = new Function('a', `const {max}=Math; return ${oldGraph.r_cap.inputs.expression}`)
    const gridBad = Array.from({length:3592}, (_,i) => i+1)
      .filter((a) => capUp(a) !== Math.max(22, 5 + 17 * Math.ceil((a - 5) / 17)))
    expect(gridBad.length === 0,
      `refine-template: формула сетки вверх даёт не 17k+5 на кадрах ${gridBad.join(', ')}`)

    /* ── правка 1280б: ручная длительность больше 30 с обязана генерироваться ──
       Ползунок остаётся до 30 с (frames_maximum), потолок API — реальный
       предел ноды (3592 кадра ≈ 150 с), как в продлении. */
    const genRoute = read('src/app/api/comfy/generate/route.ts')
    expect(/const MAX_GEN_FRAMES = EXTEND_CLIP_MAX_FRAMES/.test(genRoute),
      'generate/route: потолок длительности снова урезан до ползунка — ручной ввод >30 с не пройдёт')
    expect(/EXTEND_CLIP_MAX_FRAMES/.test(read('src/app/api/comfy/generate/route.ts').match(/^import \{ framesForDuration[^\n]*$/m)?.[0] || ''),
      "generate/route: EXTEND_CLIP_MAX_FRAMES не импортируется из minimax-h3-template")
    expect(/разрешено 1–\{\{p2\}\}/.test(genRoute) && /p2: String\(MAX_GEN_SECONDS\)/.test(genRoute),
      'generate/route: текст ошибки не говорит фактический потолок длительности')
    expect(/const MAX_GEN_SECONDS = Math\.floor\(EXTEND_CLIP_MAX_FRAMES \/ 24\)/.test(genRoute),
      'generate/route: потолок в секундах не выведен из потолка ноды (150 с = 3600 кадров > 3592)')
    // арифметика пропуска: 45 и 149 с проходят, 150 с — нет
    const framesForDur = (sec) => {
      const f = Math.max(5, Math.round(sec * 24))
      return f + (((5 - f) % 17) + 17) % 17
    }
    expect(framesForDur(45) <= 3592 && framesForDur(149) <= 3592 && framesForDur(150) > 3592,
      'generate/route: граница длительности считается не по кадрам ноды (3592)')
    expect(/"Недопустимая длительность: \{\{p1\}\} \(разрешено 1–\{\{p2\}\} с\)"/.test(read('src/lib/i18n/messages/en/extra.json')),
      'i18n: перевод «Недопустимая длительность…» не обновлён под новый потолок')
    // ручной ввод в UI: ползунок заперт до max модели, число — нет
    const vshared = read('src/components/h3/video-shared.tsx')
    expect(/const sec = Math\.max\(secMin, Math\.round\(n\)\)/.test(vshared) && !/Math\.min\(\s*secMax\s*,\s*Math\.round\(n\)/.test(vshared),
      'video-shared: ручной ввод длительности снова заперт сверху — >30 с числом задать нельзя')
  }

  /* ── правка 1282: ни один тракт не имеет права подставлять в граф имя файла,
     которого нет на диске ──
     Класс отказов, из-за которых юзер говорит «программа ругается на модели /
     на VAE»: ComfyUI отклоняет ВЕСЬ воркфлоу на валидации, если значение
     enum-входа загрузчика (`UNETLoader.unet_name`, `VAELoader.vae_name`,
     `VedaSparseAttention.predictor`, детекторы Ultralytics) не лежит в своей
     папке. Объяснение при этом — «Недопустимое значение для <...>».
     Проверки держат три инварианта:
       1) имя основной модели из config.ini везде проходит через
          resolveConfiguredDiffusionModel() (файл + размер);
       2) режим Veda включается только если предиктор установлен
          (vedaPredictorAvailable) и ядро его поддерживает;
       3) любое имя модели, которое шаблоны кладут в загрузчик, известно
          реестру MODELS — иначе панель «Модели» его никогда не скачает. */
  {
    const md = read('src/lib/model-downloader.ts')
    expect(/export function resolveConfiguredDiffusionModel\(\)/.test(md),
      'model-downloader: нет resolveConfiguredDiffusionModel() — проверка имени UNet из config.ini снова разъедется по траКтам')
    expect(/64 \* 1024 \* 1024/.test(md),
      'model-downloader: убран нижний порог размера чекпоинта — оборванная докачка снова попадёт в граф')
    expect(/export function vedaPredictorAvailable\(\)/.test(md) && /modelExists\('veda_predictor'\)/.test(md),
      'model-downloader: нет vedaPredictorAvailable() — Refine снова включит Veda без предиктора на диске')

    for (const [rel, minCalls] of [
      ['src/app/api/comfy/generate/route.ts', 1],
      ['src/app/api/comfy/refine/route.ts', 5],
      ['src/app/api/comfy/tile-upscale/route.ts', 2],
      ['src/app/api/comfy/controlnet/route.ts', 1],
      ['src/app/api/comfy/face-refine/route.ts', 1],
    ]) {
      const src = read(rel)
      expect(src && !/diffusionModel: cfg\.diffusionModel|body\.diffusionModel = cfg\.diffusionModel/.test(src),
        `${rel}: в граф снова идёт cfg.diffusionModel без проверки файла на диске`)
      const calls = (src.match(/resolveConfiguredDiffusionModel\(\)/g) || []).length
      expect(calls >= minCalls,
        `${rel}: именем основной модели интересуемся в ${calls} местах, ожидалось не меньше ${minCalls}`)
      expect(/import \{[^}]*resolveConfiguredDiffusionModel[^}]*\} from '@\/lib\/model-downloader'/.test(src),
        `${rel}: resolveConfiguredDiffusionModel не импортирован`)
    }

    // Veda: где включается режим, там же проверяется предиктор (и ядро)
    for (const rel of [
      'src/app/api/comfy/generate/route.ts',
      'src/app/api/comfy/refine/route.ts',
      'src/app/api/comfy/controlnet/route.ts',
    ]) {
      const src = read(rel)
      expect(/vedaPredictorAvailable\(\)/.test(src),
        `${rel}: Veda включается без проверки предиктора models/veda на диске`)
      expect(/coreSupportsVeda\(cfg\.comfyCore\)/.test(src),
        `${rel}: Veda включается без проверки версии ядра (правка 1115)`)
    }

    // панель честно говорит, что выбранного файла модели нет
    const dsel = read('src/components/h3/diffusion-model-selector.tsx')
    expect(/!models\.includes\(selected\)/.test(dsel),
      'diffusion-model-selector: предупреждение об отсутствующем файле выбранной модели пропало')

    // а когда ComfyUI всё-таки отверг граф — студия обязана назвать файл,
    // а не отделаться фразой «модели не найдены»
    const client = read('src/lib/comfy/minimax-h3-client.ts')
    expect(/Модели не найдены на диске: \$\{/.test(client),
      'minimax-h3-client: ошибка value_not_in_list снова без имён отсутствующих файлов')
    expect(/predictor\|det_name\|seg_name/.test(client),
      'minimax-h3-client: список полей не покрывает предиктор Veda и детекторы Ultralytics')

    // имена из графов обязаны быть известны реестру моделей
    const registry = read('src/lib/models-config.ts') + read('src/lib/comfy/model-defaults.ts')
    for (const rel of [
      'src/lib/comfy/minimax-h3-template.ts',
      'src/lib/comfy/refine-template.ts',
      'src/lib/comfy/face-refine-template.ts',
    ]) {
      const src = read(rel)
      const names = new Set()
      const re = /['"`]([A-Za-z0-9_.\\/-]+\.(?:safetensors|ckpt|pth|pt))['"`]/g
      let m
      while ((m = re.exec(src))) names.add(m[1].split(/[\\/]/).pop())
      expect(names.size >= 3, `${rel}: в шаблоне не найдено ни одного имени модели — проверка реестра пуста`)
      const unknown = [...names].filter((n) => !registry.includes(n))
      expect(unknown.length === 0,
        `${rel}: эти имена загрузчики получают прямо в графе, но их нет в реестре моделей (панель «Модели» не скачает и не проверит): ${unknown.join(', ')}`)
    }
    // обязательный комплект — VAE/текст-энкодер/апскейлеры — есть в реестре
    const defaultUnet = (read('src/lib/comfy/model-defaults.ts')
      .match(/DEFAULT_DIFFUSION_MODEL\s*=\s*['"`]([^'"`]+)/) || [])[1] || ''
    expect(defaultUnet !== '', 'model-defaults: не найден DEFAULT_DIFFUSION_MODEL — дефолт графов непонятно откуда')
    for (const n of [
      'minimax_h3_video_vae_int8_convrot.safetensors',
      'minimax_h3_audio_vae_fp32.safetensors',
      'taeh3.safetensors',
      'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors',
      'minimax_h3_latent_upscaler_2d_fp16.safetensors',
      'minimax_h3_latent_upscaler_3d_fp16.safetensors',
      defaultUnet,
    ]) {
      expect(registry.includes(n), `реестр моделей потерял обязательный файл ${n}`)
    }
    // тот же дефолт должен лежать и в реестре как скачиваемая позиция
    expect(/id: 'diffusion'/.test(read('src/lib/models-config.ts')),
      "models-config: пропала обязательная запись 'diffusion' (базовая модель)")
  }

  /* ── правка 1283: Refine «Целиком» не должен молча съедать хвост длинного
     ролика ──
    graph-потолок: r_cap клампится min(3592, …), а звуковая дорожка бралась
     целиком. На исходнике длиннее ~149 с картинка обрывалась, звук нет. ── */
  {
    const rr = read('src/app/api/comfy/refine/route.ts')
    expect(/const MAX_WHOLE_REFINE_FRAMES = EXTEND_CLIP_MAX_FRAMES/.test(rr),
      'refine/route: потолок длины «Целиком» больше не привязан к потолку ноды (EXTEND_CLIP_MAX_FRAMES)')
    expect(/function wholeModeLengthError\(/.test(rr),
      'refine/route: нет wholeModeLengthError() — длинный источник снова уйдёт в граф и потеряет хвост')
    const calls = (rr.match(/wholeModeLengthError\(probe\.frames\)/g) || []).length
    expect(calls >= 2,
      `refine/route: проверка длины стоит в ${calls} местах, а точек развилки «Целиком/Частями» две`)
    expect((rr.match(/if \(!byParts && !body\.chunkJob\)/g) || []).length === 2 && rr.includes('refineVideoProbe(source)')
      && rr.includes("const byParts = windowed || body.mode === 'chunks'"),
      'refine/route: потолок применяется только к целому клипу после пересчёта в 24 fps')
    expect(/Включи «Частями»/.test(rr),
      'refine/route: текст ошибки не подсказывает рабочий путь для длинного ролика')
    expect(/Whole-clip Refine supports up to/.test(read('src/lib/i18n/messages/en/extra.json')),
      'i18n: нет английского перевода ошибки про потолок длины Refine')
    // арифметика потолка: 149 с = 3592 кадров проходит, 150 с = 3609 — нет
    const framesForDur = (sec) => {
      const f = Math.max(5, Math.round(sec * 24))
      return f + (((5 - f) % 17) + 17) % 17
    }
    expect(framesForDur(149) <= 3592 && framesForDur(150) > 3592,
      'refine/route: граница 3592 кадров не совпадает с сеткой 17k+5 (149 с / 150 с)')
  }

  /* ── (правка 1285) «Частями»: округление последнего окна — по ветке билдера ──
     Пиксельная ветка (mp4 без апскейла): ВВЕРХ до сетки 17k+5, покрыто РОВНО a,
     хвост добирается cwpad/cwbd, сшитый выход срезан couttrim до a (наследие
     1284, оно тут корректно).
     Токен-ветка (.latent и mp4 с апскейлом): ВНИЗ, как в 7.4.2. Округление вверх
     там клампится об остаток латента, effCap=framesForTok(tTok) уезжает с сетки
     (68/81/98), conditioning (MiniMaxH3ReferenceToVideo.length) молча округляется
     вверх, латент окна короче — прогон падает. Это был регресс 1284 в 7.4.3
     («с последним обновлением сломался рефайн, не запускается»). */
  {
    const [RT] = await loadTs('src/lib/comfy/refine-template.ts')
    const plan = RT.planChunkWindows
    const build = RT.buildChunkedRefineWorkflow
    expect(typeof plan === 'function' && typeof build === 'function',
      'refine-template: planChunkWindows/buildChunkedRefineWorkflow не грузятся')
    const gridOK = (n) => n === 1 || n === 5 || (n - 5) % 17 === 0
    const base = {
      sourceVideo: 'src.mp4', sourceWidth: 1280, sourceHeight: 720, targetShortSide: 'same',
      steps: 3, sigmaStart: 0.72, outputSubfolder: '', previewEnabled: false, refImageSize: 'match',
    }
    const condLengths = (wf) => Object.values(wf)
      .filter((n) => n?.class_type === 'MiniMaxH3ReferenceToVideo' && typeof n.inputs?.length === 'number')
      .map((n) => n.inputs.length)
    const bad = []
    for (const cs of [2, 3, 5, 8]) {
      for (const a of [24, 39, 67, 124, 128, 300, 1200, 3592]) {
        // ── пиксельная ветка: покрыто ровно a, окна на сетке, доборка на месте ──
        const wp = plan(a, cs, true)
        const covered = wp.reduce((m, x) => Math.max(m, x.skip + x.want), 0)
        if (covered !== a) bad.push(`pixels cs=${cs} a=${a}: покрыто ${covered}`)
        if (!wp.every((x) => gridOK(x.cap) && x.cap <= 3592 && x.pad === x.cap - x.want && x.pad >= 0))
          bad.push(`pixels cs=${cs} a=${a}: окно/pad вне норм`)
        const wfP = build({ ...base, sourceFrames: a, mode: 'chunks', chunkSeconds: cs })
        const needPad = wp.filter((x) => x.pad > 0).length
        const padNodes = Object.keys(wfP).filter((k) => /^cwpad_/.test(k)).length
        if (padNodes !== needPad) bad.push(`pixels cs=${cs} a=${a}: узлов доборки ${padNodes}, нужно ${needPad}`)
        const trim = wfP['couttrim']
        if (!trim || trim.inputs.length !== a) bad.push(`pixels cs=${cs} a=${a}: couttrim не режет до ${a}`)
        if (!wfP['cfvt'] || !wfP['cfat']) bad.push(`pixels cs=${cs} a=${a}: сохранённый латент не укорочен`)
        for (const n of condLengths(wfP))
          if (!gridOK(n)) bad.push(`pixels cs=${cs} a=${a}: conditioning ${n} вне сетки`)
        // ── токен-ветка: lengths ВСЕГДА на сетке 17k+5 (главная страховка 1285) ──
        for (const m1 of [{ targetShortSide: 'x2' }]) {
          const wt = plan(a, cs) // дефолт alignUp=false
          if (!wt.every((x) => gridOK(x.cap) && x.cap <= 3592 && x.pad === 0))
            bad.push(`tokens cs=${cs} a=${a}: окно не на сетке или pad≠0`)
          const wfT = build({ ...base, ...m1, sourceFrames: a, mode: 'chunks', chunkSeconds: cs })
          const off = condLengths(wfT).filter((n) => !gridOK(n))
          if (off.length) bad.push(`tokens cs=${cs} a=${a} x2: conditioning вне сетки: ${off.join(',')}`)
          if (!wfT['couttrim'] || !wfT['cfvt'] || !wfT['cfat'])
            bad.push(`tokens cs=${cs} a=${a}: нет страховочных обрезок (couttrim/cfvt/cfat)`)
          for (const [id, node] of Object.entries(wfT))
            for (const [k2, v] of Object.entries(node.inputs || {}))
              if (Array.isArray(v) && typeof v[0] === 'string' && !wfT[v[0]])
                bad.push(`tokens cs=${cs} a=${a}: битая связь ${id}.${k2}`)
        }
        for (const [id, node] of Object.entries(wfP))
          for (const [k2, v] of Object.entries(node.inputs || {}))
            if (Array.isArray(v) && typeof v[0] === 'string' && !wfP[v[0]])
              bad.push(`pixels cs=${cs} a=${a}: битая связь ${id}.${k2}`)
      }
    }
    expect(bad.length === 0, `«Частями» сломан (сетка окон/conditioning): ${bad.slice(0, 6).join('; ')}`)
    const rtpl = read('src/lib/comfy/refine-template.ts')
    expect(/alignUp \? alignUpG : alignDownG/.test(rtpl),
      'refine-template: план «Частями» больше не выбирает округление по ветке (правка 1285)')
    expect(/planChunkWindows\(p\.sourceFrames, p\.chunkSeconds \?\? 5, !tokenGeom\)/.test(rtpl),
      'refine-template: билдер не передаёт !tokenGeom в planChunkWindows — токен-ветка снова упадёт')
    expect(/const MAX_CHUNK_LEN = 3592/.test(rtpl),
      'refine-template: окно «Частями» не ограничено потолком ноды (3592)')
  }

  /* ── (правки 1286, 1287) Вкладки Refine: падение при пустом состоянии ──
     Юзер на 7.4.4: Refine «упало». cause: refine-view рендерит блок источника
     и БЕЗ выбранного видео (поля `source?.`), а poster вызывал
     `srcThumb(source!)` — nullsafe-каст обманывал, f.url на null крал рендер.
     Второй баг той же вкладки: photo-refine-view монтировал <MetaDialog>
     безусловно, и при входе диалог уходил в /api/comfy/meta?path= пустой
     строкой — карточка «path is required» сразу при заходе.
     Проверки — текстом по исходникам (оба бага чисто JSX). */
  {
    const rv = read('src/components/h3/refine-view.tsx')
    expect(/const srcThumb = \(f\?: VideoGalleryFile \| null\)/.test(rv),
      'refine-view: srcThumb снова не null-safe — рефайн упадёт без выбранного видео (правка 1287)')
    expect(!/srcThumb\(source!\)/.test(rv),
      'refine-view: poster снова зовёт srcThumb(source!) — каст не защищает null (правка 1287)')
    expect(/poster=\{source && !source\.url\.startsWith\("blob:"\) \? srcThumb\(source\)/.test(rv),
      'refine-view: poster не проверяет источник перед построением превью (правка 1287)')
    const prv = read('src/components/h3/photo-refine-view.tsx')
    expect(/\{metaPhoto && \(/.test(prv) && /<MetaDialog/.test(prv),
      'photo-refine-view: MetaDialog снова монтируется безусловно — при входе в Refine картинок полезет «path is required» (правка 1286)')
  }

  /* (правка 1221) Вкладка «Доска»: математика окна, culling, привязанные
   * стрелки, приём трёх источников контента и жизнь в теме студии. Доска —
   * чистая геометрия + стор без ComfyUI, поэтому её проверки считаются здесь,
   * на тех же числах, на которых рисует браузер. */
  {
    const geo = await import('../src/lib/board-geometry.ts')
    const vp = { x: 120, y: -40, zoom: 0.62 }
    const back = geo.screenToWorld(geo.worldToScreen({ x: 300, y: 200 }, vp), vp)
    expect(Math.abs(back.x - 300) < 1e-6 && Math.abs(back.y - 200) < 1e-6,
      'board: world↔screen обратимы (карточка не уезжает при пан/зуме)')
    const c = { x: 500, y: 300 }
    const w0 = geo.screenToWorld(c, vp)
    const c2 = geo.worldToScreen(w0, geo.zoomAt(vp, 1.7, c))
    expect(Math.abs(c2.x - c.x) < 1e-6 && Math.abs(c2.y - c.y) < 1e-6,
      `board: зум держит мировую точку под курсором (сдвиг ${(c2.x - c.x).toFixed(3)}px)`)
    // (1457) Одна и та же траектория на медленных и быстрых кадрах, даже
    // когда пользователь далеко от начала координат. Последний шаг точный.
    {
      const box = { w: 1920, h: 1080 }
      const start = { x: -1250000, y: 950000, zoom: .15 }
      const anchor = geo.screenToWorld(c, start)
      const end = geo.zoomAt(start, .36, c)
      const advance = (v, dt) => geo.stepViewport(v, end, dt, box).vp
      const a = advance(start, 1000 / 30)
      const b = advance(advance(start, 1000 / 60), 1000 / 60)
      expect(Math.abs(a.zoom - b.zoom) < 1e-9 && Math.hypot(a.x - b.x, a.y - b.y) < 1e-6,
        'board: один длинный кадр зума равен двум коротким (1457)')
      for (const fps of [30, 60, 144]) {
        let v = start, n = 0, drift = 0
        while (v !== end && n < fps) {
          v = advance(v, 1000 / fps)
          const p = geo.worldToScreen(anchor, v)
          drift = Math.max(drift, Math.hypot(p.x - c.x, p.y - c.y))
          n++
        }
        expect(v === end && n / fps < .42 && drift < 1e-5,
          `board: при ${fps} Гц зум без дрейфа и длинного хвоста (${n} кадров, дрейф ${drift})`)
      }
      const pan = { ...start, x: start.x + 790 }
      const near = { ...start, x: start.x + .2 }
      expect(!geo.stepViewport(start, pan).done && geo.stepViewport(start, near).vp === near,
        'board: панорамирование миникартой завершается точно в заданной точке (1457)')
    }
    expect(geo.clampZoom(0.01) === geo.BOARD_MIN_ZOOM && geo.clampZoom(99) === geo.BOARD_MAX_ZOOM
      && geo.clampZoom(NaN) === 1,
      'board: масштаб зажат 10–400 %, мусор не проходит')
    const view = geo.visibleWorldRect({ w: 800, h: 600 }, { x: 0, y: 0, zoom: 1 }, 64)
    expect(geo.isItemVisible({ x: 900, y: 0, w: 100, h: 100 }, view) === false
      && geo.isItemVisible({ x: 700, y: 0, w: 50, h: 50 }, view) === true,
      'board: culling отсекает то, что за краем, и оставляет то, что у края')
    const ep = geo.edgePoint({ x: 0, y: 0, w: 100, h: 60 }, 500, 30, 10)
    expect(ep.x > 100 && Math.abs(ep.y - 30) < 1e-6,
      `board: стрелка упирается в грань карточки, а не в её центр (x=${ep.x.toFixed(1)})`)
    const epv = geo.edgePoint({ x: 0, y: 0, w: 100, h: 60 }, 50, 500, 10)
    expect(epv.y > 60 && Math.abs(epv.x - 50) < 1e-6,
      'board: и по вертикали конец стрелки на нормали к лучу')
    const fit = geo.fitViewport({ x: 0, y: 0, w: 1000, h: 500 }, { w: 800, h: 600 })
    expect(fit.zoom > 0 && fit.zoom <= 1 && Math.abs(fit.x + 500 * fit.zoom - 400) < 1e-6,
      `board: содержимое вписывается и центрируется (zoom=${fit.zoom.toFixed(3)})`)
    // маленькое содержимое в большом окне НЕ должно приближаться выше 100 %:
    // иначе одна карточка на пустой доске растягивается на весь экран
    const fitSmall = geo.fitViewport({ x: 0, y: 0, w: 300, h: 200 }, { w: 1600, h: 900 })
    expect(fitSmall.zoom === 1,
      `board: fitViewport не приближает выше 100 % (zoom=${fitSmall.zoom.toFixed(3)})`)
    expect(geo.unionBounds([{ x: 5, y: 5, w: 10, h: 10 }, { x: 40, y: -20, w: 20, h: 30 }]).w === 55
      && geo.unionBounds([]).w === 0,
      'board: габарит набора считается по всем элементам, пустой список не ломает раскладку')

    const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^'":])\/\/[^\n]*/g, '$1')
    const store = read('src/lib/board-store.ts')
    expect(/name: 'h3-board'/.test(store), 'board: persist-ключ студийной конвенции (h3-*), не comfy-board-v1 из демо')
    expect(store.includes('stepViewport(s.viewport, s.targetViewport, elapsedMs, s.container)')
      && read('src/components/h3/board/board-canvas.tsx').includes('stepView(elapsed)'),
      'board: сглаживание учитывает время между кадрами и размер холста (1457)')
    expect(/function reattachArrows/.test(store) && /moveBy: \(ids, dx, dy\)/.test(store),
      'board: при перемещении элементов концы привязанных стрелок пересчитываются')
    expect(/if \(\(it\.fromId && !fromId\) && \(it\.toId && !toId\)\) continue/.test(store),
      'board: удаление элемента не оставляет висячую стрелку')
    expect(/viewport: s\.viewport,/.test(store) && /partialize/.test(store),
      'board: персистует содержимое и вид, а не выделение/режимы инструментов')

    const canvasSrc = strip(read('src/components/h3/board/board-canvas.tsx'))
    const worldStyle = strip(read('src/app/globals.css')).match(/\.board-world\s*\{([^}]*)\}/)?.[1]
    expect(worldStyle && !/will-change\s*:[^;]*transform/.test(worldStyle)
      && !/willChange:\s*['"]transform/.test(canvasSrc),
      'board: при 400% Chromium должен растеризовать карточки и SVG в текущем масштабе (1455)')
    expect(/addEventListener\('wheel', onWheel, \{ passive: false \}\)/.test(canvasSrc),
      'board: колесо перехвачено без passive — иначе браузер прокрутит страницу')
    expect(/visibleWorldRect\(/.test(canvasSrc) && /intersects\(/.test(canvasSrc),
      'board: за пределами вьюпорта элементы не монтируются')
    // экранные px пересчитаны в CSS-px канваса: в веб-превью ui-scale рисует
    // CSS `zoom` 0.8, и без этой поправки рамка выделения и точка зума уезжают
    // к левому верхнему углу, а карточка выходит меньше задуманной (правка 1223)
    expect(/function canvasScale\(el: HTMLElement\): number/.test(canvasSrc)
      && /const fx = r\.width \/ cw/.test(canvasSrc)
      && /x: \(clientX - r\.left\) \/ f/.test(canvasSrc),
      'board: координаты указателя делятся на масштаб канваса (canvasScale) — рамка выделения там, где кликнули')
    // размер окна публикуется в тех же CSS-px, что и мир под трансформацией
    expect(/setUiScale\(f\)/.test(canvasSrc) && /const f = canvasScale\(el\) \|\| 1/.test(canvasSrc),
      'board: канвас публикует масштаб uiScale — борды пересчитывают дельты указателя')
    // инструменты одноразовые: создали объект — вернулись в режим выделения
    expect(/st\.addItem\(\{[\s\S]{0,200}type: 'note'[\s\S]{0,1400}st\.setDrawTool\(null\)/.test(canvasSrc)
      && /st\.createShape\(rect\)[\s\S]{0,300}st\.setDrawTool\(null\)/.test(canvasSrc),
      'board: инструмент создаёт один объект и сразу гасится (режим выделения)')
    expect(/key === 'v' \|\| key === 'V'/.test(canvasSrc),
      'board: V — явный возврат в режим выделения с клавиатуры')

    const itemSrc = strip(read('src/components/h3/board/board-item.tsx'))
    /* (правка 1225) пан доступен, где бы курсор ни был: проверка пан-жеста
       ОБЯЗАНА идти раньше выхода по `.board-item`, иначе доску нельзя двигать,
       пока курсор на карточке */
    expect(/if \(e\.button === 1 \|\| useBoardStore\.getState\(\)\.panMode \|\| e\.altKey\)/.test(canvasSrc)
      && /if \(e\.button === 1 \|\| useBoardStore\.getState\(\)\.panMode \|\| e\.altKey\)[\s\S]{0,260}closest\('\.board-item'\)/.test(canvasSrc),
      'board: пан средней кнопкой/Alt/пробелом отрабатывает и поверх объектов')
    // борды обязаны пропустить пан-жест, а не перехватывать его
    expect(/if \(e\.altKey \|\| useBoardStore\.getState\(\)\.panMode\) return/.test(itemSrc),
      'board-item: при Alt или зажатым пробелом элемент не хватает жест, а панит доска')
    // заметка и надпись — размер от окна, а не фиксированные 220×140 / 280×40
    expect(/NOTE_SHARE = 0\.32/.test(canvasSrc) && /TEXT_SHARE = 0\.42/.test(canvasSrc)
      && /noteBox\(st\)/.test(canvasSrc) && /textBox\(st\)/.test(canvasSrc)
      && !/width: 220, height: 140/.test(canvasSrc),
      'board: заметка и надпись стартуют в доле от окна, как карточки медиа')
    // надпись по умолчанию белая
    expect(/tone: 'white',/.test(canvasSrc) && /font-size|fontSize: s\.fontSize/.test(canvasSrc),
      'board: новая надпись — белая, шрифт считается от размера')
    // шрифт заметки растёт вместе со стикером
    expect(/noteFontSize\(item\.width\)/.test(itemSrc) && /width \/ 18/.test(itemSrc),
      'board-item: кегль заметки привязан к её ширине, а не жёсткие 13 px')
    // редактирование — по двойному клику, одиночный клик переносит элемент
    expect(/readOnly=\{!editing\}/.test(itemSrc) && /onDoubleClick=\{onDoubleClick\}/.test(itemSrc)
      && /const onDoubleClick =[\s\S]{0,500}if\s*\(locked\)\s*return[\s\S]{0,160}item\.type === 'note' \|\| item\.type === 'text'[\s\S]{0,100}setEditing\(true\)/.test(itemSrc)
      && /if \(editing\) e\.stopPropagation\(\)/.test(itemSrc),
      'board-item: двойной клик по незакреплённой надписи или заметке открывает редактор, одинарный — перенос')
    // рамка выделения и ручки контр-масштабируются
    expect(/function ItemControls[\s\S]{0,180}boardUiFx\(s.viewport.zoom, s.uiScale\)/.test(itemSrc)
      && /\['--fx' as string\]: String\(uiFx\)/.test(itemSrc)
      && !/['"]--(fx|frame-w)['"]/.test(canvasSrc),
      'board: контр-масштаб с учётом uiScale применяется только к инструментам, не ко всему миру (1227, 1457)')
    const boardStyles = read('src/app/globals.css')
    expect(!/html\[style\s*\*=/.test(boardStyles) && boardStyles.includes('html[data-ui-zoom] [data-radix-popper-content-wrapper]')
      && read('src/lib/ui-scale.ts').includes("toggleAttribute('data-ui-zoom', pct !== 100)"),
      'board: селектор Radix по style возвращает полный пересчёт стилей при панорамировании (1457)')
    /* (правка 1227) одного 1/zoom (правка 1225) оказалось мало: в веб-превью
       интерфейс рисуют CSS-`zoom` (0.8), а Chromium берёт толщину рамки квантом
       1/uiScale px, округляя вниз. Живой замер в превью при zoom 0.48 давал 0.48
       экранных px («волосная» рамка). Теперь цель кратна целому числу квантов:
       на экране остаётся round(1/zoom)*zoom px, т.е. около 1 px на любом зуме */
    {
      const geo = await import('../src/lib/board-geometry.ts')
      for (const u of [0.8, 1, 1.25]) {
        for (const z of [0.2, 0.3, 0.48, 0.6, 0.7, 0.85, 1, 1.5, 2, 4]) {
          const fx = geo.boardUiFx(z, u)
          // на экране целое число квантов по zoom px каждый
          const painted = Math.floor(fx * u + 1e-9) * z
          const want = z <= 1 ? 1 : z
          expect(Math.abs(painted - want) <= (z <= 1 ? z / 2 : 1e-9),
            `board-geometry: --fx=${fx.toFixed(3)} при zoom ${z} и uiScale ${u} даёт ${painted.toFixed(2)} экранных px (ожидалось около ${want})`)
        }
      }
      expect(Math.abs(geo.boardUiFx(0.5, 0.8) - 2.5) < 0.02
        && geo.boardUiFx(1, 1) > 1 && geo.boardUiFx(1, 1) < 1.02
        && geo.boardUiFx(0, 0) > 1 && geo.boardUiFx(0, 0) < 1.02
        && Number.isFinite(geo.boardUiFx(NaN, NaN))
        && geo.boardUiFx(4, 1) > 1 && geo.boardUiFx(4, 1) < 1.02,
        'board-geometry: boardUiFx устойчив к нулю и NaN и не тоньше одного кванта')
    }
    expect(/border-width: var\(--frame-w/.test(read('src/app/globals.css'))
      && /\.board-handle \{[\s\S]{0,120}width: calc\(9px \* var\(--fx, 1\)\)/.test(read('src/app/globals.css')),
      'board: рамка выделения и ручки не тончают при отдалении (1225, 1255)')
    // у картинок и видео цвета не предлагают — тон на них не влияет
    expect(/showTone=\{!isMedia\}/.test(itemSrc) && /\{showTone \? \(/.test(itemSrc),
      'board-item: палитра тонов убрана с карточек картинок и видео')
    // флаг «пан зажato» живёт в сторе, его читают и канвас, и борды
    expect(/panMode: boolean/.test(read('src/lib/board-store.ts'))
      && /setPanMode: \(on\) =>/.test(read('src/lib/board-store.ts'))
      && /setPanMode\(true\)/.test(canvasSrc),
      'board-store: panMode — общий флаг пробела для канваса и бордов')
    // в режиме правки текст обязан выделяться
    expect(/\.board-note__text--editing \{[\s\S]{0,140}user-select: text/.test(read('src/app/globals.css'))
      && /\.board-text--editing \{[\s\S]{0,420}user-select: text/.test(read('src/app/globals.css')),
      'board: выделение текста доступно только в режиме правки')
    expect(/e\.button === 1\) e\.preventDefault\(\)/.test(canvasSrc),
      'board: средняя кнопка мыши глушит браузерный autoscroll')

    /* ── правка 1229: превью фигуры во время протяжки, толщина, точки фона ── */
    // превью обязано держать тот же тон, что и будущая фигура: без --tone
    // color-mix делает рамку недействительной, и протяжка не видна
    expect(/style=\{\{[\s\S]{0,320}\.\.\.toneStyle\(shapeTone\)/.test(canvasSrc)
      && /borderWidth: Math\.max\(lineWidth,/.test(canvasSrc)
      && /drawTool === 'ellipse' && 'board-shape--ellipse'/.test(canvasSrc)
      && /drawTool === 'rounded' && 'board-shape--rounded'/.test(canvasSrc),
      'board-canvas: превью фигуры видно во время протяжки (тон, форма и толщина как у результата)')
    // превью не тоньше пикселя даже на сильном отдалении
    expect(/boardUiFx\(viewport\.zoom, uiScale\)/.test(canvasSrc)
      && /board-shape--draft/.test(canvasSrc)
      && /\.board-shape--draft \{[\s\S]{0,200}border-style: dashed/.test(read('src/app/globals.css')),
      'board-canvas: у превью есть пол толщины и отдельный класс пунктира')
    // настройки новых объектов живут в сторе и создавая фигура берёт именно их
    {
      const store = read('src/lib/board-store.ts')
      expect(/showGrid: boolean/.test(store) && /toggleGrid: \(\) =>/.test(store)
        && /shapeTone: BoardTone/.test(store) && /lineWidth: number/.test(store),
        'board-store: showGrid / shapeTone / lineWidth — настройки доски')
      expect(/tone: st\.shapeTone/.test(store) && /strokeWidth: st\.lineWidth/.test(store),
        'board-store: новая фигура берёт текущие тон и толщину')
      expect(/strokeWidth: get\(\)\.lineWidth/.test(store),
        'board-store: новая стрелка берёт текущую толщину линии')
      expect(/showGrid: s\.showGrid/.test(store) && /shapeTone: s\.shapeTone/.test(store)
        && /lineWidth: s\.lineWidth/.test(store),
        'board-store: настройки точки/тона/толщины сохраняются (partialize)')
      // clamp: в пределах 1..12 px, мусор не роняет
      const lineMod = await import('../src/lib/board-geometry.ts')
      for (const [given, want] of [[0, 1], [-5, 1], [1.4, 1], [2, 2], [7, 7], [12, 12], [99, 12], [NaN, 1]]) {
        expect(lineMod.clampLineWidth(given) === want,
          `board-geometry: clampLineWidth(${given}) = ${want}, а не ${lineMod.clampLineWidth(given)}`)
      }
      expect(lineMod.BOARD_LINE_MIN === 1 && lineMod.BOARD_LINE_MAX === 12,
        'board-geometry: пределы толщины линии 1..12 px')
    }
    // точки фона гасятся и кнопкой, и клавишей G
    expect(/if \(!showGrid\) return \{ backgroundImage: 'none' \}/.test(canvasSrc)
      && /\[viewport, showGrid\]/.test(canvasSrc),
      'board-canvas: showGrid=false снимает точечную сетку фона')
    expect(/key === 'g' \|\| key === 'G' \|\| key === 'п' \|\| key === 'П'/.test(canvasSrc)
      && /st\.toggleGrid\(\)/.test(canvasSrc),
      'board-canvas: G — переключатель точек фона (и русская раскладка)')
    const barSrc = read('src/components/h3/board/board-toolbar.tsx')
    expect(/aria-pressed=\{showGrid\}/.test(barSrc) && /onClick=\{toggleGrid\}/.test(barSrc),
      'board-toolbar: кнопка точек фона')
    // толщина — в меню самого элемента, и она же становится значением по умолчанию
    expect(/strokeWidth=\{item\.type === 'shape' \|\| item\.type === 'arrow' \? item\.strokeWidth : undefined\}/.test(itemSrc)
      && /onStrokeWidth=\{\(delta\) => \{/.test(itemSrc)
      && /const cur = useBoardStore\.getState\(\)\.items\[id\]/.test(itemSrc)
      && /onClick=\{\(\) => onStrokeWidth\?\.\(1\)\}/.test(itemSrc)
      && /\{strokeWidth\} px/.test(itemSrc),
      'board-item: толщина линии в параметрах фигуры и стрелки + задаёт умолчанию')
    expect(/if \(item\.type === 'shape'\) setShapeTone\(next\)/.test(itemSrc),
      'board-item: выбранный тон фигуры становится тоном следующей фигуры')

    /* ── правка 1231: панель params не должна налезать на объект; внутрь рамки
       должен попадать клик по объектам под ней ── */
    // панель крепится НИЖНЕЙ кромкой к верхней границе элемента. Прежний
    // числовой отступ (`top: -34px` + `top: -34 * uiFx`) ломался, как только
    // панель становилась выше 34 px (степпер толщины, правка 1229) — и она
    // садилась поверх верхней границы фигуры.
    expect(/\.board-item-bar \{[\s\S]{0,400}bottom: calc\(100% \+ 6px \* var\(--fx, 1\)\)/.test(read('src/app/globals.css'))
      && /\.board-item-bar \{[\s\S]{0,900}transform-origin: 0 100%/.test(read('src/app/globals.css'))
      && !/\.board-item-bar \{[\s\S]{0,400}top: -34px/.test(read('src/app/globals.css'))
      && !/top: -34 \* uiFx/.test(itemSrc)
      && /className="board-item-bar"[\s\S]{0,300}style=\{\{ transform: 'scale\(var\(--fx, 1\)\)' \}\}/.test(itemSrc)
      /* (правка 1233) панель обязана быть шире узкого контейнера элемента, иначе
         flex сжимает метку «N px» и она переносится в две строки */
      && /\.board-item-bar \{[\s\S]{0,500}width: max-content;/.test(read('src/app/globals.css'))
      && /className="ui-num[^"]*whitespace-nowrap[^"]*"[\s\S]{0,120}\{strokeWidth\} px/.test(itemSrc),
      'board-item: панель прикреплена нижней кромкой и не сжимается — метка толщины в одну строку')
    // незаполненная рамка не накрывает то, что внутри неё: у корня указатель
    // снят, попасть можно только в штрих (SVG-кольцо, pointer-events: stroke)
    expect(/item\.type === 'shape' && !item\.filled && 'board-item--hollow'/.test(itemSrc),
      'board-item: незаполненная фигура помечается board-item--hollow')
    expect(/const hit = Math\.max\(11 \* uiFx, item\.strokeWidth \* 2\)/.test(itemSrc)
      && /className=\{cn\('board-shape__hit'/.test(itemSrc)
      && /<ellipse cx="50%" cy="50%" rx="50%" ry="50%" strokeWidth=\{hit\}/.test(itemSrc)
      && /<rect x="0" y="0" width="100%" height="100%" strokeWidth=\{hit\}/.test(itemSrc),
      'board-item: у пустой рамки есть кольцо попадания по штриху (для эллипса — эллипс)')
    expect(/\.board-item--hollow \{ pointer-events: none; \}/.test(read('src/app/globals.css'))
      && /\.board-item--hollow \.board-shape \{ pointer-events: none; \}/.test(read('src/app/globals.css'))
      && /\.board-shape__hit rect,\s*\n\.board-shape__hit ellipse \{[\s\S]{0,200}pointer-events: stroke/.test(read('src/app/globals.css'))
      && /\.board-item--hollow \.board-handle \{ pointer-events: auto; \}/.test(read('src/app/globals.css')),
      'board: пустая рамка берёт клик только за штрих, ручки и панель остаются живыми')
    /* геометрия крепления панели: зазор = 6 world-px, умноженный на --fx и зум,
       не зависит от высоты панели и всегда положителен (панель над объектом).
       При старом числовом отступе знак менялся вместе с высотой панели */
    {
      const geo2 = await import('../src/lib/board-geometry.ts')
      for (const u of [0.8, 1, 1.25]) {
        for (const z of [0.1, 0.25, 0.5, 0.8, 1, 1.5, 2, 4]) {
          // мир умножается на zoom; CSS-zoom интерфейса уже учтён в самом --fx
          const gap = 6 * geo2.boardUiFx(z, u) * z
          // нижняя граница: boardUiFx клампится на minZoom 0.2, поэтому на
          // предельном отдалении зазор чуть меньше 6 px — но всегда положительный
          expect(gap >= 2.2 && gap <= 32,
            `board-item: зазор панели ${gap.toFixed(1)} px при zoom ${z} и uiScale ${u}`)
        }
      }
    }

    /* (правка 1227) двойной клик ловит КОРЕНЬ элемента: setPointerCapture
       перенаправляет dblclick на захвативший указатель элемент, и обработчик
       внутри заметки/поля не срабатывал никогда — заметки не редактировались */
    expect(/const \[editing, setEditing\] = useState\(false\)/.test(itemSrc)
      && /onDoubleClick=\{onDoubleClick\}/.test(itemSrc)
      && /editing=\{editing\} setEditing=\{setEditing\}/.test(itemSrc)
      && !/useState\(autoFocus\)/.test(itemSrc),
      'board-item: режим правки живёт на корне — dblclick доходит несмотря на pointer capture')
    // скроллбар и уголок ресайза у полей доски не рисуются вообще
    expect(/\.board-text \{[\s\S]{0,900}resize: none;[\s\S]{0,140}overflow: hidden/.test(read('src/app/globals.css'))
      && /\.board-note__text \{[\s\S]{0,700}overflow: hidden/.test(read('src/app/globals.css'))
      && !/\.board-text \{[\s\S]{0,900}overflow: auto/.test(read('src/app/globals.css')),
      'board: у надписи и заметки нет полосы прокрутки и уголка ресайза')
    /* (правка 1227) readOnly-поле — НЕ «печать»: поле заметки висит в DOM всегда,
       поэтому прежний фильтр глушил Delete, Ctrl+D, стрелки и пробел-пан */
    expect(/function isTypingTarget\([\s\S]{0,500}readOnly/.test(canvasSrc)
      && (canvasSrc.match(/if \(isTypingTarget\(e\.target\)\) return/g) || []).length >= 2
      && !/el\.tagName === 'TEXTAREA' \|\| el\.isContentEditable/.test(canvasSrc),
      'board: фильтру «печатают в поле» не мешает readOnly-поле (Delete работает)')

    // порядок важен: stopPropagation ДО ветки data-nogesture. Иначе клик по полю
    // или кнопке всплывает к канвасу, канвас снимает выделение, тулбар элемента
    // размонтируется до click — кнопки «не работают», объект нельзя выделить при
    // активном инструменте, в текст нельзя написать.
    expect(
      itemSrc.indexOf('e.stopPropagation()') < itemSrc.indexOf("closest('[data-nogesture]')"),
      'board-item: stopPropagation ставится до ветки data-nogesture (иначе тулбар элемента не кликабелен)',
    )
    expect(/board-item-bar__grip/.test(itemSrc) && /className="board-item-bar"(?!\s+data-nogesture)/.test(itemSrc),
      'board-item: у бара есть ручка перемещения, а сам бар не помечен data-nogesture целиком')

    // (правка 1239) расчёт переехал в общий board-send.ts — проверяем там.
    // (правка 1327) стартовый РАЗМЕР вынесен в модуль board-start-size.ts и
    // больше НЕ делится на зум: ширина фиксирована, пропорция — из настоящих пикселей
    expect(/boardStartSize\(\{ containerW: st\.container\.w, ratio \}\)/.test(read('src/lib/board-send.ts'))
      && /ratio = ph\.height \/ ph\.width/.test(read('src/lib/board-send.ts')),
      'board: размер карточки фиксирован (модуль board-start-size), пропорция — из настоящих пикселей картинки')

    expect(/closest\('\.board-item'\)\) return/.test(canvasSrc),
      'board-canvas: событие от элемента доски не считается жестом канваса')

    /* видеоплеер карточки: свой, в теме, играет сразу / по кругу / без звука,
       нативные контролы запрещены (они вне темы и вне масштаба UI) */
    const player = read('src/components/h3/board/board-video.tsx')
    expect(/\n\s+loop\b/.test(player) && /\n\s+muted\b/.test(player) && !/\n\s+controls\b/.test(player),
      'board-video: loop + muted по умолчанию, нативный controls запрещён')
    expect(/videoRef\.current[\s\S]{0,400}\.play\(\)/.test(player),
      'board-video: карточка начинает играть сама при монтаже')
    expect(/onPause=\{\(\) => setPlaying\(false\)\}/.test(player),
      'board-video: пауза держится — состояние читается из события pause, а не из замыкания')
    expect(/<BoardVideoPlayer/.test(itemSrc) && !/<video[\s\S]{0,200}controls/.test(itemSrc),
      'board-item: видео на доске рисуется своим плеером')
    expect(/export const BOARD_VIDEO_PLAY_MIN_PX = 128/.test(read('src/lib/board-media-size.ts'))
      && /const liveVideo = item\.type === 'video'[\s\S]{0,140}pick\.onScreenPx \/ dpr >= BOARD_VIDEO_PLAY_MIN_PX/.test(itemSrc)
      && /item\.type === 'image' \|\| !liveVideo \?/.test(itemSrc)
      && /<BoardVideoPlayer[\s\S]{0,140}src=\{boardMediaUrl\(item\.media\)\}/.test(itemSrc),
      'board-video: мелкая карточка в обзоре показывает постер, поток — с 128 экранных px или при выборе (1457)')
    expect(/\.board-player \{/.test(read('src/app/globals.css'))
      && /var\(--mode, var\(--primary\)\)/.test(read('src/app/globals.css')),
      'board: панель плеера и бегунок одеты в токены темы')
    expect(/\.board-player::after \{[\s\S]{0,500}left: 0;[\s\S]{0,100}right: 0;[\s\S]{0,100}bottom: 0;[\s\S]{0,700}linear-gradient/.test(read('src/app/globals.css'))
      && !/\.board-player__bar \{[^}]*background: linear-gradient/.test(read('src/app/globals.css'))
      && /\.board-player--active::after \{[\s\S]{0,80}opacity: 1/.test(read('src/app/globals.css')),
      'board: градиент плеера лежит на кромке карточки, а не уезжает вместе с панелью контролов')

    /* (правка 1223) панель контролов — только на выбранной карточке, и в ней
       есть ползунок громкости */
    expect(/selected: boolean/.test(player) && /board-player--active/.test(player),
      'board-video: контролы показываются, только когда карточка выбрана кликом')
    expect(/type="range"/.test(player) && /aria-label=\{tt\('Громкость'\)\}/.test(player),
      'board-video: в контролах есть ползунок громкости')
    expect(/\.board-player--active \.board-player__bar \{[\s\S]{0,140}opacity: 1/.test(read('src/app/globals.css'))
      && /opacity: 0;\s*pointer-events: none;/.test(read('src/app/globals.css')),
      'board: контролы скрыты (opacity 0 + pointer-events none), пока карточка не выбрана')

    /* (правка 1223) медиа заполняет карточку целиком, чёрных полос нет.
       (правка 1232) подписи с именем файла над кадром больше нет вовсе: слой у
       нижней кромки налазил на контролы видеоплеера */
    expect(/\.board-card__media \{\s*position: absolute;\s*inset: 0;/.test(read('src/app/globals.css'))
      && !/board-card__label/.test(read('src/app/globals.css'))
      && !/board-card__label/.test(itemSrc),
      'board: у картинок и видео нет подписи-имени поверх кадра (не закрывает контролы)')
    /* (правка 1234) серой рамки вокруг карточки работы на доске быть не должно:
       она превращала кадр в плитку интерфейса */
    expect(!/\.board-card \{[^}]*border: 1px solid var\(--border\)/.test(read('src/app/globals.css'))
      && /\.board-card \{[^}]*border-radius: var\(--r-panel\)/.test(read('src/app/globals.css'))
      && /\.board-card \{[^}]*overflow: hidden/.test(read('src/app/globals.css')),
      'board: у карточки медиа нет серой рамки, скругление и обрезка кадра остались')
    /* ── правка 1255: у выделенного объекта ОДНА рамка и толщина от экранных px ──
       Было две тонкие линии (border 75 % + outline 22 % со сдвигом), а ширина
       1px * --fx на крупном масштабе читалась как волосная. */
    expect(/\.board-frame \{[^}]*border-width: var\(--frame-w/.test(read('src/app/globals.css'))
      && !/\.board-item--selected \.board-frame \{[^}]*(outline-style|outline-width)/.test(read('src/app/globals.css')),
      'board: рамка выделения одна — второй контур outline убран')
    /* ── правка 1293: рамка выделения поверх содержимого карточки ──
       Жалоба юзера: нижний градиент панели плеера (.board-player__bar, z-index:2)
       перекрывает нижнюю кромку рамки. Рамка обязана быть z-index выше панели
       (3), а ручки ресайза — выше рамки (4), иначе рамка режет квадратики ручек. */
    {
      const g1293 = read('src/app/globals.css')
      expect(/\.board-frame \{[^}]*z-index: 3/.test(g1293),
        'board: .board-frame снова без z-index — панель видео снова перекрывает нижнюю кромку рамки (правка 1293)')
      expect(/\.board-player__bar \{[^}]*z-index: 2/.test(g1293),
        'board: у панели плеера пропал z-index:2 — порядок слоёв правки 1293 разъедется')
      expect(/\.board-handle \{[^}]*z-index: 4/.test(g1293),
        'board: ручки ресайза не выше рамки — рамка режет квадратики ручек (правка 1293)')
    }
    expect(/const frameWidth = useBoardStore\(s => boardUiPx\(2, s\.viewport\.zoom, s\.uiScale\)\)/.test(itemSrc)
      && itemSrc.includes("'--frame-w' as string]: `${frameWidth}px`") && itemSrc.includes('<ItemControls>'),
      'board-item: толщина рамки считается от экранных пикселей, а не от world-толщины')
    {
      const geo1255 = await import('../src/lib/board-geometry.ts')
      for (const z of [0.25, 0.5, 1, 1.6, 2.5]) {
        const screenPx = geo1255.boardUiPx(2, z, 1) * z
        /* Толщину Chromium квантует до целого числа world-пикселей, поэтому
           цель ±2 экранных px достигается ближайшим квантом. Главное — линия
           перестаёт быть волосяной на любом зуме. */
        expect(screenPx >= 1.4 && screenPx <= 2.9,
          `board-geometry: при зуме ${z} рамка ~2 экранных px (получено ${screenPx.toFixed(2)})`)
      }
      expect(geo1255.boardUiPx(2, 0.55, 1) * 0.55 > geo1255.boardUiFx(0.55, 1) * 0.55 * 1.5,
        'board-geometry: на крупном виде (zoom < 1) рамка стала вдвое жирнее прежней')
      expect(geo1255.boardUiPx(2, 1, 0.8) * 0.8 > 1.7 && geo1255.boardUiPx(2, 0.4, 0.8) * 0.4 * 0.8 > 1.7,
        'board-geometry: в веб-превью с CSS-zoom 0.8 рамка тоже не тоньше ~2 px')
    }
    expect(/\.board-card__broken \{/.test(read('src/app/globals.css'))
      && /Файл недоступен/.test(itemSrc),
      'board: если файл пропал, карточка честно показывает место вместо кадра')
    expect(/new window\.Image\(\)/.test(itemSrc) && /probe\.src = thumb/.test(itemSrc),
      'board-item: пропорция видео берётся из постера раньше, чем дойдут метаданные потока')
    expect(/useBoardStore\.getState\(\)\.uiScale \|\| 1/.test(itemSrc),
      'board-item: перенос и ресайз делят дельту указателя на масштаб канваса')

    /* нейтральные тона палитры + режим выделения кнопкой на панели */
    expect(/'gray'/.test(read('src/components/h3/board/board-tone.ts'))
      && /'white'/.test(read('src/components/h3/board/board-tone.ts'))
      && /BOARD_TONE_LABELS/.test(read('src/components/h3/board/board-tone.ts')),
      'board-tone: в палитре есть серый и белый, у каждого свотча своя подпись')
    expect(/--board-gray:/.test(read('src/app/globals.css')) && /--board-white:/.test(read('src/app/globals.css')),
      'board: нейтральные тона — токены темы, а не hex в компоненте')
    expect(/'gray' \| 'white'/.test(read('src/lib/board-store.ts')),
      'board-store: BoardTone умеет нейтральные ключи палитры')
    expect(/MousePointer2Icon/.test(read('src/components/h3/board/board-toolbar.tsx'))
      && /drawTool === null && !arrowFromId/.test(read('src/components/h3/board/board-toolbar.tsx')),
      'board-toolbar: режим выделения показан отдельной кнопкой')

    /* конвенция колеса (правка 1221): колесо = ЗУМ к курсору, пан — Shift/горизонталь */
    expect(/if \(e\.shiftKey \|\| Math\.abs\(e\.deltaX\) > Math\.abs\(e\.deltaY\)\)[\s\S]{0,120}panView\([\s\S]{0,80}zoomView\(Math\.exp\(-e\.deltaY/.test(canvasSrc),
      'board-canvas: колесо мыши масштабит доску к курсору, а не панорамит')

    const mediaMod = read('src/components/h3/board/board-media.ts')

    expect(/PHOTO_DND_MIME/.test(mediaMod) && /H3_VIDEO_DND_MIME/.test(mediaMod),
      'board: принимает те же MIME, что зоны референсов, — общий путь приёма из галерей')
    expect(/type=input|&type=\$\{media\.source\}/.test(mediaMod),
      'board: карточка ссылается на файл (output|input), а не на протухший URL')
    const railSrc = read('src/components/h3/board/board-rail.tsx')
    expect(/usePhotoGallery/.test(railSrc) && /useVideoGallery/.test(railSrc),
      'board: рейка источников читает существующие галереи студии, а не свой список')
    /* ── правка 1240: рейка сворачивается как ассистент + масштаб превью ── */
    expect(/railOpen: false/.test(read('src/lib/board-store.ts'))
      && /railOpen: s\.railOpen/.test(read('src/lib/board-store.ts'))
      && /setRailOpen: \(on\)/.test(read('src/lib/board-store.ts')),
      'board-store: рейка по умолчанию свёрнута, выбор пользователя персистится')
    expect(/PreviewSizeSegment/.test(railSrc) && /readPreviewSize\(\)/.test(railSrc) && /savePreviewSize\(size\)/.test(railSrc),
      'board-rail: масштаб превью — общий с галереями сегмент и ключ')
    expect(/if \(!mounted \|\| !railOpen\)/.test(railSrc)
      && /board-rail--collapsed/.test(railSrc)
      && /ChevronLeftIcon/.test(railSrc) && /ChevronRightIcon/.test(railSrc),
      'board-rail: свёрнутая полоска с шевроном (полоска и до hydration стора — дефолт свёрнут)')
    expect(/\.board-rail--collapsed \{[\s\S]{0,120}width: 46px/.test(read('src/app/globals.css')),
      'board: свёрнутая рейка — 46 px, как полоска ассистента')
    const allRailHooksBeforeReturn = railSrc.indexOf('if (!mounted || !railOpen)') > railSrc.indexOf('useCallback(')
    expect(allRailHooksBeforeReturn,
      'board-rail: все хуки стоят ДО раннего return свёрнутого состояния (иначе React #310)')
    /* ── правка 1253: карточки рейки не налазят друг на друга ──
       Превью с height:100% участвовало в расчёте высоты СТРОКИ сетки, а сама
       карточка считалась по aspect-ratio: на крупном масштабе карточка
       оказывалась выше строки и лезла на соседнюю (чужие лица обрезаны
       поперёк). Кадр теперь абсолютный — ряд ровно высоты карточки. */
    expect(/\.board-rail__item img,\s*\.board-rail__item video \{[^}]*position: absolute;[^}]*inset: 0;/.test(read('src/app/globals.css')),
      'board-rail: превью в карточке рейки абсолютное — ряд сетки не ниже карточки')
    expect(/\.board-rail__item \{[^}]*aspect-ratio: 16 \/ 10/.test(read('src/app/globals.css'))
      && /\.board-rail__item \{[^}]*overflow: hidden/.test(read('src/app/globals.css')),
      'board-rail: у карточки рейки осталась своя пропорция 16/10 и обрезка — кадр не меняет геометрию списка')
    // главный фикс: ряд сетки задан ЯВНО (auto-строка короче карточки по aspect-ratio)
    {
      const ps = read('src/lib/preview-size.ts')
      expect(/export function previewGridRowHeight/.test(ps),
        'preview-size: есть расчёт высоты ряда сетки превью')
      const railCss = read('src/components/h3/board/board-rail.tsx')
      expect(/ref=\{listRef\}/.test(railCss) && /gridAutoRows: `\$\{rowHeight\}px`/.test(railCss)
        && /new ResizeObserver\(measure\)/.test(railCss),
        'board-rail: рейка меряет ширину списка и задаёт grid-auto-rows — карточки не налазят')
      // (правка 1259) до гидратации стора списка в DOM нет: замер обязан
      // повториться, когда рейка раскрылась, иначе ряд снова «auto»
      expect(/\[previewSize, railOpen, mounted\]/.test(railCss),
        'board-rail: замер ряда сетки перезапускается при раскрытии рейки (и при растягивании — ResizeObserver)')
      const rail1253 = await import('../src/lib/preview-size.ts')
      // рейка 292 px минус паддинги 10+10 = 272; gap 8 — числа из globals.css
      expect(rail1253.previewGridRowHeight(272, 168, 8) === 170
        && rail1253.previewGridRowHeight(272, 126, 8) === 83
        && rail1253.previewGridRowHeight(272, 84, 8) === 53,
        `preview-size: ряд = ширина колонки × 10/16 (получено ${rail1253.previewGridRowHeight(272, 168, 8)}/${rail1253.previewGridRowHeight(272, 126, 8)}/${rail1253.previewGridRowHeight(272, 84, 8)})`)
      expect(rail1253.previewGridRowHeight(0, 84, 8) === 0 && rail1253.previewGridRowHeight(272, 0, 8) === 0,
        'preview-size: мусорные размеры не дают ряда нулевой высоты')
    }

    /* ── правка 1243: рейка «Источники» обновляется сама по завершении джоба ──
       Раньше человек видел старый список, пока не нажмёт «Обновить»: у
       картинок стор без самослежения, а рейка читала оба списка один раз. */
    expect(/useGalleryRefresh\(\(s\) => s\.version\)/.test(railSrc),
      'board-rail: рейка подписана на общий сигнал «джоб завершился» (gallery-refresh-store)')
    expect(/\[0, 1500, 4000, 8000\]\.map\(\(d\) => setTimeout\(\(\) => void loadPhotos\(\), d\)\)/.test(railSrc),
      'board-rail: картинки перезагружаются серией по задержкам — файл мог ещё дописываться на диск')
    const vghook = read('src/components/h3/use-video-gallery.ts')
    expect(/useGenProgress\(\(s\) => s\.video\.phase\)/.test(vghook) && /refreshVersion/.test(vghook),
      'use-video-gallery: видеосписок рейки следит за фазой генерации и bump сам')
    expect(/useGalleryRefresh\.getState\(\)\.bump\(\)/.test(read('src/hooks/use-video-gen.ts')),
      'gen: завершение джоба шлёт сигнал обновления галереям — на нём и живёт рейка доски')

    /* ── правка 1259: рейка «Источники» — порядок по папкам и фильтр по папке ──
       Пока работы лежали в общей папке, плоского «свежее сверху» хватало. С
       правками 1257–1258 и картинки, и видео пишутся в папку проекта: в списке
       за лимитом рейки (60 карточек) нужная работа переставала попадаться.
       Логика порядка — чистый модуль, поэтому проверяется поведением. */
    {
      const rg = await import('../src/lib/board-rail-groups.ts')
      const items = [
        { filename: 'b2.mp4', subfolder: 'проектB', mtime: 30 },
        { filename: 'a1.png', subfolder: '', mtime: 10 },
        { filename: 'a2.png', subfolder: '', mtime: 20 },
        { filename: 'b1.mp4', subfolder: 'проектB', mtime: 40 },
        { filename: 'inner.mp4', subfolder: 'проектB/сцены', mtime: 5 },
      ]
      const byFolder = rg.railSortByFolder(items)
      expect(byFolder.map((f) => f.filename).join(',') === 'a2.png,a1.png,b1.mp4,b2.mp4,inner.mp4',
        `board-rail-groups: общая папка первая, внутри папки свежие выше — ${byFolder.map((f) => f.filename).join(',')}`)
      expect(rg.railFilterFolder(items, 'проектB').map((f) => f.filename).sort().join(',') === 'b1.mp4,b2.mp4,inner.mp4',
        'board-rail-groups: фильтр по папке включает подпапки — как в «Галерее» (правка 495)')
      expect(rg.railFilterFolder(items, '').length === 5
        && rg.railCountInFolder(items, 'проектB') === 3 && rg.railCountInFolder(items, '') === 5,
        'board-rail-groups: пустой выбор = все работы, счётчик папки считает и подпапки')
      const groups = rg.railGroups(byFolder)
      expect(groups.length === 3 && groups[0].folder === '' && groups[0].items.length === 2
        && groups[1].folder === 'проектB' && groups[1].items.length === 2
        && groups[2].folder === 'проектB/сцены' && groups[2].items.length === 1,
        'board-rail-groups: список разбивается на группы папок под заголовки (подпапка — своя группа)')
      expect(rg.railSortByDate(items)[0].filename === 'b1.mp4' && rg.railSortByDate(items)[4].filename === 'inner.mp4',
        'board-rail-groups: режим «по дате» сохраняет прежнее поведение (свежее сверху)')
      expect(rg.railFolders(items, ['проектC']).join(',') === 'проектB,проектB/сцены,проектC',
        'board-rail-groups: селектор получает и папки сервера, где работ этого типа пока нет')
    }
    expect(/railFilterFolder\(allOfKind, railFolder\)/.test(railSrc)
      && /railSort === 'folder' \? railSortByFolder\(filtered\) : railSortByDate\(filtered\)/.test(railSrc)
      && /sorted\.slice\(0, RAIL_LIMIT\)/.test(railSrc),
      'board-rail: фильтр папки и порядок применяются ДО лимита в 60 карточек')
    expect(/<Select\b/.test(railSrc) && /\{tt\('Все папки'\)\}/.test(railSrc)
      && /board-rail__group/.test(railSrc)
      && /showGroups/.test(railSrc),
      'board-rail: в рейке есть селектор папки (Radix Select), переключатель порядка и заголовки групп')
    expect(/if \(railFolder && !folderOptions\.includes\(railFolder\)\) setRailFolder\(''\)/.test(railSrc),
      'board-rail: фильтр по удалённой или переименованной папке снимается сам')
    expect(/railSort: 'folder'/.test(read('src/lib/board-store.ts'))
      && /railSort: s\.railSort/.test(read('src/lib/board-store.ts'))
      && /railFolder: s\.railFolder/.test(read('src/lib/board-store.ts')),
      'board-store: порядок и выбранная папка рейки — настройки человека, персистятся')

    /* ── правка 1348: лимит — на КАЖДУЮ группу папок, а не на весь список ──
       Старый код рейки резал `sorted.slice(0, 60)` ЦЕЛИКОМ. В порядке «по
       папкам» общей папке достаются первые слоты: при 60+ работах в корне
       (реально: 78 картинок) группы папок отсекались полностью — человек
       выбирал «Все папки» и не видел работы своих папок. */
    {
      const rg = await import('../src/lib/board-rail-groups.ts')
      const many = []
      for (let i = 0; i < 70; i++) many.push({ filename: `root${String(i).padStart(3, '0')}.png`, subfolder: '', mtime: 1000 + i })
      many.push({ filename: 'proj.png', subfolder: 'проект', mtime: 5 })
      many.push({ filename: 'vid.mp4', subfolder: 'проект/сцены', mtime: 6 })
      const sorted = rg.railSortByFolder(many)
      const capped = rg.railCapGroups(sorted, 60)
      expect(capped.length === 3 && capped[0].folder === '' && capped[0].items.length === 60
        && capped[1].folder === 'проект' && capped[1].items.length === 1
        && capped[2].folder === 'проект/сцены' && capped[2].items.length === 1,
        'board-rail-groups: группа папки выживает под лимитом — общая не съедает все 60 слотов')
      expect(capped.flatMap((g) => g.items).length === 62,
        'board-rail-groups: лимит на группу — итог это сумма срезов групп')
    }
    expect(/railCapGroups\(sorted, RAIL_LIMIT\)/.test(railSrc)
      && /cappedGroups\.flatMap\(\(g\) => g\.items\)/.test(railSrc)
      && /railSort === 'folder' \? cappedGroups/.test(railSrc),
      'board-rail: порядок «по папкам» режет лимит на группу; «по дате» — глобально (свежее сверху)')

    /* ── правка 1260: рейку «Источники» можно растянуть ровно вдвое ── */
    expect(/export const RAIL_WIDTH_DEFAULT = 292/.test(read('src/lib/board-store.ts'))
      && /RAIL_WIDTH_MAX = RAIL_WIDTH_DEFAULT \* 2/.test(read('src/lib/board-store.ts'))
      && /Math\.min\(RAIL_WIDTH_MAX, Math\.max\(RAIL_WIDTH_MIN/.test(read('src/lib/board-store.ts')),
      'board-store: пределы ширины рейки — заводская и вдвое больше, clamp в сеттере')
    expect(/railWidth: s\.railWidth/.test(read('src/lib/board-store.ts'))
      && /style=\{\{ width: railWidth \}\}/.test(railSrc)
      && /onMouseDown=\{onResizeStart\}/.test(railSrc) && /board-rail__resizer/.test(railSrc),
      'board-rail: ширина рейки из стора, тянется за левый край (приём панели ассистента)')
    /* (правка 1260) арифметика тяги. Масштаб UI (правка 579) — CSS-zoom на
       documentElement: clientX/innerWidth в экранных px, а `width` в layout-px.
       Живой прогон на 80 %: рейка на «innerWidth − clientX» не двигалась вовсе
       (clamp возвращал минимум), а панель ассистента прыгала с 556 px прямо в
       300 (минимум). Поэтому ширина считается ПРИБАВОЙ к текущей, а ход мыши
       делится на множитель зума. */
    const apSrc = read('src/components/h3/assistant/assistant-panel.tsx')
    expect(/cssW \+ \(startX - ev\.clientX\) \/ factor/.test(railSrc)
      && /cssW > 0 && rectW > 0 \? rectW \/ cssW : 1/.test(railSrc)
      && /ref=\{railRef\}/.test(railSrc),
      'board-rail: тяга рейки учитывает масштаб UI (прибавка к текущей ширине, а не innerWidth − clientX)')
    expect(/cssW \+ \(startX - ev\.clientX\) \/ factor/.test(apSrc)
      && !/setWidth\(window\.innerWidth - ev\.clientX\)/.test(apSrc)
      && /ref=\{panelRef\}/.test(apSrc),
      'assistant-panel: тот же расчёт ширины — панель больше не прыгает к минимуму при первом ходе мыши')
    expect(/\.board-rail \{[^}]*position: relative/.test(read('src/app/globals.css'))
      && /\.board-rail__resizer \{[^}]*cursor: col-resize/.test(read('src/app/globals.css')),
      'globals.css: у рейки есть позиция и ручка ширины с курсором col-resize')
    expect(/\.board-rail__list \{[^}]*flex-direction: column/.test(read('src/app/globals.css'))
      && /\.board-rail__grid \{[^}]*display: grid/.test(read('src/app/globals.css')),
      'globals.css: сетка одна на группу — заголовок папки не занимает ряд высотой с карточку')

    /* ── правка 1249: привязка при переносе (Ctrl) — края, центры, равные отступы ──
       Модуль чистый, поэтому проверяется поведением, а не текстом: ровно те же
       числа, что считает браузер во время перетаскивания. */
    const snap = await import('../src/lib/board-snap.ts')
    expect(snap.SNAP_PX === 9, 'board-snap: порог захвата объявлен в экранных px')
    {
      // карточка 200×100 с левым краем в 305 примагничивает к правому краю соседа (300)
      const r = snap.computeSnap([{ x: 305, y: 500, w: 200, h: 100 }], [{ x: 0, y: 480, w: 300, h: 200 }], 9)
      expect(Math.abs(r.dx + 5) < 1e-9 && r.guides.some((g) => g.axis === 'x' && Math.abs(g.pos - 300) < 1e-9),
        'board-snap: край ведёт край — карточка встаёт вплотную к правому краю соседа')
    }
    {
      // центр в центр по вертикали: своя середина 50, чужая 70 → поправка +20
      const r = snap.computeSnap([{ x: 0, y: 0, w: 100, h: 100 }], [{ x: 500, y: 40, w: 100, h: 60 }], 25)
      expect(Math.abs(r.dy - 20) < 1e-9, 'board-snap: центры выравниваются по вертикали')
    }
    {
      // равные отступы: канал 100..200, ширина группы 40 → центр канала 120..160
      const r = snap.computeSnap([{ x: 124, y: 0, w: 40, h: 40 }],
        [{ x: 0, y: 0, w: 100, h: 40 }, { x: 200, y: 0, w: 100, h: 40 }], 9)
      expect(Math.abs(r.dx - 6) < 1e-9 && r.guides.filter((g) => g.kind === 'gap').length === 2,
        'board-snap: группа встаёт посередине канала — отступы слева и справа равны')
    }
    {
      const r = snap.computeSnap([{ x: 900, y: 900, w: 100, h: 100 }], [{ x: 0, y: 0, w: 100, h: 100 }], 9)
      expect(r.dx === 0 && r.dy === 0 && r.guides.length === 0,
        'board-snap: далеко от соседей магнит молчит (позиция не дёргается)')
    }
    {
      // группа из двух карточек привязывается общим контуром, а не каждой отдельно
      const r = snap.computeSnap([{ x: 306, y: 0, w: 100, h: 100 }, { x: 306, y: 200, w: 200, h: 100 }],
        [{ x: 0, y: 0, w: 300, h: 1200 }], 9)
      expect(Math.abs(r.dx + 6) < 1e-9, 'board-snap: группа ведёт себя как один контур')
    }
    expect(/\(e\.ctrlKey \|\| e\.metaKey\) && drag\.base/.test(read('src/components/h3/board/board-item.tsx'))
      && /computeSnap\(moving, drag\.snapTargets, SNAP_PX \/ \(zoom \* ux\)\)/.test(read('src/components/h3/board/board-item.tsx')),
      'board-item: привязка включается Ctrl/⌘ во время переноса, порог пересчитан из экранных px в world')
    expect(/setSnapGuides\(\[\]\)/.test(read('src/components/h3/board/board-item.tsx')),
      'board-item: направляющие снимаются, как только перенос закончился')
    const store1249 = read('src/lib/board-store.ts')
    expect(/snapGuides: \[\]/.test(store1249) && /setSnapGuides: \(lines\)/.test(store1249)
      && !/snapGuides: s\.snapGuides/.test(store1249),
      'board-store: направляющие — транзиент, в persist доски они не попадают')
    const canvas1249 = read('src/components/h3/board/board-canvas.tsx')
    expect(/<SnapGuides \/>/.test(canvas1249) && /worldToScreen\(a, viewport\)/.test(canvas1249),
      'board-canvas: направляющие рисуются в экранном оверлее — 1 px при любом зуме')
    expect(/\.board-guide \{[\s\S]{0,200}stroke: var\(--mode\)/.test(read('src/app/globals.css')),
      'board: у направляющих цвет вкладки и тонкий штрих')
    const boardView = read('src/components/h3/board-view.tsx')
    expect(/uploadInputFile/.test(boardView),
      'board: файлы с ПК уходят в существующий /api/comfy/upload (ComfyUI input/)')
    expect(/colorVar\(MODE_COLOR\.board\)/.test(boardView),
      'board: цвет вкладки задаётся через --mode (MINIMAL-шапка без ViewHeader)')

    // тема: компоненты доски не красят hex-классами (правило правки 1197),
    // палитра стикеров живёт в токенах --board-*
    const HEXB = /\b(?:text|bg|border|ring|fill|stroke)-\[#[0-9a-fA-F]{3,8}\](?:\/\d+)?/g
    for (const rel of [
      'src/components/h3/board/board-item.tsx',
      'src/components/h3/board/board-canvas.tsx',
      'src/components/h3/board/board-video.tsx',
      'src/components/h3/board/board-toolbar.tsx',
      'src/components/h3/board/board-rail.tsx',
      'src/components/h3/board-view.tsx',
    ]) {
      const hits = strip(read(rel)).match(HEXB) || []
      expect(hits.length === 0, `${rel}: нет hex-акцентов в классах (найдено ${hits.length})`)
    }
    const css = read('src/app/globals.css')
    expect(/--board-a:/.test(css) && /--board-e:/.test(css) && /\.board-canvas \{/.test(css),
      'board: палитра и каркас доски объявлены токенами в globals.css')
    const tone = read('src/components/h3/board/board-tone.ts')
    expect(/var\(--board-/.test(tone) && /var\(--mode\)/.test(tone),
      'board: тон элемента — ключ палитры, цвет даёт тема')

    expect(/id: 'board' as TabType/.test(read('src/components/h3/sidebar.tsx')),
      'sidebar: вкладка «Доска» зарегистрирована')
    expect(/board: BoardView/.test(read('src/app/page.tsx')),
      'page: «Доска» подключена к TAB_CONTENT')

    /* ── правка 1236: «Перегенерация» карточки Доски ──
       Карточка ссылается на файл галереи; у работ студии рядом лежит сайдкар
       .meta.json. Кнопка читает сайдкар, ставит в общую очередь НОВУЮ генерацию
       (тот же тракт useVideoGen + шлюз + сайдкары) и подменяет карточку по done.
       Разрыв любой из связок ниже = «кнопка есть, а перегенерация нет». */
    {
      const page = read('src/app/page.tsx')
      expect(/import \{ BoardRegenBridge \} from '@\/components\/h3\/board\/board-regen-bridge'/.test(page)
        && /<BoardRegenBridge \/>/.test(page),
        'page: мост перегенерации Доски смонтирован глобально (поллинг живёт вне вкладок)')
      const bridge = read('src/components/h3/board/board-regen-bridge.tsx')
      expect(/h3:board-regen/.test(bridge) && /\/api\/comfy\/meta\?path=/.test(bridge),
        'board-regen: мост слушает событие карточки и читает сайдкар')
      expect(/clientToken: token/.test(bridge) && /regen: \{ token, startedAt/.test(bridge),
        'board-regen: задача вяжется с карточкой по clientToken (элемент очереди появляется сразу)')
      expect(/useGenQueue\.subscribe/.test(bridge)
        && /\/api\/comfy\/status\?prompt_id=/.test(bridge)
        && /pickRegenOutput\(s\?\.outputs, photo\)/.test(bridge)
        && /regen: null/.test(bridge),
        'board-regen: по терминальному статусу мост берёт outputs джоба и подменяет/возвращает карточку')
      expect(/onFinishHydration/.test(bridge) && /persist\.hasHydrated\(\)/.test(bridge),
        'board-regen: зачистка осиротевших отметок ждёт hydration обоих сторов (reload посреди прогона сохраняет превью)')
      const itemSrc = strip(read('src/components/h3/board/board-item.tsx'))
      expect(/new CustomEvent\('h3:board-regen', \{ detail: \{ itemId: id \} \}\)/.test(itemSrc)
        && /RotateCcwIcon/.test(itemSrc)
        && /mediaItem\.media\.source === 'output' && !mediaItem\.regen/.test(itemSrc),
        'board-item: кнопка «Перегенерировать» есть только у работ студии и гаснет на время прогона')
      /* ── правка 1256: нет метаданных — нет кнопки ──
         Видео, сохранённые в output не из студии (экспорт монтажки без
         .meta.json, чужие ролики), повторить нельзя; раньше кнопка была
         видна и отвечала тостом-отказом. */
      expect(/function useOutputSidecar/.test(itemSrc)
        && /sidecarCache\.get\(key\)/.test(itemSrc) && /sidecarCache\.set\(key, ok\)/.test(itemSrc)
        && /\/api\/comfy\/meta\?path=/.test(itemSrc),
        'board-item: наличие сайдкара проверяется через API и кэшируется на файл')
      expect(/&& !mediaItem\.regen && hasSidecar/.test(itemSrc),
        'board-item: без метаданных генерации кнопки «Перегенерировать» вовсе нет')
      const hookAt = itemSrc.indexOf('const hasSidecar = useOutputSidecar(')
      const componentAt = itemSrc.indexOf('function BoardItemView(')
      expect(componentAt > 0 && hookAt > componentAt && !/return\s+null/.test(itemSrc.slice(componentAt,hookAt))
        && /const regenProbe = showBar &&/.test(itemSrc),
        'board-item: без раннего return перед хуком, проверка сайдкара только у единственной выделенной карточки')
      const regenAt = itemSrc.indexOf('if (item.regen)')
      // (правка 1316) deps эффекта-проба расширились (noteNatural) — привязка
      // держится за начало списка, а не за точную строку прежних времён
      const probeAt = itemSrc.search(/\}, \[item\.type, thumb, onNatural[^\]]*\]\)/)
      expect(regenAt > 0 && probeAt > 0 && regenAt > probeAt,
        'board-item: оверлей прогона идёт ПОСЛЕ всех хуков MediaBody (иначе React #310)')
      const overlay = read('src/components/h3/board/board-regen-overlay.tsx')
      expect(/\/api\/comfy\/preview\?prompt_id=/.test(overlay) && /i\.clientToken === token/.test(overlay),
        'board-regen: оверлей карточки поллит живое превью своей задачи')
      // (правка 1238) карточка прогона не должна теряться на фоне доски,
      // а индикатор процесса — быть с ноготок (жалоба пользователя со скрина)
      const regenCss = read('src/app/globals.css')
      expect(/\.board-card__regen \{[^}]*background: var\(--surface-2\)/.test(regenCss)
        && !/\.board-card__regen \{[^}]*box-shadow/.test(regenCss),
        'board-regen: фон оверлея светлее доски, но РАМКИ нет — карточка прогона выглядит как остальные (1234, 1251)')
      expect(/className="board-card__regen-spin"/.test(overlay)
        && /\.board-card__regen-spin \{[\s\S]{0,200}color: var\(--mode\)/.test(regenCss)
        && /width: calc\(56px \* var\(--regen-k, 1\)\)/.test(regenCss),
        'board-regen: индикатор процесса крупный (56 px) и окрашен кодом вкладки')
      /* ── правка 1250: кадр прогона ЗАПОЛНЯЕТ карточку, пустых полей нет ──
         Правка 1241 тянула размер карточки под пропорцию превью, но холст
         прогона и готовый файл имеют РАЗНУЮ пропорцию: карточка прыгала, а
         чёрные полосы по бокам всё равно оставались. Теперь cover, а размер
         карточки остаётся размером работы. */
      expect(/\.board-card__regen-media \{[\s\S]{0,900}object-fit: cover/.test(regenCss)
        && /\.board-card__regen-media \{[\s\S]{0,1100}object-position: center/.test(regenCss),
        'board-regen: кадр прогона заполняет карточку — пустых полей по бокам быть не может')
      expect(!/<BoardRegenOverlay[^>]*onNatural/.test(itemSrc) && !/onNatural/.test(overlay),
        'board-regen: карточку больше не тянет под пропорцию превью (прыжок в финале)')
      expect(/onNatural=\{applyNatural\}/.test(itemSrc),
        'board: обычная карточка работы по-прежнему приводит размер к настоящим пикселям файла')
      expect(/--regen-chrome-k: min\(var\(--regen-k, 1\), 1\.2\)/.test(regenCss)
        && /\.board-card__regen-badge \{[\s\S]{0,500}font-size: calc\(12px \* var\(--regen-chrome-k, 1\)\)/.test(regenCss)
        && /\.board-card__regen-foot \{[\s\S]{0,600}font-size: calc\(16px \* var\(--regen-chrome-k, 1\)\)/.test(regenCss)
        && /\.board-card__regen-bar \{[\s\S]{0,200}height: calc\(7px \* var\(--regen-chrome-k, 1\)\)/.test(regenCss),
        'board-regen: плашка, шаги/проценты и полоса масштабируются с карточкой не больше 1.2×')
      /* ── правка 1248: интерфейс прогона масштабируется от ширины карточки ──
         Фиксированные 13 px подписи на карточке 600–900 px выглядели
         микроскопически: коэффициент ставит board-item, им пользуются все
         элементы оверлея. */
      expect(/'--regen-k': uiScale\.toFixed\(3\)/.test(itemSrc)
        && /Math\.max\(0\.75, Math\.min\(2\.6, item\.width \/ 380\)\)/.test(itemSrc),
        'board-item: карточка задаёт коэффициент интерфейса прогона от своей ширины')
      expect((regenCss.match(/var\(--regen-(?:chrome-k|k), 1\)/g) || []).length >= 16,
        'board-regen: плашка, подписи, спиннер и полоса считаются от коэффициента карточки')
      const hook = strip(read('src/hooks/use-video-gen.ts'))
      expect(/params\.clientToken/.test(hook) && /return queueId/.test(hook),
        'use-video-gen: generate() принимает чужой clientToken и возвращает queueId')
      expect(/modsOverride \?\? \(selectedMods/.test(hook) && /params\.refModHint/.test(hook),
        'use-video-gen: снимок ассетов из params важнее текущего выбора UI (повтор с доски)')
      expect(/clientToken\?: string/.test(read('src/lib/comfy/video-config.ts'))
        && /refMods\?: Array<\{ id: string; strength: number \}>/.test(read('src/lib/comfy/video-config.ts')),
        'video-config: поля снимка для перегенерации описаны в типе, а не кастом')
      expect(/regen\?: \{ token: string; startedAt: number \} \| null/.test(read('src/lib/board-store.ts')),
        'board-store: у медиа-элемента есть отметка о прогоне (переживает перезагрузку)')

      try {
        const br = await import('../src/lib/board-regen.ts')
        const PRESETS = new Set(['1920x1080', '854x480'])
        const map = br.mapSidecarToRegenParams
        expect(typeof map === 'function' && typeof br.pickRegenOutput === 'function',
          'board-regen: модуль экспортирует маппер и выбор файла результата')
        const ok = map({
          prompt: 'кошка бежит', seed: 111, generation_mode: 'ref',
          resolution: '1920x1080', final_resolution_mp: 2.07, video_length: 129,
          pipeline: 'full', pass1_steps: 6, sigma_variant: '3step',
          references: [{ type: 'image', path: 'a.png', role: 'identity' }],
          applied_refmods: [{ id: 'm1', strength: 0.5 }],
          loop: true, loop_pad_clips: 2, output_subfolder: 'proj',
        }, { presetResolutions: PRESETS, mods: [{ id: 'm1', strength: 0.5 }], cardAspect: 16 / 9 })
        expect(ok.ok === true && ok.photo === false,
          `board-regen: обычный ref-сайдкар должен маппиться — ${JSON.stringify(ok.reason ?? '')}`)
        expect(ok.params.seed === -1,
          'board-regen: перегенерация ВСЕГДА берёт новый сид (иначе это повтор один в один)')
        expect(ok.params.mode === 'ref' && ok.params.pipeline === 'full'
          && ok.params.videoLength === 129 && ok.params.firstSamplerSteps === 6,
          'board-regen: режим/пайплайн/длины уходят как в оригинале')
        expect(ok.params.resolution === '1920x1080' && ok.params.finalResolution === undefined,
          'board-regen: известный пресет остаётся пресетом (targetDimensions), а не MP-путём')
        expect(ok.params.outputSubfolder === 'proj',
          'board-regen: результат кладётся в ту же папку проекта, что оригинал')
        expect(JSON.stringify(ok.params.refMods) === JSON.stringify([{ id: 'm1', strength: 0.5 }])
          && ok.params.loop === true && ok.params.loopPadClips === 2,
          'board-regen: ассеты и «Зациклено» берутся из сайдкара')
        const ref1 = (ok.params.references ?? [])[0]
        expect(ref1 && ref1.kind === 'image' && ref1.path === 'a.png' && ref1.imageIntent === 'identity',
          'board-regen: референсы маппятся с ролью внешности')
        expect(map({ generation_mode: 'extend', prompt: 'x' }, { presetResolutions: PRESETS, mods: [] }).reason === 'extend',
          'board-regen: продление отказывает явно (у него своя цепочка клипов)')
        expect(map({ prompt: '   ', generation_mode: 'ref' }, { presetResolutions: PRESETS, mods: [] }).reason === 'no-prompt',
          'board-regen: пустой промпт — отказ, а не пустой граф')
        expect(map({ prompt: 'x', generation_mode: 'upscale' }, { presetResolutions: PRESETS, mods: [] }).reason === 'bad-mode',
          'board-regen: не-генерационный сайдкар (апскейл/рефайн/монтаж) — отказ')
        const ph = map({ prompt: 'x', generation_mode: 't2v', photo: 'true' }, { presetResolutions: PRESETS, mods: [] })
        expect(ph.ok === true && ph.photo === true && ph.params.photoMode === true && ph.params.outputSubfolder === '',
          'board-regen: строковый photo:true (старые сайдкары) тоже узнаётся')
        const phFolder = map({ prompt: 'x', generation_mode: 't2v', photo: 'true', output_subfolder: 'proj' }, { presetResolutions: PRESETS, mods: [] })
        expect(phFolder.ok === true && phFolder.params.outputSubfolder === 'proj',
          'board-regen: перегенерация картинки едет в ту же папку, что оригинал (правка 1257)')
        const free = map({ prompt: 'x', generation_mode: 'ref', resolution: '1337x747', final_resolution_mp: 1 }, { presetResolutions: PRESETS, mods: [] })
        expect(free.ok === true && free.params.finalResolution === 1,
          'board-regen: неизвестный размер идёт свободным MP-путём, как «Повторить»')
        const flf = map({ prompt: 'x', generation_mode: 'flf', resolution: '864x480', flf_resolution: '854x480', first_frame: 'f.png', first_frame_width: 1920, first_frame_height: 1080 }, { presetResolutions: PRESETS, mods: [] })
        expect(flf.ok === true && flf.params.resolution === '854x480' && flf.params.firstFrame === 'f.png'
          && flf.params.firstFrameWidth === 1920,
          'board-regen: flf берёт точный номинал и кадры (правка 158)')
        const nested = map({ params: { prompt: 'x', generation_mode: 't2v' } }, { presetResolutions: PRESETS, mods: [] })
        expect(nested.ok === true && nested.params.mode === 't2v',
          'board-regen: старый вложенный формат params:{} тоже раскладывается')
        const out = br.pickRegenOutput([
          { filename: 'Minimax_Studio_extclip_1_a.mp4' },
          { filename: 'a.latent' },
          { filename: 'Minimax_Studio_00002.mp4', subfolder: 'proj' },
        ], false)
        expect(out && out.filename === 'Minimax_Studio_00002.mp4' && out.subfolder === 'proj',
          'board-regen: в карточку берётся итоговое видео, а не extclip-клип и не латент')
        expect(br.pickRegenOutput([{ filename: 'p.png', subfolder: 'photos' }], true)?.filename === 'p.png'
          && br.pickRegenOutput([], false) === null,
          'board-regen: картинка берёт PNG; пустые outputs — null (мост честно скажет про галерею)')
      } catch (e) {
        expect(false, `board-regen.ts не импортируется — ${e instanceof Error ? e.message : e}`)
      }
    }

    /* ── правка 1237: Ctrl+C / Ctrl+X / Ctrl+V на Доске ──
       Буфер живёт в сторе и не должен попадать в persist; вставка перевязывает
       стрелки только внутри вставляемого набора и ставит набор в центр вида. */
    {
      const store = read('src/lib/board-store.ts')
      expect(/copyItems: \(ids,\s*exact\s*=\s*false\)/.test(store) && /cutItems: \(ids\)/.test(store)
        && /pasteItems: \(at\)/.test(store) && /clipboard: \[\]/.test(store),
        'board-store: экшены копирования/вырезания/вставки и буфер в сторе')
      const partialize = (store.match(/function boardSnapshot\(s: BoardState\) \{[\s\S]*?\n\}/) || [''])[0]
      expect(store.includes('partialize: boardSnapshot') && partialize && !/clipboard/.test(partialize),
        'board-store: буфер НЕ сохраняется между сессиями (partialize без clipboard)')
      expect(/JSON\.parse\(JSON\.stringify\(picked\)\)/.test(store),
        'board-store: в буфер кладётся ГЛУБОКИЙ снимок — перенос оригинала не двигает копию')
      const cut = store.slice(store.indexOf('cutItems: (ids) => {'),store.indexOf('pasteItems: (at) => {'))
      expect(/const picked\s*=\s*copySet\(ids,\s*items\)\.filter\([^\n]*!isLocked\(/.test(cut)
        && /copyItems\(picked,\s*true\)\s*get\(\)\.removeItems\(picked\)/.test(cut),
        'board-store: вырезание = снимок незакреплённых объектов в буфер ДО удаления того же набора')
      expect(/fromId: it\.fromId \? byOld\.get\(it\.fromId\) \?\? null : it\.fromId/.test(store)
        && /toId: it\.toId \? byOld\.get\(it\.toId\) \?\? null : it\.toId/.test(store),
        'board-store: у вставленных стрелки связи только с вставленными же концами')
      expect(/PASTE_CASCADE \* \(s\.pasteCounter \+ 1\)/.test(store)
        && /pasteCounter: 0 \}/.test(store),
        'board-store: повторные вставки каскадом, счётчик сбрасывается новым копированием')

      const canvas = read('src/components/h3/board/board-canvas.tsx')
      for (const [key, Cyrillic] of [['c', 'с'], ['x', 'ч'], ['v', 'м']]) {
        expect(new RegExp(`mod && \\(key === '${key}'[\\s\\S]{0,120}'${Cyrillic}'`).test(canvas),
          `board-canvas: Ctrl+${key.toUpperCase()} работает и в русской раскладке`)
      }
      expect(/if \(!st\.selected\.length\) return[\s\S]{0,140}st\.copyItems\(st\.selected\)/.test(canvas),
        'board-canvas: Ctrl+C без выделения не перехватывает системное копирование')
      expect(/if \(!st\.clipboard\.length\) return[\s\S]{0,200}st\.pasteItems\(screenToWorld\(center, st\.viewport\)\)/.test(canvas),
        'board-canvas: вставка ставит набор в центр вьюпорта; пустой буфер отдаётся системной вставке')
      expect(/window\.addEventListener\('paste', onPaste\)/.test(canvas)
        && /e\.clipboardData\?\.files/.test(canvas)
        && /onDropFiles\(Array\.from\(files\), at\)/.test(canvas),
        'board-canvas: картинка/файл из системного буфера заводятся на доску тем же путём, что drop')

      // (дизайн MINIMAL) нижняя строка подсказок убрана; сами клавиши
      // проверяются по коду board-canvas выше, без привязки к тексту.
    }

    /* ── правка 1239: «Отправить на Доску» из галерей и просмотров ──
       Одна общая функция (src/lib/board-send.ts) для всех точек: приём на
       самой доске и отправка из видеогалереи, «Изображений», лайтбокса видео,
       полноэкранного просмотра картинки и окна метаданных. Если точка
       разъедется с хелпером — карточка в одном месте встала бы не по правилам
       (размер/пропорция/каскад), а тост «Показать» повёл бы в никуда. */
    {
      const send = read('src/lib/board-send.ts')
      expect(/export function addMediaToBoard/.test(send)
        && /boardStartSize/.test(send) && /cascade/.test(send)
        && /h3:goto-board/.test(send),
        'board-send: общая отправка на доску (фиксированный размер, каскад, тост с переходом)')
      const boardViewSrc = read('src/components/h3/board-view.tsx')
      expect(/addMediaToBoard\(media, at, \{ silent: true \}\)/.test(boardViewSrc)
        && !/START_MIN_W = /.test(boardViewSrc),
        'board-view: приём на доске делегирует общему хелперу (константы не дублируются)')
      const page1239 = read('src/app/page.tsx')
      expect(/h3:goto-board/.test(page1239) && /gotoBoard/.test(page1239),
        'page: событие h3:goto-board подключено (кнопка «Показать» в тосте)')
      const gridSrc = read('src/components/h3/video-gallery-grid.tsx')
      expect(/На Доску/.test(gridSrc) && /addMediaToBoard\(\{ filename: file\.filename/.test(gridSrc)
        && /onSendToBoard=/.test(gridSrc),
        'video-gallery-grid: пункт меню «На Доску» и кнопка в лайтбоксе видео')
      // (правка 1279) кнопка на карточке теперь в общем photo-gallery, а
      // «На Доску» в полноэкранном просмотре — по-прежнему во вкладке
      const photoSrc = read('src/components/h3/photo-view.tsx') + read('src/components/h3/photo-gallery.tsx')
      expect(/title=\{tt\('Отправить на Доску'\)\}/.test(photoSrc) && /onSendToBoard=/.test(photoSrc),
        'photo-view: «На Доску» на карточке и в полноэкранном просмотре картинки')
      const lb = read('src/components/h3/video-lightbox.tsx')
      expect(/onSendToBoard\?: \(file: VideoFile\) => void/.test(lb) && /\{onSendToBoard && file && \(/.test(lb),
        'video-lightbox: кнопка только когда родитель передаёт колбэк (рефы без кнопки)')
      const rv = read('src/components/h3/ref-viewer-dialog.tsx')
      expect(/onSendToBoard\?: \(\) => void/.test(rv) && /\{onSendToBoard && \(/.test(rv),
        'ref-viewer-dialog: та же условная кнопка для просмотрщика картинок')
      const md = read('src/components/h3/meta-dialog.tsx')
      expect(/addMediaToBoard\(\{ filename, subfolder, source: 'output' \}\)/.test(md),
        'meta-dialog: «На Доску» из окна метаданных')
    }
  }
  // (правка 1224) во вкладке «О программе» настройках сначала сама программа,
  // потом блок обновлений (просьба пользователя)
  {
    const s = read('src/components/h3/settings-dialog.tsx')
    const about = s.indexOf('title={tt("О программе")}')
    const upd = s.indexOf('title={tt("Обновления")}')
    const links = s.indexOf('title={tt("Ссылки автора")}')
    expect(about > 0 && upd > 0 && about < upd && upd < links,
      'settings: порядок секций «О программе» → «Обновления» → «Ссылки автора»')
  }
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
  // (правка 1431) «Частями» — mode:'whole' + windowed:true: длина части
  // должна уходить в теле запроса и в этом сочетании, иначе сервер берёт 5 с.
  expect(/task\.windowed === true\s*\?\s*\{\s*chunkSeconds: task\.chunkSeconds\s*\}/.test(rq),
    'refine-queue: chunkSeconds не уходит при windowed — выбор «длина части» теряется')
  // (правка 1432) desktop-titlebar рендерится в layout раньше I18nBridge, а
  // инициализация i18n живёт в lib/i18n: без импорта шапка зовёт
  // useTranslation() до initReactI18next (предупреждение NO_I18NEXT_INSTANCE).
  const titlebar = read('src/components/h3/desktop-titlebar.tsx')
  expect(/import '@\/lib\/i18n'/.test(titlebar),
    'desktop-titlebar: импортирует @/lib/i18n (i18n готов до useTranslation)')
 const store = read('src/lib/gen-store.ts')
 expect(store.includes('lowVramHeadChunks: 0') && store.includes('boundedTokenChunk: 0') &&
   store.includes("boundedAttention: 'auto'") && store.includes('autoContextWindows: false'),
   'gen-store: дефолты (auto-группы / авто-кусок / bounded auto / авто-окна выкл — 1438)')
 expect(/if \(oldVersion < 20 && state\?\.video && state\.video\.autoContextWindows === true\)[\s\S]{0,180}autoContextWindows: false/.test(store),
   'gen-store: миграция 20 гасит старый заводской default авто-окон')
 const genRouteForWindows = read('src/app/api/comfy/generate/route.ts')
 expect(genRouteForWindows.includes('body.autoContextWindows === true')
   && !genRouteForWindows.includes('body.autoContextWindows !== false'),
   'generate route: отсутствие autoContextWindows теперь = выключено')
 const videoGenHook = read('src/hooks/use-video-gen.ts')
 expect(videoGenHook.includes('params.autoContextWindows === true')
   && !videoGenHook.includes('params.autoContextWindows !== false')
   && read('src/lib/comfy/h3-vram-plan.ts').includes('input.autoWindow === true && input.noSplitting !== true'),
   'авто-окна: хук и VRAM-план не включают их по omission (новый дефолт 1438)')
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
    expect(r.endsWith('/generate/route.ts')
      ? read(r).includes('probeH3References(body, cfg.inputDir)') && read('src/lib/comfy/h3-generation-plan.ts').includes('const seqTokens =')
      : read(r).includes('seqTokens:'),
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
  expect(/const clipTotalFrames = .*extendTotalFrames\(/.test(gen) && /snapUp\(overlap \+ x\) > EXTEND_CLIP_MAX_FRAMES/.test(gen),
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
  // (правка 1409) Слайдер уже управляет стором, сервер и граф готовы — но
  // снимок параметров из вкладки «Генерация» не содержал refinerDetail, и
  // сервер всегда получал 0. Проверяем оба звена до запроса.
  expect(/refinerDetail:\s*v\.refinerDetail/.test(read('src/components/h3/generate-view.tsx')),
    'generate-view: ползунок «Детализация» уходит в снимок параметров')
  expect(/refinerDetail:\s*genMode === 'extend' \? undefined : params\.refinerDetail/.test(read('src/hooks/use-video-gen.ts')),
    'use-video-gen: refinerDetail уходит в запрос /api/comfy/generate')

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
  expect(/version: 20,/.test(genStore), 'gen-store: версия стора не поднята до 20 (правки 1263/1274/1408/1438)')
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
    // (правка 1277) в импорте мог появиться ещё один профиль (OMNI_...) —
    // проверяем список, а не точную строку
    expect(/import \{[^}]*\bALT_DIFFUSION_MODEL\b[^}]*\bDEFAULT_DIFFUSION_MODEL\b[^}]*\} from '\.\/comfy\/model-defaults'/.test(reg),
      'models-config: ALT_DIFFUSION_MODEL не импортируется из model-defaults')

    // (правка 1162) Студия не включает ни одну лору автоматически: в loras-config
    // нет записей с enabled: true, а в сторах — поля силы встроенной лоры.
    expect(!/enabled:\s*true/.test(lorasCfg),
      'loras-config: появилась лора, которую программа включает сама')
    expect((lorasCfg.match(/isRefinerLoraName/g) || []).length >= 2,
      'loras-config: refiner-LoRA фильтруется только в одном месте — она протечёт в Tile/Face/ControlNet')
  }
}

// ── 13и) (правка 1262) 2D-апскейлер латента MiniMax H3 ────────────────────
//      Выбор «3D или 2D» живёт ТОЛЬКО в настройках («Оптимизация»), а узел
//      обязано собирать одно место — общий конструктор latent-upscaler.ts.
//      Класс рассинхрона правок 866/901: у пользователя нет новой версии ноды
//      (апдейт-зип ComfyUI не трогает) или граф пишет вход, которого у ноды нет
//      (ComfyUI 0.44 отвечает HTTP 400 «required input is missing» / IndexError).
//      Поэтому проверки поведенческие: конструктор ИСПОЛНЯЕТСЯ, а схема ноды
//      парсится из вендорного python-файла.
{
  const [UP] = await loadTs('src/lib/comfy/latent-upscaler.ts')
  const PY2D = 'custom nodes/Comfyui_Minimax_h3_latent_Upscaler/nodes/minimax_h3_latent_upscaler_2d.py'
  expect(existsSync(join(ROOT, PY2D)),
    'upscaler: 2D-нода вендорится в «custom nodes» (иначе новый код не доедет через апдейт-зип)')
  const tracked2d = (spawnSync('git', ['ls-files', '--', 'custom nodes/Comfyui_Minimax_h3_latent_Upscaler'],
    { cwd: ROOT, encoding: 'utf8' }).stdout || '').trim()
  expect(tracked2d.length > 0, 'upscaler: вендорная 2D-нода не в git — она не попадёт ни в update.zip, ни в setup.exe')
  const py2d = read(PY2D)

  // имена и пределы из самой ноды
  expect(new RegExp(`class ${UP.UPSCALER_2D_NODE}\\(io\\.ComfyNode\\)`).test(py2d),
    `upscaler: в вендорном файле нет класса ${UP.UPSCALER_2D_NODE} (io.ComfyNode) — конструктор пишет несуществующий class_type`)
  expect(new RegExp(`node_id="${UP.UPSCALER_2D_NODE}"`).test(py2d),
    'upscaler: node_id 2D-ноды не совпадает с тем, что пишет конструктор')
  expect(/_LATENT_UPSCALE_FOLDER = "latent_upscale_models"/.test(py2d),
    'upscaler: 2D-нода читает веса не из latent_upscale_models/ — путь реестра моделей неверен')

  // ── разбор СХЕМЫ входов 2D-ноды ──
  // Важно: входы внутри DynamicCombo.Option ядро разворачивает плоскими именами
  // С ПРЕФИКСОМ РОДИТЕЛЯ (`mode.width`, `temporal_chunking.chunk_frames`) —
  // comfy_api/latest/_io.py: parse_class_inputs + finalize_prefix. Голый
  // `chunk_frames` для этой ноды не существует: ComfyUI отвечает
  // HTTP 400 required_input_missing. Именно это поймал живой прогон на сборке
  // правки 1262, поэтому разбор различает верхние входы и опции комбо и требует
  // от графа префикс.
  const start2d = py2d.search(new RegExp(`^class ${UP.UPSCALER_2D_NODE}\\b`, 'm'))
  const block2d = py2d.slice(start2d)
  const schemaStart = block2d.indexOf('io.Schema(')
  const schemaSrc = block2d.slice(schemaStart, block2d.indexOf('def execute', schemaStart))
  const topInputs = []
  const comboOptions = {}
  {
    // id входа может стоять на следующей строке после `io.X.Input(` — поэтому
    // разбор идёт по позициям матчей и по балансу скобок, а не по строкам.
    const found = [...schemaSrc.matchAll(/io\.[A-Za-z]+(?:\([^)]*\))?\.Input\(\s*"([a-z_0-9]+)"/g)]
      .map((m) => ({ name: m[1], idx: m.index, combo: /^io\.DynamicCombo\.Input\(/.test(m[0]) }))
    const bodyEnd = (idx) => {
      let i = schemaSrc.indexOf('(', idx)
      let depth = 0
      for (; i < schemaSrc.length; i += 1) {
        const c = schemaSrc[i]
        if (c === '(' || c === '[' || c === '{') depth += 1
        else if (c === ')' || c === ']' || c === '}') {
          depth -= 1
          if (depth === 0) return i
        }
      }
      return schemaSrc.length
    }
    const combos = found.filter((f) => f.combo)
      .map((c) => ({ name: c.name, start: c.idx, end: bodyEnd(c.idx) }))
    const owner = (idx) => combos.find((c) => idx > c.start && idx < c.end)
    for (const f of found) {
      const c = owner(f.idx)
      if (!c) topInputs.push(f.name)
    }
    for (const c of combos) {
      comboOptions[c.name] = found.filter((f) => f.idx > c.start && f.idx < c.end).map((f) => f.name)
    }
  }
  expect(topInputs.length >= 9,
    `upscaler: у 2D-ноды разобрано верхних входов ${topInputs.length} (ожидалось >= 9) — разбор схемы сломался`)
  expect(topInputs.includes('sharpness') && topInputs.includes('temporal_chunking'),
    'upscaler: у 2D-ноды не найдены sharpness / temporal_chunking')
  expect((comboOptions.temporal_chunking || []).includes('chunk_frames')
    && (comboOptions.mode || []).includes('width') && (comboOptions.mode || []).includes('height'),
    `upscaler: опции DynamicCombo не разобраны (mode: ${(comboOptions.mode || []).join(',')}; temporal_chunking: ${(comboOptions.temporal_chunking || []).join(',')})`)
  const shDef = Number((block2d.match(/io\.Int\.Input\("sharpness"[\s\S]{0,200}?default=(\d+),\s*min=(\d+),\s*max=(\d+)/) || [, '', '', ''])[1])
  const shMin = Number((block2d.match(/io\.Int\.Input\("sharpness"[\s\S]{0,200}?default=(\d+),\s*min=(\d+),\s*max=(\d+)/) || [, '', '', ''])[2])
  const shMax = Number((block2d.match(/io\.Int\.Input\("sharpness"[\s\S]{0,200}?default=(\d+),\s*min=(\d+),\s*max=(\d+)/) || [, '', '', ''])[3])
  expect(shMin === UP.SHARPNESS_MIN && shMax === UP.SHARPNESS_MAX && shDef === UP.SHARPNESS_DEFAULT,
    `upscaler: пределы резкости в UI (1–6) не равны пределам ноды (default ${shDef}, ${shMin}–${shMax}) — ползунок даст значение вне схемы`)

  // обязательные входы execute() — конструктор обязан писать все из них
  const execArgs = (block2d.match(/def execute\(cls,([\s\S]*?)\)\s*->/) || [, ''])[1]
  const required = execArgs.split(',')
    .map((s) => s.split(':')[0].split('=')[0].trim())
    .filter((s) => /^[a-z_]+$/.test(s))
  expect(required.includes('latent') && required.includes('model_name') && required.includes('mode'),
    'upscaler: не разобрана сигнатура execute 2D-ноды')

  const node3d = UP.latentUpscalerNode({ backend: undefined, latent: ['x', 0], width: 1920, height: 1080 })
  const node2d = UP.latentUpscalerNode({ backend: '2d', sharpness: 4, latent: ['x', 0], width: 1920, height: 1080 })
  // (правка 1263) заводской выбор — 2D, но НЕизвестное/отсутствующее значение
  // обязано остаться на 3D: его чекпоинт лежит в любой установленной студии,
  // 2D-вес скачивается отдельно.
  expect(UP.DEFAULT_BACKEND === '2d',
    'upscaler: DEFAULT_BACKEND не 2d (правка 1263: апскейлер по умолчанию — 2D)')
  expect(UP.normalizeLatentUpscalerBackend(undefined) === '3d' && UP.normalizeLatentUpscalerBackend('') === '3d',
    'upscaler: отсутствующее значение бэкенда обязано давать 3D (его вес есть всегда), а не заводской 2D')
  expect(node3d.class_type === UP.UPSCALER_3D_NODE,
    'upscaler: вызов без бэкенда обязан даватть прежний 3D-узел (безопасный путь)')
  expect(node2d.class_type === UP.UPSCALER_2D_NODE,
    'upscaler: backend 2d не даёт класс 2D-ноды')
  expect(node3d.inputs.model_name === UP.UPSCALER_3D_MODEL && node2d.inputs.model_name === UP.UPSCALER_2D_MODEL,
    'upscaler: имена чекпоинтов в узле не равны константам модуля')
  // 3D: старые и новые версии ноды живут одновременно (переименованный вход)
  expect(node3d.inputs.enable_chunking === true && node3d.inputs.enable_temporal_chunking === true
    && node3d.inputs.force_unload === true,
    'upscaler: 3D-узел обязан слать и enable_chunking, и enable_temporal_chunking (воркфлоу живёт с любой версией ноды)')
  expect(!('sharpness' in node3d.inputs) && !('temporal_chunking' in node3d.inputs)
    && !('temporal_chunking.chunk_frames' in node3d.inputs),
    'upscaler: в 3D-узел ушли входы 2D-ноды — у неё их нет')
  // 2D: обязательные входы + резкость внутри пределов
  for (const k of required) {
    expect(k in node2d.inputs, `upscaler: 2D-узел не пишет обязательный вход ноды ${k} → HTTP 400 required input is missing`)
  }
  const allowedKeys = new Set(topInputs)
  for (const [combo, opts] of Object.entries(comboOptions)) {
    for (const o of opts) allowedKeys.add(`${combo}.${o}`)
  }
  for (const k of Object.keys(node2d.inputs)) {
    expect(allowedKeys.has(k),
      `upscaler: 2D-узел пишет вход ${k}, которого нет в схеме ноды — ComfyUI отвергнет граф (опции DynamicCombo шлются как «комбо.опция»)`
    )
  }
  // Отдельно и прямо: опцию DynamicCombo нельзя слать голым именем. Это и есть
  // регресс правки 1262 (HTTP 400 required_input_missing «chunk_frames»).
  for (const [combo, opts] of Object.entries(comboOptions)) {
    for (const o of opts) {
      expect(!(o in node2d.inputs),
        `upscaler: вход ${o} отправлен без префикса комбо ${combo}. — ядро такого имени не знает, нужен ключ "${combo}.${o}"`)
    }
  }
  expect(node2d.inputs.mode === 'target dimensions' && node2d.inputs['mode.width'] === 1920
    && node2d.inputs['mode.height'] === 1080,
    'upscaler: 2D-узел обязан апскейлить к целевым ПИКСЕЛЬНЫМ размерам (mode.width/height, не латентные единицы)')
  expect(node2d.inputs.temporal_chunking === 'chunked'
    && node2d.inputs['temporal_chunking.chunk_frames'] === UP.UPSCALER_2D_CHUNK_FRAMES,
    'upscaler: 2D-узел не включает время-чанкинг (`temporal_chunking: chunked` + `temporal_chunking.chunk_frames`) — на длинных клипах модель заберёт всю VRAM')
  for (const [bad, good] of [[0, 1], [7, 6], [4.4, 4], ['abc', UP.SHARPNESS_DEFAULT], [undefined, UP.SHARPNESS_DEFAULT]]) {
    const v = UP.clampSharpness(bad)
    expect(v === good, `upscaler: clampSharpness(${String(bad)}) = ${v}, ожидалось ${good}`)
  }
  expect(node2d.inputs.sharpness === 4, 'upscaler: sharpness не доходит до узла')
  expect(UP.normalizeLatentUpscalerBackend('что угодно') === '3d',
    'upscaler: неизвестное значение бэкенда обязано схлопываться в 3D, иначе в граф уйдёт неизвестный class_type')

  // ── реестр моделей: 2D-чекпоинт обязателен и лежит там, где его ищет нода ──
  const reg = read('src/lib/models-config.ts')
  expect(new RegExp(`id: 'upscaler2d'[\\s\\S]{0,700}latent_upscale_models/${UP.UPSCALER_2D_MODEL}`).test(reg),
    'models-config: 2D-чекпоинт не в реестре или путь не совпадает с именем, которое подставляет узел')
  expect(!new RegExp(`id: 'upscaler2d'[\\s\\S]{0,900}optional: true`).test(reg),
    'models-config: upscaler2d снова помечен optional: true — при заводском 2D «Скачать всё» не тянет нужный вес')
  expect(new RegExp(`id: 'upscaler'[\\s\\S]{0,600}latent_upscale_models/${UP.UPSCALER_3D_MODEL}`).test(reg),
    'models-config: имя 3D-чекпоинта в реестре разошлось с константой узла')
  expect(!new RegExp(`id: 'upscaler'[\\s\\S]{0,900}optional: true`).test(reg),
    'models-config: 3D-чекпоинт помечен optional — а он запасной путь и вес прежних работ')

  // ── шаблоны: ни один граф не имеет права зашивать узел в обход конструктора ──
  for (const f of ['src/lib/comfy/minimax-h3-template.ts', 'src/lib/comfy/refine-template.ts',
    'src/lib/comfy/controlnet-template.ts']) {
    const src = read(f)
    expect(!/class_type: 'MinimaxH3LatentUpscaler/.test(src),
      `${f}: в шаблоне снова зашит class_type апскейлера — правка 1262 вынесла форму узла в latent-upscaler.ts`)
    expect(!/minimax_h3_latent_upscaler_3d_fp16\.safetensors/.test(src),
      `${f}: в шаблоне зашито имя чекпоинта 3D — при переключении на 2D граф уедет со старым весом`)
  }
  expect((read('src/lib/comfy/minimax-h3-template.ts').match(/\.\.\.latentUpscalerNode\(\{/g) || []).length >= 2,
    'minimax-h3-template: апскейлер обязан строиться конструктором и в «Генерации», и в «Продлении»')
  expect((read('src/lib/comfy/refine-template.ts').match(/\.\.\.latentUpscalerNode\(\{/g) || []).length >= 4,
    'refine-template: конструктор апскейлера должен стоять во всех четырёх местах (целиком / «Частями» / тайлы; latent-ветка удалена 1435)')
  // Tile Upscale — ЧУЖОЙ узел (Ultimate/MultiScale, свой тракт), его не трогаем
  expect(/MMH3\w*Upscale\w*|MinimaxH3MultiScaleLatentUpscaler/.test(read('src/lib/comfy/tile-upscale-template.ts')),
    'tile-upscale-template: тайловый тракт обязан остаться на своей ноде (правка 1262 его не касается)')

  // ── проводка: настройка → запрос → граф → сайдкар → повтор ──
  const store = read('src/lib/gen-store.ts')
  expect(/latentUpscalerBackend: LatentUpscalerBackend/.test(store) && /latentUpscalerSharpness: number/.test(store),
    'gen-store: поля бэкенда апскейлера и резкости нет в типе стора')
  expect(/latentUpscalerBackend: DEFAULT_BACKEND,/.test(store),
    'gen-store: дефолт бэкенда апскейлера не из общего модуля (правка 1263 — заводской 2D)')
  expect(/latentUpscalerSharpness: SHARPNESS_DEFAULT/.test(store),
    'gen-store: дефолт резкости апскейлера не заводской')
  expect(/version: 20,/.test(store), 'gen-store: версия персиста не поднята до 20 (правки 1263/1274/1408/1438)')
  expect(/if \(oldVersion < 17 && state\?\.video && state\.video\.latentUpscalerBackend === '3d'\)/.test(store),
    'gen-store: нет миграции 17 — старый персист с заводским 3D навсегда останется на 3D')
  expect(/result\.video\.latentUpscalerBackend !== '2d' && result\.video\.latentUpscalerBackend !== '3d'/.test(store),
    'gen-store: миграция не чистит неизвестное значение бэкенда — в граф уедет мусор')
  const settings = read('src/components/h3/settings-dialog.tsx')
  expect(/latentUpscalerBackend: next as LatentUpscalerBackend/.test(settings),
    'settings-dialog: переключатель 3D/2D пропал из «Оптимизации» (по задаче он должен быть ТОЛЬКО там)')
  expect(/min=\{SHARPNESS_MIN\}[\s\S]{0,200}max=\{SHARPNESS_MAX\}/.test(settings),
    'settings-dialog: ползунок резкости 1–6 пропал из «Оптимизации»')
  // во вкладках генерации переключателя быть не должно (требование пользователя)
  for (const f of ['src/components/h3/generate-view.tsx', 'src/components/h3/refine-view.tsx',
    'src/components/h3/extend-view.tsx', 'src/components/h3/controlnet-view.tsx',
    'src/components/h3/photo-view.tsx']) {
    const src = read(f)
    expect(!/patchVideo\(\{ latentUpscaler(Backend|Sharpness)/.test(src),
      `${f}: во вкладке генерации появился переключатель апскейлера — по задаче он только в настройках`)
    expect(/latentUpscalerBackend: v\.latentUpscalerBackend|latentUpscalerBackend: useGenStore/.test(src),
      `${f}: вкладка не читает выбор апскейлера из настроек`)
  }
  for (const f of ['src/hooks/use-video-gen.ts', 'src/lib/pending-meta.ts',
    'src/app/api/comfy/controlnet/route.ts']) {
    const src = read(f)
    expect(/latent_upscaler_backend: normalizeLatentUpscalerBackend\(/.test(src) && /latent_upscaler_sharpness: clampSharpness\(/.test(src),
      `${f}: сайдкар не пишет бэкенд/резкость — «Повторить» соберёт другой тракт молча`)
  }
  expect(read('src/lib/restore-from-meta.ts').includes('latent_upscaler_backend')
    && read('src/lib/board-regen.ts').includes('latent_upscaler_backend'),
    'restore-from-meta / board-regen: повтор не восстанавливает бэкенд апскейлера из сайдкара')
  // битый/отсутствующий чекпоинт 2D не должен ронять прогон: роуты откатываются на 3D
  for (const f of ['src/app/api/comfy/generate/route.ts', 'src/app/api/comfy/refine/route.ts',
    'src/app/api/comfy/controlnet/route.ts']) {
    expect(/modelExists\('upscaler2d'\)/.test(read(f)),
      `${f}: роут не проверяет наличие 2D-чекпоинта — прогон упадёт в середине с ошибкой ComfyUI`)
  }

  // пин ноды: апдейт кода ноды обязан доезжать и до установщика (бандл + суммы)
  const nodesJson = JSON.parse(read('install/nodes.json'))
  const packs = Array.isArray(nodesJson) ? nodesJson : (nodesJson.nodes || [])
  const upPack = packs.find((p) => p.name === 'Comfyui_Minimax_h3_latent_Upscaler')
  expect(upPack && /^[0-9a-f]{40}$/.test(upPack.sha || ''),
    'install/nodes.json: пин Comfyui_Minimax_h3_latent_Upscaler потерян — установщик поставит старую версию ноды')
  const sum = JSON.parse(read('install/checksums.json'))
  expect(sum.files && sum.files['nodes/Comfyui_Minimax_h3_latent_Upscaler.zip'],
    'install/checksums.json: нет суммы зипа ноды апскейлера — check-installer не проверит бандл')
  // Пин в OVERRIDE.txt обязан равняться пинов установщика: вендорный файл и
  // остальная часть паки (её ставит установщик) должны быть ОДНОЙ версии,
  // иначе схема входов и регистрация нод разъедутся на пинах.
  const marker = read('custom nodes/Comfyui_Minimax_h3_latent_Upscaler/OVERRIDE.txt')
  expect(upPack && marker.includes(upPack.sha),
    'upscaler: пин в OVERRIDE.txt не равен install/nodes.json — вендорный файл и остальная часть пака разные версии')
  expect(/## Оверрайд чужой ноды: `Comfyui_Minimax_h3_latent_Upscaler`/.test(read('custom nodes/README.md')),
    'custom nodes/README.md: про оверрайд ноды апскейлера ни слова — правку никто не найдёт')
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
    // (правка 1294) ролики сплэша едут в каждом апдейт-зипе — держим дисциплину
    // размера: переконированный 1080p клип умещается в ~10 МБ (q ~6 Мбит/с).
    const bytes = statSync(join(ROOT, 'public', 'splash-videos', file)).size
    expect(bytes < 15 * 1024 * 1024,
      `splash: ${file} — ${(bytes / 1048576).toFixed(1)} МБ, апдейт-зип раздувается (переконировать, правка 1294)`)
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

  // (правка 1177) Порядок показа — случайный на каждый запуск программы.
  // Ловим классический регресс: перестановку забыли / очередь снова ходит по
  // индексам массива (тогда первая работа всегда одна и та же).
  expect(/function shuffledOrder\(n: number\)/.test(splash), 'splash: есть shuffledOrder()')
  expect(/Math\.random\(\) \* \(i \+ 1\)/.test(splash), 'splash: перестановка — Fisher-Yates с Math.random')
  expect(/const order = shuffledOrder\(SPLASH_CLIPS\.length\)/.test(splash),
    'splash: порядок снимается один раз на монтировании страницы')
  expect(/const next = order\[pos\]/.test(splash) && /indexRef\.current = pos/.test(splash),
    'splash: очередь идёт по перестановке, а не по индексам массива работ')
  expect(/pre\.src = SPLASH_CLIPS\[order\[\(pos \+ 1\) % order\.length\]\]/.test(splash),
    'splash: впрок качается следующий ПО ОЧЕРЕДИ клип')
  expect(/pre\.src = SPLASH_CLIPS\[order\[1 % order\.length\]\]/.test(splash),
    'splash: предзагрузка второго клипа учитывает порядок этого запуска')
  expect(/if \(first !== 0\) \{\s*el\.src = SPLASH_CLIPS\[first\]/.test(splash),
    'splash: первый клип переставляется до play() — подпись автора не разъедется')
  // (правка 1203) Что счётчика очереди («NN / MM · название режима») на заставке
  // больше нет, а подпись автора — в верхнем центре, проверяется выше, там же,
  // где и остальные проверки каркаса UI (срезанными комментариями).
  expect(!/const next = \(indexRef\.current \+ 1\) % SPLASH_CLIPS\.length/.test(splash),
    'splash: старый проход по индексам работ не вернулся')
  // поведенческая часть: тело shuffledOrder вытаскивается из страницы и
  // выполняется — проверяем, что это действительно перестановка и что первый
  // клип меняется от запуска к запуску (иначе «рандом» не работает).
  const orderSrc = (splash.match(/function shuffledOrder\(n: number\): number\[\] \{([\s\S]*?)\n\}/) || [, ''])[1]
  expect(orderSrc.length > 0, 'splash: тело shuffledOrder найдено')
  const shuffled = new Function('n', orderSrc)
  for (const len of [1, 2, 3, 5]) {
    const o = shuffled(len)
    const sorted = [...o].sort((a, b) => a - b)
    expect(o.length === len && sorted.every((v, i) => v === i),
      `splash: shuffledOrder(${len}) должен давать перестановку 0..${len - 1}, получено ${JSON.stringify(o)}`)
  }
  const firsts = new Set(Array.from({ length: 200 }, () => shuffled(clips.length)[0]))
  expect(clips.length < 2 || firsts.size > 1,
    `splash: первый клип не меняется от запуска к запуску (увидено начал: ${[...firsts].join(',')})`)
}

// (13л) (правка 1174) Чистка устаревших файлов студии.
//      apply_update.ps1 выполняется ТОТ, что уже установлен (новый прилетает
//      внутри апдейта), поэтому его шаг 4c сносит старые плитки заставки не у
//      всех. Второй путь, не зависящий от версии апдейтера: pruneObsoleteFiles
//      при каждом запуске — из electron/main.js и из CLI (start.bat).
{
  const mainSrc = read('electron/main.js')
  const batSrc = read('start.bat')
  const splashPage = read('src/app/splash/page.tsx')
  expect(/function\s+pruneObsoleteFiles\s*\(/.test(sync), 'prune: sync_custom_nodes.js содержит pruneObsoleteFiles()')
  expect(/module\.exports\s*=\s*\{[^}]*pruneObsoleteFiles/.test(sync), 'prune: pruneObsoleteFiles экспортируется')
  expect(/const OBSOLETE_FILES\s*=\s*\[/.test(sync), 'prune: есть список OBSOLETE_FILES')
  expect(/pruneObsoleteFiles\(appRoot\)/.test(sync), 'prune: CLI (start.bat) вызывает чистку')
  expect(/require\(['"]\.\.\/scripts\/sync_custom_nodes['"]\)/.test(mainSrc) && /pruneObsoleteFiles/.test(mainSrc),
    'prune: electron/main.js импортирует pruneObsoleteFiles')
  expect(/pruneObsoleteFiles\(APP_ROOT\)/.test(mainSrc), 'prune: electron/main.js вызывает pruneObsoleteFiles(APP_ROOT)')
  expect(/scripts\\sync_custom_nodes\.js/.test(batSrc), 'prune: start.bat запускает sync_custom_nodes.js (значит и чистку)')
  // Шаг 4c обязан остаться: два независимых пути удаления.
  const updater = read('install/apply_update.ps1')
  expect(/Remove-IfExists \(Join-Path \$Root 'public\\splash-videos\\tile_01\.mp4'\)/.test(updater),
    'prune: шаг 4c в apply_update.ps1 на месте')

  const listSrc = (sync.match(/const OBSOLETE_FILES\s*=\s*\[([\s\S]*?)\]/) || [, ''])[1]
  const obsolete = [...listSrc.matchAll(/'([^']+)'/g)].map((m) => m[1])
  expect(obsolete.length >= 8, `prune: OBSOLETE_FILES содержит ${obsolete.length} путей (ожидалось >= 8)`)
  for (const rel of obsolete) {
    expect(!/^(?:ComfyUI|models|user|output|input|custom nodes)\//i.test(rel),
      `prune: ${rel} — путь не должен вести в данные пользователя/ComfyUI`)
    expect(!existsSync(join(ROOT, rel)), `prune: ${rel} всё ещё в репо — удалять его нельзя, он нужен`)
    expect(!splashPage.includes(rel.split('/').pop()),
      `prune: ${rel} упоминается в src/app/splash/page.tsx — чистить живой файл нельзя`)
  }

  // Поведенческий тест: первый запуск удаляет всё, второй — ничего (идемпотентно).
  const stub = mkdtempSync(join(tmpdir(), 'h3-prune-'))
  try {
    for (const rel of obsolete) {
      const abs = join(stub, ...rel.split('/'))
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, 'x')
    }
    const mod = (await import('./sync_custom_nodes.js')).default
    const first = mod.pruneObsoleteFiles(stub)
    const second = mod.pruneObsoleteFiles(stub)
    expect(first.length === obsolete.length,
      `prune: первый прогон удалил ${first.length} из ${obsolete.length} файлов`)
    expect(second.length === 0, 'prune: повторный прогон ничего не удаляет')
    expect(readdirSync(join(stub, 'public', 'splash-videos')).length === 0,
      'prune: после прогона папка splash-videos пуста')
  } catch (err) {
    expect(false, `prune: прогон функции не удался: ${err && err.message ? err.message : err}`)
  } finally {
    rmSync(stub, { recursive: true, force: true })
  }
}

// (13м) (правка 1270) Дубликаты пакетов нод: синк отключает их сам.
//      Юзер кидает в custom_nodes скачанный зип («репозиторий-main»), а такой
//      пакет уже стоит из install/nodes.json. ComfyUI грузит обе папки, класс
//      регистрируется дважды, и побеждает та регистрация, что загрузилась
//      последней. У реального обращения это была августовская ревизия
//      апскейлера с обязательным плоским входом scale: студия шлёт V3-схему
//      (mode + mode.width/mode.height) → HTTP 400 required_input_missing на
//      любой генерации, ролик не стартует. Проверки поведенческие: функция
//      реально исполняется на временном дереве custom_nodes.
{
  expect(/function\s+disableDuplicateNodePacks\s*\(/.test(sync),
    'dup-packs: в sync_custom_nodes.js есть disableDuplicateNodePacks()')
  expect(/disableDuplicateNodePacks\(appRoot, comfyRoot\)/.test(sync),
    'dup-packs: вызов стоит внутри syncStudioNodes — значит и из Electron, и из start.bat')
  expect(/module\.exports\s*=\s*\{[^}]*disableDuplicateNodePacks/.test(sync),
    'dup-packs: функция экспортируется, её исполняет этот гейт')
  expect(/\.disabled/.test(sync) && !/rmSync\(path\.join\(dstRoot/.test(sync),
    'dup-packs: дубль переименовывается в .disabled, а не удаляется')

  const mod = (await import('./sync_custom_nodes.js')).default
  const norm = mod.normalizePackName
  for (const [name, base] of [
    ['Comfyui_Minimax_h3_latent_Upscaler-main', 'comfyui_minimax_h3_latent_upscaler'],
    ['ComfyUI-KJNodes-master', 'comfyui-kjnodes'],
    ['ComfyUI-VideoHelperSuite copy 2', 'comfyui-videohelpersuite'],
    ['comfyui-workflow-encrypt (1)', 'comfyui-workflow-encrypt'],
    ['ComfyUI-H3-NativeAudioLock-master', 'comfyui-h3-nativeaudiolock'],
  ]) {
    expect(norm(name) === base, `dup-packs: нормализация «${name}» → «${norm(name)}», ожидалось «${base}»`)
  }
  // Собственные имена пакетов не должны терять хвост при нормализации, иначе
  // один наш пакет начнёт считаться дублем другого (nodes.json + «custom nodes»).
  const managed = mod.managedPackNames(ROOT)
  expect(managed.size >= 30, `dup-packs: управляемых пакетов найдено ${managed.size} (ожидалось >= 30)`)
  for (const name of managed) {
    expect(norm(name) === name, `dup-packs: имя нашего пакета «${name}» нормализуется в «${norm(name)}» — правила суффиксов слишком широкие`)
  }

  const stub = mkdtempSync(join(tmpdir(), 'h3-duppacks-'))
  try {
    mkdirSync(join(stub, 'custom nodes', 'minimax_studio_loop'), { recursive: true })
    writeFileSync(join(stub, 'custom nodes', 'minimax_studio_loop', '__init__.py'), 'x')
    mkdirSync(join(stub, 'install'), { recursive: true })
    writeFileSync(join(stub, 'install', 'nodes.json'), JSON.stringify([
      { name: 'comfyui-videohelpersuite', repo: 'x/y', sha: 'z'.repeat(40) },
      { name: 'Comfyui_Minimax_h3_latent_Upscaler', repo: 'x/y', sha: 'z'.repeat(40) },
    ]))
    const cn = join(stub, 'ComfyUI', 'custom_nodes')
    const dirs = [
      'comfyui-videohelpersuite',                  // наша папка — не трогать
      'ComfyUI-VideoHelperSuite-main',             // дубль → отключить
      'Comfyui_Minimax_h3_latent_Upscaler',        // наша папка
      'Comfyui_Minimax_h3_latent_Upscaler-main',   // дубль (тот самый случай)
      'ComfyUI-H3-NativeAudioLock-master',         // чужая, не наш пакет
      'ComfyUI-SomeUserNode-2',                    // чужая
      'ComfyUI-MelBandRoFormer-main',              // дубль, но нашей папки нет
      '.hidden-user-folder',                       // скрытая
    ]
    for (const d of dirs) mkdirSync(join(cn, d), { recursive: true })

    const first = mod.disableDuplicateNodePacks(stub, join(stub, 'ComfyUI'))
    expect(first.length === 2 && first.includes('ComfyUI-VideoHelperSuite-main')
      && first.includes('Comfyui_Minimax_h3_latent_Upscaler-main'),
      `dup-packs: первый прогон отключил ${JSON.stringify(first)} (ожидались ровно два дубля)`)
    const left = readdirSync(cn)
    for (const keep of ['comfyui-videohelpersuite', 'Comfyui_Minimax_h3_latent_Upscaler',
      'ComfyUI-H3-NativeAudioLock-master', 'ComfyUI-SomeUserNode-2', 'ComfyUI-MelBandRoFormer-main',
      '.hidden-user-folder']) {
      expect(left.includes(keep), `dup-packs: пропала папка ${keep} — трогать её нельзя`)
    }
    for (const gone of ['ComfyUI-VideoHelperSuite-main', 'Comfyui_Minimax_h3_latent_Upscaler-main']) {
      expect(!left.includes(gone) && left.includes(`${gone}.disabled`),
        `dup-packs: ${gone} не переименована в .disabled — ядро по-прежнему грузит дубль`)
    }
    const second = mod.disableDuplicateNodePacks(stub, join(stub, 'ComfyUI'))
    expect(second.length === 0, `dup-packs: повторный прогон что-то меняет: ${JSON.stringify(second)}`)
    // старая ревизия ноды больше не видна ядру: папка с .disabled пропускается
    expect(readdirSync(cn).filter((d) => d.endsWith('.disabled')).length === 2,
      'dup-packs: отключённых папок должно быть ровно две')
  } catch (err) {
    expect(false, `dup-packs: прогон функции не удался: ${err && err.message ? err.message : err}`)
  } finally {
    rmSync(stub, { recursive: true, force: true })
  }

  // (правка 1271) двойная вложенность <pack>/<pack>/ чистится; легальные подпапки
  // (nodes/) и паки без верхнего __init__.py — нет.
  expect(/function\s+pruneNestedPackCopies\s*\(/.test(sync), 'nested-pack: в sync_custom_nodes.js есть pruneNestedPackCopies()')
  expect(/pruneNestedPackCopies\(comfyRoot\)/.test(sync), 'nested-pack: вызывается из syncStudioNodes')
  expect(/module\.exports\s*=\s*\{[^}]*pruneNestedPackCopies/.test(sync), 'nested-pack: функция экспортируется')
  const stub2 = mkdtempSync(join(tmpdir(), 'h3-nestedpack-'))
  try {
    const cn2 = join(stub2, 'ComfyUI', 'custom_nodes')
    mkdirSync(join(cn2, 'PackA'), { recursive: true })
    writeFileSync(join(cn2, 'PackA', '__init__.py'), 'new')
    mkdirSync(join(cn2, 'PackA', 'PackA'), { recursive: true })
    writeFileSync(join(cn2, 'PackA', 'PackA', '__init__.py'), 'stale')
    mkdirSync(join(cn2, 'PackA', 'nodes'), { recursive: true })
    writeFileSync(join(cn2, 'PackA', 'nodes', 'x.py'), 'keep')
    mkdirSync(join(cn2, 'PackB', 'PackB'), { recursive: true })
    writeFileSync(join(cn2, 'PackB', 'PackB', '__init__.py'), 'нет верхнего __init__')
    const mod2 = (await import('./sync_custom_nodes.js')).default
    const gone = mod2.pruneNestedPackCopies(join(stub2, 'ComfyUI'))
    expect(gone.length === 1 && gone[0].toLowerCase() === 'packa/packa',
      `nested-pack: удалено ${JSON.stringify(gone)} (ожидался только PackA/PackA)`)
    expect(existsSync(join(cn2, 'PackA', 'nodes', 'x.py')), 'nested-pack: легальная подпапка nodes/ пострадала')
    expect(existsSync(join(cn2, 'PackB', 'PackB', '__init__.py')), 'nested-pack: пак без верхнего __init__.py трогать нельзя')
    expect(mod2.pruneNestedPackCopies(join(stub2, 'ComfyUI')).length === 0, 'nested-pack: повторный прогон что-то удаляет')
  } catch (err) {
    expect(false, `nested-pack: прогон не удался: ${err && err.message ? err.message : err}`)
  } finally {
    rmSync(stub2, { recursive: true, force: true })
  }
}

// (13н) (правка 1272) Tiled Diffusion в «Частями»: отдельный режим, а не мёртвый
//      вход. Прежняя правка 481 передавала узлу MMH3SpatialSplitParams вход
//      sync_tiles, которого в паке нет ни в пине, ни в HEAD — ComfyUI лишние
//      входы молча игнорирует, и тумблер «SyncTile» не делал ничего. Настоящий
//      механизм — узел MMH3TiledDiffusion (патч модели, смешивание предсказаний
//      тайлов на каждом шаге), и пак требует при нём НЕ подключать
//      spatial_split_param. Проверки поведенческие: граф реально строится.
{
  const tileSrc = read('src/lib/comfy/tile-upscale-template.ts')
  const routeSrc = read('src/app/api/comfy/tile-upscale/route.ts')
  expect(!/^\s*sync_tiles\s*:/m.test(tileSrc), 'tiled-diff: мёртвый вход sync_tiles убран из шаблона')
  expect(!/syncTiles/.test(routeSrc), 'tiled-diff: роут больше не передаёт syncTiles')
  expect(/class_type: 'MMH3TiledDiffusion'/.test(tileSrc), 'tiled-diff: узел MMH3TiledDiffusion есть в шаблоне')
  expect(/tiledDiffusion/.test(read('src/lib/tile-upscale-target-store.ts')) &&
    /tiledDiffusion: false/.test(read('src/lib/tile-upscale-target-store.ts')),
    'tiled-diff: настройка в сторе есть и по умолчанию выключена')

  const [tileMod] = await loadTs('src/lib/comfy/tile-upscale-template.ts')
  const base = {
    sourceVideo: 'v.mp4', sourceWidth: 480, sourceHeight: 854, sourceFrames: 121,
    targetResolution: 1080, tileSize: 768, overlap: 128,
  }
  const build = (extra) => tileMod.buildTileUpscaleWorkflow({ ...base, ...extra })
  const off = build({})
  const on = build({ tiledDiffusion: true })
  const byClass = (g, c) => Object.values(g).filter((n) => n && n.class_type === c)
  expect(byClass(off, 'MMH3TiledDiffusion').length === 0, 'tiled-diff: в обычном режиме патч-ноды нет')
  expect(byClass(off, 'MMH3SpatialSplitParams').length === 1, 'tiled-diff: обычный режим оставляет spatial split')
  expect(byClass(on, 'MMH3TiledDiffusion').length === 1, 'tiled-diff: при ВКЛ нода MMH3TiledDiffusion ровно одна')
  expect(byClass(on, 'MMH3SpatialSplitParams').length === 0, 'tiled-diff: при ВКЛ узел spatial split из графа убран')
  const upOn = byClass(on, 'MMH3UltimateUpscale')[0]
  const upOff = byClass(off, 'MMH3UltimateUpscale')[0]
  expect(!!upOn && !!upOff, 'tiled-diff: MMH3UltimateUpscale есть в обоих режимах')
  expect(upOn && Array.isArray(upOn.inputs.model) && upOn.inputs.model[0] === 'tu_tiled',
    'tiled-diff: при ВКЛ модель в монолит идёт из tu_tiled (иначе патч не работает)')
  expect(upOff && !(Array.isArray(upOff.inputs.model) && upOff.inputs.model[0] === 'tu_tiled'),
    'tiled-diff: в обычном режиме модель не идёт через tu_tiled')
  expect(upOn && upOn.inputs.spatial_split_param === undefined,
    'tiled-diff: при ВКЛ spatial_split_param не подключён (требование пака)')
  expect(upOff && upOff.inputs.spatial_split_param !== undefined,
    'tiled-diff: в обычном режиме spatial_split_param подключён')
  const td = byClass(on, 'MMH3TiledDiffusion')[0]
  for (const need of ['model', 'method', 'tile_width', 'tile_height', 'tile_overlap']) {
    expect(td && need in td.inputs, `tiled-diff: MMH3TiledDiffusion не передан обязательный вход ${need}`)
  }
  const tw = td ? td.inputs.tile_width : 0
  const ov = td ? td.inputs.tile_overlap : 0
  expect(ov > 0 && ov < tw, `tiled-diff: tile_overlap ${ov} обязан быть >0 и меньше тайла ${tw} (иначе нода падает)`)
  expect(ov >= Math.floor(tw / 4), `tiled-diff: tile_overlap ${ov} меньше четверти тайла ${tw} — предсказания тайлов разъезжаются`)
  expect(td && ['gaussian', 'uniform'].includes(td.inputs.method),
    `tiled-diff: method «${td && td.inputs.method}» вне списка опций ноды`)
}

// (правка 1175) «Ассеты» (RefMod): вендорный пак ComfyUI-MiniMaxH3Mod и графы,
//      которые студия строит поверх него. Смысл блока — словить класс багов
//      правок 866/901 заранее: нода есть в репозитории, но её нет у пользователя
//      (пак не доехал / не в git), ИЛИ студия пишет вход, которого у ноды нет,
//      ИЛИ не пишет тот, который у ноды обязателен. ComfyUI 0.44 за
//      отсутствующий обязательный вход отвечает HTTP 400 «required input is
//      missing» — промпт не стартует вовсе.
//      Проверки поведенческие: граф реально строится импортом refmod-graph.ts,
//      а схема ноды парсится из вендорного nodes.py.
{
  const packDir = 'custom nodes/ComfyUI-MiniMaxH3Mod'
  const packInit = `${packDir}/__init__.py`
  const packNodes = `${packDir}/nodes.py`
  const packCore = `${packDir}/core.py`
  expect(existsSync(join(ROOT, packInit)), `refmod: пак вендорен — есть ${packInit}`)
  const nodesPy = read(packNodes)
  const corePy = read(packCore)
  expect(nodesPy.length > 1000, 'refmod: nodes.py пака непустой')

  // Пак обязан быть в git: без него syncStudioNodes нечего копировать, и у
  // всех обновившихся пользователей вкладка «Ассеты» мертва.
  const tracked = spawnSync('git', ['ls-files', '--', packDir], { encoding: 'utf-8' })
  const trackedFiles = (tracked.stdout || '').trim().split('\n').filter(Boolean)
  expect(tracked.status === 0 && trackedFiles.length >= 15,
    `refmod: в git индексе файлов пака ${trackedFiles.length} (ожидалось >= 15)`)
  const pin = read(`${packDir}/VENDORED.txt`)
  expect(/[0-9a-f]{40}/.test(pin), 'refmod: VENDORED.txt содержит пин (40 hex)')

  // Какие class_type студия вообще пишет в графах ассетов.
  const graphTs = read('src/lib/comfy/refmod-graph.ts')
  const usedClasses = [...new Set([...graphTs.matchAll(/class_type:\s*'([A-Za-z0-9_]+)'/g)].map((m) => m[1]))]
  expect(usedClasses.includes('MiniMaxH3RefModExtract')
    && usedClasses.includes('MiniMaxH3RefModsLoader')
    && usedClasses.includes('MiniMaxH3RefModApply'),
    `refmod: графы используют три ноды пака (найдено: ${usedClasses.join(', ')})`)
  const mappings = (nodesPy.match(/NODE_CLASS_MAPPINGS\s*=\s*\{([\s\S]*?)\n\}/) || [, ''])[1]
  for (const cls of usedClasses) {
    if (cls === 'LoadImage' || cls === 'VHS_LoadVideo' || cls === 'VAELoader') continue
    expect(new RegExp(`['"]${cls}['"]\\s*:\\s*${cls}`).test(mappings),
      `refmod: ${cls} нет в NODE_CLASS_MAPPINGS пака — ComfyUI вернёт missing_node_type`)
    expect(new RegExp(`^class ${cls}\\b`, 'm').test(nodesPy), `refmod: class ${cls} нет в nodes.py`)
  }
  // Папка моделей: нода регистрирует refmods сама, а установщик обязан создать
  // каталог, иначе первая же запись save=true падает.
  expect(/add_model_folder_path\(\s*["']refmods["']/.test(nodesPy), 'refmod: пак регистрирует папку моделей refmods')
  const installPs1 = read('install/install.ps1')
  expect(/refmods/.test(installPs1), 'refmod: install/install.ps1 создаёт models/refmods')

  // ── разбор схемы ноды из исходника пака ──
  function classBlock(cls) {
    const start = nodesPy.search(new RegExp(`^class ${cls}\\b`, 'm'))
    if (start < 0) return ''
    const rest = nodesPy.slice(start)
    const next = rest.slice(1).search(/^class /m)
    return next < 0 ? rest : rest.slice(0, next + 1)
  }

  /** v3-схема (io.Schema): имена входов + обязательность + autogrow. */
  function v3Inputs(block) {
    const req = new Set()
    const opt = new Set()
    // Автослоты вырезаем из текста ДО разбора обычных входов: внутри
    // TemplatePrefix есть свой io.Image.Input("ref_image"), который иначе
    // завёлся бы как отдельный (и якобы обязательный) вход ноды.
    let clean = block
    const autogrow = []
    const agRe = /io\.Autogrow\.Input\(\s*"([a-z_0-9]+)"[\s\S]{0,1500}?prefix="([^"]+)"[\s\S]{0,120}?min=(\d+)[\s\S]{0,120}?max=(\d+)\)\)/g
    let agm
    while ((agm = agRe.exec(block))) {
      autogrow.push({
        group: agm[1], prefix: agm[2], min: Number(agm[3]), max: Number(agm[4]),
        optional: /optional\s*=\s*True/.test(agm[0]),
      })
      clean = clean.slice(0, agm.index) + ' '.repeat(agm[0].length) + clean.slice(agm.index + agm[0].length)
    }
    const starts = [...clean.matchAll(/io\.[A-Za-z]+(?:\([^)]*\))?\.Input\(\s*"([a-z_0-9]+)"/g)]
    for (let i = 0; i < starts.length; i += 1) {
      const m = starts[i]
      const chunk = clean.slice(m.index, i + 1 < starts.length ? starts[i + 1].index : clean.length)
      const name = m[1]
      const isOpt = /optional\s*=\s*True/.test(chunk)
      ;(isOpt ? opt : req).add(name)
    }
    for (const ag of autogrow) (ag.optional ? opt : req).add(ag.group)
    return { req, opt, autogrow }
  }

  /** Классическая INPUT_TYPES: required/optional + слоты-циклы (mod_{i}). */
  function classicInputs(block) {
    const req = new Set()
    const opt = new Set()
    // Дикт-литерал (`required = { "show_info": (...) }`), а не только прямые
    // обращения: в загрузчике show_info объявлен именно так.
    for (const m of block.matchAll(/\n\s*"([a-z_0-9]+)":\s*\(/g)) {
      const before = block.slice(0, m.index)
      const inOptional = before.lastIndexOf('optional') > before.lastIndexOf('required')
      ;(inOptional ? opt : req).add(m[1])
    }
    for (const m of block.matchAll(/required\["([a-z_0-9]+)"\]/g)) req.add(m[1])
    for (const m of block.matchAll(/optional\["([a-z_0-9]+)"/g)) opt.add(m[1])
    const maxSlots = Number((block.match(/MAX_SLOTS\s*=\s*(\d+)/) || [, '0'])[1])
    const loops = [...block.matchAll(/required\[f"([a-z_]+)\{i\}"\]/g)].map((m) => m[1])
    const optLoops = [...block.matchAll(/optional\s*=\s*\{\s*"([a-z_0-9]+)"/g)].map((m) => m[1])
    for (const n of optLoops) opt.add(n)
    if (maxSlots > 0) {
      for (const base of loops) {
        for (let i = 1; i <= maxSlots; i += 1) req.add(`${base}${i}`)
      }
    }
    return { req, opt, autogrow: [], maxSlots }
  }

  const extractSchema = /class MiniMaxH3RefModExtract[\s\S]*?io\.Schema\(/.test(nodesPy)
    ? v3Inputs(classBlock('MiniMaxH3RefModExtract'))
    : { req: new Set(), opt: new Set(), autogrow: [] }
  const applySchema = /class MiniMaxH3RefModApply[\s\S]*?io\.Schema\(/.test(nodesPy)
    ? v3Inputs(classBlock('MiniMaxH3RefModApply'))
    : { req: new Set(), opt: new Set(), autogrow: [] }
  const loaderSchema = classicInputs(classBlock('MiniMaxH3RefModsLoader'))

  expect(extractSchema.req.size >= 10, `refmod: у MiniMaxH3RefModExtract разобрано обязательных входов ${extractSchema.req.size}`)
  expect(loaderSchema.req.size >= 25, `refmod: у загрузчика разобрано обязательных входов ${loaderSchema.req.size} (8 слотов × 3 + show_info)`)
  expect(applySchema.req.size >= 6, `refmod: у MiniMaxH3RefModApply разобрано обязательных входов ${applySchema.req.size}`)

  // ── поведенческая часть: реальные графы студии против схемы пака ──
  const mod = await import('../src/lib/comfy/refmod-graph.ts')

  const checkInputs = (label, inputs, schema) => {
    for (const key of Object.keys(inputs)) {
      if (schema.opt.has(key) || schema.req.has(key)) continue
      const am = key.match(/^([a-z_]+)\.([a-z_]+)_(\d+)$/)
      if (am) {
        const ag = schema.autogrow.find((x) => x.group === am[1] && am[2] === x.prefix.replace(/_$/, ''))
        const idx = Number(am[3])
        expect(!!ag && idx >= ag.min && idx < ag.max,
          `refmod: ${label} пишет автослот ${key}, а в схеме ноды такого нет`)
        continue
      }
      expect(false, `refmod: ${label} пишет вход "${key}", которого нет в схеме ноды пака`)
    }
    for (const need of schema.req) {
      expect(need in inputs, `refmod: ${label} не пишет обязательный вход "${need}" — ComfyUI отклонит промпт`)
    }
  }

  // 0) пустой выбор: ни одного лишнего узла, ссылка прежняя
  const none = mod.insertRefMods(undefined, ['46:11', 0])
  expect(Object.keys(none.nodes).length === 0 && none.condSrc[0] === '46:11',
    'refmod: без ассетов граф не меняется (ни узлов, ни пересылки ссылки)')

  // 1..3 ассета + срез по лимиту + клампы
  const few = mod.insertRefMods([
    { id: 'Наташа', strength: 0.4, copies: 3 },
    { id: 'forest/plate', strength: 2, copies: 0 },
    { id: 'cup', strength: -1, copies: 99 },
  ], ['46:11', 0])
  expect(Object.keys(few.nodes).length === 2, 'refmod: с ассетами добавлено ровно 2 узла (loader + apply)')
  expect(few.condSrc[0] === 'rm_apply' && few.condSrc[1] === 0,
    'refmod: потребители conditioning получают хвост цепочки (rm_apply)')
  const ld = few.nodes.rm_load.inputs
  expect(ld.mod_1 === 'Наташа' && ld.mod_2 === 'forest/plate' && ld.mod_3 === '(none)',
    'refmod: слоты заполняются по порядку, сила <=0 пропускается (нода: 0 skips the mod entirely)')
  expect(ld.mod_4 === '(none)' && ld.mod_8 === '(none)',
    "refmod: пустые слоты = '(none)' (иначе валидатор пака валит промпт)")
  expect(ld.strength_1 === 0.4 && ld.copies_1 === 3 && ld.strength_2 === 1 && ld.copies_2 === 1,
    'refmod: сила и копии клампятся в границы схемы (0..1 и 1..10)')
  checkInputs('rm_load', ld, loaderSchema)
  checkInputs('rm_apply', few.nodes.rm_apply.inputs, applySchema)

  const many = mod.insertRefMods(Array.from({ length: 12 }, (_, i) => ({ id: `a${i}`, strength: 1, copies: 1 })), ['46:11', 0])
  expect(Object.keys(many.nodes).length === 2 && many.nodes.rm_load.inputs.mod_8 === 'a7'
    && many.nodes.rm_load.inputs.mod_1 === 'a0',
    `refmod: больше ${mod.REFMOD_MAX_PER_RUN} ассетов не берётся (лимит = слотам загрузчика)`)

  const wf = mod.buildRefModCreateWorkflow({
    name: 'тест', description: 'd', conceptType: 'identity', mode: 'compressed',
    images: Array.from({ length: 20 }, (_, i) => `img${i}.png`),
    videos: Array.from({ length: 10 }, (_, i) => `vid${i}.mp4`),
    refResolution: 3000, pool: 15, refineSteps: 500, latentFrames: 16,
    multiplier: 3, maxTokens: 5120, imageRefs: 'separate', merge: true,
  })
  expect(extractSchema.req.size > 0, 'refmod: схема MiniMaxH3RefModExtract разобрана')
  checkInputs('rm_extract', wf.rm_extract.inputs, extractSchema)
  const imgKeys = Object.keys(wf.rm_extract.inputs).filter((k) => k.startsWith('refs_image.'))
  const vidKeys = Object.keys(wf.rm_extract.inputs).filter((k) => k.startsWith('refs_video.'))
  expect(imgKeys.length === 16 && vidKeys.length === 8,
    `refmod: автослотов в графе создания ${imgKeys.length} картинок / ${vidKeys.length} видео (потолки ноды 16/8)`)
  expect(wf.rm_extract.inputs.mode === 'Compressed Reference' && wf.rm_extract.inputs.save === true,
    "refmod: режим 'compressed' → 'Compressed Reference', save=true (иначе файла не будет)")
  expect(wf.rm_extract.inputs.ref_resolution === 2048 && wf.rm_extract.inputs.pool_h === 16
    && wf.rm_extract.inputs.pool_w === 16,
    'refmod: ref_resolution и pool клампятся в границы схемы (256..2048, чётные 2..64)')
  expect(wf.rm_extract.inputs.concept_type === 'identity', 'refmod: тип ассета попадает в concept_type')
  // В «Полном» режиме сетка и шаги не нужны, но обязательны — проверим, что они есть.
  const wfFull = mod.buildRefModCreateWorkflow({
    name: 'full', description: '', conceptType: 'background', mode: 'full',
    images: ['a.png'], videos: [], refResolution: 1024, pool: 16, refineSteps: 0,
    latentFrames: 16, multiplier: 1, maxTokens: 0, imageRefs: 'stack',
  })
  checkInputs('rm_extract(full)', wfFull.rm_extract.inputs, extractSchema)
  expect(wfFull.rm_extract.inputs.mode === 'Full Reference', "refmod: режим 'full' → 'Full Reference'")
  expect(mod.conceptTypeForKind('person') === 'identity'
    && mod.conceptTypeForKind('location') === 'background'
    && mod.conceptTypeForKind('object') === 'generic',
    'refmod: типы ассетов маппятся в concept_type пака')

  // (правка 1176) Подсказка из описаний ассетов, которую студия дописывает в
  // промпт. Тегов у RefMod нет, это единственный текстовый канал — и он обязан
  // совпадать с форматом пакового prompt_hint, иначе мы изобретаем свой синтаксис,
  // который модель не учила.
  const hintStr = mod.refModPromptHint([
    { conceptType: 'identity', description: 'рыжая женщина, тату на шее' },
    { conceptType: 'background', description: '   ' },
    { conceptType: '', description: 'медленный поворот к камере' },
  ])
  expect(hintStr === 'identity: рыжая женщина, тату на шее; generic: медленный поворот к камере',
    `refmod: подсказка склеена как у пака (пустое описание пропускается, пустой тип → generic): ${JSON.stringify(hintStr)}`)
  expect(/parts\.append\(f"\{mod\.concept_type\}: \{mod\.description\}"\)/.test(nodesPy)
    && /return "; "\.join\(parts\)/.test(nodesPy),
    'refmod: формат подсказки сверен с _prompt_hint вендорного пака (концепт: описание, через «; »)')
  expect(mod.appendRefModHint('промпт ', '') === 'промпт ',
    'refmod: пустая подсказка оставляет промпт нетронутым (даже пробелы по краям)')
  expect(mod.appendRefModHint('промпт', 'identity: x') === 'промпт\n\nidentity: x',
    'refmod: подсказка уходит отдельной строкой (не склеивается со словом промпта)')
  const refineTpl = read('src/lib/comfy/refine-template.ts')
  expect(/refModHintText\?: string/.test(refineTpl) && /if \(modHint\) prompt \+=/.test(refineTpl),
    'refmod: refine-шаблон принимает подсказку и дописывает её в conditioning-промпт')
  const refineRouteSrc = read('src/app/api/comfy/refine/route.ts')
  expect((refineRouteSrc.match(/refModHintText/g) || []).length >= 4,
    'refmod: refine-роут передаёт подсказку в оба тракта (целый/частями)')
  const genRouteSrc = read('src/app/api/comfy/generate/route.ts')
  expect(/body\.prompt = appendRefModHint\(body\.prompt, resolvedMods\.hint\)/.test(genRouteSrc),
    'refmod: генерация дописывает подсказку в body.prompt')

  // (правка 1176) Повтор ассета — свойство ассета, а не прогона: ручка живёт в
  // карточке/диалоге правки и в диалоге создания, в панели референсов её быть не
  // должно (лишний рычаг в списке = шум), и сервер берёт copies из индекса.
  const stripSrc = read('src/components/h3/refmod-strip.tsx')
  expect(!/setCopies\(/.test(stripSrc) && !/copies/.test(stripSrc),
    'refmod: в панели референсов больше нет ручки повтора')
  const assetsViewSrc = read('src/components/h3/assets-view.tsx')
  const createDlgSrc = read('src/components/h3/asset-create-dialog.tsx')
  expect(/patchAsset\(editAsset\.id, \{[\s\S]{0,200}copies,/.test(createDlgSrc),
    'refmod: повтор правится в редакторе ассета (общий диалог создания/правки)')
  expect(/<AssetCreateDialog[\s\S]{0,300}editAsset=\{editing\}/.test(assetsViewSrc)
    && !/function AssetEditDialog/.test(assetsViewSrc),
    'refmod: у ассета ОДИН редактор — диалог создания в режиме editAsset, а не вторая форма')

  // ── (правка 1204) рецепт сборки: редактор обязан показать и пересобрать ──
  // Без сохранённого рецепта «из чего собран ассет» не знает никто: пак пишет в
  // заголовок .safetensors только name/kind/concept_type/description/mode.
  // Значит состав и настройки обязано хранить приложение — и честно говорить,
  // когда их нет (ассеты, собранные до правки, и чужие файлы).
  const recipeSrc = read('src/lib/refmod-recipe.ts')
  expect(/export function normalizeAssetRecipe\(/.test(recipeSrc)
    && /export const REFMOD_INPUT_MAX_IMAGES = 16/.test(recipeSrc)
    && /export const REFMOD_INPUT_MAX_VIDEOS = 8/.test(recipeSrc),
    'refmod: рецепт и его потолки вынесены в чистый src/lib/refmod-recipe.ts')
  const cfgRecipe = read('src/lib/refmod-config.ts')
  expect(/normalizeAssetRecipe,/.test(cfgRecipe) && /recipe\?: AssetRecipe/.test(cfgRecipe)
    && /recipeSplit = splitRecipe\(entry\?\.recipe\)/.test(cfgRecipe)
    && /recipe: recipeSplit\.recipe,\n\s*recipeMissing: recipeSplit\.missing,/.test(cfgRecipe),
    'refmod: индекс хранит рецепт, а listRefMods отдаёт живые исходники отдельно от пропавших')
  const createRouteNow = read('src/app/api/refmods/create/route.ts')
  expect(/recipe,\n\s*building: !rebuildId,/.test(createRouteNow)
    && /refmodPathById\(rebuildId\)/.test(createRouteNow)
    && /upsertAssetIndex\(id, previous\)/.test(createRouteNow),
    'refmod: роут пишет рецепт, принимает id для пересборки и возвращает индекс при отказе ComfyUI')
  const libStoreSrc = read('src/lib/refmods-store.ts')
  expect(/recipe\?: RefModRecipeView/.test(libStoreSrc) && /id\?: string/.test(libStoreSrc),
    'refmod: клиентский тип видит рецепт и id пересборки')
  expect(/uniq\(req\.images \?\? \[\]\)/.test(libStoreSrc) && /rebuild: Boolean\(req\.id\)/.test(libStoreSrc),
    'refmod: стор смешивает уже загруженные исходники с новыми и различает сборку/пересборку')
  expect(/editAsset\.recipe/.test(createDlgSrc) && /id: editAsset\.id/.test(createDlgSrc)
    && /images: existing\.filter\(\(s\) => !s\.isVideo\)\.map\(\(s\) => s\.name\)/.test(createDlgSrc),
    'refmod: редактор подставляет состав из рецепта и шлёт его вместе с id')
  expect(/recipeMissing\?\.join/.test(createDlgSrc) && /программа не запоминала/.test(createDlgSrc),
    'refmod: редактор честно говорит и про отсутствующий рецепт, и про пропавшие из input/ исходники')
  expect(/recipeMissing\?: string\[\]/.test(libStoreSrc) && /recipeMissing\?: string\[\]/.test(cfgRecipe),
    'refmod: пропавшие исходники доезжают до клиента отдельным полем, а не молча исчезают')

  // ── (правка 1309) папки библиотеки «Ассеты» ──
  // Папка = подкаталог models/refmods, id ассета = относительный путь. Если
  // перестанет сходиться хотя бы одно звено (walk по подпапкам, переезд
  // индекса, rewrite id в выборе), пользователь теряет ассеты при переносе.
  const folderRoute = read('src/app/api/refmods/route.ts')
  const selFolderSrc = read('src/lib/refmod-selection-store.ts')
  expect(/export async function POST\(req: NextRequest\)/.test(folderRoute)
    && /action === 'create'/.test(folderRoute) && /action === 'rename'/.test(folderRoute)
    && /action === 'delete'/.test(folderRoute) && /action === 'move'/.test(folderRoute),
    'refmod: роут /api/refmods потерял операции над папками (create/rename/delete/move) — правка 1309')
  expect(/moveRefModToFolder\(/.test(folderRoute) && /renameRefModFolder\(/.test(folderRoute)
    && /deleteRefModFolder\(/.test(folderRoute),
    'refmod: роут должен двигать файлы через refmod-config, а не через свои fs-сниппеты (правка 1309)')
  expect(/export function moveRefModToFolder\(/.test(cfgRecipe) && /export function renameRefModFolder\(/.test(cfgRecipe)
    && /export function deleteRefModFolder\(/.test(cfgRecipe) && /export function normalizeFolderPath\(/.test(cfgRecipe),
    'refmod: механика папок обязана жить в src/lib/refmod-config.ts (правка 1309)')
  expect(/folder: path\.dirname\(relPath\)/.test(cfgRecipe)
    && /folder: path\.dirname\(entry\.id\)/.test(cfgRecipe),
    'refmod: listRefMods перестал отдавать поле folder — UI папок ослеп (правка 1309)')
  expect(/folder: string/.test(libStoreSrc) && /async folderOp\(action, arg\)/.test(libStoreSrc),
    'refmod: клиентский тип/стор потеряли folder и folderOp (правка 1309)')
  expect(/export const REFMOD_DND_MIME = 'application\/x-h3-refmod'/.test(assetsViewSrc)
    && /draggable/.test(assetsViewSrc) && /setData\(REFMOD_DND_MIME/.test(assetsViewSrc)
    && /folderOp\('move'/.test(assetsViewSrc) && /getData\(REFMOD_DND_MIME\)/.test(assetsViewSrc),
    'refmod: drag&drop карточки в папку сломан — карточка не draggable или плитка не принимает MIME (правка 1309)')
  expect(/renameIds:\s*\(map\)/.test(selFolderSrc) && /renameIds\(\{/.test(assetsViewSrc),
    'refmod: переезд/переименование папки перестало переписывать id в выборе вкладок — ассет выпадет из генерации (правка 1309)')
  const relm1309 = read('scripts/release.mjs')
  expect(/refmod-folders-test\.mjs/.test(relm1309),
    'release: офлайн-тест папок «Ассетов» выпал из шагов verify (правка 1309)')
  try {
    // выход за models/refmods запрещён и в путях папок: нормализация обязана
    // резать «..» иabs-пути, а moveRefModToFolder — брать путь только через
    // refmodPathById (единственная защита от выхода из каталога).
    expect(/refmodPathById\(id\)/.test(cfgRecipe.match(/export function moveRefModToFolder[\s\S]*?\n}/)?.[0] ?? ''),
      'refmod: moveRefModToFolder обязан брать путь через refmodPathById (правка 1309)')
    expect(!/\.\.\//.test('a/b') && /segs\.length > 4/.test(cfgRecipe),
      'refmod: normalizeFolderPath потерял ограничение глубины (правка 1309)')
  } catch (e) {
    expect(false, `refmod: проверка папок не прошла: ${e instanceof Error ? e.message : e}`)
  }
  // Поведенческая проверка нормализации: границы и чистка имён исполняются, а не
  // ищутся текстом — ровно те же числа уходят и в воркфлоу нody, и в индекс.
  try {
    const rm = await import('../src/lib/refmod-recipe.ts')
    const long = 'б'.repeat(400) + '.png'
    const rec = rm.normalizeAssetRecipe({
      images: ['a.png', '../evil.png', '', long],
      videos: ['v.mp4'],
      mode: 'full',
      refResolution: 99999, pool: 999, refineSteps: 99999, latentFrames: 9999, maxTokens: 9999999,
      imageRefs: 'stack', merge: true,
    })
    expect(rec && rec.images.length === 3 && rec.images[0] === 'a.png' && rec.images[1] === 'evil.png'
      && rec.images[2].length <= 300
      && rec.refResolution === 2048 && rec.pool === 64 && rec.refineSteps === 2000
      && rec.latentFrames === 128 && rec.maxTokens === 200000
      && rec.mode === 'full' && rec.imageRefs === 'stack' && rec.merge === true,
      `refmod: normalizeAssetRecipe чистит имена и клампит настройки (${JSON.stringify(rec)})`)
    const many = rm.normalizeAssetRecipe({ images: Array.from({ length: 40 }, (_, i) => `i${i}.png`) })
    expect(many.images.length === rm.REFMOD_INPUT_MAX_IMAGES,
      `refmod: картинок в рецепт берётся не больше ${rm.REFMOD_INPUT_MAX_IMAGES} (получено ${many.images.length})`)
    expect(rm.normalizeAssetRecipe({ images: ['x.png'] })
      .videos.length === 0
      && rm.normalizeAssetRecipe({ images: [], videos: [] }) === null
      && rm.normalizeAssetRecipe(null) === null
      && rm.normalizeAssetRecipe('мусор') === null,
      'refmod: пустой состав и мусор дают null — пересобирать нечего')
    const round = rm.normalizeAssetRecipe(rec)
    expect(JSON.stringify(round) === JSON.stringify(rec),
      'refmod: рецепт из индекса проходит нормализацию без изменений (пересборка == та же сборка)')
  } catch (e) {
    expect(false, `refmod: refmod-recipe.ts не импортируется — ${e instanceof Error ? e.message : e}`)
  }
  expect(/\bcopies,\n/.test(createDlgSrc) && /setCopies\(n\)/.test(createDlgSrc),
    'refmod: повтор задаётся при создании ассета')
  const selectSrc = read('src/lib/refmod-select.ts')
  expect(/copies: clampAssetCopies\(asset\.copies\)/.test(selectSrc),
    'refmod: сервер подставляет copies из индекса ассета, а не из запроса')
  const createRoute = read('src/app/api/refmods/create/route.ts')
  expect(/copies: clampAssetCopies\(body\.copies\)/.test(createRoute) && /multiplier: 1,/.test(createRoute),
    'refmod: создание пишет повтор в индекс и не использует multiplier ноды')
  const metaPos = genRouteSrc.indexOf('const promptForMeta = body.prompt')
  const hintPos = genRouteSrc.indexOf('appendRefModHint(body.prompt')
  expect(metaPos >= 0 && hintPos > metaPos,
    'refmod: подсказка дописывается ПОСЛЕ capture promptForMeta — «Повторить» не накопит её слоями')
  const conceptList = (corePy.match(/CONCEPT_TYPES\s*=\s*\(([\s\S]*?)\)/) || [, ''])[1]
  for (const c of ['identity', 'background', 'generic']) {
    expect(conceptList.includes(`"${c}"`), `refmod: concept_type "${c}" нет в CONCEPT_TYPES пака`)
  }

  // ── имена ассетов против валидатора пака (_find_mod_path) ──
  // Зерло python-проверки: имя обязано быть относительным, непустым, без диска,
  // без ведущего «/» и без сегментов «..».
  const cfgTs = read('src/lib/refmod-config.ts')
  const sanitizeSrc = (cfgTs.match(/export function sanitizeAssetName\(name: string\): string \{([\s\S]*?)\n\}/) || [, ''])[1]
  expect(sanitizeSrc.length > 0, 'refmod: sanitizeAssetName найден в src/lib/refmod-config.ts')
  const sanitize = new Function('name', sanitizeSrc)
  const packAccepts = (n) => !!n && !/^[a-zA-Z]:/.test(n) && !n.startsWith('/') && !n.split('/').includes('..')
  for (const bad of ['../../etc/passwd', '..', '...', 'C:\\evil', '/abs', '   ', 'имя/../..', 'хвост.', '.']) {
    const got = sanitize(bad)
    expect(packAccepts(got) || got === '',
      `refmod: sanitizeAssetName(${JSON.stringify(bad)}) = ${JSON.stringify(got)} — загрузчик пака такое не примет`)
  }
  expect(sanitize('Наташа  анфас / профиль') === 'Наташа анфас _ профиль',
    'refmod: sanitizeAssetName режет разделители пути, оставляя читаемое имя')

  // ── (правка 1178) ассистент обязан видеть ассеты так же, как референсы ──
  // Инвариант тот же, что у правки 823 для картинок-рефов: ОДИН снимок уходит и
  // в системный промпт, и на провод, лимиты на клиенте и сервере общие, а
  // сервер честно говорит модели, что она НЕ видит.
  const assetRefsSrc = read('src/lib/assistant-refs.ts')
  expect(/export const ASSET_LIMIT = \d+/.test(assetRefsSrc) && /export function buildAssetSet\(/.test(assetRefsSrc),
    'ассистент: есть единый сборщик ассетов (assistant-refs.ts)')
  expect(/trigger: `Asset \$\{out\.length \+ 1\}`/.test(assetRefsSrc),
    'ассистент: ассеты нумеруются отдельно от <Picture N>')
  const streamSrc = read('src/lib/assistant-stream.ts')
  expect(/function getAttachedAssets\(chatMode/.test(streamSrc) && /const assets = getAttachedAssets\(chatMode\)/.test(streamSrc),
    'ассистент: снимок ассетов берётся из живых сторов один раз на ход')
  // (правка 1179) Жалоба: при двух ассетах и НУЛЕ картинок-рефов ассистент
  // ставил в промпт <Picture 1>. Корень — спека FORMAT B выбиралась по режиму
  // формы, а не по факту прикреплённых референсов: её примеры
  // (`<Subject 1> … <Picture 1>`) модель честно копировала, получая противоречие
  // «спека B» + «референсов НЕТ, это FORMAT A».
  expect(/mode === 'ref' && entriesForSpec\.length > 0\s*\n?\s*\?\s*H3_SPEC_B/.test(streamSrc),
    'ассистент: FORMAT B даётся только когда референсы реально прикреплены')
  // Номеров в блоке ассетов быть не должно: «Asset 1 =» читается как тег.
  expect(/АССЕТ «\$\{a\.name\}»/.test(streamSrc) && !/\$\{a\.trigger\} = /.test(streamSrc),
    'ассистент: ассеты названы именами, без «Asset 1 =» (не провоцируем метку)')
  expect(/картинок-референсов в этом прогоне НЕТ/.test(streamSrc),
    'ассистент: при нуле картинок-рефов в блоке есть прямой запрет <Picture N>')
  expect(/buildSystemMessage\(videoVisionOn, chatMode, ac\.signal, refs, assets(, lastUserText)?\)/.test(streamSrc)
    && /\.\.\.\(assets\.length > 0 \? \{ refModAssets: assets \} : \{\}\)/.test(streamSrc),
    'ассистент: один и тот же список ассетов идёт в system-промпт и в payload')
  expect(/\$\{assetsBlock\}/.test(streamSrc) && /ПРИКРЕПЛЁННЫЕ АССЕТЫ/.test(streamSrc),
    'ассистент: в системном промпте есть блок прикреплённых ассетов')
  // Тегов у RefMod нет — модель обязана получить запрет выдумывать <Asset N>.
  expect(/НЕ пиши <Asset 1>|ЗАПРЕЩЕНО писать в промпт <Asset 1>/.test(streamSrc + read('src/app/api/llm/chat/route.ts')),
    'ассистент: блоком запрещены метки <Asset N> (их не понимает H3)')
  const chatRoute = read('src/app/api/llm/chat/route.ts')
  expect(/body\?\.refModAssets as Array</.test(chatRoute), 'ассистент: /api/llm/chat принимает поле refModAssets')
  // (правка 1179) В серверном блоке ассеты тоже называются именами: «[Asset 1]»
  // модель читает как тег и начинает писать <Picture 1>.
  expect(/АССЕТ «\$\{name\}»/.test(chatRoute) && !/\[\$\{trigger\}\]/.test(chatRoute),
    'ассистент: серверный блок ассетов без меткоподобных номеров')
  expect(/assetSpecs\.slice\(0, ASSET_LIMIT\)/.test(chatRoute),
    'ассистент: сервер режет ассеты тем же лимитом, что и клиент')
  expect(/getReferenceDigest\(\{[\s\S]{0,400}kind: previewIsVideo \? 'video' : 'image'/.test(chatRoute),
    'ассистент: превью ассета получает digest так же, как картинка-референс')
  expect(/appendSystemBlock\(messages, assetBlock\)/.test(chatRoute) && /appendSystemBlock\(messages, digestBlock\)/.test(chatRoute),
    'ассистент: блоки контекста добавляются в system одним хелпером')
  // preview идёт от клиента — путь обязан резаться до basename и оставаться в input/
  expect(/String\(a\?\.preview \?\? ''\)/.test(chatRoute)
    && /assetInputDir \+ path\.sep/.test(chatRoute)
    && /path\.resolve\(assetInputDir, previewName\)/.test(chatRoute),
    'ассистент: preview ассета разрешается только внутри ComfyUI input/')
  // (правка 1405) Digest — не гарантия, что модель реально «увидит» ассет:
  // на одном и том же ассете она описала другого персонажа. Теперь к ходу
  // прикрепляется само превью-изображение (при наличии зрения), а модель
  // получает право подробно описывать его как референс — но без тегов.
  expect(/assetPreviewMediaParts\.push\(\{ type: 'image', image: outPath \}\)/.test(chatRoute)
    && /attachAssetPreviewMedia\(messages, assetPreviewMediaParts, previewLabel\)/.test(chatRoute)
    && /llmVisionAvailable\(\)/.test(chatRoute),
    'ассистент: реальные превью ассетов прикрепляются к ходу при доступном зрении')
  expect(/INTERNAL VISUAL CONTEXT — ASSET PREVIEWS/.test(chatRoute)
    && /RefMod has no tags/.test(chatRoute),
    'ассистент: у превью ассетов есть подпись «не референс, без тегов»')
  expect(/описывай видимые признаки ассета/.test(chatRoute)
    && /описывай видимые признаки ассета/.test(streamSrc),
    'ассистент: ассет разрешено подробно описывать как референс (в обоих блоках)')
  expect(/Если картинки-референса нет, а приложен ассет/.test(streamSrc),
    'ассистент: правка без референса, но с ассетом описана без меток <Picture N>')
  expect(/chatMode === 'photo'[\s\S]{0,160}byMode\.photo/.test(streamSrc),
    'ассистент: библиотека ассетов догружается и для фото-чата')

  // Поведенческая часть: ассистентский сборщик ассетов — чистый модуль,
  // импортируем и прогоняем (ловим дырявую нумерацию и «призраков» с силой 0).
  const assetMod = await import('../src/lib/assistant-refs.ts')
  const aset = assetMod.buildAssetSet([
    { id: 'Деревня', name: 'Деревня', assetKind: 'location', description: 'деревня у реки', strength: 1, preview: 'a.jpg' },
    { id: 'Деревня', name: 'дубль', assetKind: 'location', strength: 1 },
    { id: 'Мост', name: '', assetKind: 'object', strength: 0 },
    { id: 'много//слоёв/Имя', name: 'Имя', assetKind: 'person', strength: 0.5 },
    ...Array.from({ length: 20 }, (_, i) => ({ id: `x${i}`, name: `x${i}`, assetKind: 'person', strength: 1 })),
  ])
  expect(aset.length === assetMod.ASSET_LIMIT,
    `ассистент: ассетов в списке ${aset.length}, лимит ${assetMod.ASSET_LIMIT}`)
  expect(aset.map((a) => a.trigger).join(',') === Array.from({ length: assetMod.ASSET_LIMIT }, (_, i) => `Asset ${i + 1}`).join(','),
    `ассистент: нумерация меток без дырок: ${aset.map((a) => a.trigger).join(',')}`)
  expect(!aset.some((a) => a.id === 'Мост'), 'ассистент: ассет с силой 0 в список не попадает')
  expect(!aset.some((a) => a.name === 'дубль'), 'ассистент: дубль ассета не получает вторую метку')
  expect(aset.some((a) => a.id === 'много//слоёв/Имя' && a.name === 'Имя'),
    'ассистент: без описания превью ассет всё равно в списке (имя из title)')

  // (правка 1181) photo-чат: референсы — ТОЛЬКО картинки панели «Изображения»,
  // нумерация компактная, а в режиме «Текст» их вообще быть не должно (иначе
  // ассистент ставит <Picture N>, которого на проводе нет). И наоборот:
  // generate-чат не обязан видеть картинки чужой вкладки.
  const photoInput = {
    mode: 'ref',
    refs: [{ path: 'g.png', name: 'g.png', kind: 'image' }],
    extendImageRefs: [],
    extendSource: null,
    controlnet: { controlType: 'depth', source: null, refImages: [] },
    photo: {
      mode: 'ref',
      refs: [
        { path: 'p1.png', name: 'p1.png', kind: 'image' },
        { path: 'p2.png', name: 'p2.png', kind: 'image' },
      ],
    },
  }
  const pr = assetMod.buildReferenceSet(photoInput, 'photo')
  expect(pr.length === 2 && pr.every((e) => e.kind === 'image')
    && pr.map((e) => e.trigger).join(',') === 'Picture 1,Picture 2',
    `ассистент: photo-референсы — только картинки с компактной нумерацией (${JSON.stringify(pr.map((e) => e.trigger))})`)
  expect(assetMod.buildReferenceSet({ ...photoInput, photo: { mode: 't2v', refs: photoInput.photo.refs } }, 'photo').length === 0,
    'ассистент: в photo-режиме «Текст» референсов нет')
  expect(assetMod.buildReferenceSet(photoInput, 'generate').length === 1,
    'ассистент: generate-чат видит свои референсы, а не картинки вкладки «Изображения»')

  // (правка 1179) Детерминированная подстраховка при вставке: «В промпт» умеет
  // вычистить метки, которых в форме нет. Модель их всё равно иногда лепит,
  // а генерация такой промпт отклоняет.
  const fenceMod = await import('../src/lib/assistant-fence.ts')
  const dirty = 'subject_definitions:\n<Subject 1> is the girl in <Picture 1>\nintegrated_multimodal_description:\n[Shot 1] <Video 1> walks past <Picture 2> .'
  const cleanPrompt = fenceMod.stripDanglingTags(dirty, { Picture: 0, Video: 1, Audio: 0 })
  expect(!cleanPrompt.includes('<Picture 1>') && !cleanPrompt.includes('<Picture 2>'),
    `вставка: висячие <Picture N> вырезаны (${JSON.stringify(cleanPrompt)})`)
  expect(cleanPrompt.includes('<Subject 1>') && cleanPrompt.includes('<Video 1>'),
    'вставка: метки существующих референсов не тронуты')
  expect(!/ \./.test(cleanPrompt) && !/[ \t]{2,}/.test(cleanPrompt),
    `вставка: после вырезки нет « .» и двойных пробелов (${JSON.stringify(cleanPrompt)})`)
  expect(fenceMod.stripDanglingTags('<picture 1> x', { Picture: 0, Video: 0, Audio: 0 }) === 'x',
    'вставка: регистр метки (<picture 1>) не спасает от вырезки')
  expect(fenceMod.stripDanglingTags('<Picture 2> ok', { Picture: 3, Video: 0, Audio: 0 }) === '<Picture 2> ok',
    'вставка: метка реального референса остаётся')

  // ── (правка 1180) превью ассета: отдельная картинка галереи, НЕ вход ассета ──
  // Инвариант, за которым надо следить отдельно: превью не имеет права попасть
  // ни в один узел графа. Как только оно оказывается в images ноды извлечения,
  // «картинка для красоты» начинает влиять на генерацию.
  const cfgSrc2 = read('src/lib/refmod-config.ts')
  expect(/previewSource: string/.test(cfgSrc2) && /previewCrop: AssetCrop \| null/.test(cfgSrc2),
    'превью: индекс хранит оригинал до кропа и рамку (повторный кроп идёт с оригинала)')
  const createRouteSrc = read('src/app/api/refmods/create/route.ts')
  expect(/buildRefModCreateWorkflow\(\{[\s\S]*?images:[^,\n]+,\n\s*videos:[^,\n]+,/.test(createRouteSrc),
    'превью: в воркфлоу извлечения идут images/videos, а не превью')
  const wfCall = (createRouteSrc.match(/buildRefModCreateWorkflow\(\{[\s\S]*?\n {2}\}\)/) || [''])[0]
  expect(wfCall.length > 0 && !wfCall.includes('preview'),
    'превью: в воркфлоу извлечения нет ни одного поля preview (только в индексе)')
  expect(/previewCrop: previewCrop \?\? undefined,/.test(createRouteSrc),
    'превью: creation пишет в индекс preview + оригинал + рамку кропа')
  const patchRoute = read('src/app/api/refmods/route.ts')
  expect(/existsSync\(abs\)/.test(patchRoute) && /Нет этого файла превью/.test(patchRoute),
    'превью: PATCH не принимает имя файла, которого нет в input/')
  // Мёртвый файл превью (чистка input/) не имеет права показываться битой
  // картинкой: listRefMods сверяет пару «показываемый файл / оригинал» с диском.
  expect(/function liveInputFile\(/.test(cfgSrc2) && /previewCrop: shownFile && sourceFile/.test(cfgSrc2),
    'превью: listRefMods проверяет файлы превью на диске и снимает кроп без оригинала')
  const pickerSrc = read('src/components/h3/asset-preview-picker.tsx')
  expect(/applyRefCrop/.test(pickerSrc) && /RefViewerDialog/.test(pickerSrc),
    'превью: кроп переиспользует общий оверлей и загрузку кропа, а не свою реализацию')
  expect(/uploadInputFile\(file\)/.test(pickerSrc), 'превью: выбранная картинка грузится в ComfyUI input/')
  const createDlg = read('src/components/h3/asset-create-dialog.tsx')
  // (правка 1204) Правка ассета переехала в тот же диалог, что и создание:
  // отдельной формы с пикером превью в assets-view больше нет, поэтому пикер,
  // guard’ы портала и отправка рамки кропа проверяются в одном месте.
  expect(/<AssetPreviewPicker value=\{preview\} onChange=\{setPreview\}/.test(createDlg)
    && /onCropEditorChange=\{setCropEditorOpen\}/.test(createDlg)
    && /onInteractOutside=/.test(createDlg),
    'превью: пикер живёт в общем диалоге создания/правки ассета')
  expect(/previewCrop: preview\.previewCrop/.test(createDlg),
    'превью: рамка кропа уезжает на сервер из общего диалога')
  // (правка 1182) Просмотрщик — портал в body, а Radix-модалка выключает
  // pointer-events у body: без явного auto оверлей был виден, но не кликабелен.
  const viewerSrc = read('src/components/h3/ref-viewer-dialog.tsx')
  expect(/className="fixed inset-0 z-\[9999\][^"]*pointer-events-auto/.test(viewerSrc),
    'viewer: оверлей просмотрщика возвращает себе pointer-events (кроп в модалке кликабелен)')

  // Поведенчески: sanitizeInputName и clampAssetCrop — чисто, без fs.
  // (правка 1204) sanitizeInputName переехал в refmod-recipe.ts; читаем оба
  // источника, чтобы проверка не упала, если функция снова сменит прописку.
  const sanSrc = ((read('src/lib/refmod-recipe.ts') + cfgSrc2)
    .match(/export function sanitizeInputName\(name: unknown\): string \{([\s\S]*?)\n\}/) || [, ''])[1]
  expect(sanSrc.length > 0, 'превью: sanitizeInputName найден')
  const san = new Function('name', sanSrc)
  for (const bad of ['../../etc/passwd', 'a\\..\\b.png', '/abs/path.png', '.', '..', 'C:\\x.png']) {
    const got = String(san(bad))
    expect(!got.includes('/') && !got.includes('\\'),
      `превью: sanitizeInputName(${JSON.stringify(bad)}) = ${JSON.stringify(got)} — остался разделитель пути`)
  }
  expect(san('..') === '' && san('') === '', 'превью: пустое/«..» имя → пусто')
  expect(san('models/превью 1.png') === 'превью 1.png', 'превью: имя берётся basename’ом')
  const cropFn = (cfgSrc2.match(/export function clampAssetCrop\(v: unknown\): AssetCrop \| null \{[\s\S]*?\n\}/) || [''])[0]
  expect(cropFn.length > 0, 'превью: clampAssetCrop найден')
  // Функцию прогоняем по-настоящему: внутри у неё TS-аннотации, поэтому сначала
  // транспиляция (import кэшируется, повторять дёшево).
  const tsCrop = await import('typescript')
  const cropJs = tsCrop.transpileModule(cropFn, {
    compilerOptions: { module: tsCrop.ModuleKind.CommonJS, target: tsCrop.ScriptTarget.ES2020 },
  }).outputText
  const clamp = new Function('exports', `${cropJs}\nreturn clampAssetCrop;`)({})
  expect(clamp({ x: 0.2, y: 0.3, w: 0.5, h: 0.5 }) !== null, 'превью: корректная рамка проходит')
  expect(Math.abs(clamp({ x: 0.8, y: 0, w: 0.9, h: 0.5 }).w - 0.2) < 1e-9,
    `превью: рамка не выезжает за кадр (w=${clamp({ x: 0.8, y: 0, w: 0.9, h: 0.5 }).w}, ждали 0.2)`)
  expect(clamp({ x: 0, y: 0, w: 0.001, h: 1 }) === null, 'превью: кроп-точка отклоняётся')
  expect(clamp('мусор') === null && clamp(null) === null && clamp([1, 2, 3, 4]) === null,
    'превью: мусор в рамке → null, а не кроп на пол-экрана')

  // ── (правка 1178) ассеты едут в Refine из метаданных исходника ──
  // Генерация уже писала applied_refmods в сайдкар, но рефайн о них не знал:
  // внешность, которую держал ассет, на рефайне терялась. Ловим обрыв цепочки
  // по всем её звеньям: записал → прочитал → подставил в выбор → отправил.
  const refineRouteMeta = read('src/app/api/comfy/refine/route.ts')
  expect(/refineCommonMeta = \{[\s\S]*?\.\.\.\(refMods\s*\?\s*\{\s*applied_refmods: refMods/.test(refineRouteMeta),
    'refmod: рефайн пишет applied_refmods в сайдкар результата (в refineCommonMeta — его берут все ветки)')
  const refineViewSrc = read('src/components/h3/refine-view.tsx')
  expect(/applied_refmods\?:/.test(refineViewSrc) && /applyInherited\('refine', normalizeMetaMods/.test(refineViewSrc),
    'refmod: Refine читает ассеты из сайдкара источника и подставляет их в выбор')
  expect(/applyInherited\('refine', \[\]\)/.test(refineViewSrc),
    'refmod: при смене источника на «без сайдкара» наследные ассеты снимаются')
  const restoreSrc = read('src/lib/restore-from-meta.ts')
  expect(/applyInherited\('generate', metaMods\)/.test(restoreSrc),
    'refmod: «Повторить» возвращает ассеты из сайдкара в выбор генерации')
  const stripSrc2 = read('src/components/h3/refmod-strip.tsx')
  expect(/sel\.inherited\[mode\]/.test(stripSrc2) && /из оригинала/.test(stripSrc2),
    'refmod: строка ассета помечена «из оригинала», когда её подставила мета')

  // Поведенческая часть: сам стор выбора транспилируется и прогоняется со
  // стабами zustand/библиотеки. Проверяем главное обещание: наследные строки
  // уходят вместе со сменой источника, а ручные — остаются нетронутыми.
  const selSrc = read('src/lib/refmod-selection-store.ts')
  const tsMod = await import('typescript')
  const selJs = tsMod.transpileModule(selSrc, {
    compilerOptions: { module: tsMod.ModuleKind.CommonJS, target: tsMod.ScriptTarget.ES2020 },
  }).outputText
  let libState = { loaded: true, assets: [{ id: 'Деревня' }, { id: 'Мост' }] }
  const stubs = {
    zustand: {
      create: () => (fn) => {
        let state
        const set = (partial) => {
          const patch = typeof partial === 'function' ? partial(state) : partial
          state = { ...state, ...patch }
        }
        const get = () => state
        state = fn(set, get, get)
        const api = (selector) => selector(state)
        api.getState = get
        return api
      },
    },
    'zustand/middleware': { persist: (fn) => fn },
    './refmods-store': { useRefModLibrary: { getState: () => libState } },
    './comfy/refmod-graph': { REFMOD_MAX_PER_RUN: 8 },
  }
  const selMod = { exports: {} }
  new Function('require', 'module', 'exports', selJs)((id) => stubs[id], selMod, selMod.exports)
  const selStore = selMod.exports
  const st = () => selStore.useRefModSelection.getState()
  const ids = (mode) => (st().byMode[mode] ?? []).map((m) => m.id)

  st().add('refine', 'Деревня')
  st().applyInherited('refine', [{ id: 'Мост', strength: 0.4 }])
  expect(JSON.stringify(ids('refine')) === JSON.stringify(['Деревня', 'Мост']),
    `refmod: ручной выбор + наследие = ${JSON.stringify(ids('refine'))}`)
  expect(st().byMode.refine.find((m) => m.id === 'Мост')?.strength === 0.4,
    'refmod: сила наследного ассета берётся из меты')
  expect(st().byMode.refine.find((m) => m.id === 'Деревня')?.strength === 1,
    'refmod: силу ручной строки наследие не переписывает')
  st().applyInherited('refine', [])
  expect(ids('refine').join(',') === 'Деревня',
    `refmod: пустая мета снимает только наследные строки (${ids('refine')})`)
  st().applyInherited('refine', [{ id: 'Деревня', strength: 0.1 }])
  expect(ids('refine').join(',') === 'Деревня',
    `refmod: наследный id, уже выбранный вручную, не дублируется (${ids('refine')})`)

  expect(JSON.stringify(selStore.normalizeMetaMods([
    { id: 'x', strength: '0.42' }, { id: 'x' }, { id: '  ' }, { id: null }, 'мусор', null,
  ])) === JSON.stringify([{ id: 'x', strength: 0.42 }]),
    `refmod: normalizeMetaMods чистит сайдкар (${JSON.stringify(selStore.normalizeMetaMods([{ id: 'x', strength: '0.42' }, { id: 'x' }, { id: '  ' }]))})`)

  // мёртвая строка (ассет удалили) не должна приводить к HTTP 400 на весь прогон
  st().add('refine', 'Когда-тоБыло')
  expect(ids('refine').includes('Когда-тоБыло'), 'refmod: строка пропавшего ассета видна в UI')
  expect(!JSON.stringify(selStore.refModsForSubmit('refine') ?? []).includes('Когда-тоБыло'),
    'refmod: пропавший ассет не уходит на сервер (полоса обещает «будет пропущен»)'
  )
  libState = { loaded: false, assets: [] }
  expect(JSON.stringify(selStore.refModsForSubmit('refine') ?? []).includes('Деревня'),
    'refmod: до загрузки библиотеки выбор не режется (иначе шлём пустой список)')
  libState = { loaded: true, assets: [{ id: 'Деревня' }, { id: 'Мост' }] }

  // ── библиотечный индекс НЕ должен уезжать в апдейт-зипе ──
  // data/refmods.json — имена/описания ассетов ЭТОЙ машины и флаг building:
  // на чужой машине из него растёт фантомная карточка «Собирается…».
  const gitignore = read('.gitignore')
  expect(/^\/data\/refmods\.json$/m.test(gitignore), '.gitignore: /data/refmods.json игнорируется')
  const testZip = read('scripts/make-test-update-zip.mjs')
  expect(/update-index', '--force-remove', '--', 'data\/refmods\.json'/.test(testZip),
    'make-test-update-zip.mjs: индекс ассетов снят из дерева перед упаковкой')
  expect(/'data\/refmods\.json',/.test(testZip) && /startsWith\('data\/'\)/.test(testZip),
    'make-test-update-zip.mjs: data/ запрещён в тестовом архиве')
}

// ── 14.6) (правка 1230) полный сброс чистит библиотеку «Ассетов» ──
// Жалоба: после «Сбросить всё» во вкладке «Ассеты» оставались карточки, да ещё
// пустые. Причина: /api/reset/full вычищал ComfyUI/input (там живут превью
// ассетов), но не трогал ни сами .safetensors в models/refmods, ни индекс
// data/refmods.json. Карточка без превью = пустой плитка; а запись со статусом
// «создаётся» от оборванного джоба не исчезала вовсе, потому что файла на диске
// так и не случилось.
{
  const resetSrc = read('src/app/api/reset/full/route.ts')
  expect(/import \{ purgeRefModLibrary \} from '@\/lib\/refmod-config'/.test(resetSrc),
    'сброс: роут импортирует очистку библиотеки ассетов')
  expect(/await releaseComfyModels\(\)[\s\S]{0,600}purgeRefModLibrary\(\)/.test(resetSrc),
    'сброс: модели ComfyUI выгружены ПЕРЕД удалением RefMod-файлов')
  expect(/unload_models: true/.test(resetSrc) && /free_memory: true/.test(resetSrc),
    'сброс: ядру послан /free (иначе загруженный RefMod держит файл как mmap)')
  expect(/details\['ComfyUI\/models\/refmods'\]/.test(resetSrc),
    'сброс: сколько ассетов удалено попадает в отчёт')
  expect(/Ассеты[\s\S]{0,160}перезапуска/.test(resetSrc),
    'сброс: занятые ассеты — предупреждение с объяснением, а не молчание')

  const cfgSrc = read('src/lib/refmod-config.ts')
  const purgeSrc = read('src/lib/refmod-purge.ts')
  expect(/^import \{[\s\S]{0,400}\} from '\.\/refmod-purge'/m.test(cfgSrc),
    'refmod-config: очистка вынесена в чистый src/lib/refmod-purge.ts')
  expect(/export function purgeRefModLibrary\(/.test(cfgSrc)
    && /export function retryPendingRefModPurge\(/.test(cfgSrc),
    'refmod-config: публичные очистка библиотеки и дозачистка очереди')
  expect(/indexFile\(\), `\$\{indexFile\(\)\}\.tmp`, pendingPurgeFile\(\)/.test(cfgSrc),
    'refmod-config: при сбросе снимаются индекс ассетов, его .tmp и старая очередь')
  expect(/isPendingPurge\(pendingPurged, relPath, st\.mtimeMs\)/.test(cfgSrc),
    'refmod-config: помеченный сбросом файл не показывается карточкой')
  expect(/live\.has\(e\.id\) \|\| hidden\.has\(e\.id\)/.test(cfgSrc),
    'refmod-config: запись индекса скрытого сбросом файла не выбрасывается, пока файл не доудалён')
  expect(/if \(!buildingAlive\(entry\.buildingAt \?\? entry\.createdAt\)\) continue/.test(cfgSrc),
    'refmod-config: зависший статус «создаётся» больше не вечен')
  expect(/buildingAt: Date\.now\(\)/.test(read('src/app/api/refmods/create/route.ts')),
    'refmod: старт «создаётся» помечается временем в индексе')

  const instr = read('src/instrumentation.ts')
  expect(/retryPendingRefModPurge\(\)/.test(instr),
    'startup: очередь дозачистки RefMod поднимается на старте сервера')
  const zipMust = read('scripts/make-test-update-zip.mjs')
  expect(/'src\/app\/api\/reset\/full\/route\.ts'/.test(zipMust) && /'src\/instrumentation\.ts'/.test(zipMust),
    'make-test-update-zip.mjs: роут сброса и стартап-хук обязаны доезжать в апдейте')
  expect(/'data\/refmods-pending-purge\.json',/.test(zipMust)
    && /^\/data\/refmods-pending-purge\.json$/m.test(read('.gitignore')),
    'очередь дозачистки RefMod не ездит в апдейт-зипе и не попадает в git')

  // поведенческая часть: очистка каталога, очередь и её границы
  const tmp = mkdtempSync(join(tmpdir(), 'refmod-purge-'))
  try {
    const pm = await import('../src/lib/refmod-purge.ts')
    const dir = join(tmp, 'refmods')
    mkdirSync(join(dir, 'sub'), { recursive: true })
    writeFileSync(join(dir, 'a.safetensors'), 'A')
    writeFileSync(join(dir, 'sub', 'b.safetensors'), 'B')
    writeFileSync(join(dir, 'sub', 'deep.txt'), 'C')
    const failed = pm.purgeDir(dir)
    expect(failed.length === 0, `refmod purge: не отдались файлы ${JSON.stringify(failed)}`)
    expect(existsSync(dir) && readdirSync(dir).length === 0,
      'refmod purge: содержимое models/refmods вычищено, сам каталог жив (его ждёт пак)')
    expect(pm.purgeDir(join(tmp, 'нет-такой-папки')).length === 0,
      'refmod purge: отсутствующий каталог — не ошибка (RefMod-пака может не быть)')

    const pf = join(tmp, 'pending.json')
    writeFileSync(join(dir, 'busy.safetensors'), 'X')
    pm.writePendingPurge(pf, new Map([['busy.safetensors', 0]]))
    const r1 = pm.retryPurge(pf, dir)
    expect(r1.deleted === 1 && r1.left === 0 && !existsSync(pf),
      `refmod purge: очередь закрывается сама (${JSON.stringify(r1)})`)

    // путь из очереди обязан оставаться внутри models/refmods
    writeFileSync(join(tmp, 'outside.txt'), 'NO')
    writeFileSync(pf, JSON.stringify([{ file: '../outside.txt', mtimeMs: 0 }]))
    const r2 = pm.retryPurge(pf, dir)
    expect(r2.deleted === 0 && existsSync(join(tmp, 'outside.txt')),
      'refmod purge: очередь не имеет права выходить за пределы models/refmods')

    // ассет создали заново под тем же именем — чужой файл не трогаем
    writeFileSync(join(dir, 'new.safetensors'), 'N')
    const fresh = statSync(join(dir, 'new.safetensors')).mtimeMs
    writeFileSync(pf, JSON.stringify([{ file: 'new.safetensors', mtimeMs: fresh + 99999 }]))
    const r3 = pm.retryPurge(pf, dir)
    expect(r3.deleted === 0 && existsSync(join(dir, 'new.safetensors')),
      'refmod purge: перезаписанный ассет (другой mtime) остаётся в покое')

    // BOM и битое содержимое очередь не должны превращать в вечный мусор
    writeFileSync(join(dir, 'bom.safetensors'), 'B')
    writeFileSync(pf, '\uFEFF' + JSON.stringify([{ file: 'bom.safetensors', mtimeMs: 0 }]), 'utf-8')
    const rb = pm.retryPurge(pf, dir)
    expect(rb.deleted === 1 && !existsSync(pf) && !existsSync(join(dir, 'bom.safetensors')),
      `refmod purge: очередь с BOM разбирается и доучищается (${JSON.stringify(rb)})`)
    writeFileSync(pf, '   {не JSON', 'utf-8')
    pm.retryPurge(pf, dir)
    expect(!existsSync(pf), 'refmod purge: битую очередь снимаем, а не перечитываем на каждом старте')

    // TTL статуса «создаётся»
    expect(pm.buildingAlive(Date.now()) && !pm.buildingAlive(Date.now() - 7 * 3600 * 1000),
      `refmod purge: «создаётся» живой сейчас и мёртв через 7 ч (потолок ${pm.BUILDING_TTL_MS} мс)`)
    expect(!pm.buildingAlive(undefined) && !pm.buildingAlive(0),
      'refmod purge: запись без метки старта считается мёртвой (чистим наследие старых версий)')
    expect(pm.isPendingPurge(new Map([['x.s', 10]]), 'x.s', 10)
      && !pm.isPendingPurge(new Map([['x.s', 10]]), 'x.s', 20)
      && pm.isPendingPurge(new Map([['x.s', 0]]), 'x.s', 7),
      'refmod purge: пометка «к удалению» сверяется по mtime')
  } catch (e) {
    expect(false, `refmod purge: src/lib/refmod-purge.ts не импортируется — ${e instanceof Error ? e.message : e}`)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

// ── 15) мост Electron ↔ рендерер и «Сохранить стоп-кадр» (правка 1178) ──
{
  const mainSrc = read('electron/main.js')
  const preloadSrc = read('electron/preload.js')
  const dts = read('src/types/desktop.d.ts')

  // Классическая поломка моста: обработчик в main есть, а метода в preload нет
  // (или наоборот) — кнопка в UI выглядит живой, но вызов уходит в void.
  const CH = /ipcMain\.(?:handle|on)\(\s*['"](h3:[^'"]+)['"]/g
  const BRIDGE = /ipcRenderer\.(?:invoke|send)\(\s*['"](h3:[^'"]+)['"]/g
  const mainCh = new Set([...mainSrc.matchAll(CH)].map((m) => m[1]))
  const preloadCh = new Set([...preloadSrc.matchAll(BRIDGE)].map((m) => m[1]))
  for (const ch of mainCh) {
    expect(preloadCh.has(ch), `electron: обработчик ${ch} не открыт в preload — из интерфейса не позвать`)
  }
  // Обратная сторона: preload зовёт канал, которого main не слушает. События
  // main→renderer (ipcRenderer.on) сюда не попадают — их BRIDGE не берёт.
  for (const ch of preloadCh) {
    expect(mainCh.has(ch), `electron: preload зовёт ${ch}, а в main.js такого обработчика нет`)
  }

  // Сам «Стоп-кадр»: диалог выбора места, JPEG-фильтр, лимит размера и то, что
  // имя из интерфейса не может утащить диалог в чужую папку.
  const handler = (mainSrc.match(/ipcMain\.handle\('h3:save-image'[\s\S]*?\n\}\)/) || [''])[0]
  expect(handler.length > 0, "electron: обработчик 'h3:save-image' не найден")
  expect(/await dialog\.showSaveDialog\(win/.test(handler), 'стоп-кадр: место выбирает нативный диалог «Сохранить как»')
  expect(/extensions: \['jpg', 'jpeg'\]/.test(handler), "стоп-кадр: диалог отдаёт только .jpg/.jpeg")
  expect(/const PREFIX = 'data:image\/jpeg;base64,'/.test(handler) && /dataUrl\.startsWith\(PREFIX\)/.test(handler),
    'стоп-кадр: принимаем только JPEG data-URL')
  expect(/24 \* 1024 \* 1024/.test(handler), 'стоп-кадр: размер data-URL ограничен')
  const nameSrc = (handler.match(/let name = String\([\s\S]*?const r = await dialog/) || ['', ''])[0]
    .replace(/const r = await dialog\s*$/, '')
  expect(nameSrc.length > 0, 'стоп-кадр: имя файла формируется в обработчике')
  const safeName = new Function('payload', nameSrc + '\nreturn name')
  const hostile = '../../..\\Windows\\system32\\evil.exe'
  const got = safeName({ name: hostile })
  expect(!/[\\/]/.test(got),
    `стоп-кадр: имя не должно нести разделители пути (диалог уедет в чужую папку), получено ${JSON.stringify(got)}`)
  expect(/\.jpe?g$/i.test(got) && !/\.exe$/i.test(got),
    `стоп-кадр: расширение обязано стать JPEG, получено ${JSON.stringify(got)}`)
  expect(safeName({ name: '' }) === 'frame.jpg', 'стоп-кадр: пустое имя → frame.jpg')
  expect(safeName({ name: 'кадр' }) === 'кадр.jpg', 'стоп-кадр: имя без расширения получает .jpg')

  // Цепочка целиком: компонент → хелпер → мост → обработчик.
  const helper = read('src/lib/save-video-frame.ts')
  expect(/window\.h3desktop/.test(helper) && /\.saveImage/.test(helper),
    'стоп-кадр: хелпер пользуется мостом h3desktop.saveImage')
  expect(/videoWidth/.test(helper) && /drawImage\(video, 0, 0, w, h\)/.test(helper),
    'стоп-кадр: кадр берётся в родном разрешении, а не с экрана')
  expect(/toDataURL\('image\/jpeg'/.test(helper), 'стоп-кадр: на диск уходит JPEG')
  expect(/saveImage\?:/.test(dts), 'стоп-кадр: мост описан в src/types/desktop.d.ts')
  const lightbox = read('src/components/h3/video-lightbox.tsx')
  expect(/from '@\/lib\/save-video-frame'/.test(lightbox) && /await saveVideoFrame\(v, file\.filename\)/.test(lightbox),
    'стоп-кадр: видеоплеер вызывает хелпер сохранения')
  expect(/<CameraIcon/.test(lightbox) && /Сохранить стоп-кадр/.test(lightbox),
    'стоп-кадр: в плеере есть кнопка с подсказкой')
  // (правка 1178) Жалоба: кнопка ловила клик только «краем». Класс причин в этом
  // плеере — кликабельная область меньше видимой: полоса без своего слоя, кнопки,
  // сжимаемые flex-строкой с длинным именем файла, и гонка авто-скрытия (полоса
  // ещё видна, а pointer-events уже снят). Эти проверки не дают этому вернуться.
  const camIdx = lightbox.indexOf('void saveFrame() }}')
  const camBtn = camIdx >= 0 ? lightbox.slice(Math.max(0, camIdx - 320), camIdx + 420) : ''
  expect(camBtn.length > 0 && /type="button"/.test(camBtn), 'стоп-кадр: у кнопки явный type="button"')
  expect(/h-8 w-8/.test(camBtn) && /shrink-0/.test(camBtn),
    'стоп-кадр: у кнопки фиксированный квадрат и запрет сжатия в flex')
  expect(/place-items-center/.test(camBtn), 'стоп-кадр: иконка центрирована в фиксированном боксе')
  expect(/e\.stopPropagation\(\)/.test(camBtn), 'стоп-кадр: клик не уходит в плеер (пауза/закрытие)')
  const iconTag = (lightbox.match(/<CameraIcon[^>]*\/>/) || [''])[0]
  expect(/pointer-events-none/.test(iconTag), 'стоп-кадр: иконка не перехватывает клики кнопки')
  const topBar = (lightbox.match(/\{\/\* Top bar[\s\S]*?\n        >/) || [''])[0]
  expect(/z-20/.test(topBar) && /opacity-100 pointer-events-auto/.test(topBar),
    'плеер: у верхней полосы свой слой и явный pointer-events при показе')
  expect(/flex min-w-0 flex-1 items-center gap-3/.test(lightbox) && /min-w-0 flex-1 truncate/.test(lightbox),
    'плеер: заголовок гнётся (min-w-0), а не выталкивает кнопки за край')
  expect((lightbox.match(/onPointerEnter=\{\(\) => \{/g) || []).length >= 2,
    'плеер: обе панели держат контролы, пока в них курсор (нет гонки авто-скрытия)')
  expect(/classList\.add\('h3-lightbox-open'\)/.test(lightbox)
    && /classList\.remove\('h3-lightbox-open'\)/.test(lightbox)
    && /body\.h3-lightbox-open \.h3-titlebar[\s\S]{0,80}-webkit-app-region:\s*no-drag\s*!important/.test(read('src/app/globals.css')),
    'плеер: на время лайтбокса с Electron-шапки снимается drag-зона — центр верхних кнопок кликабелен')

  // Поведенческая часть: хелпер вызывается на стабе <video> и canvas. Ловим
  // два регресса: кадр начали брать с экрана (мыло вместо FullHD) и имя файла
  // без позиции кадра.
  globalThis.window = { h3desktop: { saveImage: async (p) => ({ ok: true, path: 'out:' + p.name }) } }
  let shotSize = null
  let jpegQuality = null
  globalThis.document = {
    createElement: () => ({
      width: 0,
      height: 0,
      getContext: () => ({
        fillStyle: '',
        fillRect: () => {},
        drawImage: (v, x, y, w, h) => {
          if (w !== v.videoWidth || h !== v.videoHeight || x || y) {
            shotSize = `${w}x${h}@${x},${y}`
          }
        },
      }),
      toDataURL: (mime, q) => {
        jpegQuality = mime === 'image/jpeg' ? q : null
        return 'data:image/jpeg;base64,AAAA'
      },
    }),
  }
  const frame = await import('../src/lib/save-video-frame.ts')
  const vid = { videoWidth: 1920, videoHeight: 1080, currentTime: 75.4 }
  expect(frame.frameFileName(vid, 'show_01.mp4') === 'show_01_01-15.jpg',
    `стоп-кадр: имя файла = ${frame.frameFileName(vid, 'show_01.mp4')}, ждали show_01_01-15.jpg`)
  expect(frame.captureFrameJpeg(vid).dataUrl?.startsWith('data:image/jpeg;base64,'),
    'стоп-кадр: снимок возвращается JPEG data-URL')
  expect(shotSize === null, `стоп-кадр: кадр берётся в родном разрешении (смещение/масштаб: ${shotSize})`)
  expect(jpegQuality >= 0.9, `стоп-кадр: качество JPEG = ${jpegQuality}`)
  expect(!!frame.captureFrameJpeg({ videoWidth: 0, videoHeight: 0, currentTime: 0 }).error,
    'стоп-кадр: незагруженное видео даёт ошибку, а не пустой файл')
  const saved = await frame.saveVideoFrame(vid, 'show_01.mp4')
  expect(saved.ok && String(saved.path).endsWith('show_01_01-15.jpg'),
    `стоп-кадр: путь от моста Electron долетает до тоста (${JSON.stringify(saved)})`)

  /* ── (правка 1265) Ctrl+C в просмотрщике: кадр/картинка в буфер обмена ── */
  const copyHandler = (mainSrc.match(/ipcMain\.handle\('h3:copy-image'[\s\S]*?\n\}\)/) || [''])[0]
  expect(copyHandler.length > 0, "electron: обработчик 'h3:copy-image' не найден — Ctrl+C в приложении мёртв")
  expect(/const PREFIX = 'data:image\/png;base64,'/.test(copyHandler) && /dataUrl\.startsWith\(PREFIX\)/.test(copyHandler),
    'буфер обмена: в main принимаем только PNG data URL')
  expect(/64 \* 1024 \* 1024/.test(copyHandler), 'буфер обмена: размер data URL ограничен')
  expect(/nativeImage\.createFromDataURL/.test(copyHandler) && /image\.isEmpty\(\)/.test(copyHandler),
    'буфер обмена: PNG проверяется на непустоту, иначе тост соврёт про пустой буфер')
  expect(/clipboard\.writeImage\(image\)/.test(copyHandler),
    'буфер обмена: образ в системный буфер кладёт clipboard.writeImage в main-процессе')
  expect(/copyImage\?:/.test(dts), 'буфер обмена: мост описан в src/types/desktop.d.ts')
  const copyHook = read('src/components/h3/use-copy-frame.ts')
  const copyKeys = read('src/lib/copy-frame-keys.ts')
  const refViewer = read('src/components/h3/ref-viewer-dialog.tsx')
  expect(/copyFrameToClipboard\(el\)/.test(copyHook),
    'буфер обмена: общий хук зовёт хелпер копирования')
  // Оба просмотрщика обязаны пользоваться ОДНИМ хуком: картинка галереи
  // открывается ref-viewer-dialog, ролик — video-lightbox. Разъезд этих цепочек
  // и есть типичный баг («в одном окне клавиша работает, в другом молчит»).
  for (const [name, src] of [['видеоплеер галереи', lightbox], ['просмотрщик картинок', refViewer]]) {
    expect(/from '\.\/use-copy-frame'/.test(src) && /useCopyFrame\(\)/.test(src),
      `буфер обмена: ${name} пользуется общим хуком копирования`)
    expect(/from '@\/lib\/copy-frame-keys'/.test(src) && /isCopyHotkey\(e\)/.test(src),
      `буфер обмена: ${name} не регистрирует хоткей Ctrl+C через общий предикат`)
    expect(/isTextEntryTarget\(e\.target\)/.test(src),
      `буфер обмена: ${name} обязан оставлять Ctrl+C текстовым полям`)
    expect(/Ctrl\+C — копия в буфер/.test(src), `буфер обмена: ${name} не показывает подсказку про Ctrl+C`)
    expect(/classList\.add\('h3-lightbox-open'\)/.test(src)
      && /classList\.remove\('h3-lightbox-open'\)/.test(src),
      `${name}: на время просмотра снимает drag-зону Electron-шапки — верхние кнопки кликабельны`)
  }
  expect(/ref=\{viewerImgRef\}/.test(refViewer) && /ref=\{viewerVideoRef\}/.test(refViewer),
    'буфер обмена: у просмотрщика картинок нет ref-ов на <img>/<video> — копировать кадр будет не с чего')
  expect(/ClipboardItem/.test(helper) && /'image\/png'/.test(helper),
    'буфер обмена: браузерный фолбэк через ClipboardItem (PNG) потеряется — вне Electron копирование перестанет работать')

  // Поведенческая часть предикатов: раскладка, модификаторы и «не текстовые»
  // цели (ползунок громкости) — здесь уже рождались баги.
  const [keys] = await loadTs('src/lib/copy-frame-keys.ts')
  expect(keys.isCopyHotkey({ ctrlKey: true, key: 'c' }) === true, 'буфер обмена: Ctrl+C не ловится')
  expect(keys.isCopyHotkey({ ctrlKey: true, key: 'с' }) === true,
    'буфер обмена: Ctrl+C в русской раскладке («с») потерялся')
  expect(keys.isCopyHotkey({ metaKey: true, key: 'C' }) === true, 'буфер обмена: ⌘+C не ловится')
  expect(keys.isCopyHotkey({ key: 'c' }) === false,
    'буфер обмена: одиночная «c» без модификатора не должна считаться копированием')
  expect(keys.isCopyHotkey({ ctrlKey: true, key: 'v' }) === false, 'буфер обмена: Ctrl+V не должен считаться копированием')
  expect(keys.isTextEntryTarget({ tagName: 'TEXTAREA' }) === true, 'буфер обмена: textarea не признана текстовой целью')
  expect(keys.isTextEntryTarget({ tagName: 'INPUT' }) === true,
    'буфер обмена: input без type (по умолчанию text) не признан текстовой целью')
  expect(keys.isTextEntryTarget({ tagName: 'INPUT', type: 'range' }) === false,
    'буфер обмена: после клика по ползунку громкости Ctrl+C молча перестанет работать')
  expect(keys.isTextEntryTarget({ tagName: 'DIV', isContentEditable: true }) === true,
    'буфер обмена: contenteditable не признана текстовой целью')
  expect(keys.isTextEntryTarget({ tagName: 'BUTTON' }) === false && keys.isTextEntryTarget(null) === false,
    'буфер обмена: кнопка/пустая цель считаются не-текстом')

  // Поведенческая часть хелпера копирования: PNG, родное разрешение и у видео,
  // и у картинки; незагруженный элемент — ошибка, а не пустая копия.
  let copyShot = null
  let copyMime = null
  let copySent = null
  globalThis.window = {
    h3desktop: {
      copyImage: async (p) => {
        copySent = p && p.dataUrl
        return { ok: true, width: 1920, height: 1080 }
      },
    },
  }
  globalThis.document = {
    createElement: () => ({
      width: 0,
      height: 0,
      getContext: () => ({
        drawImage: (el, x, y, w, h) => {
          if (w !== (el.videoWidth || el.naturalWidth) || h !== (el.videoHeight || el.naturalHeight) || x || y) {
            copyShot = `${w}x${h}@${x},${y}`
          } else {
            copyShot = `${w}x${h}`
          }
        },
      }),
      toDataURL: (mime) => {
        copyMime = mime
        return 'data:image/png;base64,BBBB'
      },
    }),
  }
  const cop1 = await frame.copyFrameToClipboard({ videoWidth: 1920, videoHeight: 1080 })
  expect(cop1.ok && cop1.width === 1920 && cop1.height === 1080,
    `буфер обмена: кадр видео не скопирован (${JSON.stringify(cop1)})`)
  expect(copyShot === '1920x1080', `буфер обмена: кадр видео берётся в родном разрешении (${copyShot})`)
  expect(copyMime === 'image/png', `буфер обмена: в буфер уходит PNG, а не ${copyMime}`)
  expect(typeof copySent === 'string' && copySent.startsWith('data:image/png;base64,'),
    'буфер обмена: мост получает PNG data URL')
  const cop2 = await frame.copyFrameToClipboard({ naturalWidth: 3840, naturalHeight: 2160 })
  expect(cop2.ok && copyShot === '3840x2160',
    `буфер обмена: картинка копируется своими пикселями, а не размером окна (${copyShot})`)
  const cop3 = await frame.copyFrameToClipboard({ videoWidth: 0, videoHeight: 0, naturalWidth: 0, naturalHeight: 0 })
  expect(!cop3.ok && cop3.error === 'media-not-ready',
    `буфер обмена: незагруженный элемент даёт ошибку, а не пустую копию (${JSON.stringify(cop3)})`)
  delete globalThis.window
  delete globalThis.document
}

if (problems.length) {
  console.error(`\n[comfy-sync] ПРОВАЛ (${ok.length} пунктов прошли) — связка обновления нод нарушена:`)
  for (const p of problems) console.error('  FAIL  ' + p)
  console.error('\nПравило: любое изменение custom nodes или install/comfy-patches обязано')
  console.error('доезжать до ComfyUI при запуске (электрон и start.bat). Подробности —')
  console.error('в AGENTS.md, раздел «Обновления и ноды ComfyUI».')
  process.exit(1)
}

console.log(`[comfy-sync] OK — проверено ${ok.length} пунктов связки нод и патчей.`)
