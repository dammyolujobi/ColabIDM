import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import {
  PRESETS,
  resolvePreset,
  classifyUrlKind,
  defaultPresetForKind,
  estimateCompressedBytes,
  sanitizeFolderName,
  isDirectDownloadableUrl,
  parseConnectionCode,
  sanitizeFilename,
  getUniqueFilePath,
} from '../src/presets.js';
import { Store } from '../src/store.js';

test('resolvePreset returns calibrated data-saving defaults and validates custom overrides', () => {
  const def = resolvePreset('1080p_balanced');
  assert.deepEqual(def, {
    id: '1080p_balanced',
    label: '1080p Balanced',
    max_height: 1080,
    codec: 'h265',
    quality: 28,
    audio_bitrate: '96k',
    target_mb: null,
  });
  assert.equal(PRESETS['720p_data_saver'].max_height, 720);
  assert.equal(PRESETS['720p_data_saver'].quality, 30);
  assert.equal(PRESETS['480p_ultra_light'].max_height, 480);
  assert.equal(PRESETS['480p_ultra_light'].quality, 32);
  const k4 = resolvePreset('4k_compressed');
  assert.deepEqual(k4, {
    id: '4k_compressed',
    label: '4K Compressed (2160p)',
    max_height: 2160,
    codec: 'h265',
    quality: 26,
    audio_bitrate: '128k',
    target_mb: null,
  });
  const k2 = resolvePreset('1440p_compressed');
  assert.deepEqual(k2, {
    id: '1440p_compressed',
    label: '1440p 2K Compressed',
    max_height: 1440,
    codec: 'h265',
    quality: 26,
    audio_bitrate: '128k',
    target_mb: null,
  });
  const sharp = resolvePreset('1080p_sharp');
  assert.deepEqual(sharp, {
    id: '1080p_sharp',
    label: '1080p Sharp (High Quality)',
    max_height: 1080,
    codec: 'h265',
    quality: 23,
    audio_bitrate: '128k',
    target_mb: null,
  });
  const compat = resolvePreset('1080p_compatible');
  assert.equal(compat.codec, 'h264');
  assert.equal(compat.quality, 26);
  const custom = resolvePreset('custom', {
    max_height: 720,
    codec: 'h265',
    quality: 30,
    audio_bitrate: '96k',
    target_mb: 150,
  });
  assert.equal(custom.target_mb, 150);
  assert.equal(custom.max_height, 720);
  assert.throws(() => resolvePreset('custom', { quality: 99 }));
  assert.throws(() => resolvePreset('custom', { codec: 'vp9' }));
  assert.throws(() => resolvePreset('unknown_preset'));
});

test('resolvePreset supports zstd universal lossless and smart format-aware presets', () => {
  const fast = resolvePreset('zstd_fast');
  assert.equal(fast.job_type, 'file');
  assert.equal(fast.level, 6);
  const bal = resolvePreset('zstd_balanced');
  assert.equal(bal.job_type, 'file');
  assert.equal(bal.level, 12);
  const ultra = resolvePreset('zstd_ultra');
  assert.equal(ultra.job_type, 'file');
  assert.equal(ultra.level, 19);

  // Smart format-aware presets (PDF, Audio, Image, Archive Repack)
  assert.equal(resolvePreset('pdf_ebook').job_type, 'pdf');
  assert.equal(resolvePreset('pdf_ebook').pdf_setting, '/ebook');
  assert.equal(resolvePreset('pdf_screen').pdf_setting, '/screen');

  assert.equal(resolvePreset('audio_opus_64k').job_type, 'audio');
  assert.equal(resolvePreset('audio_opus_64k').bitrate, '64k');
  assert.equal(resolvePreset('audio_opus_48k').bitrate, '48k');
  assert.equal(resolvePreset('audio_opus_96k').bitrate, '96k');

  assert.equal(resolvePreset('image_webp_80').job_type, 'image');
  assert.equal(resolvePreset('image_webp_80').quality, 80);
  assert.equal(resolvePreset('image_webp_60').quality, 60);

  assert.equal(resolvePreset('archive_zstd_repack').job_type, 'archive');
  assert.equal(resolvePreset('archive_zstd_repack').level, 12);
  assert.equal(resolvePreset('archive_zstd_ultra').level, 19);

  // Lecture Audio-Only presets (video -> tiny Opus audio)
  assert.equal(resolvePreset('video_audio_48k').job_type, 'video_audio');
  assert.equal(resolvePreset('video_audio_48k').bitrate, '48k');
  assert.equal(resolvePreset('video_audio_64k').job_type, 'video_audio');
  assert.equal(resolvePreset('video_audio_64k').bitrate, '64k');
});

