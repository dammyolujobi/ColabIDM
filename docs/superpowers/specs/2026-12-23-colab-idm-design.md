# ColabIDM Design Document

**Date:** 2026-12-23  
**Workspace:** `C:\Users\USER\Downloads\money`  
**Scope:** Project (3 coordinated components: Local IDM App, Chrome/Edge Browser Extension, Google Colab GPU Worker)

---

## 1. Intent & Why

The user wants to download large video files (e.g., 4K MP4s and web videos from basically any website) without wasting their personal internet data allowance, while keeping the speed and effortless usability of **Internet Download Manager (IDM)**.

Compressing a video locally saves disk space but still consumes 100% of the user's bandwidth. By pairing an IDM-style Windows app and Chrome/Edge browser extension with a **Google Colab Pro** GPU worker, the cloud machine absorbs the full source download and shrinks the video with hardware-accelerated `ffmpeg`, so the user's PC only downloads the much smaller finished file—at full multi-connection speed with pause and resume.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **Massive bandwidth savings:** Source videos are fetched and compressed on Google Colab before touching the user's internet connection. Show clear "Original → Compressed (MB / % saved)" stats per download and overall.
- **IDM-like capture from any website:** A Chrome/Edge browser extension detects direct video files (`.mp4`, `.mkv`, `.webm`) and streaming manifests (`.m3u8`, `.mpd`) on any tab, plus supports sending the page URL itself (for 1,000+ sites supported by `yt-dlp`), forwarding headers and cookies when needed.
- **IDM-like download speed & reliability:** The local app downloads finished files from Colab (or directly from the web in Direct mode) using configurable multi-connection HTTP Range segmentation (default 8 connections, configurable 1–16) with persistent pause, resume, and automatic chunk retry.
- **Effortless usability:** One-click local launch into a clean desktop-style app window; one-paste Colab Connection Code per session; simple compression presets (`1080p`, `720p`, `480p`, `Custom`, or `Direct Download` to bypass Colab for small files).
- **Optional Google Drive backup:** Toggle in Colab to also save a copy of each compressed video to the user's Google Drive.

### Non-Goals
- **Headless / automatic Colab launching:** Google Colab has no public API to spin up a GPU notebook silently in the background. The user opens `colab_worker.ipynb` once per session and clicks Run.
- **DRM bypass:** DRM-encrypted streaming platforms (Widevine/FairPlay/PlayReady such as Netflix, Disney+, Prime Video) are explicitly out of scope.
- **Cross-platform packaging / standalone `.exe` installer:** Built for the user's Windows PC (which already has Node.js 24 and Python 3.14).
- **Full video editor:** Only transcode/downscale/bitrate compression—no timeline editing, cropping, or subtitles authoring.

### Anti-Goals (Failure Modes to Avoid)
- **Accidentally downloading the full 4K file onto the user's PC** when `Compress on Colab` is selected.
- **Leaving unauthenticated public endpoints on Colab** where anyone scanning `trycloudflare.com` could abuse the user's GPU or download their files.
- **Filling up Colab's temporary disk** by leaving raw 4K source files or already-downloaded outputs lying around.
- **Losing download progress on Wi-Fi hiccups or app restarts**—local segmented downloads must resume cleanly from disk state.

---

## 3. Constraints

- **User environment:** Windows OS with Node.js v24.13.0, npm 11.6.2, Python 3.14.3, Git 2.56.0, and Chrome/Edge browser.
- **Cloud environment:** Google Colab with Google Pro subscription (T4/L4 GPU availability + expanded Google Drive storage). Must still work gracefully on a free CPU Colab runtime by falling back from NVENC to software encoding.
- **No paid third-party services or extra accounts:** Tunneling must work out of the box with zero extra signups (Cloudflare Quick Tunnel via `cloudflared`).
- **Loopback security:** The local app binds strictly to `127.0.0.1` (default port `8765`).

---

## 4. Approaches Considered

