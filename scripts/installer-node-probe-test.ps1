# (правка 1217) Регресс-тест установщика и апдейтера: нативная команда, чей
# stderr глушится (2>$null), при $ErrorActionPreference='Stop' в PowerShell 5.1
# отдаёт КАЖДУЮ строку stderr как терминирующую ошибку (NativeCommandError).
#
# Что ломалось:
#   - install.ps1 [3/9]: проба «node_modules на месте?» заведомо проваливается,
#     если папка есть, а пакеты не читаются (обрыв установки, перенос
#     копированием). Вместо ветки «node_modules поврежден - переустанавливаю»
#     установщик падал: «НЕПРЕДВЗЯТАЯ ОШИБКА:
#     node:internal/modules/cjs/loader:1386» (воспроизведено живьём на дереве
#     без пакетов).
#   - apply_update.ps1, шаг 3: та же проба зависимостей стояла в try/finally без
#     catch - предупреждение node в stderr обрывало апдейтер уже после того, как
#     приложение закрылось.
#
# Тестируется НАСТОЯЩИЙ код: Invoke-QuietNative вырезается из install\install.ps1
# и исполняется; поведение старого паттерна проверяется напрямую.
# Без сети, без ГПУ, без администратора.
#
# Запуск: powershell -NoProfile -ExecutionPolicy Bypass -File scripts\installer-node-probe-test.ps1
param(
  [string]$Installer = 'E:\Minimax_Studio_V7_main\install\install.ps1',
  [string]$Updater   = 'E:\Minimax_Studio_V7_main\install\apply_update.ps1'
)
$ErrorActionPreference = 'Stop'
$raw = Get-Content -LiteralPath $Installer -Raw -Encoding UTF8
$lines = $raw -split "`r`n"
$upRaw = Get-Content -LiteralPath $Updater -Raw -Encoding UTF8

$script:pass = 0
$script:fail = 0
function Check($cond, $label) {
  if ($cond) { $script:pass++; Write-Output ('  OK   ' + $label) }
  else { $script:fail++; Write-Output ('  FAIL ' + $label) }
}

function Get-FnBody([string]$startPattern) {
  $i = -1
  for ($k = 0; $k -lt $lines.Count; $k++) { if ($lines[$k] -match $startPattern) { $i = $k; break } }
  if ($i -lt 0) { throw "функция не найдена: $startPattern" }
  for ($j = $i + 1; $j -lt $lines.Count; $j++) { if ($lines[$j] -match '^\}') { return ($lines[$i..$j] -join "`r`n") } }
  throw "не найден конец функции: $startPattern"
}

Write-Output '=== 1) статика: хелперы на месте, опасного паттерна нет ==='
Check ($raw -match '(?m)^function Invoke-QuietNative \{') 'install.ps1: есть Invoke-QuietNative'
Check ($raw -match '(?m)^function Get-QuietNativeOutput \{') 'install.ps1: есть Get-QuietNativeOutput'
$quietProbes = ([regex]::Matches($raw, 'Invoke-QuietNative\s+\$nodeExe')).Count
Check ($quietProbes -ge 2) "проба пакетов через хелпер: $quietProbes места (нужно >=2: до npm и после)"
Check ($raw -notmatch '&\s+\$nodeExe\s+-e\s+"for \(const p of[^"]*" 2>\$null') 'install.ps1: проба пакетов больше не глушит stderr напрямую'
Check ($raw -notmatch '&\s+\$curl\s+-s\s+-I\s+-L[^|]*2>\$null') 'install.ps1: curl-проба Test-Host глушит stderr через хелпер'
Check ($raw -notmatch '&\s+\$script:Curl\s+-sL\s+--fail[^|]*2>\$null') 'install.ps1: curl в Get-WheelMeta глушит stderr через хелпер'
Check ($upRaw -match '\$prevEa\s*=\s*\$ErrorActionPreference') 'apply_update.ps1: ErrorActionPreference сохраняется перед пробой'
Check ($upRaw -match "ErrorActionPreference = 'Continue'") 'apply_update.ps1: проба идёт с пониженным ErrorActionPreference'
Check ($upRaw -match "catch \{\s*\r?\n\s*Log \('dependency probe errored") 'apply_update.ps1: сбой пробы логируется, а не обрывает апдейтер'
Check ($upRaw -match '\$probeOk = \$true' -and $upRaw -match 'if \(\$probeOk\) \{') 'apply_update.ps1: вывод «пакеты на месте» делается только при успешной пробе'

