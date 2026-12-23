# ColabIDM Universal File Compression Design

**Date:** 2026-12-23  
**Base System:** ColabIDM (`main` at `7485f59`)  
**Scope:** Incremental feature extension across `local-app/`, `extension/`, and `colab/`

---

## 1. Intent & Why

Extend ColabIDM from video-only downloads to **any file type** (`.iso`, `.tar`, `.csv`, `.json`, `.sql`, `.pdf`, `.exe`, `.msi`, `.wav`, `.bmp`, datasets, archives, etc.) while keeping the full IDM-style workflow: Colab fetches the file at cloud fiber speed, compresses it losslessly with `zstd`, your PC pulls the smaller `.zst` at full 8–16× IDM speed over Google Drive's 10 Gbps CDN, and ColabIDM **automatically unpacks it back to the exact bit-for-bit original file** on your laptop with zero extra Windows software.

---

## 2. Approach Chosen

**Approach 1: Universal Smart Pipeline (`zstd` Zero-Dependency Auto-Unpack + Toggleable IDM Browser Download Interception)** *(chosen by user)*.

- **Why:** Node.js v24.13.0 (already installed) has native built-in `zlib.createZstdDecompress()`, so auto-unpacking works with zero external binaries on Windows, fast streaming (50–300 MB/s), and exact bit-for-bit integrity.
- **Rejected alternatives:**
  - *Approach 2 (`7z` LZMA2 + `.zip` repacking):* 5–15× slower on Colab's 2-core CPU, requires installing 7-Zip on Windows, and breaks `.zip` hashes.
  - *Approach 3 (No browser download interception):* Loses automatic IDM download catching when clicking download buttons on websites.

---

## 3. Component Changes

### 3.1 Presets & File Classification (`local-app/src/presets.js`)
- Add 3 universal lossless presets alongside existing video presets:
  - `zstd_fast`: `Zstd Fast (Lossless • Level 6)` — `job_type: "file"`, `level: 6`
  - `zstd_balanced` *(default for general files)*: `Zstd Balanced (Lossless • Level 12)` — `job_type: "file"`, `level: 12`
  - `zstd_ultra`: `Zstd Ultra (Lossless • Level 19)` — `job_type: "file"`, `level: 19` (standard 128 MB window, no `--long=31`, so Node 24 decompresses cleanly with low RAM)
- Add `classifyUrlKind(url, contentType)` returning `'video' | 'file'` so UI and extension automatically pick video presets for video links/sites (`.mp4`/`.mkv`/`.webm`/`.mov`/`.m3u8`/`.mpd`, YouTube, X/Twitter, Vimeo, Twitch, TikTok) and `zstd_balanced` for all other files.
- Update `sanitizeFilename(rawName, fallbackExt)` to preserve any valid alphanumeric file extension (`.iso`, `.pdf`, `.exe`, `.csv`, `.json`, `.sql`, `.msi`, `.dmg`, `.wav`, `.apk`, `.tar.gz`, etc.) while still protecting against numeric dots (`Lecture v1.2`) and Windows reserved device names (`CON.1.iso`).
- Update `isDirectDownloadableUrl(url, contentType)` to allow Direct (No Colab) mode for any non-manifest, non-webpage direct file URL (still rejecting `.m3u8`/`.mpd` and webpage URLs like YouTube).