1. **Approach 1: Lightweight Local App (borderless Chrome/Edge app window) + Chrome/Edge Extension + Colab Worker via Cloudflare Quick Tunnel *(Chosen by user)***
   - *How:* A tiny local server + web UI launched via a one-click `.bat` script in `--app` mode; Manifest V3 Chrome/Edge extension; Colab notebook running FastAPI + `yt-dlp`/`aria2c`/`ffmpeg` exposed over a bearer-token-protected `trycloudflare.com` tunnel (plus optional copy to Google Drive).
   - *Tradeoffs:* Fast startup, tiny RAM footprint, zero extra cloud accounts, true live progress, true 8–16 connection IDM downloads straight from Colab. Requires pasting a fresh Connection Code once per Colab session (~3 seconds).
2. **Approach 2: Full Electron Desktop App + Extension + Live Tunnel *(Rejected)***
   - *Tradeoffs:* Adds ~150 MB of Chromium/Electron tooling, higher background RAM, and slower builds for the exact same speed and compression behavior.
3. **Approach 3: Google Drive Sync Bridge (No Tunnel) + Local App + Extension *(Rejected)***
   - *Tradeoffs:* Requires Google Cloud OAuth setup, lags on progress updates, and loses direct multi-connection HTTP Range streaming with pause/resume from Colab.

---

## 5. System Architecture & Component Design

```text
┌───────────────────────────┐       POST /api/capture        ┌─────────────────────────────────┐
│  Chrome / Edge Extension  │ ─────────────────────────────▶ │  Local IDM App (127.0.0.1:8765) │
│  - Sniffs mp4/m3u8/mpd    │  (URL, title, headers,         │  - Borderless UI (--app mode)   │
│  - Context menu + popup   │   optional cookies)            │  - Job queue & preset picker    │
└───────────────────────────┘                                │  - 8–16x Range Downloader       │
                                                             │    (pause / resume / retry)     │
                                                             └──────────────┬──────────────────┘
                                                                            │ HTTPS + Bearer Token
                                                                            │ (Cloudflare Quick Tunnel)
                                                                            ▼
                                                             ┌─────────────────────────────────┐
                                                             │  Google Colab Worker (.ipynb)   │
                                                             │  - FastAPI + cloudflared tunnel │
                                                             │  - yt-dlp + aria2c (fast fetch) │
                                                             │  - ffmpeg (NVENC GPU / CPU)     │
                                                             │  - Range-capable file server    │
                                                             │  - Optional copy to GDrive      │
                                                             └─────────────────────────────────┘
```

### 5.1 Repository Layout *(Our call)*
```text
C:\Users\USER\Downloads\money\
├── start-colab-idm.bat          # One-click Windows launcher (starts local server + opens app window)
├── local-app/                   # Node.js v24 local server, segmented downloader, and web UI
│   ├── package.json
│   ├── src/
│   │   ├── server.js            # HTTP API + SSE live updates + static UI serving (127.0.0.1:8765)
│   │   ├── colab-client.js      # Talks to Colab Worker API (health, create/poll/cancel/delete jobs)
│   │   ├── downloader.js        # Multi-connection HTTP Range downloader with pause/resume/retry
│   │   ├── store.js             # Persists config, job history, and total bandwidth-saved stats
│   │   └── presets.js           # Built-in & custom compression preset definitions
│   ├── public/                  # Single-page IDM-style dark UI (index.html, styles.css, app.js)
│   └── test/                    # Unit & integration tests (Node built-in test runner)
├── extension/                   # Chrome / Edge Manifest V3 extension (load unpacked)
│   ├── manifest.json
│   ├── background.js            # webRequest video sniffer, per-tab store, badge count, context menu
│   ├── popup.html               # Detected videos list + "Send current page" + quick preset selector
│   ├── popup.js
│   └── icons/
├── colab/
│   └── colab_worker.ipynb       # Self-contained Colab Pro GPU worker notebook
└── README.md                    # Short setup guide (load extension, open notebook, launch app)
```

