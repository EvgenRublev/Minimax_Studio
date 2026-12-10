<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# Режим работы агента на этой машине (правка 1268, обязательно)

Причина не в гигиене, а в железе: **студия и сама модель работают локально**.
Локальный хост LLM держит ~49 ГБ из 64 ГБ RAM и почти всю VRAM (RTX 3090,
24 GiB), поэтому тяжёлая фоновая работа агента уводит систему в своп — и
пользователь видит, что «комп лёг намертво», а студия и ассистент перестают
отвечать. Отсюда три правила без исключений.

## 1. Тяжёлое — только по явному запросу пользователя

Никогда не запускать по собственной инициативе: `scripts/build.mjs` /
`npm run build`, `scripts/build-setup.mjs` (NSIS, payload ~1.5 ГБ),
`scripts/make-update-zip.mjs`, `scripts/release.mjs`, установку и ремонт
(`install/install.ps1`, `-SelfCheck -Deep`), запуск ComfyUI и любые
генерации, загрузку LLM, полное сканирование sha256 по дереву, архивирование.
Разрешение — прямая фраза пользователя («собери», «сделай релиз», «проверь
установку»); не молча «на всякий случай».

## 2. Перед запуском — проверить свободные ресурсы

Минимум перед долгим шагом:

```powershell
$os = Get-CimInstance Win32_OperatingSystem
"RAM свободно: {0:N1} из {1:N1} ГБ" -f ($os.FreePhysicalMemory/1MB), ($os.TotalVisibleMemorySize/1MB)
nvidia-smi --query-gpu=memory.used,memory.free --format=csv,noheader
```

Ориентир: сборка и упаковка `setup.exe` требуют, чтобы свободно было не меньше
~12 ГБ RAM и чтобы на GPU в этот момент не шёл прогон. Если свободы меньше —
сказать пользователю цифры и спросить, запускать ли (или дождаться, пока
студия/LLM освободят память). Отдельно проверить, что такой работы уже нет:

```powershell
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'build\.mjs|release\.mjs|makensis|server\.js' } |
  Select-Object ProcessId, CommandLine
```

## 3. Ноль параллельных процессов и подзадач

Всё строго последовательно: одна тяжёлая команда → дождаться → следующая.

- Не запускать вторую копию той же работы и не «перезапускать, не дождавшись»:
  если команда ушла в фон, следующий шаг, зависящий от неё, начинается только
  после её завершения. Реальный случай (8.12.2026): `release.mjs`, запущенный
  трижды, поднял три `next build` в одну `.next` — их пришлось снимать силой и
  пересобирать с нуля; время потеряно, результат под вопросом.
- Субагентов и параллельные подзадачи не плодить: максимум одна подзадача, и
  только если она реально экономит время. Модель локальная — одновременные
  запросы обрабатываются слишком долго, а два тяжёлых процесса делят память и
  деградируют оба.
- Фоновый запуск допустим ровно для одной команды за раз, и то лишь когда этот
  шаг не мешает другому тяжёлому делу.

## 4. Каждый шаг — с коротким комментарием

Перед каждым действием — одна строка: что сейчас делается и зачем (например
«Готовлю состав апдейт-зипа: правило DLSS запрещает `upscale/bin` в updates»),
после — что получилось, цифрами («зип 34.8 МБ, sha256 `ef30992adf…`»,
«свободно 8.4 ГБ RAM — сборку не пускаю, спрошу»). Пользователь всегда должен
видеть, чем занята машина в данный момент, и что долгий шаг не завис.

## 5. Тестовый ПК Y: — студию не оставлять закрытой

Тестовая сборка на втором компе (Y:, `\\10.10.10.1\C$\Users\User\Minimax
Studio`) должна оставаться **запущенной**: юзер подходит и тестирует живьём.
Если для пересборки `.next` процессы всё же пришлось снимать (build не должен
писать в `.next` под работающим сервером), по завершении сборки — обязательно
поднять студию обратно (`start_hidden.vbs` через `Invoke-CimMethod
Win32_Process Create`) и дождаться ComfyUI с 0 `IMPORT FAILED`. Не уходить с
Y: со «собрал, но оставил выключенным».

