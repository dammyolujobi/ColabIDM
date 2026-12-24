import math
import pathlib
import re
import urllib.parse
from typing import Dict, List, Optional, Tuple


JOB_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
TRYCLOUDFLARE_RE = re.compile(r"https://[a-z0-9-]+\.trycloudflare\.com", re.IGNORECASE)
TUNNEL_URL_RE = re.compile(
    r"https://[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:trycloudflare\.com|lhr\.life|lhr\.rocks|lhrtunnel\.link)",
    re.IGNORECASE,
)
BYTE_RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")


def validate_job_id(job_id: str) -> str:
    if not isinstance(job_id, str) or not JOB_ID_RE.match(job_id):
        raise ValueError(f"Invalid job_id: {job_id!r}")
    return job_id


def parse_audio_bitrate_kbps(audio_bitrate: str) -> int:
    m = re.match(r"^\s*(\d+)\s*[kK]?\s*$", str(audio_bitrate or "128k"))
    return int(m.group(1)) if m else 128


def compute_target_video_bitrate_kbps(
    target_mb: float,
    duration_sec: float,
    audio_bitrate: str = "128k",
) -> int:
    dur = max(1.0, float(duration_sec or 1.0))
    total_kbps = (float(target_mb) * 8192.0) / dur
    audio_kbps = parse_audio_bitrate_kbps(audio_bitrate)
    video_kbps = int(math.floor(total_kbps - audio_kbps))
    return max(200, video_kbps)


def build_aria2c_file_command(
    url: str,
    out_dir: str,
    out_name: str,
    headers: Optional[Dict[str, str]] = None,
    cookies_path: Optional[str] = None,
) -> List[str]:
    cmd = [
        "aria2c",
        "-x",
        "16",
        "-s",
        "16",
        "-k",
        "1M",
        "--file-allocation=none",
        "--summary-interval=1",
        "--allow-overwrite=true",
        "--auto-file-renaming=false",
        "-d",
        str(out_dir),
        "-o",
        str(out_name),
    ]
    hdrs = headers or {}
    if hdrs.get("referer"):
        cmd.append(f"--referer={hdrs['referer']}")
    if hdrs.get("user_agent"):
        cmd.append(f"--user-agent={hdrs['user_agent']}")
    if cookies_path:
        cmd.append(f"--load-cookies={cookies_path}")
    cmd.append(url)
    return cmd


def build_zstd_command(input_path: str, output_path: str, level: int = 12) -> List[str]:
    lvl = max(1, min(19, 12 if level is None else int(level)))
    return ["zstd", f"-{lvl}", "-T0", "-f", str(input_path), "-o", str(output_path)]


def should_keep_zstd(orig_bytes: int, zst_bytes: int, min_savings_ratio: float = 0.05) -> bool:
    if not orig_bytes or orig_bytes <= 0 or not zst_bytes or zst_bytes <= 0:
        return False
    return zst_bytes <= orig_bytes * (1.0 - float(min_savings_ratio))


ALLOWED_PDF_SETTINGS = {"/screen", "/ebook", "/printer", "/prepress"}
ALLOWED_OPUS_BITRATES = {"32k", "48k", "64k", "96k", "128k"}


def build_pdf_gs_command(input_path: str, output_path: str, pdf_setting: str = "/ebook") -> List[str]:
    setting = str(pdf_setting or "/ebook").strip()
    if setting not in ALLOWED_PDF_SETTINGS:
        setting = "/ebook"
    return [
        "gs",
        "-sDEVICE=pdfwrite",
        "-dCompatibilityLevel=1.4",
        f"-dPDFSETTINGS={setting}",
        "-dNOPAUSE",
        "-dQUIET",
        "-dBATCH",
        f"-sOutputFile={output_path}",
        str(input_path),
    ]


def build_audio_opus_command(input_path: str, output_path: str, bitrate: str = "64k") -> List[str]:
    br = str(bitrate or "64k").strip().lower()
    if br not in ALLOWED_OPUS_BITRATES:
        br = "64k"
    return [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(input_path),
        "-vn",
        "-c:a",
        "libopus",
        "-b:a",
        br,
        "-vbr",
        "on",
        str(output_path),
    ]


def build_image_webp_command(input_path: str, output_path: str, quality: int = 80) -> List[str]:
    q = max(20, min(95, 80 if quality is None else int(quality)))
    return [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(input_path),
        "-c:v",
        "libwebp",
        "-quality",
        str(q),
        str(output_path),
    ]


def swap_filename_extension(filename: str, new_ext: str) -> str:
    p = pathlib.Path(str(filename or "download"))
    ext = new_ext if new_ext.startswith(".") else f".{new_ext}"
    stem = p.stem or p.name or "download"
    return f"{stem}{ext}"


