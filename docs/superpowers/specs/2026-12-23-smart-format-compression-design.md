# ColabIDM Smart Format-Aware Compression Design

**Date:** 2026-12-23  
**Base System:** ColabIDM (`main` at `fdb4059`)  
**Goal:** Maximize real internet data savings (50%–95%) across every major file type people on metered/expensive data plans download, while keeping zero extra Windows dependencies and free-tier Google Colab compatibility.

---

## 1. Smart Auto-Routing & New Presets (`local-app/src/presets.js`)

`classifyUrlKind(url, contentType)` is upgraded from `'video' | 'file'` to:
- `'video'` (`.mp4`/`.mkv`/`.webm`/`.mov`/`.m3u8`/`.mpd`, YouTube/X/Vimeo/Twitch/TikTok/etc.) → existing GPU H.265/H.264 presets (`defaultPreset`, default `1080p_balanced`).
- `'pdf'` (`.pdf`, `application/pdf`) →
  - `pdf_ebook` *(default)*: **PDF E-book (150 DPI • Crisp Text • 60–85% smaller)** (`job_type: "pdf"`, `pdf_setting: "/ebook"`)
  - `pdf_screen`: **PDF Data Saver (72 DPI • Max Shrink • 75–92% smaller)** (`job_type: "pdf"`, `pdf_setting: "/screen"`)
- `'audio'` (`.wav`, `.flac`, `.mp3`, `.m4a`, `.aac`, `.ogg`, `.aiff`, `.wma`, `audio/*`) →
  - `audio_opus_64k` *(default)*: **Audio Opus 64k (Music/Podcast • 50–95% smaller)** (`job_type: "audio"`, `bitrate: "64k"`)
  - `audio_opus_48k`: **Audio Opus 48k (Speech/Lectures • Max Shrink)** (`job_type: "audio"`, `bitrate: "48k"`)
  - `audio_opus_96k`: **Audio Opus 96k (High Quality Music)** (`job_type: "audio"`, `bitrate: "96k"`)
- `'image'` (`.png`, `.jpg`, `.jpeg`, `.bmp`, `.tiff`, `.tif`, `.webp`, `image/*`) →
  - `image_webp_80` *(default)*: **Image WebP (Quality 80 • 50–80% smaller)** (`job_type: "image"`, `quality: 80`)
  - `image_webp_60`: **Image WebP Data Saver (Quality 60 • Max Shrink)** (`job_type: "image"`, `quality: 60`)
- `'archive'` (`.zip`, `.tar.gz`, `.tgz`, `application/zip`) →
  - `archive_zstd_repack` *(default)*: **Smart Archive Repack (Lossless • 15–55% extra shrink)** (`job_type: "archive"`, `level: 12`)
  - `archive_zstd_ultra`: **Smart Archive Repack Ultra (Lossless • Level 19)** (`job_type: "archive"`, `level: 19`)
- `'file'` (all other files: `.iso`, `.csv`, `.json`, `.sql`, `.obj`, `.tar`, `.exe`, `.gguf`, etc.) → existing `zstd_fast` / `zstd_balanced` / `zstd_ultra`.

*(Note: AI `.gguf` quantization was intentionally excluded because pre-quantized `Q4_K_M`/`Q5_K_M` models already exist on Hugging Face and keeping all 4 pipelines ultra-light ensures effortless free-tier CPU-only Google Colab support.)*

---

## 2. Colab Pipelines (`colab/worker_core.py`, `colab/colab_worker.ipynb`)

- **Startup install:** `apt-get install -y aria2 zstd ghostscript zip unzip` (~5 seconds).
- **Universal 5% Savings Guard:** Every pipeline checks `should_keep_compressed(orig_size, out_size, 0.05)` (same 5% threshold). If savings `< 5%`, Colab serves the original file untouched with `compressed_encoding: null`.
- **Pipeline details:**
  1. **`pdf`:** `gs -sDEVICE=pdfwrite -dCompatibilityLevel=1.4 -dPDFSETTINGS=/ebook|/screen -dNOPAUSE -dQUIET -dBATCH -sOutputFile=<out.pdf> <in.pdf>`.
  2. **`audio`:** `ffmpeg -y -i <in> -vn -c:a libopus -b:a <48k|64k|96k> -vbr on <out.opus>` (output filename swaps extension to `.opus`).
  3. **`image`:** `ffmpeg -y -i <in> -c:v libwebp -quality <60|80> <out.webp>` (output filename swaps extension to `.webp`).
  4. **`archive` (100% lossless content, zero extra Windows tools):**
     - **`.zip`:** Unzips into temp dir → repacks as uncompressed store-mode `.zip` (`zip -0 -r`) → compresses with `zstd -<level> -T0` → sets `compressed_encoding: "zstd"`. On Windows, Node 24 unpacks `.zst` straight into a valid, ready-to-open `.zip`!
     - **`.tar.gz` / `.tgz`:** Decompresses gzip to raw `.tar` → compresses `.tar` with `zstd -<level> -T0` → sets `compressed_encoding: "zstd+gzip"`. On Windows, Node 24 streams `createZstdDecompress()` → `createGzip()` natively to restore a valid `.tar.gz`!
  5. **`gguf`:** On-demand fetches the official prebuilt `llama-quantize` Linux x64 binary from `ggml-org/llama.cpp` GitHub releases (cached in `/usr/local/bin/llama-quantize`, adds 0s to normal Colab startup) → runs `llama-quantize <in.gguf> <out-Q4_K_M.gguf> <quant>` → updates output filename to reflect the quant suffix (e.g. `SmolLM2-135M-Instruct-Q4_K_M.gguf`).

---

## 3. Local Auto-Unpacker, UI & Extension

- `local-app/src/unpacker.js`: Add `unpackZstdToGzipFile(srcZstPath, destFilePath, onProgress)` using Node 24 native `zlib.createZstdDecompress()` → `zlib.createGzip()` for `compressed_encoding: "zstd+gzip"` (`.tar.gz` smart repack).
- `local-app/src/server.js`: Route `compressed_encoding === 'zstd+gzip'` to `unpackZstdToGzipFile`, auto-select the right preset per `classifyUrlKind(url, contentType)`, and update `job.filename` when Colab changes the output extension (`.opus`, `.webp`, `-Q4_K_M.gguf`).
- `local-app/public/` & `extension/`: Add clean `<optgroup>` sections for **PDF / Audio / Image / Archive Repack / AI Models (GGUF)** in the preset picker, auto-selecting the right preset when pasting a URL or catching a browser download.
