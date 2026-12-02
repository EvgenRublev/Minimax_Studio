# (правка 1172) Регресс-тест апдейтера: подменённое дерево .update\staging ОБЯЗАНО
# блокировать применение обновления. В Windows PowerShell 5.1 вызов функции внутри
# круглых скобок условия — операторная форма: вывод функции (а Log возвращает две
# строки) уходит в поток, а значение условия получается неверным. На живом дереве
# это приводило к тому, что 'STAGING TAMPERED' попадал в лог, но обновление всё
# равно применялось (проверено на реальной чистой установке 7.3.3 -> 7.3.4).
#
# Тестируется НАСТОЯЩИЙ код из install\apply_update.ps1: функция Test-StagingManifest
# и блок верификации вырезаются построчно и исполняются в текущем runspace поверх
# стабов. Без сети, без ГПУ, без администратора.
#
# Запуск: powershell -NoProfile -ExecutionPolicy Bypass -File scripts\installer-staging-tamper-test.ps1
# Копию изменённого апдейтера прогоняем так: -Updater <путь-к-apply_update.ps1>
param([string]$Updater = 'E:\Minimax_Studio_V7_main\install\apply_update.ps1',
      [switch]$Nested)
$ErrorActionPreference = 'Stop'
$raw = Get-Content -LiteralPath $Updater -Raw -Encoding UTF8
$lines = $raw -split "`r?`n"

function Get-FnBody([string]$startPattern) {
  $i = -1
  for ($k = 0; $k -lt $lines.Count; $k++) { if ($lines[$k] -match $startPattern) { $i = $k; break } }
  if ($i -lt 0) { throw "функция не найдена: $startPattern" }
  for ($j = $i + 1; $j -lt $lines.Count; $j++) { if ($lines[$j] -match '^\}') { return ($lines[$i..$j] -join "`r`n") } }
  throw "не найден конец функции: $startPattern"
}

# блок верификации staging: от заголовка секции 2 до заголовка секции 3
function Get-VerifyBlock() {
  $a = -1; $b = -1
  for ($k = 0; $k -lt $lines.Count; $k++) {
    if ($a -lt 0 -and $lines[$k] -like '*2. verify the staging ---') { $a = $k }
    elseif ($a -ge 0 -and $lines[$k] -like '*3. fresh dependency? ---') { $b = $k; break }
  }
  if ($a -lt 0 -or $b -lt 0) { throw 'блок верификации staging не найден в ' + $Updater }
  $block = ($lines[$a..($b - 1)] -join "`r`n")
  # единственный купюр: 'exit 1' убивает тест, вместо него — стаб, который считает выходы
  $block = $block -replace '(?m)^(\s*)exit 1\s*$', '$1ExitStub 1'
  return $block
}

# --- стаб-окружение: «корень студии» с .update\staging ------------------------
$Cache = Join-Path $env:TEMP ('mms-tamper-' + [Guid]::NewGuid().ToString('N'))
$Root = $Cache
$script:upd = Join-Path $Root '.update'
$script:staging = Join-Path $script:upd 'staging'
New-Item -ItemType Directory -Force -Path (Join-Path $script:staging '.next') | Out-Null
Set-Content -LiteralPath (Join-Path $script:staging 'package.json') -Encoding UTF8 -Value '{"version":"7.3.4"}'
Set-Content -LiteralPath (Join-Path $script:staging '.next\BUILD_ID') -Encoding UTF8 -Value 'BuildId123'
Set-Content -LiteralPath (Join-Path $script:staging 'start.bat') -Encoding UTF8 -Value '@echo off'
Set-Content -LiteralPath (Join-Path $script:staging 'server.js') -Encoding UTF8 -Value '// server'

$script:logLines = New-Object System.Collections.ArrayList
function Log($msg) { [void]$script:logLines.Add($msg); $msg }
# стабы: реланcher и выход из процесса тесту не нужны
$script:relaunchCalls = New-Object System.Collections.ArrayList
$script:exits = New-Object System.Collections.ArrayList
function Relaunch([string]$s) { [void]$script:relaunchCalls.Add($s) }
function ExitStub([string]$code) { [void]$script:exits.Add($code) }

Invoke-Expression (Get-FnBody '^function Get-StagingAggregateHash\(')
Invoke-Expression (Get-FnBody '^function Test-StagingManifest \{')
$verify = Get-VerifyBlock

$pass = 0
$fails = New-Object System.Collections.ArrayList
function Ok-Check { param($cond, [string]$msg) if ($cond) { $script:pass++ } else { [void]$script:fails.Add($msg) } }

function Write-Armed([string]$hash) {
  $json = '{"version":"7.3.4","ts":"2026-12-02T00:00:00.000Z","depsChanged":false,"manifest":{"algo":"sha256-lines-v1","hash":"' + $hash + '"}}'
  Set-Content -LiteralPath (Join-Path $script:upd 'armed.json') -Encoding UTF8 -Value $json
}
function Run-Verify {
  $script:logLines.Clear()
  $script:relaunchCalls.Clear()
  $script:exits.Clear()
  $ok = $null
  Invoke-Expression $verify
  return [pscustomobject]@{ ok = $ok; exits = @($script:exits).Count; relaunch = @($script:relaunchCalls).Count; log = @($script:logLines) }
}

# 1) честное staging-дерево: armed.json с актуальной суммой -> обновление принимается
$good = Get-StagingAggregateHash $script:staging
Write-Armed $good
$r1 = Run-Verify
$ok = $r1.ok
Ok-Check ($ok -eq $true) 'чистое staging-дерево должно принимать обновление (получено: ' + $ok + ')'
Ok-Check ($r1.log -contains 'staging integrity check ok') 'должна быть строка "staging integrity check ok"'

