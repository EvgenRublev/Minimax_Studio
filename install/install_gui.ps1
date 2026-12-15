# (правки 753/756/766) Тематический загрузчик установки зависимостей.
#
# Окно повторяет «хром» приложения (тёмно-серая тема .dark-gray):
#   - шапка 36px #1c1c20, логотип 16px, название 11px #8b8b94,
#     кнопки «свернуть» и «закрыть» как в DesktopTitleBar (hover, красный крестик)
#   - фон #1c1c20, панели #2b2b31, текст #e8e8ec, приглушённый #9a9aa4
#   - прогресс: градиент заставки #f59e0b -> #a78bfa
#   - лог: тёмная панель #17171a с ТОНКОЙ своей полосой прокрутки (нативная скрыта)
#
# Один экземпляр: второй запуск (инсталлятор + start.bat) молча выходит.
# install.ps1 запускается скрыто и пишет шаги в setup_status.json + install.log.
# После успеха окно само запускает приложение (start_hidden.vbs).
#
# Параметры:
#   -Root <dir>   папка программы (по умолчанию — родитель install\)
#   -NoAutoStart  не запускать приложение после установки
#   -SkipComfy    (правка 964) обновление зависимостей приложения: не трогать
#                 Python/ComfyUI (иначе апдейт заново качает torch ~3.5 ГБ)

param(
    [string]$Root = '',
    [switch]$NoAutoStart,
    [switch]$SkipComfy
)

# ------------------------------------------------------ single instance ---
$mutex = New-Object System.Threading.Mutex($false, 'Local\MinimaxH3StudioSetupGui')
$haveMutex = $false
try {
    $haveMutex = $mutex.WaitOne(0)
} catch [System.Threading.AbandonedMutexException] {
    $haveMutex = $true
} catch {
    $haveMutex = $false
}
if (-not $haveMutex) { exit 0 }

$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