def build_ytdlp_audio_only_command(
    url: str,
    output_template: str,
    headers: Optional[Dict[str, str]] = None,
    cookies_path: Optional[str] = None,
) -> List[str]:
    cmd = [
        "yt-dlp",
        "--no-playlist",
        "--newline",
        "-f",
        "bestaudio/best",
        "-o",
        output_template,
    ]
    hdrs = headers or {}
    if hdrs.get("referer"):
        cmd += ["--referer", hdrs["referer"]]
    if hdrs.get("user_agent"):
        cmd += ["--user-agent", hdrs["user_agent"]]
    if cookies_path:
        cmd += ["--cookies", cookies_path]
    cmd.append(url)
    return cmd


def build_ytdlp_probe_command(
    url: str,
    max_items: int = 50,
    headers: Optional[Dict[str, str]] = None,
    cookies_path: Optional[str] = None,
) -> List[str]:
    cap = max(1, min(200, int(max_items or 50)))
    cmd = [
        "yt-dlp",
        "--flat-playlist",
        "--dump-single-json",
        "--no-warnings",
        "--playlist-end",
        str(cap),
    ]
    hdrs = headers or {}
    if hdrs.get("referer"):
        cmd += ["--referer", hdrs["referer"]]
    if hdrs.get("user_agent"):
        cmd += ["--user-agent", hdrs["user_agent"]]
    if cookies_path:
        cmd += ["--cookies", cookies_path]
    cmd.append(url)
    return cmd


def parse_ytdlp_probe_json(info: Dict) -> Dict:
    if not isinstance(info, dict):
        return {"kind": "single", "title": "", "filename": "", "size_bytes": 0, "duration_sec": 0.0}

    raw_entries = info.get("entries")
    if info.get("_type") == "playlist" or (isinstance(raw_entries, list) and len(raw_entries) > 0):
        entries = []
        for idx, item in enumerate(raw_entries or []):
            if not isinstance(item, dict):
                continue
            entry_url = item.get("webpage_url") or item.get("url") or ""
            if entry_url and not str(entry_url).startswith(("http://", "https://")):
                entry_id = item.get("id") or entry_url
                ie = str(info.get("extractor_key") or info.get("extractor") or "").lower()
                if "youtube" in ie:
                    entry_url = f"https://www.youtube.com/watch?v={entry_id}"
            if not str(entry_url).startswith(("http://", "https://")):
                continue
            entries.append({
                "index": idx + 1,
                "title": str(item.get("title") or f"Item {idx + 1}").strip(),
                "url": str(entry_url),
                "duration_sec": float(item.get("duration") or 0.0),
            })
        return {
            "kind": "playlist",
            "title": str(info.get("title") or "Playlist").strip(),
            "count": len(entries),
            "entries": entries,
        }

    size_bytes = int(info.get("filesize") or info.get("filesize_approx") or 0)
    if size_bytes <= 0 and isinstance(info.get("formats"), list):
        best_v = 0
        best_a = 0
        for fmt in info["formats"]:
            if not isinstance(fmt, dict):
                continue
            fs = int(fmt.get("filesize") or fmt.get("filesize_approx") or 0)
            if fs <= 0:
                continue
            if fmt.get("vcodec") not in (None, "none"):
                best_v = max(best_v, fs)
            elif fmt.get("acodec") not in (None, "none"):
                best_a = max(best_a, fs)
        size_bytes = best_v + best_a

    title = str(info.get("title") or "video").strip()
    ext = str(info.get("ext") or "mp4").strip().lstrip(".") or "mp4"
    return {
        "kind": "single",
        "title": title,
        "filename": f"{title}.{ext}",
        "size_bytes": size_bytes,
        "duration_sec": float(info.get("duration") or 0.0),
    }


def build_ytdlp_command(
    url: str,
    output_template: str,
    max_height: int = 1080,
    headers: Optional[Dict[str, str]] = None,
    cookies_path: Optional[str] = None,
    has_aria2c: bool = True,
) -> List[str]:
    h = max(144, int(max_height or 1080))
    fmt = f"bestvideo[height<={h}]+bestaudio/best[height<={h}]/best"
    # T4 NVDEC hardware-decodes H.264 (<=1080p) and VP9 (1440p/4K), avoiding CPU-heavy AV1
    sort_spec = f"res:{h},vcodec:vp9" if h > 1080 else f"res:{h},vcodec:h264,ext:mp4"
    cmd = [
        "yt-dlp",
        "--no-playlist",
        "--newline",
        "--concurrent-fragments",
        "16",
        "-f",
        fmt,
        "-S",
        sort_spec,
        "--merge-output-format",
        "mp4",
        "-o",
        output_template,
    ]
    if has_aria2c:
        cmd += [
            "--downloader",
            "aria2c",
            "--downloader",
            "dash,m3u8:native",
            "--downloader-args",
            "aria2c:-x 16 -s 16 -k 1M --file-allocation=none --summary-interval=1",
        ]
    hdrs = headers or {}
    if hdrs.get("referer"):
        cmd += ["--referer", hdrs["referer"]]
    if hdrs.get("user_agent"):
        cmd += ["--user-agent", hdrs["user_agent"]]
    if cookies_path:
        cmd += ["--cookies", cookies_path]
    cmd.append(url)
    return cmd