# Обновления и ноды ComfyUI (обязательный инвариант)

Пользователь обновляется **внутри приложения**: `install/apply_update.ps1` меняет
только файлы студии и **никогда не трогает папку ComfyUI**. Значит, всё, что
нужно ComfyUI, должно доезжать до него при запуске. Это уже реализовано:

- `scripts/sync_custom_nodes.js` → `syncStudioNodes()` копирует `custom nodes/*`
  в `<comfyCore>/custom_nodes`;
- `scripts/sync_custom_nodes.js` → `syncCorePatches()` пофайлово копирует
  `install/comfy-patches/*` поверх `<comfyCore>`;
- вызывается в `electron/main.js` (`startComfy`) и в `start.bat`;
- `scripts/release.mjs` на шаге verify запускает `scripts/check-comfy-sync.mjs`
  и падает, если эта связка нарушена.

## Раскладка бэкенда (правка 905)

Папка бэкенда называется `ComfyUI` (до 7.1.19 — `ComfyUI-Easy-Install`, это
была сборка Pixaroma; теперь ставим официальное ядро по тегу). Раскладка
плоская, каталог ядра (`main.py`, `models`, `custom_nodes`, `user`, `output`,
`input`, `temp`, `extra_model_paths.yaml`) совпадает с корнем бэкенда:

```
ComfyUI/            ← comfyRoot == comfyCore
├── main.py
├── models/  custom_nodes/  user/  output/  input/  temp/
├── extra_model_paths.yaml
└── python_embeded/ ← портативный Python
```

Старые установки (`ComfyUI-Easy-Install/ComfyUI/...` + `python_embeded` рядом)
поддерживаются: корень определяет `resolveComfyRoot()`, каталог ядра —
`resolveComfyCore()` (`src/lib/app-config.ts` и `scripts/sync_custom_nodes.js`,
в bat — переменная `COMFY_CORE`). **Пути к моделям, входам/выходам и yaml
обязательно брать от `comfyCore`**, иначе код сломается на одной из раскладок.

## Два поколения ядра и их наборы патчей (правка 1080)

Студия поддерживает ДВА бэкенда, и у каждого свой набор патчей и свой comfy-aimdo:

| Поколение | Ядро | comfy-aimdo | Набор патчей |
| --- | --- | --- | --- |
| актуальное (по умолчанию) | 0.44+ | 0.6.0 | `install/comfy-patches` |
| откатное (слабые карты, 8–12 ГБ) | 0.33.x | 0.4.13 | `install/comfy-patches-0.33` |

Версии 0.34–0.43 не поддерживаются ни одним набором. Причины два: файлы 0.44 не
импортируются на 0.33 (`comfy.audio`, malloc-graph), файлы 0.33 не содержат того,
что появилось в 0.44; а comfy-aimdo 0.5.5–0.6.0 с ядром 0.33 не работает вовсе.

Правила:

1. Границы поколений — в `CORE_PATCH_SETS` (`scripts/sync_custom_nodes.js`) и в
   `src/lib/comfy/core-version.ts`; `scripts/check-comfy-sync.mjs` сверяет их.
2. Набор `install/comfy-patches-0.33` **генерируется** скриптом
   `scripts/make-core-patches-033.mjs` (исходник релиза 0.33.0 + `comfy/audio.py`
   текущего ядра + модули нод из основного набора). Правки руками в нём теряются
   при следующем запуске генератора.
3. **Любой новый патч ядра проверяется на обоих поколениях.** Если патч нельзя
   перенести на 0.33 — добавь в набор 0.33 shim (см. `pause_malloc_graph`) либо
   явно скажи, что фича на откатном ядре не работает.