test('sanitizeFolderName strips traversal/forbidden chars and guards Windows reserved names', () => {
  assert.equal(sanitizeFolderName('MIT 18.06: Linear Algebra / Fall 2026'), 'MIT 18.06_ Linear Algebra _ Fall 2026');
  assert.equal(sanitizeFolderName('..'), 'Playlist');
  assert.equal(sanitizeFolderName('CON'), '_CON');
  assert.equal(sanitizeFolderName('   '), 'Playlist');
});

test('estimateCompressedBytes predicts realistic compressed sizes per preset and duration', () => {
  // 1-hour lecture video (1 GB) -> 48k Opus audio (~21.6 MB)
  const audioEst = estimateCompressedBytes({
    sizeBytes: 1_000_000_000,
    durationSec: 3600,
    preset: resolvePreset('video_audio_48k'),
  });
  assert.ok(audioEst > 18_000_000 && audioEst < 26_000_000, `Expected ~21.6 MB, got ${audioEst}`);

  // 100 MB PDF -> E-book ~30 MB
  const pdfEst = estimateCompressedBytes({
    sizeBytes: 100_000_000,
    preset: resolvePreset('pdf_ebook'),
  });
  assert.ok(pdfEst > 20_000_000 && pdfEst < 45_000_000);

  // 200 MB video -> 1080p Balanced ~55-90 MB
  const vidEst = estimateCompressedBytes({
    sizeBytes: 200_000_000,
    preset: resolvePreset('1080p_balanced'),
  });
  assert.ok(vidEst > 40_000_000 && vidEst < 120_000_000);
});

test('classifyUrlKind and defaultPresetForKind route video, pdf, audio, image, archive, and general files', () => {
  assert.equal(classifyUrlKind('https://www.youtube.com/watch?v=abc'), 'video');
  assert.equal(classifyUrlKind('https://x.com/user/status/123'), 'video');
  assert.equal(classifyUrlKind('https://cdn.example.com/movie.mp4'), 'video');
  assert.equal(classifyUrlKind('https://cdn.example.com/master.m3u8'), 'video');

  assert.equal(classifyUrlKind('https://example.com/textbook.pdf'), 'pdf');
  assert.equal(classifyUrlKind('https://example.com/doc', 'application/pdf'), 'pdf');

  assert.equal(classifyUrlKind('https://example.com/lecture.wav'), 'audio');
  assert.equal(classifyUrlKind('https://example.com/podcast.mp3'), 'audio');
  assert.equal(classifyUrlKind('https://example.com/album.flac'), 'audio');
  assert.equal(classifyUrlKind('https://example.com/stream', 'audio/mpeg'), 'audio');

  assert.equal(classifyUrlKind('https://example.com/photo.png'), 'image');
  assert.equal(classifyUrlKind('https://example.com/scan.jpg'), 'image');
  assert.equal(classifyUrlKind('https://example.com/raw.bmp'), 'image');
  assert.equal(classifyUrlKind('https://example.com/img', 'image/png'), 'image');

  assert.equal(classifyUrlKind('https://example.com/course-pack.zip'), 'archive');
  assert.equal(classifyUrlKind('https://example.com/backup.tar.gz'), 'archive');
  assert.equal(classifyUrlKind('https://example.com/src.tgz'), 'archive');
  assert.equal(classifyUrlKind('https://example.com/dl', 'application/zip'), 'archive');

  assert.equal(classifyUrlKind('https://releases.ubuntu.com/24.04/ubuntu.iso'), 'file');
  assert.equal(classifyUrlKind('https://example.com/data/export.csv'), 'file');
  assert.equal(classifyUrlKind('https://example.com/setup.exe'), 'file');

  assert.equal(defaultPresetForKind('video'), '1080p_balanced');
  assert.equal(defaultPresetForKind('pdf'), 'pdf_ebook');
  assert.equal(defaultPresetForKind('audio'), 'audio_opus_64k');
  assert.equal(defaultPresetForKind('image'), 'image_webp_80');
  assert.equal(defaultPresetForKind('archive'), 'archive_zstd_repack');
  assert.equal(defaultPresetForKind('file'), 'zstd_balanced');
});

test('isDirectDownloadableUrl accepts general files and progressive videos, rejects manifests/webpages', () => {
  assert.equal(isDirectDownloadableUrl('https://cdn.example.com/movie-4k.mp4?token=1'), true);
  assert.equal(isDirectDownloadableUrl('https://cdn.example.com/clip.mkv'), true);
  assert.equal(isDirectDownloadableUrl('https://cdn.example.com/clip.webm'), true);
  assert.equal(isDirectDownloadableUrl('https://cdn.example.com/clip.mov'), true);
  assert.equal(isDirectDownloadableUrl('https://releases.ubuntu.com/ubuntu-24.04.iso'), true);
  assert.equal(isDirectDownloadableUrl('https://example.com/export.csv'), true);
  assert.equal(isDirectDownloadableUrl('https://example.com/report.pdf'), true);
  assert.equal(isDirectDownloadableUrl('https://cdn.example.com/blob', 'video/mp4'), true);
  assert.equal(isDirectDownloadableUrl('https://cdn.example.com/blob', 'application/octet-stream'), true);
  assert.equal(isDirectDownloadableUrl('https://cdn.example.com/master.m3u8'), false);
  assert.equal(isDirectDownloadableUrl('https://cdn.example.com/stream.mpd'), false);
  assert.equal(isDirectDownloadableUrl('https://cdn.example.com/live', 'application/vnd.apple.mpegurl'), false);
  assert.equal(isDirectDownloadableUrl('https://cdn.example.com/live', 'application/dash+xml'), false);
  assert.equal(isDirectDownloadableUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), false);
});