### 5.2 Colab GPU Worker (`colab/colab_worker.ipynb`)

**Startup & Connection Code**
- Single-cell (or 2-cell: Config + Start Worker) notebook.
- Config options at top of notebook:
  - `SAVE_TO_DRIVE = False` (optional: if `True`, mounts Google Drive and copies finished compressed files to `/content/drive/MyDrive/ColabIDM/`).
  - `AUTO_DELETE_AFTER_DOWNLOAD = True` (frees Colab disk once local PC confirms download).
- Installs/verifies `yt-dlp`, `aria2c`, `fastapi`, `uvicorn`, `cloudflared` (Colab already includes `ffmpeg`).
- Auto-detects NVIDIA GPU (`nvidia-smi` + `ffmpeg -encoders` check for `hevc_nvenc`/`h264_nvenc`); falls back seamlessly to `libx265`/`libx264` if running on CPU.
- Generates a random 32-byte URL-safe secret token on startup.
- Starts `cloudflared tunnel --url http://127.0.0.1:8000` and parses the assigned `https://<random>.trycloudflare.com` URL.
- Prints a clean, copyable **Connection Code**: `colabidm://<tunnel_url>#<token>` along with GPU name and free disk space.

- **Worker HTTP API (all endpoints require `Authorization: Bearer <token>`)**
- `GET /api/health` → `{ status: "ok", gpu: "Tesla T4" | null, nvenc: true | false, drive_mounted: true | false, free_disk_bytes, active_jobs }`.
- `POST /api/jobs` → creates a job and starts background processing. Request body:
  - `url`: target video URL or webpage URL
  - `filename`: optional preferred base name
  - `headers`: optional `{ referer, user_agent }`
  - `cookies`: optional Netscape-format cookies string (written to a temp `cookies.txt` inside the job dir and deleted immediately after fetch)
  - `preset`: `{ max_height, codec ("h265" | "h264"), quality (CQ/CRF 18-38), audio_bitrate ("64k"|"96k"|"128k"|"192k"), target_mb (optional) }`
  - `save_to_drive`: optional boolean override (only honored when `drive_mounted` is `true` at Colab startup; ignored if Drive was not mounted)
- `GET /api/jobs/{job_id}` → returns `{ id, status, stage_progress (0-100), speed_text, eta_seconds, original_bytes, output_bytes, filename, drive_path, error }`.
  - Statuses: `queued` → `fetching` → `compressing` → `ready` | `failed` | `cancelled`.
- `POST /api/jobs/{job_id}/cancel` → terminates running `yt-dlp`/`ffmpeg` subprocess and cleans job directory.
- `GET /api/jobs/{job_id}/download` → serves the finished `.mp4` with full HTTP `Accept-Ranges: bytes` and `206 Partial Content` support so the local PC can pull it using 8–16 concurrent connections.
- `DELETE /api/jobs/{job_id}` → deletes the job's output file from Colab disk after the local PC finishes downloading.