4. **Флаги запуска зависят от версии ядра**: у 0.33 нет `--disable-fast-disk`,
   argparse падает на неизвестном аргументе и ComfyUI не стартует. Новый флаг —
   в таблицу `FLAG_MIN_VERSION` (**`scripts/comfy-launch-args.js`**, не в
   `electron/main.js`!) и в развилку `start.bat`. Сборку аргументов
   `scripts/check-comfy-sync.mjs` исполняет, а не ищет текстом: правка 1081 —
   опечатка в имени переменной внутри `electron/main.js` роняла приложение на
   старте, и `node --check` её не ловит.
5. Сменой поколения занимается **установщик** (`install\install.ps1
   -CoreRollback` / `-CoreCurrent`): только он переносит данные в
   `ComfyUI.keep`, возвращает их слиянием и откатывается при смене. Кнопка
   «Ядро ComfyUI» в настройках лишь дёргает `h3:core-switch`, который гасит
   дерево ComfyUI и запускает установщик с `-SkipApp`. Выбранное поколение
   запоминается в `config/comfy_core_channel.txt`, иначе обычный ремонт молча
   вернёт 0.44. После смены ядра ставятся Python-пины из `requirements.txt`
   ядра (`Install-ComfyCorePins`, только строки с `==`).

## Правила при изменениях

1. **Новая кастом-нода.** Папка в `custom nodes/<имя>/` с `__init__.py`.
   Ничего дополнительно регистрировать не нужно: синхронизатор копирует папки
   целиком. Если ноде нужны pip-зависимости — обнови `install/install.ps1`
   (иначе у новых пользователей `ModuleNotFoundError`).
2. **Изменение патча ядра.** Меняй файл в `install/comfy-patches/...`, а не
   только в dev-копии `ComfyUI`. Если меняется сигнатура ноды
   (входы/выходы) — сразу правь воркфлоу-шаблоны в `src/lib/comfy/*-template.ts`,
   иначе ComfyUI вернёт `HTTP 400 ... IndexError`.
3. **Не полагайся на установщик.** `install.ps1` раскладывает ноды только при
   установке/ремонте. Для обновившихся пользователей работает только синк при
   запуске.
4. **Проверка перед коммитом/релизом:** `npm run check:comfy-sync`
   (плюс `node --check` для изменённых `.js`). Релиз без этого не пройдёт.
5. **Регресс-тест синка.** Скопируй старую версию файла во временную папку
   `.../<comfy>/ComfyUI/...`, запусти `scripts/sync_custom_nodes.js <comfy>`:
   первый запуск должен обновить файл, второй — ничего не делать.
6. **CHANGELOG.** Любая правка нод/патчей — отдельный пункт с пометкой, что
   фикс доезжает через апдейт-зип и срабатывает при первом запуске после
   обновления, без переустановки.

Историческая справка: 866 — забыли `MiniMaxStudioLoop` (missing_node_type);
901 — забыли второй выход `latent` у `MiniMaxH3AddGuide` (IndexError на
`av_latent`). Оба раза причина одна: апдейтер не трогает ComfyUI.

## Установщик: целостность загрузок (правка 939)

Половина обращений «у меня не устанавливается» — это битый архив в `.install-cache`
(обрванное качание, HTML-страница прокси/портала вместо файла). Раньше такой файл
считался «уже скачанным» и ронял каждый следующий запуск на
«не удалось распаковать архив» в одной и той же точке.

Инварианты:

1. **Распаковка только через `Expand-ZipSafe` / `Expand-TarGz`** в `install\*.ps1`:
   они проверяют магические байты, имеют запасной движок `Expand-Archive` и при
   неудаче удаляют архив вместе с `.part` и сегментами докачки. Прямые
   `[IO.Compression.ZipFile]::ExtractToDirectory` / `Expand-Archive` в установщике
   запрещены.