### 3.2 Colab Universal File Worker (`colab/worker_core.py`, `colab/colab_worker.ipynb`)
- Install `zstd` alongside `aria2` in Colab startup (`apt-get install -y aria2 zstd`).
- Extend `POST /api/jobs` to accept `job_type: "video" | "file"` (inferred from `preset.job_type` when omitted).
- When `job_type == "file"`:
  1. **Fetch stage:** Downloads directly using `aria2c -x 16 -s 16 -k 1M --file-allocation=none --summary-interval=1` (with forwarded `Referer`, `User-Agent`, and temporary `cookies.txt`; falls back to `curl -fSL` if `aria2c` fails). Captures actual filename and `original_bytes`.
  2. **Compress stage:** Runs `zstd -<level> -T0 -f <src> -o <out.zst>`.
  3. **Smart 5% Savings Guard:** If `zst_size <= orig_size * 0.95`, keeps `<out.zst>`, deletes raw source, and sets `compressed_encoding: "zstd"`. If compression saved `< 5%` (already compressed file like `.7z`/`.zip`/`.jpg`), deletes `<out.zst>`, serves the raw source directly, and sets `compressed_encoding: null` so the user doesn't waste time unpacking for zero savings.
  4. **Transfer:** Uses the same Google Drive 10 Gbps CDN fast transfer (or tunnel fallback) and sets `compressed_encoding` in `GET /api/jobs/{id}` when `status == "ready"`.

### 3.3 Local Auto-Unpacker & Server (`local-app/src/unpacker.js`, `local-app/src/server.js`, `local-app/public/`)
- New `unpackZstdFile(srcZstPath, destFilePath, onProgress)` using Node.js v24 native `zlib.createZstdDecompress()` streaming to a `.unpacking` temp file, then atomically renaming to `destFilePath` and deleting `srcZstPath`.
- In `server.js`:
  - When Colab reports `status == "ready"` with `compressed_encoding === "zstd"`, downloads the `.zst` into a temporary file, transitions job to `status: "unpacking"` (live 0–100% progress via SSE), unpacks to the unique final original filename (`Ubuntu.iso`, `dataset.csv`, etc.), deletes the `.zst`, and records `bytesSaved = originalBytes - wireBytes`.
  - Adds `defaultFilePreset` (`zstd_balanced`) to `Store` config.
- In Dashboard UI (`public/index.html`, `app.js`):
  - Groups preset dropdown into **Video Compression (GPU)** and **Any File — Lossless Auto-Unpack (Zstd)** optgroups; auto-selects the right preset group when pasting a URL in `+ Add URL`.
  - Adds **`Unpacking`** stage badge (purple/teal) and progress display.

### 3.4 Chrome / Edge IDM Download Interception (`extension/`)
- Adds `"downloads"` permission to `manifest.json`.
- Adds **`Intercept Browser Downloads (≥ 20 MB)`** toggle + threshold selector (`All`, `≥ 10 MB`, `≥ 20 MB`, `≥ 50 MB`) in `popup.html` / `popup.js` (stored in `chrome.storage.local`, default ON at `≥ 20 MB`).
- In `background.js`, listens to `chrome.downloads.onCreated`:
  - Skips `blob:`, `data:`, `file:`, `chrome-extension://`, `127.0.0.1`/`localhost`, and `googleapis.com/drive/v3/files` URLs.
  - Checks size against the threshold; if eligible AND local ColabIDM `/api/status` is online, cancels & erases Chrome's download and sends the URL + filename + referrer + on-demand cookies to `POST /api/capture` (auto-choosing video vs `zstd_balanced`), firing a confirmation notification.
  - If the local app is offline, **never cancels** the browser download.
- Updates context menu title to **"Compress & Download with ColabIDM"** for any link, video, or page (routing general file links to `zstd_balanced` and video links/pages to the user's video preset).

---

## 4. Our Calls (Please Confirm)
1. **Zstd level & window:** Default `zstd_balanced` (`-12 -T0`), plus `zstd_fast` (`-6 -T0`) and `zstd_ultra` (`-19 -T0` without `--long=31`) so Node 24 unpacks every level natively with low RAM.
2. **Smart skip threshold:** Skip `.zst` wrapping whenever lossless compression saves `< 5%` (serves the original directly at full IDM speed instead of wasting unpack time).
3. **Browser download interception default:** Toggleable in the extension popup, default **ON** for downloads **`≥ 20 MB`** (fails open to normal browser downloads whenever the local app isn't running).
