# ColabIDM — Cloud GPU Compression + Multi-Stream IDM

Download large 4K videos from almost any website without burning your personal internet data:
1. **Google Colab (GPU)** fetches and compresses the video (`yt-dlp` + `aria2c` + NVIDIA `hevc_nvenc`/`h264_nvenc`).
2. **ColabIDM on Windows** downloads only the much smaller compressed file using **8–16 parallel connections** with pause, resume, and automatic chunk retry.
3. **Chrome / Edge Extension** detects videos playing on any website (`.mp4`, `.m3u8`, `.mpd`, or page links) for 1-click capture.

---

## Quick 3-Step Setup (Windows)

### Step 1: Load the Chrome / Edge Extension (one-time)
1. Open `edge://extensions` (Edge) or `chrome://extensions` (Chrome).
2. Enable **Developer mode** (toggle in the sidebar or top-right).
3. Click **Load unpacked** and select the `extension` folder inside this project.
4. Pin **ColabIDM** to your browser toolbar.

### Step 2: Start the Google Colab GPU Worker
1. Open [colab.research.google.com](https://colab.research.google.com) and upload `colab/colab_worker.ipynb`.
2. Go to **Runtime → Change runtime type → Hardware accelerator: T4 GPU** (or **L4 GPU**) → **Save**.
3. *(Optional)* In the Config cell, set `SAVE_TO_DRIVE = True` if you also want copies saved to Google Drive.
4. Click **Runtime → Run all**.
5. Copy the printed **Connection Code** (`colabidm://https://...#...`).

### Step 3: Launch ColabIDM on Your PC
1. Double-click **`start-colab-idm.bat`** (opens ColabIDM in its own clean app window at `http://127.0.0.1:8765`).
2. Click the **Colab Disconnected** pill in the top bar and paste your **Connection Code**.
3. Browse to any video page, click the **ColabIDM** toolbar icon, pick your preset (`1080p Balanced`, `720p Data Saver`, `480p Ultra-Light`, etc.), and click **Compress & Download**!

---

## Zero-Copy-Paste Permanent Setup *(Recommended — 1 minute, one-time)*
1. **Free permanent ngrok domain:** Open [dashboard.ngrok.com/domains](https://dashboard.ngrok.com/domains) and claim your 1 free static domain (e.g. `my-colabidm.ngrok-free.app`).
2. **Save Colab Secrets (🔑 left sidebar in Google Colab):** Add these 3 secrets and toggle **Notebook access** ON:
   - `NGROK_AUTHTOKEN` — your token from [dashboard.ngrok.com/get-started/your-authtoken](https://dashboard.ngrok.com/get-started/your-authtoken)
   - `NGROK_DOMAIN` — your free static domain (e.g. `my-colabidm.ngrok-free.app`)
   - `COLABIDM_TOKEN` — any password you choose (e.g. `mySecretColabKey_2026`)
3. **Save your Notebook URL in ColabIDM Settings:** Paste your Colab notebook URL so the **Wake Colab ↗** button appears in both the dashboard and browser extension.
4. **Silent Windows Auto-Start:** Double-click **`install-autostart.bat`** so ColabIDM always runs silently in the background on Windows login (undo anytime with `uninstall-autostart.bat`).
5. **Instant Keyboard Shortcut:** Press **`Alt+Shift+D`** on any video page to compress & download immediately without even opening the extension popup!

---

## Presets & Tips
- **4K Compressed (2160p) / 1440p 2K Compressed:** Keeps full 4K or 2K resolution with H.265 + spatial AQ.
- **1080p Sharp (High Quality):** Best for YouTube/screen recordings with crisp small text (~30%–45% savings).
- **1080p Balanced (Default):** H.265 (`hevc_nvenc`, spatial AQ, AAC 96k) — typically cuts files by **50%–90%**.
- **720p Data Saver / 480p Ultra-Light:** Best when on strict mobile data caps.
- **1080p Compatible (H.264):** Plays on older TVs and built-in Windows Media Player without needing the HEVC extension.
- **Direct (No Colab):** Available for small direct `.mp4`/`.mkv`/`.webm`/`.mov` files to use ColabIDM as a regular fast multi-stream downloader even when Colab isn't open.

---

## Running Tests
```powershell
# Local app & extension tests (Node.js 24+)
node --test local-app/test/*.test.js

# Colab worker unit tests (Python 3)
python -m unittest discover -s colab -p "test_*.py" -v
```
