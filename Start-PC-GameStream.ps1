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
if ([string]::IsNullOrWhiteSpace($GitHubPagesUrl)) {
    $GitHubPagesUrl = "https://YOUR-USERNAME.github.io/pc-stream/"
}

Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "   PC Steam Game Stream - PC Bridge & Cloudflare HTTPS Tunnel" -ForegroundColor Cyan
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

# 2. Ensure cloudflared.exe & node.exe exist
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

$NodeExe = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $NodeExe) {
    Write-Host "ERROR: Node.js was not found in PATH (needed for CORS/session proxy)." -ForegroundColor Red
    exit 1
}

# Stop prior instances cleanly
Stop-Process -Name "web-server","sunshine","cloudflared" -Force -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object {
    $_.CommandLine -match "cors-proxy\.js"
} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Milliseconds 300

$SunDir = Join-Path $RootDir "sunshine\Sunshine"
$SunExe = Join-Path $SunDir "sunshine.exe"
$SunConf = Join-Path $RootDir "sunshine\config\sunshine.conf"
$MwDir = Join-Path $RootDir "moonlight-web\package"
$MwExe = Join-Path $MwDir "web-server.exe"
$MwConf = Join-Path $MwDir "server\config.json"
$ProxyJs = Join-Path $ToolsDir "cors-proxy.js"

$InternalPort = $Port + 1
$SunOut = Join-Path $ToolsDir "sunshine.log"
$SunErr = Join-Path $ToolsDir "sunshine.err.log"
$MwOut = Join-Path $ToolsDir "moonlight-web.log"
$MwErr = Join-Path $ToolsDir "moonlight-web.err.log"
$ProxyLog = Join-Path $ToolsDir "proxy.log"
$ProxyErr = Join-Path $ToolsDir "proxy.err.log"
$TunnelLog = Join-Path $ToolsDir "tunnel.log"
Remove-Item $SunOut, $SunErr, $MwOut, $MwErr, $ProxyLog, $ProxyErr, $TunnelLog -Force -ErrorAction SilentlyContinue

$SunProc = $null
$MwProc = $null
$ProxyProc = $null
$TunnelProc = $null

