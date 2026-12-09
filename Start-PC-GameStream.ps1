param(
    [int]$Port = 8080,
    [string]$GitHubPagesUrl = ""
)

$ErrorActionPreference = "Stop"
$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $RootDir

if ([string]::IsNullOrWhiteSpace($GitHubPagesUrl)) {
    $SavedPagesFile = Join-Path $RootDir "tools\github-pages-url.txt"
    if (Test-Path $SavedPagesFile) {
        $GitHubPagesUrl = (Get-Content $SavedPagesFile -Raw -ErrorAction SilentlyContinue).Trim()
    }
}
if ([string]::IsNullOrWhiteSpace($GitHubPagesUrl)) {
    try {
        $originUrl = (git -C $RootDir remote get-url origin 2>$null).Trim()
        if ($originUrl -match "github\.com[:/]([^/]+)/([^/.]+?)(?:\.git)?$") {
            $ghUser = $Matches[1].ToLowerInvariant()
            $ghRepo = $Matches[2]
            $GitHubPagesUrl = "https://$ghUser.github.io/$ghRepo/"
        }
    } catch {}
}

Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "   PC Steam Game Stream - Sunshine + Moonlight Web + HTTPS" -ForegroundColor Cyan
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host ""

$LanIp = (
    Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object {
        $_.IPAddress -notlike "127.*" -and
        $_.IPAddress -notlike "169.254.*" -and
        $_.InterfaceAlias -notmatch "Loopback|vEthernet|WSL|Docker|VMware"
    } |
    Select-Object -First 1 -ExpandProperty IPAddress
)
if (-not $LanIp) { $LanIp = "localhost" }

# 1. Check ViGEmBus driver (needed for Xbox/PlayStation controller emulation in Steam games)
$VigemDriver = Join-Path $env:SystemRoot "System32\drivers\ViGEmBus.sys"
$VigemInstaller = Get-ChildItem (Join-Path $RootDir "installers") -Filter "ViGEmBus*.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not (Test-Path $VigemDriver) -and $VigemInstaller) {
    Write-Host "[Setup] Virtual Gamepad Driver (ViGEmBus) is not installed yet." -ForegroundColor Yellow
    Write-Host "        Without it, keyboard/mouse work, but controllers need ViGEmBus." -ForegroundColor Gray
    $ans = Read-Host "Install ViGEmBus now (one-time Windows UAC prompt)? (Y/n)"
    if ($ans -eq "" -or $ans -match "^[Yy]") {
        Write-Host "        Launching ViGEmBus installer (approve UAC prompt)..." -ForegroundColor Cyan
        Start-Process -FilePath $VigemInstaller.FullName -Verb RunAs -Wait
    }
}

# 2. Ensure cloudflared.exe exists
$ToolsDir = Join-Path $RootDir "tools"
if (-not (Test-Path $ToolsDir)) { New-Item -ItemType Directory -Path $ToolsDir | Out-Null }
$CloudflaredExe = Join-Path $ToolsDir "cloudflared.exe"
if (-not (Test-Path $CloudflaredExe)) {
    $ExistingCf = Get-Command cloudflared -ErrorAction SilentlyContinue
    if ($ExistingCf) {
        $CloudflaredExe = $ExistingCf.Source
    } else {
        Write-Host "[1/4] Downloading Cloudflare Quick Tunnel..." -ForegroundColor Yellow
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        Invoke-WebRequest -Uri "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe" -OutFile $CloudflaredExe
    }
}

# Stop any prior instances started from earlier runs so ports don't collide
Stop-Process -Name "web-server" -Force -ErrorAction SilentlyContinue
Stop-Process -Name "sunshine" -Force -ErrorAction SilentlyContinue
Stop-Process -Name "cloudflared" -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 300