Add-Type -Name Win32Ui -Namespace Gui -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
[DllImport("user32.dll")] public static extern bool ReleaseCapture();
[DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, int Msg, IntPtr wParam, IntPtr lParam);
[DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, int Msg, IntPtr wParam, ref RECT lParam);
[DllImport("user32.dll")] public static extern bool GetScrollInfo(IntPtr hWnd, int nBar, ref SCROLLINFO si);
[DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
[DllImport("user32.dll", EntryPoint = "SetWindowLongW")] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
[DllImport("user32.dll")] public static extern bool RedrawWindow(IntPtr hWnd, IntPtr lprcUpdate, IntPtr hrgnUpdate, uint flags);
[StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
[StructLayout(LayoutKind.Sequential)] public struct SCROLLINFO { public uint cbSize; public uint fMask; public int nMin; public int nMax; public uint nPage; public int nPos; public int nTrackPos; }
[DllImport("shell32.dll")] public static extern int SetCurrentProcessExplicitAppUserModelID([MarshalAs(UnmanagedType.LPWStr)] string AppID);
'@ -ErrorAction SilentlyContinue

# (правка 762) Скругление углов окна. На Windows 11 просим DWM (плавные,
# со сглаживанием и тенью), на Windows 10 - режем окно по скруглённой области.
Add-Type -Name DwmApi -Namespace Gui -MemberDefinition @'
[DllImport("dwmapi.dll")] public static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);
'@ -ErrorAction SilentlyContinue
$C_ROUND = 8

# (правка 767) В панели задач окно показывало СИНИЙ ЗНАК POWERSHELL: кнопка
# панели задач принадлежит процессу powershell.exe и без собственного
# AppUserModelID Windows рисует иконку процесса, игнорируя иконку окна.
# Своя AppID даёт окну отдельную кнопку панели задач с нашей иконкой.
try { [void][Gui.Win32Ui]::SetCurrentProcessExplicitAppUserModelID('MiniMax.H3Studio.Setup') } catch { }

# (правка 766) Окно иногда «моргает»: панели с самокраской (рамка, прогресс,
# полоса прокрутки) при перерисовке сначала стирают фон, потом рисуют —
# на глазах вспышка.
#
# (правка 832) ФЛАГ AllPaintingInWmPaint ОСТАВЛЕН — он отключает обработку
# WM_ERASEBKGND, и именно этим убирается «вспышка» (erase-стирание перед
# отрисовкой). Но вместе с ним WinForms перестаёт заливать фон сам, поэтому
# фон теперь заливается ЯВНО в обработчиках Paint (Fill-Rect) — иначе на
# части машин незалитая область оставалась ПРОЗРАЧНОЙ (пользователь видел
# сквозь окно установщика рабочий стол, а текст/рамки рисовались).
#
# (правка 832) WS_EX_COMPOSITED УБРАН: флаг deprecated и на некоторых
# конфигурациях DWM даёт именно «прозрачное окно» (а правки 768/772 уже
# воевали с его побочными эффектами). От «моргания» теперь спасает
# AllPaintingInWmPaint + явная заливка фона.
$script:SetStyleMethod = [System.Windows.Forms.Control].GetMethod(
    'SetStyle',
    [System.Reflection.BindingFlags]::Instance -bor [System.Reflection.BindingFlags]::NonPublic)
function Enable-DoubleBuffering($ctrl) {
    try {
        $st = [System.Windows.Forms.ControlStyles]::OptimizedDoubleBuffer -bor `
              [System.Windows.Forms.ControlStyles]::AllPaintingInWmPaint
        [void]$script:SetStyleMethod.Invoke($ctrl, [object[]]@($st, $true))
    } catch { }
}

# (правка 832) Явная заливка фона прямоугольника. Все панели с самокраской
# рисуют фон сами: WM_ERASEBKGND отключён (AllPaintingInWmPaint), поэтому
# без этой заливки фон панели просто отсутствует.
function Fill-Rect($g, [System.Drawing.Color]$Color, [int]$X, [int]$Y, [int]$W, [int]$H) {
    try {
        if ($W -le 0 -or $H -le 0) { return }
        $b = New-Object System.Drawing.SolidBrush($Color)
        $g.FillRectangle($b, $X, $Y, $W, $H)
        $b.Dispose()
    } catch { }
}

function New-RoundPath {
    param([double]$W, [double]$H, [double]$R = 8, [double]$Inset = 0.5)
    if ($W -le 0 -or $H -le 0) { return $null }
    $max = [Math]::Min($W, $H) / 2
    if ($R -gt $max) { $R = $max }
    $d = 2 * $R
    $p = New-Object System.Drawing.Drawing2D.GraphicsPath
    try {
        $p.AddArc($Inset, $Inset, $d, $d, 180, 90)
        $p.AddArc(($W - $d - $Inset), $Inset, $d, $d, 270, 90)
        $p.AddArc(($W - $d - $Inset), ($H - $d - $Inset), $d, $d, 0, 90)
        $p.AddArc($Inset, ($H - $d - $Inset), $d, $d, 90, 90)
        $p.CloseFigure()
    } catch { }
    return $p
}

if (-not $Root) { $Root = Split-Path -Parent $PSScriptRoot }
$Root = [IO.Path]::GetFullPath($Root)
if ($Root.Length -gt 3 -and $Root.EndsWith('\')) { $Root = $Root.Substring(0, $Root.Length - 1) }

# (правка 964) Апдейт привозит готовую сборку со штампом версии — значит
# ComfyUI/Python уже стоят и их не надо переустанавливать. Иначе окно
# «Зависимости» после каждого обновления заново качало torch (~3.5 ГБ).
# Чистая установка (штампа нет) по-прежнему ставит всё целиком.
if (-not $PSBoundParameters.ContainsKey('SkipComfy')) {
    try {
        $stampPath = Join-Path $Root '.next\H3_APP_VERSION'
        if (Test-Path -LiteralPath $stampPath) {
            $stamp = (Get-Content -LiteralPath $stampPath -Raw -Encoding UTF8).Trim()
            $pkgVer = (Get-Content -LiteralPath (Join-Path $Root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
            # (правка 1373) Штампа теперь достаточно и на чистой установке:
            # setup.exe везёт готовую .next. SkipComfy нужен только когда
            # ComfyUI УЖЕ установлен (апдейт поверх существующей студии),
            # иначе чистая установка проскочила бы шаги ComfyUI/Python.
            $comfyThere = (Test-Path -LiteralPath (Join-Path $Root 'ComfyUI\main.py')) -or
                          (Test-Path -LiteralPath (Join-Path $Root 'ComfyUI-Easy-Install\ComfyUI\main.py'))
            if ($stamp -and $stamp -eq $pkgVer -and $comfyThere) { $SkipComfy = $true }
        }
    } catch { }
}

$Cache = Join-Path $Root '.install-cache'
$StatusFile = Join-Path $Cache 'setup_status.json'
$InstallPs = Join-Path $Root 'install\install.ps1'
$LogFile = Join-Path $Root 'install.log'
# (правка 789) stderr скрытого powershell-процесса install.ps1: если скрипт
# умирает от ошибки до записи статуса, его вывод сохраняется здесь, и окно
# показывает причину вместо «смотрите лог вручную».
$ErrLog = Join-Path $Cache 'install_stderr.txt'
$IconIco = Join-Path $Root 'electron\icons\icon.ico'
$IconPng = Join-Path $Root 'electron\icons\icon-128.png'
$PsExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

$script:pct = 0
$script:child = $null
$script:doneAt = $null
$script:state = 'idle'
$script:monitorOnly = $false
$script:closing = $false
$script:barTrackH = 100
$script:lastLogChange = Get-Date

# --------------------------------------------------------------- palette ---
# Тёмно-серая тема приложения (.dark-gray), см. src/app/globals.css
$C_BG = [System.Drawing.ColorTranslator]::FromHtml('#1c1c20')
$C_HEAD = [System.Drawing.ColorTranslator]::FromHtml('#1c1c20')
$C_HEAD_LINE = [System.Drawing.ColorTranslator]::FromHtml('#101012')
$C_BORDER = [System.Drawing.ColorTranslator]::FromHtml('#34343a')
$C_TEXT = [System.Drawing.ColorTranslator]::FromHtml('#e8e8ec')
$C_MUTED = [System.Drawing.ColorTranslator]::FromHtml('#9a9aa4')
$C_HEAD_TEXT = [System.Drawing.ColorTranslator]::FromHtml('#8b8b94')
$C_SOFT = [System.Drawing.ColorTranslator]::FromHtml('#d8d8de')
$C_TRACK = [System.Drawing.ColorTranslator]::FromHtml('#2f2f36')
$C_BTN = [System.Drawing.ColorTranslator]::FromHtml('#2b2b31')
$C_BTN_HOVER = [System.Drawing.ColorTranslator]::FromHtml('#33333a')
$C_LOG_BG = [System.Drawing.ColorTranslator]::FromHtml('#17171a')
$C_LOG_BORDER = [System.Drawing.ColorTranslator]::FromHtml('#2a2a30')
$C_LOG_TEXT = [System.Drawing.ColorTranslator]::FromHtml('#a8a8b3')
$C_ERR = [System.Drawing.ColorTranslator]::FromHtml('#ef4444')
$C_OK = [System.Drawing.ColorTranslator]::FromHtml('#34d399')
$C_A = [System.Drawing.ColorTranslator]::FromHtml('#f59e0b')
$C_B = [System.Drawing.ColorTranslator]::FromHtml('#a78bfa')
$C_INFO = [System.Drawing.ColorTranslator]::FromHtml('#22d3ee')
$C_WARN = [System.Drawing.ColorTranslator]::FromHtml('#fbbf24')
$C_SB_TRACK = [System.Drawing.ColorTranslator]::FromHtml('#232328')
$C_SB_THUMB = [System.Drawing.ColorTranslator]::FromHtml('#4a4a52')
$C_SB_HOVER = [System.Drawing.ColorTranslator]::FromHtml('#5c5c66')

# ------------------------------------------------------------ log buffer ---
$script:logFrom = 0
$script:logBuf = New-Object System.Text.StringBuilder
$script:logShown = ''
try { if (Test-Path $LogFile) { $script:logFrom = (Get-Item $LogFile).Length } } catch { }

function Read-NewLog {
    try {
        if (-not (Test-Path $LogFile)) { return }
        $chunk = ''
        $fs = [IO.File]::Open($LogFile, 'Open', 'Read', 'ReadWrite')
        try {
            if ($fs.Length -lt $script:logFrom) {
                $script:logFrom = 0
                [void]$script:logBuf.Clear()
            }
            [void]$fs.Seek($script:logFrom, 'Begin')
            $sr = New-Object IO.StreamReader($fs, [Text.Encoding]::UTF8)
            $chunk = $sr.ReadToEnd()
            $script:logFrom = $fs.Position
            $sr.Dispose()
        } finally { $fs.Dispose() }
        if ($chunk) {
            if ($chunk[0] -eq [char]0xFEFF) { $chunk = $chunk.Substring(1) }
            [void]$script:logBuf.Append($chunk)
        }
    } catch { return }
}

function Get-Status {
    try {
        if (-not (Test-Path $StatusFile)) { return $null }
        # (правка 942) раздутый файл статуса не читаем: парсить сотни мегабайт в
        # окно установки нельзя. Кодировка - явная UTF-8 (PS 5.1 иначе читает
        # UTF-8 без BOM как ANSI и портит кириллицу).
        if ((Get-Item -LiteralPath $StatusFile).Length -gt 262144) { return $null }
        return (Get-Content -Path $StatusFile -Raw -Encoding UTF8 | ConvertFrom-Json)
    } catch { return $null }
}

function Write-StatusError([string]$Title, [string]$Hint = '') {
    try {
        New-Item -ItemType Directory -Force -Path $Cache | Out-Null
        $o = [ordered]@{
            state = 'error'; step = 0; total = 9
            title = $Title; pid = 0
            # (правка 941) hint/log - то же, что пишет install.ps1: заставка и окно
            # установки показывают причину и путь к логу, а не только «ошибка».
            hint  = $Hint
            log   = (Join-Path $Root 'install.log')
            speed = 0
            detail = ''
            elapsed_min = 0
            ts    = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
        }
        $json = ($o | ConvertTo-Json -Compress)
        [IO.File]::WriteAllText($StatusFile, $json, (New-Object System.Text.UTF8Encoding($false)))
    } catch { }
}

function Test-PidAlive([int]$ProcessId) {
    if ($ProcessId -le 0) { return $false }
    return ($null -ne (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue))
}

# --------------------------------------------------------------- window ---

$form = New-Object System.Windows.Forms.Form
$form.Text = 'MiniMax H3 Studio 7 - установка зависимостей'
$form.ClientSize = New-Object System.Drawing.Size(668, 442)
# (правка 762) Рамку рисует панель контента, а не фон формы: тогда она сама
# повторяет скруглённые углы (на углах фон формы обрезался и окантовка пропадала).
$form.BackColor = $C_BG
$form.ForeColor = $C_TEXT
$form.FormBorderStyle = 'None'
$form.MaximizeBox = $false
$form.MinimizeBox = $false
$form.StartPosition = 'CenterScreen'
$form.TopMost = $true
$form.Font = New-Object System.Drawing.Font('Segoe UI', 9)
Enable-DoubleBuffering $form
# (правка 832) Фон самой формы — тоже явно: окно установщика не должно быть
# прозрачным (у пользователя сквозь него был виден рабочий стол).
$form.Add_Paint({
    param($s, $e)
    Fill-Rect $e.Graphics $C_BG 0 0 $s.Width $s.Height
})
if (Test-Path $IconIco) {
    try { $form.Icon = New-Object System.Drawing.Icon($IconIco) } catch { }
}

# Радиус рамки = радиусу скругления окна: линия идёт по кромке и не срезается DWM.
$C_BORDER_R = 8

function Draw-WindowBorder {
    param($g)
    try {
        $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $p = New-RoundPath $form.ClientSize.Width $form.ClientSize.Height $C_BORDER_R 0.5
        if ($p) {
            $pen = New-Object System.Drawing.Pen($C_BORDER, 1)
            $g.DrawPath($pen, $p)
            $pen.Dispose()
            $p.Dispose()
        }
    } catch { }
}

$body = New-Object System.Windows.Forms.Panel
$body.Dock = 'Fill'
$body.BackColor = $C_BG
$body.Add_Paint({
    param($s, $e)
    # (правка 832) Явно заливаем фон: окно установщика не должно быть
    # прозрачным (сквозь него был виден рабочий стол).
    Fill-Rect $e.Graphics $C_BG 0 0 $s.Width $s.Height
    Draw-WindowBorder $e.Graphics
})
Enable-DoubleBuffering $body
$form.Controls.Add($body)

# --- шапка как в приложении (DesktopTitleBar): 36px, лого 16px, тонкий текст
$header = New-Object System.Windows.Forms.Panel
$header.Dock = 'Top'
$header.Height = 36
$header.BackColor = $C_HEAD
# шапка закрывает верхнюю часть окна - верхнюю линию и верхние углы рамки
# дорисовываем в ней (та же кривая в тех же координатах)
$header.Add_Paint({
    param($s, $e)
    # (правка 832) шапка — та же история: заливаем фон явно.
    Fill-Rect $e.Graphics $C_HEAD 0 0 $s.Width $s.Height
    Draw-WindowBorder $e.Graphics
})
Enable-DoubleBuffering $header
$body.Controls.Add($header)

# (правка 762) Разделительная линия шапки - отдельная полоска поверх кнопок:
# раньше кнопки «свернуть»/«закрыть» перекрывали её своим фоном.
$headLine = New-Object System.Windows.Forms.Panel
$headLine.Dock = 'Bottom'
$headLine.Height = 1
$headLine.BackColor = $C_HEAD_LINE
$header.Controls.Add($headLine)
$headLine.BringToFront()

# Логотип: уменьшаем крупный PNG качественно (иначе 16px-кадр .ico рябит)
$logo = $null
try {
    if (Test-Path $IconPng) {
        $src = [System.Drawing.Image]::FromFile($IconPng)
        $logo = New-Object System.Drawing.Bitmap(16, 16)
        $lg = [System.Drawing.Graphics]::FromImage($logo)
        $lg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $lg.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $lg.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $lg.DrawImage($src, 0, 0, 16, 16)
        $lg.Dispose()
        $src.Dispose()
    }
} catch { $logo = $null }

$iconBox = New-Object System.Windows.Forms.PictureBox
$iconBox.Size = New-Object System.Drawing.Size(16, 16)
$iconBox.Location = New-Object System.Drawing.Point(12, 10)
$iconBox.BackColor = [System.Drawing.Color]::Transparent
if ($logo) { $iconBox.Image = $logo }
$header.Controls.Add($iconBox)

$headerTitle = New-Object System.Windows.Forms.Label
$headerTitle.Text = 'MiniMax H3 Studio 7'
$headerTitle.Font = New-Object System.Drawing.Font('Segoe UI', 8.5)
$headerTitle.ForeColor = $C_HEAD_TEXT
$headerTitle.AutoSize = $true
$headerTitle.BackColor = [System.Drawing.Color]::Transparent
$headerTitle.Location = New-Object System.Drawing.Point(36, 10)
$header.Controls.Add($headerTitle)

$headerMin = New-Object System.Windows.Forms.Button
$headerMin.Text = '–'
$headerMin.Font = New-Object System.Drawing.Font('Segoe UI', 10)
$headerMin.FlatStyle = 'Flat'
$headerMin.FlatAppearance.BorderSize = 0
$headerMin.FlatAppearance.MouseOverBackColor = [System.Drawing.ColorTranslator]::FromHtml('#2c2c31')
$headerMin.FlatAppearance.MouseDownBackColor = [System.Drawing.ColorTranslator]::FromHtml('#36363c')
$headerMin.BackColor = $C_HEAD
$headerMin.ForeColor = $C_HEAD_TEXT
$headerMin.Location = New-Object System.Drawing.Point(576, 2)
$headerMin.Size = New-Object System.Drawing.Size(40, 33)
$headerMin.TabStop = $false
$header.Controls.Add($headerMin)

$headerX = New-Object System.Windows.Forms.Button
$headerX.Text = '✕'
$headerX.Font = New-Object System.Drawing.Font('Segoe UI', 9)
$headerX.FlatStyle = 'Flat'
$headerX.FlatAppearance.BorderSize = 0
$headerX.FlatAppearance.MouseOverBackColor = $C_ERR
$headerX.FlatAppearance.MouseDownBackColor = [System.Drawing.ColorTranslator]::FromHtml('#dc2626')
$headerX.BackColor = $C_HEAD
$headerX.ForeColor = $C_HEAD_TEXT
$headerX.Location = New-Object System.Drawing.Point(616, 2)
$headerX.Size = New-Object System.Drawing.Size(40, 33)
$headerX.TabStop = $false
$header.Controls.Add($headerX)

$headerMin.Add_MouseEnter({ $headerMin.ForeColor = $C_TEXT })
$headerMin.Add_MouseLeave({ $headerMin.ForeColor = $C_HEAD_TEXT })
$headerX.Add_MouseEnter({ $headerX.ForeColor = [System.Drawing.Color]::White })
$headerX.Add_MouseLeave({ $headerX.ForeColor = $C_HEAD_TEXT })

function Begin-Drag {
    try {
        [void][Gui.Win32Ui]::ReleaseCapture()
        [void][Gui.Win32Ui]::SendMessage($form.Handle, 0xA1, [IntPtr]2, [IntPtr]::Zero)
    } catch { }
}
$header.Add_MouseDown({ Begin-Drag })
$headerTitle.Add_MouseDown({ Begin-Drag })
$iconBox.Add_MouseDown({ Begin-Drag })

# --- контент
$title = New-Object System.Windows.Forms.Label
$title.Text = 'MiniMax H3 Studio 7'
$title.Font = New-Object System.Drawing.Font('Segoe UI', 16, [System.Drawing.FontStyle]::Bold)
$title.ForeColor = $C_TEXT
$title.AutoSize = $true
$title.Location = New-Object System.Drawing.Point(26, 50)
$body.Controls.Add($title)

$subtitle = New-Object System.Windows.Forms.Label
$subtitle.Text = 'Установка компонентов — первый запуск (один раз)'
$subtitle.Font = New-Object System.Drawing.Font('Segoe UI', 9)
$subtitle.ForeColor = $C_MUTED
$subtitle.AutoSize = $true
$subtitle.Location = New-Object System.Drawing.Point(28, 88)
$body.Controls.Add($subtitle)

$status = New-Object System.Windows.Forms.Label
$status.Text = 'Подготовка...'
$status.Font = New-Object System.Drawing.Font('Segoe UI', 10.5)
$status.ForeColor = $C_SOFT
$status.AutoSize = $false
$status.AutoEllipsis = $true
$status.UseMnemonic = $false
$status.Location = New-Object System.Drawing.Point(26, 118)
$status.Size = New-Object System.Drawing.Size(466, 24)
$body.Controls.Add($status)

$bar = New-Object System.Windows.Forms.Panel
$bar.Location = New-Object System.Drawing.Point(26, 150)
$bar.Size = New-Object System.Drawing.Size(616, 12)
$bar.BackColor = $C_BG
$bar.Add_Paint({
    param($s, $e)
    try {
        $g = $e.Graphics
        # (правка 832) фон полосы прогресса — явно (иначе видна «дыра»).
        Fill-Rect $g $C_BG 0 0 $s.Width $s.Height
        $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $w = $s.Width - 1; $h = $s.Height - 1; $r = 5
        $path = New-Object System.Drawing.Drawing2D.GraphicsPath
        $path.AddArc(0, 0, 2 * $r, 2 * $r, 180, 90)
        $path.AddArc($w - 2 * $r, 0, 2 * $r, 2 * $r, 270, 90)
        $path.AddArc($w - 2 * $r, $h - 2 * $r, 2 * $r, 2 * $r, 0, 90)
        $path.AddArc(0, $h - 2 * $r, 2 * $r, 2 * $r, 90, 90)
        $path.CloseFigure()
        $track = New-Object System.Drawing.SolidBrush($C_TRACK)
        $g.FillPath($track, $path)
        $fill = [int](($w + 1) * $script:pct / 100)
        if ($fill -gt 3) {
            $g.SetClip($path)
            $lg = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
                (New-Object System.Drawing.Point(0, 0)),
                (New-Object System.Drawing.Point($w, 0)), $C_A, $C_B)
            $g.FillRectangle($lg, 0, 0, $fill, $h + 1)
            $g.ResetClip()
            $lg.Dispose()
        }
        $track.Dispose()
        $path.Dispose()
    } catch { }
})
Enable-DoubleBuffering $bar
$body.Controls.Add($bar)

$stepText = New-Object System.Windows.Forms.Label
$stepText.Text = ''
$stepText.Font = New-Object System.Drawing.Font('Segoe UI', 8.5)
$stepText.ForeColor = $C_HEAD_TEXT
$stepText.AutoSize = $true
$stepText.Location = New-Object System.Drawing.Point(26, 168)
$body.Controls.Add($stepText)

$pctText = New-Object System.Windows.Forms.Label
$pctText.Text = '0%'
$pctText.Font = New-Object System.Drawing.Font('Segoe UI', 8.5)
$pctText.ForeColor = $C_HEAD_TEXT
$pctText.AutoSize = $false
$pctText.TextAlign = 'MiddleRight'
$pctText.Location = New-Object System.Drawing.Point(546, 166)
$pctText.Size = New-Object System.Drawing.Size(96, 20)
$body.Controls.Add($pctText)

# (правка 762) живая скорость загрузки - справа в строке статуса, напротив
# «[6/9] ffmpeg»: видно, качается или встало
$speedText = New-Object System.Windows.Forms.Label
$speedText.Text = ''
$speedText.Font = New-Object System.Drawing.Font('Segoe UI', 10)
$speedText.ForeColor = $C_INFO
$speedText.AutoSize = $false
$speedText.TextAlign = 'MiddleRight'
$speedText.Location = New-Object System.Drawing.Point(496, 118)
$speedText.Size = New-Object System.Drawing.Size(146, 24)
$body.Controls.Add($speedText)

# --- лог: тёмная панель + своя тонкая полоса прокрутки
$logWrap = New-Object System.Windows.Forms.Panel
$logWrap.Location = New-Object System.Drawing.Point(26, 196)
$logWrap.Size = New-Object System.Drawing.Size(616, 170)
$logWrap.BackColor = $C_LOG_BG
$logWrap.Add_Paint({
    param($s, $e)
    try {
        # (правка 832) фон лог-панели — явно (иначе панель прозрачна).
        Fill-Rect $e.Graphics $C_LOG_BG 0 0 $s.Width $s.Height
        $pen = New-Object System.Drawing.Pen($C_LOG_BORDER, 1)
        $e.Graphics.DrawRectangle($pen, 0, 0, ($s.Width - 1), ($s.Height - 1))
        $pen.Dispose()
    } catch { }
})
Enable-DoubleBuffering $logWrap
$body.Controls.Add($logWrap)

# TextBox шире панели: нативная белая полоса прокрутки уходит за границу и
# обрезается панелью. Своя полоса рисуется справа поверх.
$logBox = New-Object System.Windows.Forms.TextBox
$logBox.Multiline = $true
$logBox.ReadOnly = $true
$logBox.ScrollBars = 'Vertical'
$logBox.WordWrap = $false
$logBox.BorderStyle = 'None'
$logBox.BackColor = $C_LOG_BG
$logBox.ForeColor = $C_LOG_TEXT
$logBox.Font = New-Object System.Drawing.Font('Consolas', 8.25)
$logBox.Location = New-Object System.Drawing.Point(1, 2)
$logBox.Size = New-Object System.Drawing.Size(640, 166)
$logBox.TabStop = $false
$logWrap.Controls.Add($logBox)
$logBox.Add_MouseEnter({ try { $logBox.Focus() } catch { } })

$logBar = New-Object System.Windows.Forms.Panel
$logBar.Location = New-Object System.Drawing.Point(605, 6)
$logBar.Size = New-Object System.Drawing.Size(6, 158)
$logBar.BackColor = $C_LOG_BG
$logWrap.Controls.Add($logBar)
$logBar.BringToFront()
Enable-DoubleBuffering $logBar

function Fill-Round($g, $brush, $x, $y, $w, $h, $r) {
    if ($w -le 0 -or $h -le 0) { return }
    $max = [int]([math]::Floor([math]::Min($w, $h) / 2))
    if ($r -gt $max) { $r = $max }
    if ($r -lt 1) { $g.FillRectangle($brush, $x, $y, $w, $h); return }
    $d = 2 * $r
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $path.AddArc($x, $y, $d, $d, 180, 90)
    $path.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
    $path.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
    $path.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    $g.FillPath($brush, $path)
    $path.Dispose()
}

function Get-ScrollGeom {
    $si = New-Object Gui.Win32Ui+SCROLLINFO
    $si.cbSize = [uint32][System.Runtime.InteropServices.Marshal]::SizeOf([type]([Gui.Win32Ui+SCROLLINFO]))
    $si.fMask = 0x17
    if ($logBox.IsHandleCreated) {
        [void][Gui.Win32Ui]::GetScrollInfo($logBox.Handle, 1, [ref]$si)
    }
    $trackH = [int]$script:barTrackH
    $range = [int][math]::Max(1, ($si.nMax - $si.nMin + 1))
    $page = [int][math]::Max(1, $si.nPage)
    $ratio = [math]::Min(1.0, $page / $range)
    $thumbH = [int][math]::Max(16, [int]($trackH * $ratio))
    if ($thumbH -gt $trackH) { $thumbH = $trackH }
    $maxTop = [int][math]::Max(0, $trackH - $thumbH)
    $denom = [int][math]::Max(1, $range - $page)
    $frac = ($si.nPos - $si.nMin) / $denom
    if ($frac -lt 0) { $frac = 0 }
    if ($frac -gt 1) { $frac = 1 }
    [pscustomobject]@{
        si = $si; range = $range; page = $page
        thumbH = $thumbH; maxTop = $maxTop; denom = $denom
        thumbTop = [int]($maxTop * $frac)
    }
}

function Scroll-ToPos([int]$Pos) {
    if (-not $logBox.IsHandleCreated) { return }
    $g = Get-ScrollGeom
    $delta = $Pos - $g.si.nPos
    if ($delta -ne 0) {
        [void][Gui.Win32Ui]::SendMessage($logBox.Handle, 0xB6, [IntPtr]::Zero, [IntPtr]$delta)
    }
}

$logBar.Add_Paint({
    param($s, $e)
    try {
        $g = $e.Graphics
        # (правка 832) фон полосы прокрутки — явно (иначе видна «дыра»).
        Fill-Rect $g $C_LOG_BG 0 0 $s.Width $s.Height
        $g.SmoothingMode = 'AntiAlias'
        $pad = 4
        $trkY = $pad
        $trkH = $s.Height - $pad * 2
        $script:barTrackH = $trkH
        $tb = New-Object System.Drawing.SolidBrush($C_SB_TRACK)
        Fill-Round $g $tb 0 $trkY $s.Width $trkH 3
        $tb.Dispose()
        $geom = Get-ScrollGeom
        if ($geom.range -gt $geom.page) {
            $col = $C_SB_THUMB
            if ($script:barHover) { $col = $C_SB_HOVER }
            $brush = New-Object System.Drawing.SolidBrush($col)
            Fill-Round $g $brush 0 ($trkY + $geom.thumbTop) $s.Width $geom.thumbH 3
            $brush.Dispose()
        }
    } catch { }
})
$logBar.Add_MouseEnter({ $script:barHover = $true; $logBar.Invalidate() })
$logBar.Add_MouseLeave({ $script:barHover = $false; $logBar.Invalidate() })
$logBar.Add_MouseDown({
    param($s, $e)
    try {
        $geom = Get-ScrollGeom
        $scale = $script:barTrackH / [double]([math]::Max(1, $geom.si.nMax - $geom.si.nMin + 1))
        $thumbAbs = 4 + $geom.thumbTop
        if ($e.Y -ge ($thumbAbs - 2) -and $e.Y -le ($thumbAbs + $geom.thumbH + 2)) {
            $script:dragFrom = $e.Y
            $script:dragPos = $geom.si.nPos
            $script:dragging = $true
            $logBar.Capture = $true
        } else {
            $dir = 2
            if ($e.Y -gt $thumbAbs) { $dir = 3 }
            [void][Gui.Win32Ui]::SendMessage($logBox.Handle, 0x115, [IntPtr]$dir, [IntPtr]::Zero)
            $logBar.Invalidate()
        }
    } catch { }
})
$logBar.Add_MouseMove({
    param($s, $e)
    if (-not $script:dragging) { return }
    try {
        $geom = Get-ScrollGeom
        $dy = $e.Y - $script:dragFrom
        if ($geom.maxTop -gt 0) {
            $dPos = [int][math]::Round(($dy / [double]$geom.maxTop) * $geom.denom)
            Scroll-ToPos ($script:dragPos + $dPos)
            $logBar.Invalidate()
        }
    } catch { }
})
$logBar.Add_MouseUp({ $script:dragging = $false; $logBar.Capture = $false; $logBar.Invalidate() })

function Update-LogBox {
    $txt = $script:logBuf.ToString()
    if ($txt.Length -gt 24000) {
        $txt = $txt.Substring($txt.Length - 24000)
        [void]$script:logBuf.Clear()
        [void]$script:logBuf.Append($txt)
    }
    if ($txt -eq $script:logShown) {
        $logBar.Invalidate()
        return
    }
    $follow = $true
    $firstVisible = 0
    if ($logBox.IsHandleCreated) {
        $geom = Get-ScrollGeom
        $follow = (($geom.si.nPos + $geom.page) -ge ($geom.range - 1))
        if (-not $follow) {
            $firstVisible = [Gui.Win32Ui]::SendMessage($logBox.Handle, 0xCE, [IntPtr]::Zero, [IntPtr]::Zero).ToInt32()
        }
    }
    # (правка 766) Дописываем новые строки (AppendText), а не заменяем весь
    # текст: полная замена (WM_SETTEXT) стирает и заново рисует весь лог —
    # при частых строках окна это заметно моргает. Полная замена остаётся
    # только при обрезке буфера.
    if ($script:logShown.Length -gt 0 -and $txt.Length -gt $script:logShown.Length -and
        $txt.StartsWith($script:logShown, [System.StringComparison]::Ordinal)) {
        $logBox.AppendText($txt.Substring($script:logShown.Length))
    } else {
        $logBox.Text = $txt
    }
    if ($follow) {
        $logBox.SelectionStart = $logBox.TextLength
        $logBox.SelectionLength = 0
        $logBox.ScrollToCaret()
    } elseif ($logBox.IsHandleCreated) {
        $cur = [Gui.Win32Ui]::SendMessage($logBox.Handle, 0xCE, [IntPtr]::Zero, [IntPtr]::Zero).ToInt32()
        [void][Gui.Win32Ui]::SendMessage($logBox.Handle, 0xB6, [IntPtr]::Zero, [IntPtr]($firstVisible - $cur))
    }
    $script:logShown = $txt
    $script:lastLogChange = Get-Date
    $logBar.Invalidate()
}

$hint = New-Object System.Windows.Forms.Label
$hint.Text = 'Установка идёт в фоне — окно можно свернуть, но не закрывать'
$hint.Font = New-Object System.Drawing.Font('Segoe UI', 8)
$hint.ForeColor = $C_HEAD_TEXT
$hint.AutoSize = $true
$hint.Location = New-Object System.Drawing.Point(26, 382)
$body.Controls.Add($hint)

$closeBtn = New-Object System.Windows.Forms.Button
$closeBtn.Text = 'Закрыть'
$closeBtn.Font = New-Object System.Drawing.Font('Segoe UI', 9)
$closeBtn.FlatStyle = 'Flat'
$closeBtn.FlatAppearance.BorderColor = $C_BORDER
$closeBtn.FlatAppearance.MouseOverBackColor = $C_BTN_HOVER
$closeBtn.FlatAppearance.MouseDownBackColor = $C_TRACK
$closeBtn.BackColor = $C_BTN
$closeBtn.ForeColor = $C_SOFT
$closeBtn.Location = New-Object System.Drawing.Point(538, 398)
$closeBtn.Size = New-Object System.Drawing.Size(104, 32)
$closeBtn.TabStop = $false
$body.Controls.Add($closeBtn)

# (правка 764) Запуск программы - только по кнопке и только после успешной
# установки зависимостей (раньше окно само запускало приложение и закрывалось).
$runBtn = New-Object System.Windows.Forms.Button
$runBtn.Text = 'Запустить программу'
$runBtn.Font = New-Object System.Drawing.Font('Segoe UI', 9)
$runBtn.FlatStyle = 'Flat'
$runBtn.FlatAppearance.BorderColor = $C_BORDER
$runBtn.FlatAppearance.MouseOverBackColor = $C_BTN_HOVER
$runBtn.FlatAppearance.MouseDownBackColor = $C_TRACK
$runBtn.BackColor = $C_BTN
$runBtn.ForeColor = $C_SOFT
$runBtn.Location = New-Object System.Drawing.Point(352, 398)
$runBtn.Size = New-Object System.Drawing.Size(174, 32)
$runBtn.TabStop = $false
$runBtn.Visible = $false
$body.Controls.Add($runBtn)

# ------------------------------------------------------------------- flow ---

function Stop-Install {
    # (правка 790) Помечать установку ошибкой есть смысл только пока она
    # реально идёт. Раньше закрытие окна ПОСЛЕ успешной установки затирало
    # статус «done» ошибкой «Установка прервана пользователем», и заставка
    # показывала её при каждом следующем запуске.
    $st = Get-Status
    $live = $false
    if ($st) {
        $live = ($st.state -eq 'running' -and (Test-PidAlive ([int]$st.pid)))
    } elseif ($script:child -and -not $script:child.HasExited) {
        $live = $true
    }
    if (-not $live) { return }
    if ($script:child -and -not $script:child.HasExited) {
        try { & "$env:SystemRoot\System32\taskkill.exe" /T /F /PID $script:child.Id 2>$null | Out-Null } catch { }
        try { $script:child.Kill() } catch { }
    }
    Write-StatusError 'Установка прервана пользователем'
}

function Start-App {
    # (правка 764) запуск теперь только по кнопке «Запустить программу»
    try {
        $vbs = Join-Path $Root 'start_hidden.vbs'
        if (Test-Path $vbs) {
            Start-Process -FilePath "$env:SystemRoot\System32\wscript.exe" -ArgumentList ('"' + $vbs + '"') -WorkingDirectory $Root | Out-Null
        } else {
            $bat = Join-Path $Root 'start.bat'
            Start-Process -FilePath "$env:SystemRoot\System32\cmd.exe" -ArgumentList ('/c start "" /min "' + $bat + '" :hidden') -WorkingDirectory $Root -WindowStyle Hidden | Out-Null
        }
    } catch { }
}

# (правка 789) install.ps1 завершился, не оставив финального статуса (файл
# статуса отсутствует/не читается или в нём завис «running» с мёртвым
# процессом) — значит скрипт умер молча. Показываем код выхода, приклеиваем
# к лог-панели хвост stderr и даём подсказку про VPN/прокси: типовая причина
# тихого обрыва скачиваний (проверено на реальном случае с VPN).
function Show-Crash {
    $code = -1
    if ($script:child) { try { $code = $script:child.ExitCode } catch { } }
    $script:state = 'error'
    $status.Text = ('Установка прервалась (код ' + $code + ') без отчёта')
    $status.ForeColor = $C_ERR
    $hint.Text = 'Частая причина — VPN или прокси мешают загрузке. Отключите их и запустите программу снова: установка продолжится с места обрыва.'
    try {
        if (Test-Path $ErrLog) {
            $tail = @(Get-Content -LiteralPath $ErrLog -Tail 20 -ErrorAction SilentlyContinue)
            if ($tail.Count -gt 0) {
                if ($script:logBuf.Length -eq 0) { [void]$script:logBuf.AppendLine('--- вывод install.ps1 (stderr) ---') }
                foreach ($l in $tail) { [void]$script:logBuf.AppendLine([string]$l) }
            }
        }
    } catch { }
    $script:child = $null
}

function Start-Install {
    $st = Get-Status
    if ($st -and $st.state -eq 'running' -and (Test-PidAlive ([int]$st.pid))) {
        $script:monitorOnly = $true
        $script:state = 'running'
        $status.Text = 'Установка уже идёт — показываю прогресс...'
        return
    }
    if (-not (Test-Path $InstallPs)) {
        $status.Text = 'Не найден файл install\install.ps1'
        $status.ForeColor = $C_ERR
        # (правка 941) сразу объясняем: файл исчезает, если папку программы
        # перемещали или студию достали из архива исходников без установщика.
        $hint.AutoSize = $false
        $hint.Font = New-Object System.Drawing.Font('Segoe UI', 7.5)
        $hint.Size = New-Object System.Drawing.Size(616, 30)
        $hint.Location = New-Object System.Drawing.Point(26, 366)
        $hint.Text = ('Файл установки потерян из папки программы (' + $InstallPs + '). Обновите студию или переустановите её.')
        $script:state = 'error'
        return
    }
    try {
        $argLine = '-NoProfile -NoLogo -ExecutionPolicy Bypass -File "' + $InstallPs + '" -Root "' + $Root + '" -NoPause'
        if ($SkipComfy) { $argLine += ' -SkipComfy' }
        # (правка 964) Перед новым запуском убираем ПРОШЛЫЙ setup_status.json:
        # иначе окно показывало старое «Готово, шаг 9/9» из предыдущей установки,
        # пока новый install.ps1 в это время качал torch. «Запустить программу»
        # появлялось поверх реально идущей установки.
        Remove-Item -LiteralPath $StatusFile -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath ($StatusFile + '.tmp') -Force -ErrorAction SilentlyContinue
        # (правка 789) stderr ребёнка в файл: без него вывод упавшего
        # install.ps1 пропадал в скрытом окне, и «без отчёта» было непонятно.
        try { New-Item -ItemType Directory -Force -Path $Cache | Out-Null } catch { }
        $script:child = Start-Process -FilePath $PsExe -ArgumentList $argLine -WorkingDirectory $Root -WindowStyle Hidden -RedirectStandardError $ErrLog -PassThru
        $script:state = 'running'
        $script:lastLogChange = Get-Date
        $status.Text = 'Запуск установки...'
    } catch {
        $status.Text = ('Не удалось запустить установку: ' + $_.Exception.Message)
        $status.ForeColor = $C_ERR
        $script:state = 'error'
    }
}

function Update-Ui {
    Read-NewLog
    Update-LogBox

    if ($script:state -eq 'done' -or $script:state -eq 'error') { return }
    $st = Get-Status
    # (правка 789) раньше «без отчёта» срабатывало только если файл статуса
    # вовсе пропал; зависший «running» с мёртвым процессом показывался как
    # вечные 0%. Теперь оба варианта ведут в Show-Crash.
    if (-not $script:monitorOnly -and $script:child -and $script:child.HasExited -and
        (-not $st -or $st.state -eq 'running')) {
        Show-Crash
        return
    }
    if (-not $st) { return }

    switch ($st.state) {
        'running' {
            $total = [int]$st.total
            if ($total -le 0) { $total = 9 }
            $step = [int]$st.step
            $script:pct = [int][math]::Min(100, [math]::Round(100 * $step / $total))
            $status.Text = ('[' + $step + '/' + $total + ']  ' + $st.title)
            $stepText.Text = ('шаг ' + $step + ' из ' + $total)
            $pctText.Text = ('' + $script:pct + '%')
            $bar.Invalidate()

            # (правка 762) скорость загрузки
            # (правка 766) убрал предупреждение «нет данных N с»: тишина в логе
            # во время установки — нормальное явление (шаги без строк лога),
            # оно пугало юзера. Скорость показываем только когда она есть.
            $sp = 0.0
            if ($null -ne $st.speed) { $sp = [double]$st.speed }
            $detail = ''
            if ($null -ne $st.detail) { $detail = [string]$st.detail }
            # (правка 942) «идёт N мин» берём из отдельного числового поля
            # elapsed_min, которое пишет heartbeat. Раньше он дописывал текст в
            # detail - из-за кодировки (PS 5.1 читает UTF-8 без BOM как ANSI) это
            # ломалось и detail удваивался каждый тик: файл статуса разросся до 1,6 ГБ.
            $elapsed = 0
            if ($null -ne $st.elapsed_min) { $elapsed = [int]$st.elapsed_min }
            if ($elapsed -ge 1) {
                $detail = ('идёт ' + $elapsed + ' мин') + $(if ($detail) { ' · ' + $detail } else { '' })
            }
            if ($detail) {
                $stepText.Text = ('шаг ' + $step + ' из ' + $total + ' · ' + $detail)
            }
            if ($sp -gt 0.05) {
                $speedText.Text = ('скорость ' + $sp.ToString('0.0') + ' МБ/с')
                $speedText.ForeColor = $C_INFO
            } else {
                $speedText.Text = ''
            }

            # (правка 941) нижняя подсказка теперь из install.ps1: шаг сам
            # объясняет, что происходит и сколько это обычно занимает. Фиксируем
            # ширину, чтобы текст переносился, а не уползал за край окна.
            if ($st.hint) {
                $hint.AutoSize = $false
                $hint.Size = New-Object System.Drawing.Size(616, 30)
                $hint.Location = New-Object System.Drawing.Point(26, 366)
                $hint.Text = ([string]$st.hint)
            }
        }
        'done' {
            # (правка 964) «done» от прошлой установки не должен выигрывать у
            # живого дочернего процесса: пока child не завершился, показываем
            # прогресс, а не «Готово» (иначе кнопка запуска появлялась во время
            # скачивания пакетов).
            if ($script:child -and -not $script:child.HasExited) { return }
            $script:pct = 100
            $status.Text = 'Готово - зависимости установлены'
            $status.ForeColor = $C_OK
            $stepText.Text = 'шаг 9 из 9'
            $pctText.Text = '100%'
            $speedText.Text = ''
            $hint.Text = 'Установка завершена. Можно закрыть окно или запустить программу'
            $bar.Invalidate()
            $script:state = 'done'
            $script:doneAt = Get-Date
            $runBtn.Visible = $true
        }
        'error' {
            $script:state = 'error'
            # (правка 941) причину не обрезаем: у сообщений про повреждённый архив
            # путь длинный, и в одну строку влезала только его начало («I:\Mini…» -
            # ровно то, что юзер и присылал в скриншоте). Строку делаем двухстрочной
            # (выше полосы прогресса она не залезает), текст - переносимым.
            $status.AutoEllipsis = $false
            $status.Font = New-Object System.Drawing.Font('Segoe UI', 9)
            $status.Size = New-Object System.Drawing.Size(616, 32)
            $status.Text = ('Ошибка: ' + $st.title)
            $status.ForeColor = $C_ERR
            $speedText.Text = ''
            $hintText = 'Попробуйте запустить программу снова: скачанное не потеряется. Если мешает VPN или прокси — отключите его.'
            if ($st.hint) { $hintText = ([string]$st.hint) }
            if ($st.log) { $hintText = ($hintText + ' Лог: ' + [string]$st.log) }
            $hint.AutoSize = $false
            $hint.Font = New-Object System.Drawing.Font('Segoe UI', 7.5)
            $hint.Size = New-Object System.Drawing.Size(616, 30)
            $hint.Location = New-Object System.Drawing.Point(26, 366)
            $hint.Text = $hintText
        }
    }
}

function Get-CloseConfirmed {
    $running = ($script:state -eq 'running')
    if (-not $running) {
        $st = Get-Status
        $running = ($st -and $st.state -eq 'running')
    }
    if (-not $running) { return $true }
    $r = [System.Windows.Forms.MessageBox]::Show(
        'Прервать установку зависимостей? Уже скачанные файлы останутся, при следующем запуске установка продолжится.',
        'MiniMax H3 Studio 7', 'YesNo', 'Warning')
    return ($r -eq 'Yes')
}

$requestClose = {
    if (-not (Get-CloseConfirmed)) { return }
    Stop-Install
    # (правка 944) флаг ставим ДО Close: иначе FormClosing спрашивает «Прервать
    # установку?» второй раз (state ещё 'running'), а ответ «Нет» оставлял окно
    # открытым при уже остановленном установщике.
    $script:closing = $true
    $form.Close()
}

$headerX.Add_Click($requestClose)
$closeBtn.Add_Click($requestClose)
$headerMin.Add_Click({ try { $form.WindowState = 'Minimized' } catch { } })

$form.Add_FormClosing({
    param($s, $e)
    if ($script:closing) { return }
    if (-not (Get-CloseConfirmed)) { $e.Cancel = $true; return }
    if ($script:state -eq 'running' -or $script:monitorOnly) { Stop-Install }
    $script:closing = $true
})

function Force-Visible {
    try {
        [void][Gui.Win32Ui]::ShowWindow($form.Handle, 1)
        [void][Gui.Win32Ui]::SetForegroundWindow($form.Handle)
        $form.Activate()
    } catch { }
}

# Текст лога не заезжает под свою полосу прокрутки: ограничиваем область
# форматирования (EM_SETRECT) правым отступом.
function Set-LogRect {
    try {
        if (-not $logBox.IsHandleCreated) { return }
        $r = New-Object Gui.Win32Ui+RECT
        $r.Left = 2
        $r.Top = 2
        $r.Right = 601
        $r.Bottom = 163
        [void][Gui.Win32Ui]::SendMessage($logBox.Handle, 0xB3, [IntPtr]::Zero, [ref]$r)
    } catch { }
}

# (правка 762) Скруглённые углы: Windows 11 умеет сам (DWM), иначе режем
# форму по скруглённой области - тогда углы скруглены и на Windows 10.
function Apply-RoundedWindow {
    $okR = $false
    try {
        $v = 2   # DWMWCP_ROUND
        $rc = [Gui.DwmApi]::DwmSetWindowAttribute($form.Handle, 33, [ref]$v, 4)
        if ($rc -eq 0) { $okR = $true }
    } catch { }
    if (-not $okR) {
        try {
            $p = New-RoundPath $form.Width $form.Height $C_ROUND 0
            if ($p) {
                $form.Region = New-Object System.Drawing.Region($p)
                $p.Dispose()
            }
        } catch { }
    }
}

# (правка 832) WS_EX_COMPOSITED УБРАН ПОЛНОСТЬЮ.
# Флаг deprecated; на части конфигураций DWM окно с ним рисуется как
# «полупрозрачное» (сквозь него видно рабочий стол, а текст/рамки рисуются).
# Правки 768/772 уже воевали с его побочными эффектами («полупустое окно»
# после разворота). От «моргания» теперь спасает AllPaintingInWmPaint
# (отключает erase-стирание) + двойная буферизация + явная заливка фона.
function Set-Composited([bool]$On, [switch]$FrameChange) {
    # (правка 832) Заглушка: сам флаг больше не выставляется, но вызовы
    # оставлены (см. Restore-FromMinimized), чтобы не ломать поток управления.
    try {
        if ($FrameChange) {
            [void][Gui.Win32Ui]::RedrawWindow(
                $form.Handle, [IntPtr]::Zero, [IntPtr]::Zero,
                (0x0001 -bor 0x0004 -bor 0x0080 -bor 0x0100 -bor 0x0400))
        }
    } catch { }
}

# (правка 772) Полная перерисовка окна и ВСЕХ дочерних контролов: после
# разворота самокрасочные панели (рамка, прогресс, лог, скроллбар) иначе
# остаются в состоянии «стёрто/недорисовано».
function Force-RepaintAll {
    try {
        [void][Gui.Win32Ui]::RedrawWindow(
            $form.Handle, [IntPtr]::Zero, [IntPtr]::Zero,
            (0x0001 -bor 0x0004 -bor 0x0080 -bor 0x0100 -bor 0x0400))
    } catch { }
    try {
        $form.Invalidate($true)
        $form.Update()
        $logBar.Invalidate()
        $bar.Invalidate()
    } catch { }
}

function Apply-NoFlicker { Set-Composited $true }

$form.Add_Shown({ Force-Visible; Apply-RoundedWindow; Apply-NoFlicker; Set-LogRect; Start-Install })

# (правка 768) Возврат из свернутого состояния: снимаем/ставим комpositing и
# заново заполняем лог — иначе после развертывания окно выглядит «сломанным»
# (полупустое поле лога, пропавшая рамка), пока не придут новые строки.
$script:wasMinimized = $false
$script:restoreRepaint = 0

# (правка 772) Разворот из свёрнутого состояния. Правка 768 снимала/ставила
# WS_EX_COMPOSITED и перерисовывала окно один раз — этого не хватало, когда
# установка уже ЗАВЕРШЕНА: во время установки каждые 800 мс приходят новые
# строки лога и перерисовки «залечивают» кадр, а после «Готово» обновлений
# нет, и артефакт разворота оставался навсегда. Теперь: пересборка кадра
# (SWP_FRAMECHANGED) + немедленная полная перерисовка + несколько добивочных
# проходов в таймере. Заодно лечится смена видимости кнопки «Запустить
# программу», если установка финишировала при свёрнутом окне.
function Restore-FromMinimized {
    try {
        if ($form.WindowState -ne 'Normal') { return }
        $script:logShown = ''
        Update-LogBox
        $logBox.SelectionStart = $logBox.TextLength
        $logBox.SelectionLength = 0
        $logBox.ScrollToCaret()
        Set-LogRect
        Apply-RoundedWindow
        Set-Composited $true -FrameChange
        Force-RepaintAll
        $script:restoreRepaint = 4
    } catch { }
}

$form.Add_Resize({
    try {
        if ($form.WindowState -eq 'Minimized') {
            $script:wasMinimized = $true
            Set-Composited $false
        } elseif ($script:wasMinimized) {
            $script:wasMinimized = $false
            Restore-FromMinimized
        }
    } catch { }
})

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 800
$timer.Add_Tick({
    # (правка 772) добивочные проходы после разворота — работают и в состоянии
    # «Готово», когда обычных обновлений UI больше не происходит
    if ($script:restoreRepaint -gt 0) {
        $script:restoreRepaint--
        Apply-RoundedWindow
        Force-RepaintAll
    }
    Update-Ui
})
$timer.Start()

# (правка 764) Кнопка «Запустить программу»: появляется после «Готово»
$runBtn.Add_Click({
    Start-App
    $script:closing = $true
    $form.Close()
})

[void]$form.ShowDialog()
$timer.Stop()
$timer.Dispose()
try { $mutex.ReleaseMutex(); $mutex.Dispose() } catch { }