# 2) подмена файла staging после взведения -> abort (главный кейс)
Add-Content -LiteralPath (Join-Path $script:staging 'start.bat') -Encoding UTF8 -Value 'rem injected'
$r2 = Run-Verify
$ok = $r2.ok
Ok-Check ($ok -eq $false) 'подменённое staging-дерево должно блокировать обновление (получено: ' + $ok + ')'
Ok-Check ($r2.exits -eq 1) 'при подмене должен быть выход с кодом 1 (получено выходов: ' + $r2.exits + ')'
Ok-Check ($r2.relaunch -eq 1) 'при подмене должен быть relaunch старой версии'
Ok-Check (@($r2.log | Where-Object { $_ -like 'STAGING TAMPERED*' }).Count -gt 0) 'в логе должен быть STAGING TAMPERED'
Ok-Check (@($r2.log | Where-Object { $_ -like 'staging integrity check failed*' }).Count -gt 0) 'в логе должен быть abort по integrity'

# 3) подмена контента без изменения имён файлов (тот же размер) — тоже ловится
Set-Content -LiteralPath (Join-Path $script:staging 'start.bat') -Encoding UTF8 -Value '@echo off'
$good2 = Get-StagingAggregateHash $script:staging
Write-Armed $good2
Set-Content -LiteralPath (Join-Path $script:staging 'server.js') -Encoding UTF8 -Value '// evil'
$r3 = Run-Verify
$ok = $r3.ok
Ok-Check ($ok -eq $false) 'подмена содержимого обязана блокировать обновление (получено: ' + $ok + ')'

# 4) armed.json без манифеста (взведён старой версией) — проверка пропускается, но
#    обновление НЕ блокируется
Set-Content -LiteralPath (Join-Path $script:staging 'server.js') -Encoding UTF8 -Value '// server'
Set-Content -LiteralPath (Join-Path $script:upd 'armed.json') -Encoding UTF8 -Value '{"version":"7.3.4","depsChanged":false}'
$r4 = Run-Verify
$ok = $r4.ok
Ok-Check ($ok -eq $true) 'armed.json без manifest не должен блокировать обновление (получено: ' + $ok + ')'
Ok-Check (@($r4.log | Where-Object { $_ -like '*no manifest*' }).Count -gt 0) 'пропуск сверки должен быть отмечен в логе'

# 5) нет armed.json — поведение прежнее (skip), обновление применяется
Remove-Item -LiteralPath (Join-Path $script:upd 'armed.json') -Force
$r5 = Run-Verify
$ok = $r5.ok
Ok-Check ($ok -eq $true) 'без armed.json обновление должно применяться как раньше (получено: ' + $ok + ')'
Ok-Check (@($r5.log | Where-Object { $_ -like 'armed.json missing*' }).Count -gt 0) 'пропуск сверки без armed.json должен быть в логе (лог: ' + ($r5.log -join ' // ') + ')'

# 6) статическая страховка: в апдейтере не должно остаться вызова функции внутри
#    условия if/elseif (той самой операторной формы)
$badCall = @($lines | Where-Object { $_ -match '(if|elseif)\s*\(\s*-not\s+\(Test-StagingManifest' }).Count
Ok-Check ($badCall -eq 0) 'в apply_update.ps1 остался вызов Test-StagingManifest прямо в условии'
Ok-Check (@($lines | Where-Object { $_ -match '\$manifestOk\s*=\s*\[bool\]\(@\(Test-StagingManifest\)\[-1\]\)' }).Count -gt 0) 'вердикт обязан браться из последнего элемента вывода (в $manifestOk)'

# 7) отрицательный контроль: тест обязан валиться, если в апдейтере восстановить
#    прежнюю форму (вызов функции в условии + присваивание всего вывода).
#    Вложенный прогон (-Nested) сам уже ничего не порождает, иначе рекурсия.
$buggy = Join-Path $Cache 'apply_update-buggy.ps1'
# снимаем защиту: убираем '| Out-Null' у Log про TAMPERED — вывод снова прилипает
# к возврату Test-StagingManifest, массив снова always-truthy
$buggyText = $raw -replace "Log \('STAGING TAMPERED[^\r\n]*\| Out-Null", "Log ('STAGING TAMPERED: expected ' + `$armedObj.manifest.hash + ' got ' + `$actual)"
# и снимаем [-1]: вердикт снова берётся из всего вывода функции (массив -> always truthy)
$buggyText = $buggyText -replace '\[bool\]\(@\(Test-StagingManifest\)\[-1\]\)', '[bool](@(Test-StagingManifest)[0])'
if ($buggyText -eq $raw) { Write-Output 'FAIL: не удалось снять защиту (нужные строки не найдены)' }
Set-Content -LiteralPath $buggy -Encoding UTF8 -Value $buggyText
if (-not $Nested) {
  $sub = & powershell -NoProfile -ExecutionPolicy Bypass -File $PSCommandPath -Updater $buggy -Nested 2>&1 | Out-String
  $subTail = ($sub -split "`r?`n" | Where-Object { $_ -match 'PASS=|FAIL:' } | Select-Object -Last 2) -join ' / '
  Ok-Check ($LASTEXITCODE -ne 0) 'тест должен падать на снятой защите (код выхода ' + $LASTEXITCODE + '; ' + $subTail + ')'
}

Remove-Item -LiteralPath $Cache -Recurse -Force -ErrorAction SilentlyContinue
Write-Output ''
foreach ($f in $fails) { Write-Output ("FAIL: " + $f) }
Write-Output ("PASS=" + $pass + " FAIL=" + $fails.Count)
if ($fails.Count -gt 0) { exit 1 } else { exit 0 }