def compute_capped_maxrate_kbps(
    max_height: int,
    codec: str = "h265",
    duration_sec: float = 0.0,
    source_bytes: int = 0,
    audio_bitrate: str = "96k",
    quality: int = 28,
) -> int:
    is_sharp = int(quality or 28) <= 24
    if max_height <= 480:
        ceiling, floor = (750 if is_sharp else 500), 150
    elif max_height <= 720:
        ceiling, floor = (1500 if is_sharp else 1000), 240
    elif max_height <= 1080:
        ceiling, floor = (2800 if is_sharp else 1800), 350
    elif max_height <= 1440:
        ceiling, floor = (4800 if is_sharp else 3600), 600
    elif max_height <= 2160:
        ceiling, floor = (9000 if is_sharp else 6500), 1000
    else:
        ceiling, floor = (16000 if is_sharp else 12000), 2000

    if str(codec).lower() == "h264":
        ceiling = int(round(ceiling * 1.25))

    if duration_sec and float(duration_sec) > 0 and source_bytes and int(source_bytes) > 0:
        audio_kbps = parse_audio_bitrate_kbps(audio_bitrate)
        total_src_kbps = (int(source_bytes) * 8.0) / (float(duration_sec) * 1000.0)
        src_video_kbps = max(floor, int(total_src_kbps) - audio_kbps)
        ratio = 0.70 if is_sharp else 0.55
        source_cap = max(floor, int(src_video_kbps * ratio))
        return max(floor, min(ceiling, source_cap))

    return ceiling


def build_ffmpeg_command(
    input_path: str,
    output_path: str,
    preset: Dict,
    use_nvenc: bool = True,
    duration_sec: float = 0.0,
    source_height: int = 0,
    source_width: int = 0,
    source_bytes: int = 0,
) -> List[str]:
    max_height = max(144, int(preset.get("max_height") or 1080))
    codec = str(preset.get("codec") or "h265").lower()
    quality = max(18, min(38, int(preset.get("quality") or 28)))
    audio_bitrate = str(preset.get("audio_bitrate") or "96k")
    target_mb = preset.get("target_mb")

    cmd = [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-progress",
        "pipe:1",
    ]

    if use_nvenc:
        cmd += ["-hwaccel", "auto"]

    cmd += ["-i", input_path]

    needs_scale = (
        source_height <= 0
        or source_height > max_height
        or (source_height % 2 != 0)
        or (source_width > 0 and source_width % 2 != 0)
    )
    if needs_scale:
        cmd += ["-vf", f"scale=-2:'min(ih,{max_height})'"]

    cmd += ["-pix_fmt", "yuv420p"]

    if codec == "h264":
        vcodec = "h264_nvenc" if use_nvenc else "libx264"
    else:
        vcodec = "hevc_nvenc" if use_nvenc else "libx265"

    cmd += ["-c:v", vcodec]
    if codec != "h264":
        cmd += ["-tag:v", "hvc1"]

    if use_nvenc:
        nvenc_preset = "p4" if (quality <= 24 or max_height >= 1440) else "p3"
        cmd += [
            "-preset", nvenc_preset,
            "-spatial-aq", "1",
            "-aq-strength", "8",
            "-rc-lookahead", "20",
        ]
    else:
        cmd += ["-preset", "medium" if quality <= 24 else "fast"]

    if target_mb is not None and float(target_mb) > 0 and duration_sec and float(duration_sec) > 0:
        v_kbps = compute_target_video_bitrate_kbps(float(target_mb), duration_sec, audio_bitrate)
        maxrate = int(round(v_kbps * 1.25))
        bufsize = int(round(v_kbps * 2.0))
        cmd += ["-b:v", f"{v_kbps}k", "-maxrate", f"{maxrate}k", "-bufsize", f"{bufsize}k"]
    else:
        cap_kbps = compute_capped_maxrate_kbps(
            max_height=max_height,
            codec=codec,
            duration_sec=duration_sec,
            source_bytes=source_bytes,
            audio_bitrate=audio_bitrate,
            quality=quality,
        )
        if use_nvenc:
            # NVENC CQ runs ~4 points higher bitrate than x265 CRF at the same number
            nvenc_cq = min(42, quality + 4)
            cmd += [
                "-rc", "vbr",
                "-cq", str(nvenc_cq),
                "-b:v", "0",
                "-maxrate", f"{cap_kbps}k",
                "-bufsize", f"{cap_kbps * 2}k",
            ]
        else:
            cmd += [
                "-crf", str(quality),
                "-maxrate", f"{cap_kbps}k",
                "-bufsize", f"{cap_kbps * 2}k",
            ]

    cmd += [
        "-c:a",
        "aac",
        "-b:a",
        audio_bitrate,
        "-movflags",
        "+faststart",
        output_path,
    ]
    return cmd