**Fetch & Compression Pipeline on Colab**
1. **Fetch stage:**
   - Uses `yt-dlp` with `--external-downloader aria2c` (for direct HTTP links, using 8 connections on Colab's fast network) and native HLS/DASH support for `.m3u8`/`.mpd` and streaming sites, passing `Referer`, `User-Agent`, and temporary `cookies.txt` when provided.
   - On multi-quality sites (e.g., YouTube), fetches `bestvideo[height<=max_height]+bestaudio/best[height<=max_height]` so Colab doesn't waste time downloading 4K when the user asked for 1080p/720p, and **always runs the `ffmpeg` compression stage afterward** so the output is guaranteed to match the chosen codec (`H.265`/`H.264`), CQ/target bitrate, and audio bitrate.
   - Records `original_bytes` as the actual fetched source file size on Colab (and probes duration/resolution via `ffprobe`) so `Original → Compressed (% saved)` reflects exact, verifiable bytes saved by compression.
2. **Compress stage:**
   - Scales down only if source height exceeds `max_height` (never upscales: `scale=-2:'min(ih,HEIGHT)'`).
   - Video encoder:
     - `h265`: `hevc_nvenc -tag:v hvc1 -preset p5 -cq <Q>` (GPU) or `libx265 -tag:v hvc1 -preset medium -crf <Q>` (CPU).
     - `h264`: `h264_nvenc -preset p5 -cq <Q>` (GPU) or `libx264 -preset medium -crf <Q>` (CPU).
   - If `target_mb` is specified, computes target video bitrate from `ffprobe` duration (`(target_mb * 8192 / duration_sec) - audio_kbps`) with a safe floor (e.g., 200 kbps) and uses bitrate-capped encoding (`-b:v` + `-maxrate` + `-bufsize`).
   - Audio: `-c:a aac -b:a <audio_bitrate>`, container: `-movflags +faststart`.
   - Parses `ffmpeg -progress pipe:1` (`out_time_us` vs `duration`) for smooth 0–100% progress, encode speed (`3.2x`), and ETA.
3. **Cleanup:**
   - Immediately deletes the raw source file after compression succeeds.
   - Optionally copies finished `.mp4` to Google Drive if enabled.
   - Processes compression jobs one at a time (FIFO queue on Colab) so GPU/disk aren't starved, while allowing downloads of already-ready jobs concurrently.

### 5.3 Local IDM Manager (`local-app/`)

**Runtime & Tech Stack *(Our call)***
- **Node.js v24** (zero or minimal dependencies—native `http`, `fetch`, `fs.promises`, and Server-Sent Events `SSE` for live UI push updates) so there are zero native compilation steps on Windows.
- **Launcher (`start-colab-idm.bat`):** Starts the local Node server (if not already running) and opens `http://127.0.0.1:8765` in Edge/Chrome `--app` mode (borderless native-feeling window), falling back to the default browser if neither binary is found.

**Multi-Connection Segmented Downloader (`downloader.js`)**
- Supports two download sources identically:
  1. **Colab Compressed File:** `GET <tunnel>/api/jobs/{id}/download` with `Authorization: Bearer <token>`.
  2. **Direct Download (Skip Colab — progressive files only):** Direct URL for standalone video/media files (`.mp4`, `.mkv`, `.webm`, `.mov`, or direct binary downloads) with captured `Referer`/`User-Agent`/`Cookie` headers—useful for small files or when Colab isn't open. Streaming manifests (`.m3u8`/`.mpd`) and webpage URLs (e.g., YouTube) always require Colab so `local-app` stays 100% pure Node.js with zero local `yt-dlp`/`ffmpeg` dependencies.
- Probes `HEAD` (or `Range: bytes=0-0` GET fallback) to read `Content-Length` and confirm `Accept-Ranges: bytes`.
- Splits file into `N` segments (default **8**, user-configurable **1–16**; skips splitting for files `< 2 MB` or servers without Range support).
- Writes chunks directly to `<target>.part` at exact byte offsets using `FileHandle.write`, saving per-segment byte progress to `<target>.colabidm.json` periodically (~every 500 ms and on pause/shutdown).
- **Pause:** Aborts active segment `AbortController`s cleanly and flushes exact byte offsets to `.colabidm.json`.
- **Resume:** Reads `.colabidm.json`, requests only remaining byte ranges (`bytes=current-end`), and continues seamlessly—even after closing and reopening the app.
- **Retry:** Failed segments automatically retry up to 5 times with backoff before marking the download paused/failed with a one-click Resume button.
- **Finish:** Verifies total downloaded bytes == `Content-Length`, atomically renames `.part` to final unique `.mp4` path, deletes `.colabidm.json`, updates lifetime `totalBytesSaved` stat, and notifies Colab `DELETE /api/jobs/{id}` (when auto-delete is enabled).

**Presets *(Our call — user can customize in UI)***
| Preset | Resolution Cap | Codec | Quality (CQ/CRF) | Audio | Best For |
| --- | --- | --- | --- | --- | --- |
| `1080p Balanced` *(default)* | 1080p | H.265 (`hvc1`) | 26 | 128k | Sharp HD, huge savings from 4K |
| `720p Data Saver` | 720p | H.265 (`hvc1`) | 28 | 96k | Very small files on strict data caps |
| `480p Ultra-Light` | 480p | H.265 (`hvc1`) | 30 | 64k | Maximum data savings / phone viewing |
| `1080p Compatible` | 1080p | H.264 | 24 | 128k | Plays on older TVs & built-in players |
| `Custom` | User choice | H.265 / H.264 | 18–38 or Target MB | 64k–192k | Full control |
| `Direct (No Colab)` | Original | — | — | — | Fast local IDM download, no compression |

**UI Overview (`public/`)**
- **Header bar:**
  - Colab status pill (`Disconnected` / `Connected • T4 GPU • 65 GB free`) — clicking opens Connection Code input.
  - Lifetime **Data Saved** badge (e.g., `Saved 8.4 GB`).
  - `+ Add URL` button & `Settings` button (default download folder `%USERPROFILE%\Downloads\ColabIDM`, default preset, default connections 1–16).
- **Add URL Modal** (inside the local app for manually pasted links):
  - URL input, editable filename, preset dropdown, `Compress on Colab` vs `Direct Download` toggle (Direct automatically disabled with a tooltip for `.m3u8`/`.mpd` manifests or webpage URLs), optional `Save copy to Google Drive` checkbox (enabled only when Colab reports `drive_mounted: true`), and **Start** button.
- **Extension Capture Flow:**
  - Preset selection and 1-click confirmation happen **directly inside the extension popup** (no hidden modal trapped behind the browser window). Clicking **Compress & Download** starts the job immediately in the local app, fires a Chrome notification confirming it was queued, and shows a quick **"Open Dashboard"** link in the popup to jump to `http://127.0.0.1:8765`. Context-menu clicks queue immediately using the user's saved default preset and fire a confirmation notification.
- **IDM-Style Download List:**
  - Each row displays: filename, source host, live stage badge (`Colab Fetching` → `GPU Compressing` → `Downloading (8x)` → `Done`), overall progress bar, expandable per-segment chunk progress bars during local download, speed & ETA, `Original → Compressed (% saved)` badge, and action buttons (`Pause`, `Resume`, `Cancel`, `Open Folder`, `Retry`).

### 5.4 Chrome / Edge Browser Extension (`extension/`)

- **Manifest V3** (compatible with Chrome and Edge via Load Unpacked — no Windows Registry or Native Messaging host required).
- **Permissions:** `webRequest`, `tabs`, `contextMenus`, `cookies`, `storage`, `activeTab`, `notifications`, and host permissions `<all_urls>` (required so `webRequest` can detect video streams on any website and read cookies only when the user clicks Download).
- **Video Detection (`background.js`):**
  - Watches `webRequest.onBeforeSendHeaders` and `onHeadersReceived` per `tabId`.
  - Captures requests matching video extensions (`.mp4`, `.m3u8`, `.mpd`, `.webm`, `.mkv`, `.mov`) or `Content-Type` (`video/*`, `application/vnd.apple.mpegurl`, `application/x-mpegurl`, `application/dash+xml`).
  - Ignores tiny segments (`.ts`, `.m4s` chunk fragments) and sub-500 KB non-playlist files so the list stays clean.
  - Stores the latest `Referer` and `User-Agent` headers per detected URL, plus `Content-Length` when present, and clears the tab's list on navigation/tab close.
  - Shows a badge count on the extension icon when videos are found on the active tab.
- **Popup UI (`popup.html` / `popup.js`):**
  - Displays local app connection status (`App Running` with an **Open Dashboard** button, or `Offline — run start-colab-idm.bat` when not running; does not attempt OS process spawning).
  - Displays Colab status (`Colab Connected • T4 GPU` or `Colab Disconnected`) fetched from the local app.
  - Quick preset selector (synced with local app's default preset) + optional filename edit so the user confirms right in the popup before clicking Download.
  - **"Compress Current Page"** button at top (sends the tab's URL + cookies to Colab so YouTube/Vimeo/1,000+ `yt-dlp` sites work in 1 click).
  - List of detected video streams on the active tab (showing type badge `MP4` / `HLS` / `DASH`, file size if known, a one-click **Compress** button for all items, and a **Direct** button **only** on direct progressive files like `MP4`/`WEBM`/`MKV`—never on `HLS`/`DASH` manifests).
- **Context Menu:** Right-clicking any page, link, or `<video>` element offers **"Compress & Download with ColabIDM"** (queues immediately with default preset and shows a notification).
- **Cookie Forwarding:** Only reads `chrome.cookies.getAll({ url })` at the exact moment the user clicks Download (never uploaded or logged passively), formats them into Netscape cookie lines, and sends them to `http://127.0.0.1:8765/api/capture`.

---

## 6. Decisions Summary

### Decided by User
- Core goal: save personal internet data when downloading large videos (e.g., 4K MP4s) by compressing on Google Colab Pro before downloading at IDM-like speed.
- Must handle videos from basically any website (direct files, HLS/DASH streams, streaming sites).
- Capture method: Local App + Chrome/Edge browser extension (Option 1).
- Architecture: Lightweight local app in its own app window + live Cloudflare tunnel to Colab (Approach 1).

### Our Calls (Please Confirm While Reviewing)
1. **Local runtime:** Node.js v24 (zero native compilation on Windows, fast native async streams for 8–16 connection downloading, SSE live UI) instead of Python.
2. **Default save folder:** `%USERPROFILE%\Downloads\ColabIDM` (editable in Settings).
3. **Default preset:** `1080p Balanced` using H.265 (`hevc_nvenc` with `hvc1` tag, `cq 26`, AAC 128k), with an `H.264 Compatible` option for older players. On multi-quality sites (like YouTube), Colab fetches up to the requested resolution and always runs `ffmpeg` to apply your chosen codec/quality so savings and compatibility are predictable.
4. **Default segment count:** 8 parallel connections (configurable 1–16).
5. **Security & cleanup:** Bearer token embedded in the single pasteable Connection Code; Colab auto-deletes raw source files right after compression and deletes compressed outputs once the PC finishes downloading (unless Drive copy is enabled).
6. **Direct Download mode:** Included a `Direct (No Colab)` option strictly for direct progressive files (`.mp4`, `.mkv`, `.webm`, `.mov`) so the local app stays pure Node.js with zero local `yt-dlp`/`ffmpeg` setup; HLS/DASH streams and webpage URLs always go through Colab.
7. **Extension capture UX:** Preset choice and confirmation happen right inside the Chrome/Edge extension popup (no hidden modal trapped behind the browser, and no Windows Registry setup—you just launch `start-colab-idm.bat` once).
8. **Google Drive backup:** Mounted at Colab startup only when `SAVE_TO_DRIVE = True` in the notebook; the Local App shows the per-job Drive backup toggle only when Colab reports Drive is mounted.

### Left to the Builder
- Exact npm dependencies (zero-dependency Node.js 24 vs. lightweight helper packages), provided installation is simple and reliable on Windows.
- Exact UI styling details, icon artwork, and CSS layout (within the clean dark IDM-inspired aesthetic described above).
- Exact polling interval between local app and Colab (e.g., 1–1.5s while a Colab job is active, idle otherwise) and SSE event payload formatting.
- Automated test structure (mock Colab server + local range-capable test server to verify segmented pause/resume, retry, and fallback behavior).
