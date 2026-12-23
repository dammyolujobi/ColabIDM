import math
import pathlib
import re
import urllib.parse
from typing import Dict, List, Optional, Tuple


JOB_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
TRYCLOUDFLARE_RE = re.compile(r"https://[a-z0-9-]+\.trycloudflare\.com", re.IGNORECASE)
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
    cmd = [
        "yt-dlp",
        "--no-playlist",
        "--newline",
        "-f",
        fmt,
        "--merge-output-format",
        "mp4",
        "-o",
        output_template,
    ]
    if has_aria2c:
        cmd += [
            "--downloader",
            "http,https:aria2c",
            "--downloader-args",
            "aria2c:-x 8 -s 8 -k 1M --file-allocation=none",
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


def build_ffmpeg_command(
    input_path: str,
    output_path: str,
    preset: Dict,
    use_nvenc: bool = True,
    duration_sec: float = 0.0,
) -> List[str]:
    max_height = max(144, int(preset.get("max_height") or 1080))
    codec = str(preset.get("codec") or "h265").lower()
    quality = max(18, min(38, int(preset.get("quality") or 26)))
    audio_bitrate = str(preset.get("audio_bitrate") or "128k")
    target_mb = preset.get("target_mb")

    cmd = [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-progress",
        "pipe:1",
        "-i",
        input_path,
        "-vf",
        f"scale=-2:'min(ih,{max_height})'",
        "-pix_fmt",
        "yuv420p",
    ]

    if codec == "h264":
        vcodec = "h264_nvenc" if use_nvenc else "libx264"
    else:
        vcodec = "hevc_nvenc" if use_nvenc else "libx265"

    cmd += ["-c:v", vcodec]
    if codec != "h264":
        cmd += ["-tag:v", "hvc1"]

    if use_nvenc:
        cmd += ["-preset", "p5"]
    else:
        cmd += ["-preset", "medium"]

    if target_mb is not None and float(target_mb) > 0 and duration_sec and float(duration_sec) > 0:
        v_kbps = compute_target_video_bitrate_kbps(float(target_mb), duration_sec, audio_bitrate)
        maxrate = int(round(v_kbps * 1.25))
        bufsize = int(round(v_kbps * 2.0))
        cmd += ["-b:v", f"{v_kbps}k", "-maxrate", f"{maxrate}k", "-bufsize", f"{bufsize}k"]
    else:
        if use_nvenc:
            cmd += ["-rc", "vbr", "-cq", str(quality), "-b:v", "0"]
        else:
            cmd += ["-crf", str(quality)]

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


def format_connection_code(tunnel_url: str, token: str) -> str:
    clean_url = str(tunnel_url).strip().rstrip("/")
    return f"colabidm://{clean_url}#{str(token).strip()}"


def build_content_disposition(filename: str) -> str:
    cleaned = re.sub(r'[\r\n\x00-\x1f"]', "_", str(filename or "video.mp4")).strip() or "video.mp4"
    ascii_fallback = "".join(ch if 32 <= ord(ch) < 127 and ch not in '\\"' else "_" for ch in cleaned).strip(" .")
    if not ascii_fallback:
        ascii_fallback = "video.mp4"
    elif not ascii_fallback.lower().endswith(".mp4"):
        ascii_fallback = f"{ascii_fallback}.mp4"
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