$SunDir = Join-Path $RootDir "sunshine\Sunshine"
$SunExe = Join-Path $SunDir "sunshine.exe"
$SunConf = Join-Path $RootDir "sunshine\config\sunshine.conf"
$MwDir = Join-Path $RootDir "moonlight-web\package"
$MwExe = Join-Path $MwDir "web-server.exe"
$MwConf = Join-Path $MwDir "server\config.json"

$SunOut = Join-Path $ToolsDir "sunshine.log"
$SunErr = Join-Path $ToolsDir "sunshine.err.log"
$MwOut = Join-Path $ToolsDir "moonlight-web.log"
$MwErr = Join-Path $ToolsDir "moonlight-web.err.log"
$TunnelLog = Join-Path $ToolsDir "tunnel.log"
Remove-Item $SunOut, $SunErr, $MwOut, $MwErr, $TunnelLog -Force -ErrorAction SilentlyContinue

$SunProc = $null
$MwProc = $null
$TunnelProc = $null

try {
    # 3. Start Sunshine (RTX 5070 NVENC host)
    Write-Host "[1/3] Starting Sunshine host (RTX 5070 NVENC + Steam Big Picture)..." -ForegroundColor Green
    $SunProc = Start-Process -FilePath $SunExe -ArgumentList "`"$SunConf`"" -WorkingDirectory $SunDir -RedirectStandardOutput $SunOut -RedirectStandardError $SunErr -WindowStyle Hidden -PassThru

    # 4. Start Moonlight Web server
    Write-Host "[2/3] Starting Moonlight Web server on port $Port..." -ForegroundColor Green
    $MwProc = Start-Process -FilePath $MwExe -ArgumentList "--config-path `"$MwConf`" --bind-address 0.0.0.0:$Port" -WorkingDirectory $MwDir -RedirectStandardOutput $MwOut -RedirectStandardError $MwErr -WindowStyle Hidden -PassThru

    $MwReady = $false
    for ($i = 0; $i -lt 25; $i++) {
        Start-Sleep -Milliseconds 400
        try {
            $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/config.js" -UseBasicParsing -TimeoutSec 2
            if ($resp.StatusCode -eq 200) {
                $MwReady = $true
                break
            }
        } catch {}
    }
    if (-not $MwReady) {
        Write-Host "WARNING: Moonlight Web took longer than expected to respond on port $Port. Check tools\moonlight-web.err.log" -ForegroundColor Yellow
    } else {
        Write-Host "      Moonlight Web is ONLINE!" -ForegroundColor Green
    }

    # 5. Start Cloudflare HTTPS Quick Tunnel
    Write-Host "[3/3] Starting Cloudflare HTTPS Tunnel (works anywhere, even outside home)..." -ForegroundColor Green
    $TunnelProc = Start-Process -FilePath $CloudflaredExe -ArgumentList "tunnel --url http://127.0.0.1:$Port --no-autoupdate --logfile `"$TunnelLog`"" -WindowStyle Hidden -PassThru

    $TunnelUrl = $null
    for ($i = 0; $i -lt 30; $i++) {
        Start-Sleep -Seconds 1
        if (Test-Path $TunnelLog) {
            $content = Get-Content $TunnelLog -Raw -ErrorAction SilentlyContinue
            if ($content -match "(https://[a-zA-Z0-9-]+\.trycloudflare\.com)") {
                $TunnelUrl = $Matches[1]
                break
            }
        }
    }

    # 6. Save live tunnel URL to docs/live-server.json and push to GitHub Pages if configured
    $LiveJsonPath = Join-Path $RootDir "docs\live-server.json"
    $LanUrl = "http://${LanIp}:$Port"
    $liveObj = [ordered]@{
        tunnelUrl = if ($TunnelUrl) { $TunnelUrl } else { "" }
        lanUrl    = $LanUrl
        pcName    = "My-Gaming-PC"
        gpu       = "NVIDIA GeForce RTX 5070"
        updatedAt = (Get-Date).ToUniversalTime().ToString("o")
    }
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($LiveJsonPath, ($liveObj | ConvertTo-Json -Depth 4), $utf8NoBom)

    if ($TunnelUrl) {
        $hasRemote = $false
        try {
            $remoteCheck = git -C $RootDir remote get-url origin 2>$null
            if ($remoteCheck) { $hasRemote = $true }
        } catch {}

        if ($hasRemote) {
            Write-Host "      Syncing live URL to GitHub Pages (so your iPad bookmark updates automatically)..." -ForegroundColor Gray
            try {
                git -C $RootDir add docs/live-server.json 2>$null
                git -C $RootDir commit -m "Update live stream tunnel URL" --only docs/live-server.json 2>$null | Out-Null
                git -C $RootDir push origin main 2>$null | Out-Null
                Write-Host "      GitHub Pages live-server.json updated!" -ForegroundColor Green
            } catch {
                Write-Host "      (Note: could not auto-push live-server.json; use direct Cloudflare link below)" -ForegroundColor DarkYellow
            }
        }
    }

    Write-Host ""
    Write-Host "============================================================" -ForegroundColor Green
    Write-Host "   READY! KEEP THIS WINDOW OPEN WHILE PLAYING ON YOUR iPAD" -ForegroundColor Green
    Write-Host "============================================================" -ForegroundColor Green
    Write-Host ""
    if (-not [string]::IsNullOrWhiteSpace($GitHubPagesUrl)) {
        $CleanPages = $GitHubPagesUrl.TrimEnd('/')
        Write-Host "  Permanent GitHub Pages Site (Bookmark on iPad):" -ForegroundColor Cyan
        Write-Host "  $CleanPages/" -ForegroundColor Cyan
        if ($TunnelUrl) {
            Write-Host "  One-Tap Magic Link:" -ForegroundColor Gray
            Write-Host "  $CleanPages/?server=$([uri]::EscapeDataString($TunnelUrl))" -ForegroundColor Gray
        }
        Write-Host ""
    }
    if ($TunnelUrl) {
        Write-Host "  Direct HTTPS Stream Site (Works at school / anywhere):" -ForegroundColor Yellow
        Write-Host "  $TunnelUrl" -ForegroundColor Yellow
        Write-Host ""
    } else {
        Write-Host "  WARNING: Could not detect Cloudflare HTTPS tunnel URL." -ForegroundColor Red
    }
    Write-Host "  Home Wi-Fi Direct URL:  $LanUrl" -ForegroundColor Gray
    Write-Host "  PC Sunshine Admin UI:   https://localhost:47990" -ForegroundColor Gray
    Write-Host ""
    Write-Host "  TIP for first time setup:" -ForegroundColor White
    Write-Host "  1) Open https://localhost:47990 on this PC once to create your Sunshine login." -ForegroundColor White
    Write-Host "  2) Open the HTTPS stream site above -> create your Moonlight Web login -> Add Host: 127.0.0.1 -> enter PIN in Sunshine." -ForegroundColor White
    Write-Host "  3) On slow/school Wi-Fi: inside Moonlight Web settings set Data Transport -> WebSockets." -ForegroundColor White
    Write-Host ""
    Write-Host "Press Ctrl+C or close this window to stop streaming." -ForegroundColor DarkGray

    while ($true) {
        Start-Sleep -Seconds 2
    }
} finally {
    Write-Host "Stopping streaming services..." -ForegroundColor Yellow
    if ($TunnelProc -and -not $TunnelProc.HasExited) { Stop-Process -Id $TunnelProc.Id -Force -ErrorAction SilentlyContinue }
    if ($MwProc -and -not $MwProc.HasExited) { Stop-Process -Id $MwProc.Id -Force -ErrorAction SilentlyContinue }
    if ($SunProc -and -not $SunProc.HasExited) { Stop-Process -Id $SunProc.Id -Force -ErrorAction SilentlyContinue }
}
