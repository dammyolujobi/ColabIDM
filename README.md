# ColabIDM

[![Open In Colab](https://colab.research.google.com/assets/colab-badge.svg)](https://colab.research.google.com/github/dammyolujobi/ColabIDM/blob/main/colab/colab_worker.ipynb)

**Compress videos, textbooks, audio, images, and datasets on free Google Colab *before* downloading them to your PC — then pull the smaller file at full multi-stream IDM speed.**

Built for anyone on metered or expensive internet data who wants to save 50%–90% of their bandwidth without paying for a VPS or installing extra Windows software.

---

## How It Works

1. **Google Colab Worker** fetches the file at cloud fiber speed (16-connection `aria2c`) and automatically picks the right compressor:
   - **Videos** → NVIDIA T4/L4 GPU H.265/H.264 transcoding (**50%–90% smaller**, no fake upscaling, bitrate capped relative to source)
   - **PDFs & Textbooks** → Ghostscript optimization (**60%–85% smaller**, CPU-only)
   - **Audio, Podcasts & Lectures** → Opus 48k/64k/96k (**50%–95% smaller**, CPU-only)
   - **Images** → WebP optimization (**50%–85% smaller**, CPU-only)
   - **`.zip` / `.tar.gz` Archives** → Lossless solid `zstd` repacking (**15%–55% extra shrink**, automatically restored to valid `.zip`/`.tar.gz` locally)
   - **Any Other File (`.csv`, `.json`, `.iso`, `.sql`, `.obj`, `.exe`, etc.)** → Lossless `zstd` that **auto-unpacks back to the exact original file** locally
   - **Smart 5% Savings Guard** → If a file is already tightly compressed (e.g. `.msi`, `.7z`, `.rar`) and saves `< 5%`, Colab skips wrapping and serves it untouched.
2. **Split Control Plane / Data Plane:** Tiny status/command messages travel over the HTTPS tunnel (`ngrok` / `localhost.run` / `cloudflared`), while the compressed file transfers over **Google Drive's high-speed CDN** using **8–16 parallel HTTP Range streams** with pause, resume, and chunk retry.
3. **Zero-Dependency Local App & Extension:** Uses **Node.js 24's built-in `zlib`** for native `zstd`/`gzip` unpacking (no `npm install`, no WinRAR/7-Zip, no local `ffmpeg` required) and a **Chrome/Edge Manifest V3 extension** that intercepts browser downloads (`≥ 20 MB` default, toggleable) and opens a compact floating download window.

---

## Requirements

- **Node.js v24 or newer** — [Download Node.js](https://nodejs.org/) *(required for built-in native `zstd` unpacking; zero `npm install` packages needed)*
  - Verify your version in PowerShell / Terminal: `node -v` (should show `v24.x.x` or higher)
- **Google Chrome or Microsoft Edge** (for the browser extension)
- **A free Google account** (for [Google Colab](https://colab.research.google.com/))

---

## Installation & Setup

### Fastest Way (Windows — 1-Click Setup)
1. Download this repo (**Code → Download ZIP** and extract, or `git clone https://github.com/dammyolujobi/ColabIDM.git`).
2. Double-click **`setup-windows.bat`**.
   - Automatically checks for (or installs) **Node.js 24+** via `winget`.
   - Starts ColabIDM (`http://127.0.0.1:8765`).
   - Opens the `extension` folder for you and opens the **Google Colab Worker** directly from GitHub.
3. Click **Runtime → Run all** in Colab, paste the printed `colabidm://...` code into ColabIDM, and you're live!

---

### Manual Step-by-Step Setup (Windows / macOS / Linux)

### Step 1: Download ColabIDM

**Option A — Clone with Git:**
```powershell
git clone https://github.com/dammyolujobi/ColabIDM.git
cd ColabIDM
```

**Option B — Download ZIP (no Git needed):**
1. Click the green **Code** button on GitHub → **Download ZIP**.
2. Extract the ZIP to a permanent folder (e.g. `C:\Users\YourName\ColabIDM`).

---

### Step 2: Launch the Local App

- **Windows:** Double-click **`start-colab-idm.bat`** (starts the local server and opens ColabIDM in a clean app window at `http://127.0.0.1:8765`).
- **macOS / Linux (or manual terminal start):**
  ```bash
  node local-app/src/index.js
  ```
  Then open **`http://127.0.0.1:8765`** in your browser.

---

### Step 3: Install the Chrome / Edge Extension (One-Time)

1. Open `chrome://extensions` (Chrome) or `edge://extensions` (Edge).
2. Turn **Developer mode** **ON** (top-right in Chrome, left sidebar in Edge).
3. Click **Load unpacked** and select the **`extension`** folder inside your `ColabIDM` folder.
4. Pin **ColabIDM** to your browser toolbar.

---

### Step 4: Start the Google Colab Worker (1-Click Open)

1. Click **[Open in Colab](https://colab.research.google.com/github/dammyolujobi/ColabIDM/blob/main/colab/colab_worker.ipynb)** *(loads `colab/colab_worker.ipynb` directly from GitHub — no manual upload needed!)*.
2. *(For fast video compression)* Go to **Runtime → Change runtime type → T4 GPU** → **Save**.  
   *(For PDFs, audio, images, archives, and general files, even a **free CPU runtime** works great!)*
3. Click **Runtime → Run all** (`Ctrl+F9`).
4. When prompted for Google Drive access, click **Allow** *(enables high-speed 10 Gbps Google Drive CDN downloads; temporary files are automatically deleted from Drive after your PC finishes downloading unless you enable `SAVE_TO_DRIVE = True`)*.
5. Wait ~30 seconds for setup to finish, then copy the printed **Connection Code**:
   ```text
   colabidm://https://...#...
   ```

---

### Step 5: Connect & Start Downloading

1. In ColabIDM (`http://127.0.0.1:8765`), click **`Colab Offline`** in the top bar.
2. Paste your **Connection Code** and click **Connect** — the status dot turns green (`T4 · XX GB free`).
3. You can now download in 3 ways:
   - **Automatic IDM interception:** Click any download link `≥ 20 MB` in Chrome/Edge — ColabIDM automatically catches it and pops up the compact download window (configurable in the extension popup: *All sizes / ≥ 10 MB / ≥ 20 MB / ≥ 50 MB*, or toggle off anytime).
   - **Browser extension / right-click / shortcut:** Click the ColabIDM toolbar icon, right-click any link or video → **Compress & Download with ColabIDM**, or press **`Alt+Shift+D`** on any video page.
   - **Dashboard:** Click **+ Add URL** and paste any direct file or video webpage URL.

---

## Zero-Copy-Paste Permanent Setup *(Recommended — 1 Minute, One-Time)*

Normally, Colab gives you a fresh tunnel URL every time a session restarts. To make your Connection Code **permanent** so ColabIDM auto-reconnects automatically whenever you click **Run all**:

1. **Claim 1 free static ngrok domain:** Go to [dashboard.ngrok.com/domains](https://dashboard.ngrok.com/domains) and create your free domain (e.g. `my-colabidm.ngrok-free.app`).
2. **Add 3 Secrets in Google Colab:** Click the **🔑 Secrets** icon in Colab's left sidebar, add these 3 keys, and toggle **Notebook access** **ON** for each:
   - `NGROK_AUTHTOKEN` — your token from [dashboard.ngrok.com/get-started/your-authtoken](https://dashboard.ngrok.com/get-started/your-authtoken)
   - `NGROK_DOMAIN` — your static domain (e.g. `my-colabidm.ngrok-free.app`)
   - `COLABIDM_TOKEN` — any secret password you choose (8+ characters, e.g. `mySecretKey_2026`)
3. **Connect once** in ColabIDM using `colabidm://https://<your-domain>#<your-token>`. Your Connection Code will never change again, and ColabIDM checks every 10 seconds in the background to auto-reconnect whenever Colab comes back online.
4. *(Optional)* Paste your Colab notebook URL into **Settings** in ColabIDM to enable the 1-click **Open Colab** button.
5. *(Optional, Windows)* Double-click **`install-autostart.bat`** to start ColabIDM silently on Windows login (undo anytime with **`uninstall-autostart.bat`**).

---

## Presets Overview

| Category | Presets | Typical Savings |
|---|---|---|
| **Video (GPU H.265 / H.264)** | `4K Compressed`, `1440p Compressed`, `1080p Sharp`, `1080p Balanced` (default), `720p Data Saver`, `480p Ultra-Light`, `1080p Compatible (H.264)`, `Custom` | **50% – 90%** |
| **Lecture Audio-Only** | `Lecture Audio-Only (Opus 48k)`, `Video Audio-Only (Opus 64k)` *(fetches audio stream only)* | **95% – 98%** |
| **Playlists (Auto-Subfolder)** | Paste any playlist URL → click **Preview** → queues numbered files into `Downloads/ColabIDM/<Playlist Name>/` | **50% – 98%** |
| **PDF & Textbooks** | `PDF E-book (150 DPI)` (default), `PDF Data Saver (72 DPI)` | **60% – 85%** |
| **Audio & Lectures** | `Opus 64k` (default), `Opus 48k` (speech), `Opus 96k` (music) | **50% – 95%** |
| **Images** | `WebP Quality 80` (default), `WebP Quality 60` | **50% – 85%** |
| **Archives (`.zip` / `.tar.gz`)** | `Archive Repack L12` (default), `Archive Repack L19` (lossless) | **15% – 55%** |
| **General Files** | `Zstd Fast (L6)`, `Zstd Balanced (L12)` (default), `Zstd Ultra (L19)` (lossless) | **20% – 90%** |
| **Direct (No Colab)** | Multi-stream IDM download for direct file links even when Colab is offline | Full speed |

---

## Troubleshooting

- **`node -v` is below v24:** Update to Node.js v24+ from [nodejs.org](https://nodejs.org/) so native `zlib.createZstdDecompress()` is available for automatic `.zst` unpacking.
- **File showed `0%` compression (e.g. `29.5 MB → 29.5 MB`):** That's the **Smart 5% Guard** working as designed. Files like `.msi`, `.7z`, `.rar`, or already-compressed media cannot be shrunk further losslessly, so Colab serves them directly at full speed instead of wasting unpack time.
- **Colab disconnected mid-session:** Free Colab sessions disconnect when idle. Just click **Runtime → Run all** in Colab; if you set up Permanent Colab Secrets, ColabIDM reconnects automatically and you can click **Retry failed**.
- **Downloads not intercepted in Chrome/Edge:** Make sure the local app is running (`start-colab-idm.bat`) and **Intercept downloads** is checked in the extension popup. If the local app is offline, the extension safely falls back to normal browser downloads.

---

## Running Tests

```powershell
# Local app & extension tests (Node.js 24+) — 44 tests
node --test local-app/test/*.test.js

# Colab worker unit tests (Python 3) — 20 tests
python -m unittest discover -s colab -p "test_*.py" -v
```