test('parseConnectionCode parses valid colabidm:// code and rejects malformed inputs', () => {
  const parsed = parseConnectionCode('  colabidm://https://abc-123.trycloudflare.com/#secretToken_99  ');
  assert.deepEqual(parsed, {
    baseUrl: 'https://abc-123.trycloudflare.com',
    token: 'secretToken_99',
  });
  const local = parseConnectionCode('colabidm://http://127.0.0.1:8000#localTok');
  assert.deepEqual(local, {
    baseUrl: 'http://127.0.0.1:8000',
    token: 'localTok',
  });
  assert.throws(() => parseConnectionCode('https://abc.trycloudflare.com'));
  assert.throws(() => parseConnectionCode('colabidm://http://insecure.example.com#tok'));
  assert.throws(() => parseConnectionCode('colabidm://https://abc.trycloudflare.com#'));
});

test('sanitizeFilename handles Windows-hostile chars, reserved names, and deduplicates', async () => {
  assert.equal(sanitizeFilename('4K: "Epic" <Test>|?.mp4'), '4K_ _Epic_ _Test___.mp4');
  assert.equal(sanitizeFilename('CON.mp4'), '_CON.mp4');
  assert.equal(sanitizeFilename('nul'), '_nul.mp4');
  assert.ok(sanitizeFilename('a'.repeat(250) + '.mp4').length <= 160);
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colabidm-fn-'));
  try {
    await fs.writeFile(path.join(tmp, 'video.mp4'), 'x');
    const unique = await getUniqueFilePath(tmp, 'video.mp4');
    assert.equal(path.basename(unique), 'video (1).mp4');
    await fs.writeFile(path.join(tmp, 'video (1).mp4'), 'x');
    const unique2 = await getUniqueFilePath(tmp, 'video.mp4');
    assert.equal(path.basename(unique2), 'video (2).mp4');

    // Finding #6: must also avoid colliding with active/paused .part or .colabidm.json files
    await fs.writeFile(path.join(tmp, 'video (2).mp4.part'), 'partial');
    await fs.writeFile(path.join(tmp, 'video (3).mp4.colabidm.json'), '{}');
    const unique3 = await getUniqueFilePath(tmp, 'video.mp4');
    assert.equal(path.basename(unique3), 'video (4).mp4');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('sanitizeFilename guards multi-dot Windows reserved names and preserves general file extensions', () => {
  // Finding #7 + universal file extensions
  assert.equal(sanitizeFilename('CON.1.mp4'), '_CON.1.mp4');
  assert.equal(sanitizeFilename('NUL.test.mp4'), '_NUL.test.mp4');
  assert.equal(sanitizeFilename('CON.iso', ''), '_CON.iso');
  assert.equal(sanitizeFilename('Lecture v1.2'), 'Lecture v1.2.mp4');
  assert.equal(sanitizeFilename('ubuntu-24.04-desktop.iso', ''), 'ubuntu-24.04-desktop.iso');
  assert.equal(sanitizeFilename('archive.tar.gz', ''), 'archive.tar.gz');
  assert.equal(sanitizeFilename('report.pdf', ''), 'report.pdf');
});

test('Store persists config, jobs, and totalBytesSaved across instances', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colabidm-store-'));
  try {
    const s1 = new Store(tmp);
    await s1.init();
    assert.equal(s1.getConfig().connections, 8);
    assert.equal(s1.getConfig().defaultPreset, '1080p_balanced');
    await s1.updateConfig({ connections: 12, connectionCode: 'colabidm://https://x.trycloudflare.com#tok123' });
    await s1.upsertJob({ id: 'j1', filename: 'a.mp4', status: 'completed' });
    await s1.addBytesSaved(500_000_000);

    const s2 = new Store(tmp);
    await s2.init();
    assert.equal(s2.getConfig().connections, 12);
    assert.equal(s2.getJob('j1')?.filename, 'a.mp4');
    assert.equal(s2.getConfig().totalBytesSaved, 500_000_000);

    await s2.updateConfig({ connections: 99 });
    assert.equal(s2.getConfig().connections, 16);
    await s2.updateConfig({ connections: 0 });
    assert.equal(s2.getConfig().connections, 1);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
