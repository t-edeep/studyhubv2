# PC Steam Game Stream (Sunshine + Moonlight Web + GitHub Pages + Cloudflare)

Stream Steam games and desktop apps from your Windows PC (NVIDIA GeForce RTX 5070 NVENC) directly to **iPad Safari** from anywhere—no App Store apps needed on the iPad.

## What's Installed & Configured

- **Sunshine** (`sunshine/Sunshine/sunshine.exe`) pre-configured in `sunshine/config/sunshine.conf` for RTX 5070 NVENC hardware encoding (`h264_nvenc` / `hevc_nvenc`) with encrypted LAN & WAN streaming and **Steam Big Picture** + **Desktop** in `apps.json`.
- **Moonlight Web** (`moonlight-web/package/web-server.exe`) pre-configured on port `8080` (`webrtc.port_range` `40000-40100`, Google STUN, plus WebSockets transport support).
- **Cloudflare Quick Tunnel** (`tools/cloudflared.exe`) for instant free HTTPS access outside your home network.
- **Virtual Gamepad Driver Installer** (`installers/ViGEmBus_*.exe`) ready to install Xbox/PlayStation controller emulation if not already present on Windows.
- **GitHub Pages Portal** (`docs/`) deployed via `.github/workflows/deploy-pages.yml` and `Push-To-GitHub.bat` so you have a permanent bookmarkable iPad site (`https://<user>.github.io/<repo>/`) that auto-tracks your latest Cloudflare tunnel URL.

## Quick Start

1. **Publish your GitHub Pages Portal (one-time):**
   - Create an empty repo on GitHub (for example `pc-stream`).
   - Double-click `Push-To-GitHub.bat` and enter your GitHub username + repo name.
   - In the repo's GitHub **Settings -> Pages**, set **Source** to **GitHub Actions**.
2. **Start Streaming on Your PC:**
   - Double-click `Start-PC-GameStream.bat` (allow ViGEmBus UAC prompt on first run if you want gamepad support).
   - First-time pairing only:
     - Open `https://localhost:47990` on your PC to set a Sunshine username/password.
     - Open the printed **HTTPS Stream Site** -> create your Moonlight Web login -> **Add Host `127.0.0.1`** -> enter the PIN in Sunshine (`https://localhost:47990`).
3. **Play on iPad Safari Anywhere:**
   - Bookmark your GitHub Pages URL (`https://<user>.github.io/<repo>/`) or tap **Share -> Add to Home Screen**.
   - On school/strict Wi-Fi, open Moonlight Web settings inside the stream page and set **Data Transport -> WebSockets** (and `720p` if internet is slow).