try {
    # 3. Start Sunshine (RTX 5070 NVENC host)
    Write-Host "[1/4] Starting Sunshine host (RTX 5070 NVENC + Steam Big Picture)..." -ForegroundColor Green
    $SunProc = Start-Process -FilePath $SunExe -ArgumentList "`"$SunConf`"" -WorkingDirectory $SunDir -RedirectStandardOutput $SunOut -RedirectStandardError $SunErr -WindowStyle Hidden -PassThru

    # 4. Start Moonlight Web on internal port (8081)
    Write-Host "[2/4] Starting Moonlight Web backend on 127.0.0.1:$InternalPort..." -ForegroundColor Green
    $MwProc = Start-Process -FilePath $MwExe -ArgumentList "--config-path `"$MwConf`" --bind-address 127.0.0.1:$InternalPort" -WorkingDirectory $MwDir -RedirectStandardOutput $MwOut -RedirectStandardError $MwErr -WindowStyle Hidden -PassThru

    # 5. Start CORS + Safari session-bridge proxy on $Port (8080)
    Write-Host "[3/4] Starting GitHub Pages CORS + session bridge on port $Port..." -ForegroundColor Green
    $env:PROXY_PORT = "$Port"
    $env:TARGET_PORT = "$InternalPort"
    $ProxyProc = Start-Process -FilePath $NodeExe -ArgumentList "`"$ProxyJs`"" -WorkingDirectory $RootDir -RedirectStandardOutput $ProxyLog -RedirectStandardError $ProxyErr -WindowStyle Hidden -PassThru

    $ProxyReady = $false
    for ($i = 0; $i -lt 25; $i++) {
        Start-Sleep -Milliseconds 400
        try {
            $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/config.js" -UseBasicParsing -TimeoutSec 2
            if ($resp.StatusCode -eq 200) {
                $ProxyReady = $true
                break
            }
        } catch {}
    }
    if (-not $ProxyReady) {
        Write-Host "WARNING: Backend took longer than expected on port $Port. Check tools\proxy.err.log / tools\moonlight-web.err.log" -ForegroundColor Yellow
    } else {
        Write-Host "      PC Backend Bridge is ONLINE (LAN IP: $LanIp, Port: $Port)!" -ForegroundColor Green
    }

    # 6. Start Cloudflare HTTPS Quick Tunnel so GitHub Pages talks cleanly to PC without Mixed Content
    Write-Host "[4/4] Starting Cloudflare HTTPS Tunnel for your permanent GitHub Pages site..." -ForegroundColor Green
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

    # 7. Sync tunnel URL to docs/live-server.json so the permanent GitHub Pages URL auto-connects without changing URL!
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
            Write-Host "      Syncing live PC backend to GitHub Pages (so your site URL never changes)..." -ForegroundColor Gray
            try {
                git -C $RootDir add docs/live-server.json 2>$null
                git -C $RootDir commit -m "Update live PC backend tunnel" --only docs/live-server.json 2>$null | Out-Null
                git -C $RootDir push origin main 2>$null | Out-Null
                Write-Host "      GitHub Pages synced!" -ForegroundColor Green
            } catch {
                Write-Host "      (Note: could not auto-push live-server.json; use the ?backend= link below)" -ForegroundColor DarkYellow
            }
        }
    }

    $CleanPages = $GitHubPagesUrl.TrimEnd('/')
    Write-Host ""
    Write-Host "============================================================" -ForegroundColor Green
    Write-Host "   READY! KEEP THIS WINDOW OPEN WHILE PLAYING ON YOUR iPAD" -ForegroundColor Green
    Write-Host "============================================================" -ForegroundColor Green
    Write-Host ""
    Write-Host "  >>> YOUR SINGLE PERMANENT iPAD SITE (URL NEVER CHANGES): <<<" -ForegroundColor Cyan
    Write-Host "  $CleanPages/" -ForegroundColor Cyan
    Write-Host ""
    if ($TunnelUrl) {
        $MagicLink = "$CleanPages/?backend=$([uri]::EscapeDataString($TunnelUrl))"
        Write-Host "  PC HTTPS Backend Tunnel URL:  $TunnelUrl" -ForegroundColor Yellow
        Write-Host "  Instant Connect Link:         $MagicLink" -ForegroundColor Yellow
        Write-Host ""
    } else {
        Write-Host "  WARNING: Could not detect Cloudflare HTTPS tunnel URL." -ForegroundColor Red
    }
    Write-Host "  Home Wi-Fi Direct Backup URL: $LanUrl/" -ForegroundColor Gray
    Write-Host "  PC Sunshine Admin UI:         https://localhost:47990" -ForegroundColor Gray
    Write-Host ""
    Write-Host "  FIRST-TIME PAIRING (PC browser):" -ForegroundColor White
    Write-Host "  1) Open https://localhost:47990 to set your Sunshine login." -ForegroundColor White
    Write-Host "  2) Open $LanUrl/ (or your GitHub Pages link) -> Add Host 127.0.0.1 Port 47989 -> enter PIN in Sunshine." -ForegroundColor White
    Write-Host "  3) On school / slow Wi-Fi: in stream settings set Data Transport -> WebSockets." -ForegroundColor White
    Write-Host ""
    Write-Host "Press Ctrl+C or close this window to stop streaming." -ForegroundColor DarkGray

    while ($true) {
        Start-Sleep -Seconds 2
    }
} finally {
    Write-Host "Stopping streaming services..." -ForegroundColor Yellow
    if ($TunnelProc -and -not $TunnelProc.HasExited) { Stop-Process -Id $TunnelProc.Id -Force -ErrorAction SilentlyContinue }
    if ($ProxyProc -and -not $ProxyProc.HasExited) { Stop-Process -Id $ProxyProc.Id -Force -ErrorAction SilentlyContinue }
    if ($MwProc -and -not $MwProc.HasExited) { Stop-Process -Id $MwProc.Id -Force -ErrorAction SilentlyContinue }
    if ($SunProc -and -not $SunProc.HasExited) { Stop-Process -Id $SunProc.Id -Force -ErrorAction SilentlyContinue }
}