Write-Output '=== 2) живой прогон хелпера ==='
$node = $null
foreach ($cand in @('E:\Minimax_Studio_V7_main\runtime\node.exe', 'runtime\node.exe')) {
  if (Test-Path -LiteralPath $cand) { $node = (Resolve-Path -LiteralPath $cand).Path; break }
}
if (-not $node) { $cmd = Get-Command node -ErrorAction SilentlyContinue; if ($cmd) { $node = $cmd.Source } }
if (-not $node) {
  Write-Output '  SKIP node недоступен - проверяется только статика'
} else {
  Invoke-Expression (Get-FnBody '^function Invoke-QuietNative \{')

  $sandbox = Join-Path $env:TEMP ('mms-probe-' + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Force -Path (Join-Path $sandbox 'node_modules') | Out-Null
  Set-Content -LiteralPath (Join-Path $sandbox 'node_modules\keep.txt') -Value 'x' -Encoding UTF8
  $jsProbe = "for (const p of ['next', 'electron', '@electron/get']) require.resolve(p)"

  # 2a. старый паттерн действительно роняет скрипт - иначе тест ничего не доказывает
  $oldThrew = $false
  Push-Location $sandbox
  try {
    try { & $node -e $jsProbe 2>$null } catch { $oldThrew = $true }
  } finally { Pop-Location }
  Check $oldThrew 'старый паттерн (& node ... 2>$null) при Stop бросает терминирующую ошибку'

  # 2b. хелпер: не бросает и честно отдаёт ненулевой код (битые пакеты видны)
  $rc = $null
  $threw = $false
  Push-Location $sandbox
  try { $rc = Invoke-QuietNative $node @('-e', $jsProbe) } catch { $threw = $true } finally { Pop-Location }
  Check (-not $threw) 'Invoke-QuietNative не роняет скрипт на битом node_modules'
  Check ($rc -ne 0) "Invoke-QuietNative вернул код $rc (ожидаем ненулевой - ветка «переустанавливаю»)"
  Check ($ErrorActionPreference -eq 'Stop') 'ErrorActionPreference восстановлен после хелпера'

  # 2c. здоровое дерево: код 0 (ремонт не переустанавливает зря)
  $repoRoot = Split-Path -Parent (Split-Path -Parent $Installer)
  $rc2 = $null
  Push-Location $repoRoot
  try { $rc2 = Invoke-QuietNative $node @('-e', $jsProbe) } catch { $rc2 = -1 } finally { Pop-Location }
  Check ($rc2 -eq 0) 'на дереве с установленными пакетами проба даёт код 0'

  # 2d. stderr + успешный выход (сценарий apply_update: предупреждение node)
  $rc3 = $null
  $threw3 = $false
  try { $rc3 = Invoke-QuietNative $node @('-e', "console.error('warn on stderr'); process.exit(0)") } catch { $threw3 = $true }
  Check ((-not $threw3) -and ($rc3 -eq 0)) 'stderr + успех => код 0 и без падения'

  # 2e. Get-QuietNativeOutput возвращает stdout и глушит stderr
  Invoke-Expression (Get-FnBody '^function Get-QuietNativeOutput \{')
  $out = $null
  $threw4 = $false
  try { $out = Get-QuietNativeOutput $node @('-e', "console.error('e'); console.log('line-1'); console.log('line-2')") } catch { $threw4 = $true }
  Check ((-not $threw4) -and (@($out).Count -eq 2) -and ((@($out)[0]) -eq 'line-1')) 'Get-QuietNativeOutput отдаёт stdout, stderr подавлен'

  Remove-Item $sandbox -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Output ''
Write-Output ('PASS=' + $pass + ' FAIL=' + $fail)
exit $fail