2. **Контрольные суммы — в `install/checksums.json`** (он в git; сам бандл
   `install/cache/` — нет). После добавления/смены любого скачиваемого архива:
   `node scripts/make-installer-cache.mjs` (ключ `--fill` докачает недостающий
   бандл). `pinned: true` ставится только неизменяемым артефактам (nodejs.org,
   python.org, релизные ассеты GitHub); для архивов тегов GitHub (`codeload`,
   `archive/refs/tags`) сумма проверяется только у бандла — GitHub пересобирает их
   не байт-в-байт.
3. **Проверка перед релизом:** `node scripts/check-installer.mjs` (323 проверки:
   sha256 всего бандла, версии из `install.ps1`/`package.json` против имён файлов
   бандла, наличие всей механики целостности, порядок шагов ядро→Python,
   кодировки `.ps1`). Уже вшит в `scripts/release.mjs` как обязательный шаг verify.
4. **Поведенческие тесты** (все четыре в `scripts/release.mjs`, сеть/ГПУ/админ не
   нужны, каждый вытаскивает реальные блоки из `install/install.ps1` или
   `install/apply_update.ps1`):
   `scripts/installer-integrity-test.ps1` — валидный zip, обрезанный zip, HTML
   вместо архива, осколки докачки; `scripts/installer-heartbeat-test.ps1` —
   заставка не считает долгий шаг мёртвым; `scripts/installer-core-pins-test.ps1`
   (правка 1157) — пины ядра/comfy-aimdo нельзя звать раньше `python_embeded`;
   `scripts/installer-staging-tamper-test.ps1` (правка 1172) — подменённое
   `.update\staging` блокирует применение обновления.
   **Инвариант апдейтера (правка 1172):** возврат функции в PowerShell 5.1 — это
   ВЕСЬ её выходной поток, а `Log()` пишет в него строки. Поэтому `Log`-вызовы
   внутри функций, чей результат проверяют, обязаны заканчиваться `| Out-Null`,
   сам вызов не должен стоять в скобках `if/elseif`, а вердикт читается из
   последнего элемента: `$manifestOk = [bool](@(Test-StagingManifest)[-1])`.
   Иначе `Test-StagingManifest` возвращала массив `['STAGING TAMPERED…', $false]`
   (всегда truthy): подмена `.update\staging` фиксировалась в логе, но обновление
   применялось. Тот же класс ошибок, что с `| Out-Null` ниже.
   **Инвариант порядка шагов:** `python_embeded` появляется только на `[5/9]`;
   любой вызов `Install-ComfyCorePins` / `Confirm-ComfyAimdoPins` / `Invoke-Pip`
   на шаге `[4/9]` обязан иметь проверку `Test-Path $script:Python` внутри,
   иначе `& $script:Python` = terminating error и `trap { exit 1 }` роняет
   всю установку (правка 1156 — чистые установки валились на `[4/9]`).
   Функции, что-то возвращающие, в установщике зовутся с `| Out-Null`, а вызовы
   на `[4/9]` — ещё и в `try`. Поведенческие `.ps1` в `scripts\` с кириллицей
   обязаны быть UTF-8 с BOM (проверяется тем же `check-installer.mjs`).
5. **Осторожно с регистром имён в PowerShell:** параметр `$Kind` и локальная
   `$kind` — одна переменная (реальный баг правки 939: проверка типа архива
   always-pass). Локальные переменные не должны совпадать с параметрами.
   Тот же класс ошибок (правка 942): `[string]$X = $null` в PowerShell приводит
   дефолт к `""`, поэтому проверка `$null -ne $X` всегда истина (так `Set-Speed`
   стирал `hint`); а `Get-Content` без `-Encoding` читает UTF-8 без BOM как ANSI
   и портит кириллицу — все файлы с русским текстом (`install.ps1`,
   `checksums.json`, `.next\BUILD_ID`, патчи ядра) читать только с
   `-Encoding UTF8` или `[IO.File]::ReadAllText(..., UTF8)`.
6. **Самодиагностика (правка 941):** `install\install.ps1 -SelfCheck [-Deep]`
   (точка входа для пользователя — `diagnostics.bat`) — read-only проверка уже поставленной
   студии: Node, node_modules, `.next`, раскладка ComfyUI, `python_embeded` +
   импорт torch, кастом-ноды по `install/nodes.json` и `custom nodes/*`, патчи
   ядра, папки моделей; `-Deep` сверяет sha256 бандла и кэша. Новое поле статуса
   — `hint`/`log`; долгий шаг держит живым heartbeat (`Start-StatusHeartbeat`),
   иначе заставка считает установщика мёртвым по `ts` старше 12 минут.
   Регресс-тест: `scripts/installer-heartbeat-test.ps1`.

Историческая справка: юзер с `I:\Minimax_Studio-main` (архив исходников вместо
setup.exe, офлайн-бандла нет) падал на 0% именно из-за неизвлекаемого мусора в кэше.

## DLSS: три инварианта (обязательное правило, правка 1053)

`upscale/bin/runtime` — вендорный DLSS/RenoDX/RTX Video runtime (сотни МБ).
Правило без исключений — **где этих файлов быть можно, а где нельзя**:

| Артефакт | DLSS |
| --- | --- |
| Полный `setup.exe` | **обязан быть** (весь `upscale/bin/runtime`) — единственный носитель DLSS |
| `Minimax_Studio_update.zip` (автообновление) | **не должно быть** — апдейт меняет только файлы студии и `.next`, а `upscale/bin` уже лежит у пользователя; для чистой установки нужен именно setup.exe |
| git-репозиторий GitHub | **не должно быть** — файлы в `.gitignore` (`/upscale/bin/`), в индекс не попадают |

1. Собирать setup.exe только через `node scripts/build-setup.mjs`. Скрипт
   заново делает payload из `git HEAD`, добавляет `install/cache`,
   `upscale/bin` и проверяет ключевые DLSS-файлы **и в payload, и в готовом
   setup.exe** (через 7-Zip).
2. В setup payload обязательны:
   `upscale/bin/runtime/dlss/nvngx_dlss.dll`,
   `dlssg/nvngx_dlssg.dll`, `dlssnr/nvngx_dlssnr.dll`,
   `host/dxgi.dll`, `rtx_video/nvngx_vsr.dll` и остальные файлы из
   `scripts/dlss-runtime.mjs`.
3. `npm run release` вызывает `scripts/check-dlss-runtime.mjs` и падает, если
   runtime на месте сборки отсутствует **или если `upscale/bin` обнаружен
   закоммиченным в git** (`git ls-files upscale/bin`).
4. В `Minimax_Studio_update.zip` файлов `upscale/bin` быть не должно ни в каком
   виде. `make-update-zip.mjs` валит сборку архива, если `upscale/bin`
   появился в staging-дереве (например, из случайно закоммиченного в HEAD).
   Никогда не добавляйте DLSS-рантайм в состав обновы: это раздувает каждый
   апдейт на ~270 МБ и ломает смысл правила.
5. Перед публикацией: `node scripts/build-setup.mjs` должен завершиться с
   `[setup] DLSS в setup.exe проверен: ...`, а размер setup.exe — быть около
   874 МБ (не ~450 МБ: это признак пустого `install/cache`/потерянного
   DLSS-рантайма).

## Пуш и релизы — только по явной команде

Не выполнять `git push`, не создавать теги и GitHub Releases и не запускать
`scripts/release.mjs` / сборку `setup.exe`, пока пользователь явно не попросит.
Не выпускать отдельный релиз на каждый фикс: копить изменения и релизить,
когда пользователь скажет. Локальные коммиты — тоже только по запросу.