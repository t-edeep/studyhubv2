# PC Steam Game Stream (Single GitHub Pages Site + Cloudflare Tunnel + Sunshine + Moonlight Web)

Stream Steam games and desktop apps from your Windows PC (NVIDIA GeForce RTX 5070 NVENC) directly inside a **single permanent GitHub Pages website** (`https://<your-username>.github.io/<repo>/`) on iPad Safari—without the URL ever changing or redirecting away.

## How It Works (Same Architecture as PS5 Remote Play)

- **Static UI hosted permanently on GitHub Pages (`docs/`):** Runs the full Moonlight Web app (`index.html`, `stream.html`, `admin.html`) natively on `https://<your-username>.github.io/<repo>/`.
- **Automatic Backend Bridge (`docs/pc-bridge.js` + `tools/cors-proxy.js`):** Routes `/api/*` and `/host/stream/web_socket` seamlessly to your PC's Cloudflare HTTPS tunnel (`https://*.trycloudflare.com`), translating cross-origin auth sessions cleanly so iPad Safari never blocks cookies and the browser address bar stays on your GitHub Pages URL.
- **RTX 5070 Sunshine Host (`sunshine/Sunshine/sunshine.exe`):** Hardware-encoded H.264/HEVC capture (`nvenc`) with Steam Big Picture + Desktop configured in `sunshine/config/apps.json`.
- **Cloudflare Quick Tunnel (`tools/cloudflared.exe`):** Auto-updates `docs/live-server.json` on startup and pushes to GitHub (when `origin` is linked) so your iPad bookmark stays connected even away from home.

## Quick Start

1. **Publish once to GitHub Pages:**
   - Create an empty public repo on GitHub (e.g. `pc-stream`).
   - Double-click `Push-To-GitHub.bat` and enter your GitHub username + repo name.
   - In GitHub **Settings -> Pages**, set **Source** to **GitHub Actions**.
2. **Start on your PC:**
   - Double-click `Start-PC-GameStream.bat` (accept the one-time ViGEmBus UAC prompt if you want controller support).
   - Pair once: open `https://localhost:47990` on your PC -> open your GitHub Pages link (or `http://127.0.0.1:8080/`) -> Add Host `127.0.0.1`, Port `47989` -> enter the PIN in Sunshine.
3. **Play on iPad Safari anywhere:**
   - Open `https://<your-username>.github.io/<repo>/` and tap **Share -> Add to Home Screen**.
   - On school or strict Wi-Fi, set **Data Transport -> WebSockets** in stream settings so traffic runs over HTTPS/WSS through Cloudflare.
