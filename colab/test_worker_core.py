import json
import pathlib
import unittest

import worker_core


REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
NOTEBOOK_PATH = REPO_ROOT / "colab" / "colab_worker.ipynb"


class TestWorkerCore(unittest.TestCase):
    def test_validate_job_id_accepts_safe_ids_and_rejects_traversal(self):
        self.assertEqual(worker_core.validate_job_id("abc123_def-9"), "abc123_def-9")
        for bad in ["", "../etc/passwd", "a/b", "a\\b", "..", "id with space"]:
            with self.assertRaises(ValueError):
                worker_core.validate_job_id(bad)

    def test_compute_target_video_bitrate_kbps_and_floor(self):
        # 100 MB over 600 seconds (~1365 kbps total) - 128k audio = ~1237 kbps
        kbps = worker_core.compute_target_video_bitrate_kbps(100, 600, "128k")
        self.assertGreaterEqual(kbps, 1200)
        self.assertLessEqual(kbps, 1260)

        # Extreme tiny target_mb on 2-hour video must clamp to 200 kbps floor, never negative
        floor_kbps = worker_core.compute_target_video_bitrate_kbps(1, 7200, "128k")
        self.assertEqual(floor_kbps, 200)

    def test_build_ffmpeg_command_gpu_cpu_codecs_and_target_mb(self):
        gpu_h265 = worker_core.build_ffmpeg_command(
            "/tmp/in.mp4",
            "/tmp/out.mp4",
            {"max_height": 1080, "codec": "h265", "quality": 28, "audio_bitrate": "96k", "target_mb": None},
            use_nvenc=True,
            duration_sec=120,
            source_height=2160,
            source_width=3840,
            source_bytes=200_000_000,
        )
        self.assertIn("-hwaccel", gpu_h265)
        self.assertIn("auto", gpu_h265)
        self.assertIn("scale=-2:'min(ih,1080)'", gpu_h265)
        self.assertIn("hevc_nvenc", gpu_h265)
        self.assertIn("hvc1", gpu_h265)
        self.assertIn("p3", gpu_h265)
        self.assertIn("-cq", gpu_h265)
        self.assertIn("32", gpu_h265)
        self.assertIn("-spatial-aq", gpu_h265)
        self.assertIn("-aq-strength", gpu_h265)
        self.assertIn("-rc-lookahead", gpu_h265)
        self.assertIn("-maxrate", gpu_h265)
        self.assertIn("+faststart", gpu_h265)

        # Sharp preset (quality <= 24) uses higher precision preset p4 and higher source cap (~70%)
        sharp_cmd = worker_core.build_ffmpeg_command(
            "/tmp/in.mp4",
            "/tmp/out.mp4",
            {"max_height": 1080, "codec": "h265", "quality": 23, "audio_bitrate": "128k", "target_mb": None},
            use_nvenc=True,
            duration_sec=1320,
            source_height=1080,
            source_width=1920,
            source_bytes=438_000_000,
        )
        self.assertIn("p4", sharp_cmd)
        self.assertIn("27", sharp_cmd)
        sharp_maxrate = int(sharp_cmd[sharp_cmd.index("-maxrate") + 1].rstrip("k"))
        self.assertGreaterEqual(sharp_maxrate, 1700)
        self.assertLessEqual(sharp_maxrate, 2800)

        # 4K preset keeps full 2160p resolution (no downscale) with 4K bitrate ceiling (6500k)
        k4_cmd = worker_core.build_ffmpeg_command(
            "/tmp/in4k.mp4",
            "/tmp/out4k.mp4",
            {"max_height": 2160, "codec": "h265", "quality": 26, "audio_bitrate": "128k", "target_mb": None},
            use_nvenc=True,
            duration_sec=600,
            source_height=2160,
            source_width=3840,
            source_bytes=3_000_000_000,
        )
        self.assertNotIn("-vf", k4_cmd)
        self.assertIn("p4", k4_cmd)
        k4_maxrate = int(k4_cmd[k4_cmd.index("-maxrate") + 1].rstrip("k"))
        self.assertEqual(k4_maxrate, 6500)

        # 1440p preset uses 3600k ceiling
        k2_cmd = worker_core.build_ffmpeg_command(
            "/tmp/in4k.mp4",
            "/tmp/out1440.mp4",
            {"max_height": 1440, "codec": "h265", "quality": 26, "audio_bitrate": "128k", "target_mb": None},
            use_nvenc=True,
            duration_sec=600,
            source_height=2160,
            source_width=3840,
            source_bytes=3_000_000_000,
        )
        self.assertIn("scale=-2:'min(ih,1440)'", k2_cmd)
        k2_maxrate = int(k2_cmd[k2_cmd.index("-maxrate") + 1].rstrip("k"))
        self.assertEqual(k2_maxrate, 3600)

        # When source is already <= max_height with even dimensions, skip CPU scale filter for speed
        no_scale_cmd = worker_core.build_ffmpeg_command(
            "/tmp/in.mp4",
            "/tmp/out.mp4",
            {"max_height": 1080, "codec": "h265", "quality": 28, "audio_bitrate": "96k", "target_mb": None},
            use_nvenc=True,
            duration_sec=120,
            source_height=1080,
            source_width=1920,
            source_bytes=29_000_000,
        )
        self.assertNotIn("-vf", no_scale_cmd)
        # Source is ~1933 kbps total (~1837 kbps video) -> capped below source so output shrinks, never bloats
        maxrate_idx = no_scale_cmd.index("-maxrate")
        maxrate_kbps = int(no_scale_cmd[maxrate_idx + 1].rstrip("k"))
        self.assertLess(maxrate_kbps, 1200)
        self.assertGreaterEqual(maxrate_kbps, 350)

        cpu_h265 = worker_core.build_ffmpeg_command(
            "/tmp/in.mp4",
            "/tmp/out.mp4",
            {"max_height": 720, "codec": "h265", "quality": 30, "audio_bitrate": "64k", "target_mb": None},
            use_nvenc=False,
            duration_sec=120,
            source_height=1080,
            source_width=1920,
        )
        self.assertIn("libx265", cpu_h265)
        self.assertIn("-crf", cpu_h265)
        self.assertIn("fast", cpu_h265)
        self.assertIn("hvc1", cpu_h265)

        gpu_h264 = worker_core.build_ffmpeg_command(
            "/tmp/in.mp4",
            "/tmp/out.mp4",
            {"max_height": 1080, "codec": "h264", "quality": 26, "audio_bitrate": "96k", "target_mb": None},
            use_nvenc=True,
            duration_sec=120,
            source_height=2160,
            source_width=3840,
        )
        self.assertIn("h264_nvenc", gpu_h264)
        self.assertNotIn("hvc1", gpu_h264)

        target_cmd = worker_core.build_ffmpeg_command(
            "/tmp/in.mp4",
            "/tmp/out.mp4",
            {"max_height": 1080, "codec": "h265", "quality": 28, "audio_bitrate": "96k", "target_mb": 50},
            use_nvenc=True,
            duration_sec=300,
        )
        self.assertIn("-b:v", target_cmd)
        self.assertIn("-maxrate", target_cmd)
        self.assertIn("-bufsize", target_cmd)
        self.assertNotIn("-cq", target_cmd)

    def test_build_ytdlp_command_includes_height_headers_cookies_and_aria2c(self):
        cmd = worker_core.build_ytdlp_command(
            "https://example.com/watch?v=1",
            "/tmp/job/source.%(ext)s",
            max_height=1080,
            headers={"referer": "https://example.com/", "user_agent": "Mozilla/5.0"},
            cookies_path="/tmp/job/cookies.txt",
            has_aria2c=True,
        )
        self.assertIn("yt-dlp", cmd[0])
        self.assertIn("--cookies", cmd)
        self.assertIn("/tmp/job/cookies.txt", cmd)
        self.assertIn("--concurrent-fragments", cmd)
        self.assertIn("16", cmd)
        self.assertIn("aria2c", cmd)
        self.assertIn("dash,m3u8:native", cmd)
        self.assertNotIn("http,https:aria2c", cmd)
        self.assertTrue(any("-x 16 -s 16" in arg for arg in cmd))
        self.assertTrue(any("height<=1080" in arg for arg in cmd))
        # Prefer hardware-decodable codecs (h264) over CPU-heavy AV1 for fast GPU transcoding
        self.assertIn("-S", cmd)
        self.assertTrue(any("vcodec:h264" in arg for arg in cmd))

        # For 4K/1440p (>1080p), prefer hardware-decodable VP9 over CPU-heavy 4K AV1 on T4
        cmd_4k = worker_core.build_ytdlp_command(
            "https://example.com/watch?v=4k",
            "/tmp/job/source.%(ext)s",
            max_height=2160,
        )
        self.assertTrue(any("height<=2160" in arg for arg in cmd_4k))
        self.assertTrue(any("vcodec:vp9" in arg for arg in cmd_4k))

    def test_parse_ffmpeg_progress_line(self):
        p = worker_core.parse_ffmpeg_progress_line("out_time_us=30000000", 60.0)
        self.assertIsNotNone(p)
        self.assertAlmostEqual(p["progress"], 50.0, places=1)
        s = worker_core.parse_ffmpeg_progress_line("speed=4.2x", 60.0)
        self.assertEqual(s, {"speed_text": "4.2x"})

    def test_parse_fetch_progress_line_supports_aria2c_and_ytdlp(self):
        a = worker_core.parse_fetch_progress_line("[#1a2b3c 120MiB/500MiB(24%) CN:16 DL:14.2MiB ETA:26s]")
        self.assertEqual(a["progress"], 24.0)
        self.assertEqual(a["speed_text"], "14.2MiB/s")

        y = worker_core.parse_fetch_progress_line("[download]  42.5% of ~500.00MiB at   8.50MiB/s ETA 00:32")
        self.assertEqual(y["progress"], 42.5)
        self.assertEqual(y["speed_text"], "8.50MiB/s")

    def test_parse_byte_range(self):
        self.assertEqual(worker_core.parse_byte_range("bytes=0-99", 1000), (0, 99))
        self.assertEqual(worker_core.parse_byte_range("bytes=100-", 1000), (100, 999))
        self.assertEqual(worker_core.parse_byte_range("bytes=-50", 1000), (950, 999))
        self.assertIsNone(worker_core.parse_byte_range("bytes=2000-2500", 1000))
        self.assertIsNone(worker_core.parse_byte_range("items=0-5", 1000))

    def test_parse_cloudflared_url_and_connection_code(self):
        log = "2026-12-23 INF |  https://alpha-beta-123.trycloudflare.com  |"
        url = worker_core.parse_cloudflared_url(log)
        self.assertEqual(url, "https://alpha-beta-123.trycloudflare.com")
        self.assertEqual(
            worker_core.format_connection_code(url, "tok_xyz"),
            "colabidm://https://alpha-beta-123.trycloudflare.com#tok_xyz",
        )
        lhr = worker_core.parse_tunnel_url("abc123.lhr.life tunneled with tls termination, https://abc123.lhr.life")
        self.assertEqual(lhr, "https://abc123.lhr.life")
        self.assertEqual(
            worker_core.parse_tunnel_url(log),
            "https://alpha-beta-123.trycloudflare.com",
        )

    def test_colab_notebook_is_valid_nbformat_and_self_contained(self):
        nb = json.loads(NOTEBOOK_PATH.read_text(encoding="utf-8"))
        self.assertEqual(nb.get("nbformat"), 4)
        all_source = "\n".join("".join(c.get("source", [])) for c in nb.get("cells", []))
        self.assertIn("SAVE_TO_DRIVE = False", all_source)
        self.assertIn("AUTO_DELETE_AFTER_DOWNLOAD = True", all_source)
        self.assertIn("/api/health", all_source)
        self.assertIn("drive_mounted", all_source)
        self.assertIn("Bearer ", all_source)
        self.assertIn("require_auth", all_source)
        self.assertIn("Accept-Ranges", all_source)
        self.assertIn("206", all_source)
        self.assertIn("colabidm://", all_source)
        # Finding #5: cloudflared stdout must continue being drained after finding tunnel URL
        self.assertIn("drain", all_source.lower())
        # Finding #13: failure cleanup, process group cancel, and non-deadlocking ffmpeg stderr
        self.assertIn("start_new_session=True", all_source)
        self.assertIn("killpg", all_source)
        # Never return a compressed file larger than the original source
        self.assertIn("out_size >= orig_size", all_source)
        # Reliable tunnel startup on Colab: instant wildcard localhost.run + cloudflared fallback
        self.assertIn("nokey@localhost.run", all_source)
        self.assertIn("--protocol", all_source)
        self.assertIn("http2", all_source)
        self.assertIn("TUNNEL_PROVIDER", all_source)
        # Fast Google Drive CDN data-plane transfer for full IDM download speed
        self.assertIn("FAST_DRIVE_TRANSFER = True", all_source)
        self.assertIn("authenticate_user", all_source)
        self.assertIn("MediaFileUpload", all_source)
        self.assertIn("googleapis.com/drive/v3/files/", all_source)
        self.assertIn("download_url", all_source)
        self.assertIn("download_headers", all_source)
        # Keep SSH stdin open + keepalive + optional ngrok support so tunnel never drops mid-encode
        self.assertIn("stdin=subprocess.PIPE", all_source)
        self.assertIn("ServerAliveInterval=15", all_source)
        self.assertIn("NGROK_AUTHTOKEN", all_source)
        # Re-runnable without Errno 98 or pyngrok v3 YAML/schemes crash
        self.assertIn("ngrok_sdk.forward", all_source)
        self.assertNotIn("bind_tls=True", all_source)
        self.assertNotIn("ngrok.set_auth_token(", all_source)
        self.assertIn("pick_free_port", all_source)
        # Streamlined permanent setup via Colab Secrets + static ngrok domain + fixed token
        self.assertIn("NGROK_DOMAIN", all_source)
        self.assertIn("COLABIDM_TOKEN", all_source)
        self.assertIn("userdata", all_source)
        # Universal file compression pipeline (zstd + aria2c + 5% savings guard)
        self.assertIn('"zstd"', all_source)
        self.assertIn("build_aria2c_file_command", all_source)
        self.assertIn("build_zstd_command", all_source)
        self.assertIn("should_keep_zstd", all_source)
        self.assertIn("compressed_encoding", all_source)
        self.assertIn('"curl"', all_source)
        # Smart format-aware pipelines (PDF, Audio, Image, Archive Repack)
        self.assertIn('"ghostscript"', all_source)
        self.assertIn('"zip"', all_source)
        self.assertIn('"unzip"', all_source)
        self.assertIn("build_pdf_gs_command", all_source)
        self.assertIn("build_audio_opus_command", all_source)
        self.assertIn("build_image_webp_command", all_source)
        self.assertIn("zstd+gzip", all_source)
        # Lecture Audio-Only + Playlist/Size Probe
        self.assertIn('"/api/probe"', all_source)
        self.assertIn("build_ytdlp_audio_only_command", all_source)
        self.assertIn("build_ytdlp_probe_command", all_source)
        self.assertIn("parse_ytdlp_probe_json", all_source)
        self.assertIn('"video_audio"', all_source)

    def test_build_ytdlp_audio_only_command(self):
        cmd = worker_core.build_ytdlp_audio_only_command(
            "https://www.youtube.com/watch?v=abc",
            "/tmp/job/source.%(ext)s",
            headers={"referer": "https://www.youtube.com/", "user_agent": "Mozilla/5.0"},
            cookies_path="/tmp/job/cookies.txt",
        )
        self.assertEqual(cmd[0], "yt-dlp")
        self.assertIn("--no-playlist", cmd)
        self.assertIn("-f", cmd)
        self.assertIn("bestaudio/best", cmd)
        self.assertIn("--cookies", cmd)
        self.assertEqual(cmd[-1], "https://www.youtube.com/watch?v=abc")

    def test_build_ytdlp_probe_command_and_parse(self):
        cmd = worker_core.build_ytdlp_probe_command("https://www.youtube.com/playlist?list=PL123")
        self.assertEqual(cmd[0], "yt-dlp")
        self.assertIn("--flat-playlist", cmd)
        self.assertIn("--dump-single-json", cmd)
        self.assertIn("--playlist-end", cmd)

        pl = worker_core.parse_ytdlp_probe_json({
            "_type": "playlist",
            "title": "MIT Linear Algebra",
            "entries": [
                {"id": "v1", "title": "Lecture 1", "url": "https://www.youtube.com/watch?v=v1", "duration": 2900},
                {"id": "v2", "title": "Lecture 2", "webpage_url": "https://www.youtube.com/watch?v=v2", "duration": 3100},
            ],
        })
        self.assertEqual(pl["kind"], "playlist")
        self.assertEqual(pl["title"], "MIT Linear Algebra")
        self.assertEqual(pl["count"], 2)
        self.assertEqual(pl["entries"][0]["url"], "https://www.youtube.com/watch?v=v1")
        self.assertEqual(pl["entries"][1]["title"], "Lecture 2")

        single = worker_core.parse_ytdlp_probe_json({
            "title": "Big Buck Bunny",
            "duration": 600,
            "filesize_approx": 150_000_000,
            "ext": "mp4",
        })
        self.assertEqual(single["kind"], "single")
        self.assertEqual(single["size_bytes"], 150_000_000)
        self.assertEqual(single["duration_sec"], 600.0)
        self.assertEqual(single["filename"], "Big Buck Bunny.mp4")

    def test_build_pdf_gs_command(self):
        cmd = worker_core.build_pdf_gs_command("/tmp/book.pdf", "/tmp/book_opt.pdf", "/ebook")
        self.assertEqual(cmd[0], "gs")
        self.assertIn("-sDEVICE=pdfwrite", cmd)
        self.assertIn("-dPDFSETTINGS=/ebook", cmd)
        self.assertIn("-sOutputFile=/tmp/book_opt.pdf", cmd)
        self.assertEqual(cmd[-1], "/tmp/book.pdf")
        screen = worker_core.build_pdf_gs_command("/tmp/a.pdf", "/tmp/b.pdf", "/screen")
        self.assertIn("-dPDFSETTINGS=/screen", screen)
        bad = worker_core.build_pdf_gs_command("/tmp/a.pdf", "/tmp/b.pdf", "/evil;rm")
        self.assertIn("-dPDFSETTINGS=/ebook", bad)

    def test_build_audio_opus_command(self):
        cmd = worker_core.build_audio_opus_command("/tmp/lec.wav", "/tmp/lec.opus", "64k")
        self.assertEqual(cmd[0], "ffmpeg")
        self.assertIn("-vn", cmd)
        self.assertIn("libopus", cmd)
        self.assertIn("64k", cmd)
        self.assertEqual(cmd[-1], "/tmp/lec.opus")
        bad = worker_core.build_audio_opus_command("/tmp/lec.wav", "/tmp/lec.opus", "9999k")
        self.assertIn("64k", bad)

    def test_build_image_webp_command(self):
        cmd = worker_core.build_image_webp_command("/tmp/pic.png", "/tmp/pic.webp", 80)
        self.assertEqual(cmd[0], "ffmpeg")
        self.assertIn("libwebp", cmd)
        self.assertIn("-quality", cmd)
        self.assertIn("80", cmd)
        self.assertEqual(cmd[-1], "/tmp/pic.webp")
        clamped = worker_core.build_image_webp_command("/tmp/pic.png", "/tmp/pic.webp", 5)
        self.assertIn("20", clamped)

    def test_swap_filename_extension(self):
        self.assertEqual(worker_core.swap_filename_extension("lecture.wav", ".opus"), "lecture.opus")
        self.assertEqual(worker_core.swap_filename_extension("photo.PNG", ".webp"), "photo.webp")
        self.assertEqual(worker_core.swap_filename_extension("README", ".opus"), "README.opus")

    def test_build_aria2c_file_command(self):
        cmd = worker_core.build_aria2c_file_command(
            "https://releases.ubuntu.com/24.04/ubuntu.iso",
            "/tmp/job",
            "ubuntu.iso",
            headers={"referer": "https://releases.ubuntu.com/", "user_agent": "Mozilla/5.0"},
            cookies_path="/tmp/job/cookies.txt",
        )
        self.assertEqual(cmd[0], "aria2c")
        self.assertIn("-x", cmd)
        self.assertIn("16", cmd)
        self.assertIn("-s", cmd)
        self.assertIn("-k", cmd)
        self.assertIn("1M", cmd)
        self.assertIn("--file-allocation=none", cmd)
        self.assertIn("--summary-interval=1", cmd)
        self.assertIn("-d", cmd)
        self.assertIn("/tmp/job", cmd)
        self.assertIn("-o", cmd)
        self.assertIn("ubuntu.iso", cmd)
        self.assertIn("--referer=https://releases.ubuntu.com/", cmd)
        self.assertIn("--user-agent=Mozilla/5.0", cmd)
        self.assertIn("--load-cookies=/tmp/job/cookies.txt", cmd)
        self.assertEqual(cmd[-1], "https://releases.ubuntu.com/24.04/ubuntu.iso")

    def test_build_zstd_command_clamps_level_and_omits_long_31(self):
        cmd = worker_core.build_zstd_command("/tmp/a.iso", "/tmp/a.iso.zst", level=12)
        self.assertEqual(cmd, ["zstd", "-12", "-T0", "-f", "/tmp/a.iso", "-o", "/tmp/a.iso.zst"])
        ultra = worker_core.build_zstd_command("/tmp/a.iso", "/tmp/a.iso.zst", level=99)
        self.assertIn("-19", ultra)
        self.assertFalse(any("--long" in arg for arg in ultra))
        low = worker_core.build_zstd_command("/tmp/a.iso", "/tmp/a.iso.zst", level=0)
        self.assertIn("-1", low)

    def test_should_keep_zstd_five_percent_guard(self):
        self.assertTrue(worker_core.should_keep_zstd(100_000, 94_000))
        self.assertTrue(worker_core.should_keep_zstd(100_000, 95_000))
        self.assertFalse(worker_core.should_keep_zstd(100_000, 96_000))
        self.assertFalse(worker_core.should_keep_zstd(100_000, 101_000))
        self.assertFalse(worker_core.should_keep_zstd(0, 0))
        self.assertFalse(worker_core.should_keep_zstd(100_000, 0))

    def test_build_content_disposition_preserves_general_extensions(self):
        iso_hdr = worker_core.build_content_disposition("ubuntu-24.04.iso")
        self.assertIn('filename="ubuntu-24.04.iso"', iso_hdr)
        self.assertNotIn(".mp4", iso_hdr)
        zst_hdr = worker_core.build_content_disposition("report.pdf.zst")
        self.assertIn('filename="report.pdf.zst"', zst_hdr)

    def test_build_content_disposition_handles_unicode_and_control_chars(self):
        # Finding #1
        hdr = worker_core.build_content_disposition('4K — Café "日本語"\r\n.mp4')
        # Header value MUST encode cleanly as Latin-1 (Starlette/uvicorn requirement)
        hdr.encode("latin-1")
        self.assertNotIn("\r", hdr)
        self.assertNotIn("\n", hdr)
        self.assertIn("filename=", hdr)
        self.assertIn("filename*=UTF-8''", hdr)

    def test_target_mb_with_zero_duration_falls_back_to_cq_instead_of_huge_bitrate(self):
        # Finding #13: target_mb with zero duration falls back to CQ instead of huge bitrate
        cmd = worker_core.build_ffmpeg_command(
            "/tmp/in.mp4",
            "/tmp/out.mp4",
            {"max_height": 1080, "codec": "h265", "quality": 28, "audio_bitrate": "96k", "target_mb": 100},
            use_nvenc=True,
            duration_sec=0.0,
        )
        self.assertIn("-cq", cmd)
        self.assertNotIn("819072k", cmd)

    def test_get_unique_drive_path_deduplicates_existing_files(self):
        # Finding #13
        import tempfile
        with tempfile.TemporaryDirectory() as td:
            d = pathlib.Path(td)
            (d / "clip.mp4").write_text("a")
            (d / "clip (1).mp4").write_text("b")
            unique = worker_core.get_unique_drive_path(d, "clip.mp4")
            self.assertEqual(unique.name, "clip (2).mp4")


if __name__ == "__main__":
    unittest.main()