def parse_fetch_progress_line(line: str) -> Optional[Dict]:
    if not line:
        return None
    out: Dict = {}
    pm = re.search(r"(\d+(?:\.\d+)?)%", line)
    if pm:
        out["progress"] = min(100.0, float(pm.group(1)))
    # aria2c format: "DL:14.2MiB" or "DL:850KiB"
    aria_spd = re.search(r"DL:([0-9.]+[KMGTP]?i?B)\b", line)
    if aria_spd:
        out["speed_text"] = f"{aria_spd.group(1)}/s"
    else:
        yt_spd = re.search(r"at\s+([^\s]+/s)", line)
        if yt_spd:
            out["speed_text"] = yt_spd.group(1)
    return out or None


def parse_ffmpeg_progress_line(line: str, duration_sec: float) -> Optional[Dict]:
    if not line or "=" not in line:
        return None
    key, val = line.strip().split("=", 1)
    if key == "out_time_us" and duration_sec and duration_sec > 0:
        try:
            us = int(val)
            pct = max(0.0, min(100.0, (us / 1_000_000.0) / float(duration_sec) * 100.0))
            return {"progress": round(pct, 1)}
        except ValueError:
            return None
    if key == "speed":
        cleaned = val.strip()
        if cleaned and cleaned != "N/A":
            return {"speed_text": cleaned}
    return None


def parse_byte_range(range_header: str, file_size: int) -> Optional[Tuple[int, int]]:
    if not range_header or file_size <= 0:
        return None
    m = BYTE_RANGE_RE.match(range_header.strip())
    if not m:
        return None
    start_s, end_s = m.groups()
    if not start_s and not end_s:
        return None
    if start_s == "":
        suffix = int(end_s)
        if suffix <= 0:
            return None
        start = max(0, file_size - suffix)
        end = file_size - 1
    else:
        start = int(start_s)
        end = int(end_s) if end_s else file_size - 1
    if start < 0 or start >= file_size or end < start:
        return None
    end = min(end, file_size - 1)
    return (start, end)


def parse_cloudflared_url(text: str) -> Optional[str]:
    if not text:
        return None
    m = TRYCLOUDFLARE_RE.search(text)
    return m.group(0) if m else None


def parse_tunnel_url(text: str) -> Optional[str]:
    if not text:
        return None
    m = TUNNEL_URL_RE.search(text)
    return m.group(0) if m else None


def format_connection_code(tunnel_url: str, token: str) -> str:
    clean_url = str(tunnel_url).strip().rstrip("/")
    return f"colabidm://{clean_url}#{str(token).strip()}"


def build_content_disposition(filename: str) -> str:
    cleaned = re.sub(r'[\r\n\x00-\x1f"]', "_", str(filename or "download.bin")).strip() or "download.bin"
    ascii_fallback = "".join(ch if 32 <= ord(ch) < 127 and ch not in '\\"' else "_" for ch in cleaned).strip(" .")
    if not ascii_fallback:
        ascii_fallback = "download.bin"
    utf8_encoded = urllib.parse.quote(cleaned, safe="")
    return f'attachment; filename="{ascii_fallback}"; filename*=UTF-8\'\'{utf8_encoded}'


def get_unique_drive_path(drive_dir: pathlib.Path, filename: str) -> pathlib.Path:
    base_dir = pathlib.Path(drive_dir)
    base_dir.mkdir(parents=True, exist_ok=True)
    p = pathlib.Path(filename)
    stem = p.stem or "video"
    suffix = p.suffix or ".mp4"
    candidate = base_dir / f"{stem}{suffix}"
    counter = 1
    while candidate.exists():
        candidate = base_dir / f"{stem} ({counter}){suffix}"
        counter += 1
    return candidate
