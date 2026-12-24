import fs from 'node:fs/promises';
import path from 'node:path';

export const PRESETS = Object.freeze({
  '4k_compressed': Object.freeze({
    id: '4k_compressed',
    label: '4K Compressed (2160p)',
    max_height: 2160,
    codec: 'h265',
    quality: 26,
    audio_bitrate: '128k',
    target_mb: null,
  }),
  '1440p_compressed': Object.freeze({
    id: '1440p_compressed',
    label: '1440p 2K Compressed',
    max_height: 1440,
    codec: 'h265',
    quality: 26,
    audio_bitrate: '128k',
    target_mb: null,
  }),
  '1080p_sharp': Object.freeze({
    id: '1080p_sharp',
    label: '1080p Sharp (High Quality)',
    max_height: 1080,
    codec: 'h265',
    quality: 23,
    audio_bitrate: '128k',
    target_mb: null,
  }),
  '1080p_balanced': Object.freeze({
    id: '1080p_balanced',
    label: '1080p Balanced',
    max_height: 1080,
    codec: 'h265',
    quality: 28,
    audio_bitrate: '96k',
    target_mb: null,
  }),
  '720p_data_saver': Object.freeze({
    id: '720p_data_saver',
    label: '720p Data Saver',
    max_height: 720,
    codec: 'h265',
    quality: 30,
    audio_bitrate: '64k',
    target_mb: null,
  }),
  '480p_ultra_light': Object.freeze({
    id: '480p_ultra_light',
    label: '480p Ultra-Light',
    max_height: 480,
    codec: 'h265',
    quality: 32,
    audio_bitrate: '64k',
    target_mb: null,
  }),
  '1080p_compatible': Object.freeze({
    id: '1080p_compatible',
    label: '1080p Compatible (H.264)',
    max_height: 1080,
    codec: 'h264',
    quality: 26,
    audio_bitrate: '96k',
    target_mb: null,
  }),
  'zstd_fast': Object.freeze({
    id: 'zstd_fast',
    label: 'Zstd Fast (Lossless • Level 6)',
    job_type: 'file',
    level: 6,
  }),
  'zstd_balanced': Object.freeze({
    id: 'zstd_balanced',
    label: 'Zstd Balanced (Lossless • Level 12)',
    job_type: 'file',
    level: 12,
  }),
  'zstd_ultra': Object.freeze({
    id: 'zstd_ultra',
    label: 'Zstd Ultra (Lossless • Level 19)',
    job_type: 'file',
    level: 19,
  }),
  'pdf_ebook': Object.freeze({
    id: 'pdf_ebook',
    label: 'PDF E-book (150 DPI • Crisp Text)',
    job_type: 'pdf',
    pdf_setting: '/ebook',
  }),
  'pdf_screen': Object.freeze({
    id: 'pdf_screen',
    label: 'PDF Data Saver (72 DPI • Max Shrink)',
    job_type: 'pdf',
    pdf_setting: '/screen',
  }),
  'audio_opus_64k': Object.freeze({
    id: 'audio_opus_64k',
    label: 'Audio Opus 64k (Music/Podcast)',
    job_type: 'audio',
    bitrate: '64k',
  }),
  'audio_opus_48k': Object.freeze({
    id: 'audio_opus_48k',
    label: 'Audio Opus 48k (Speech/Lectures)',
    job_type: 'audio',
    bitrate: '48k',
  }),
  'audio_opus_96k': Object.freeze({
    id: 'audio_opus_96k',
    label: 'Audio Opus 96k (High Quality)',
    job_type: 'audio',
    bitrate: '96k',
  }),
  'image_webp_80': Object.freeze({
    id: 'image_webp_80',
    label: 'Image WebP (Quality 80)',
    job_type: 'image',
    quality: 80,
  }),
  'image_webp_60': Object.freeze({
    id: 'image_webp_60',
    label: 'Image WebP Data Saver (Quality 60)',
    job_type: 'image',
    quality: 60,
  }),
  'archive_zstd_repack': Object.freeze({
    id: 'archive_zstd_repack',
    label: 'Smart Archive Repack (Lossless • L12)',
    job_type: 'archive',
    level: 12,
  }),
  'archive_zstd_ultra': Object.freeze({
    id: 'archive_zstd_ultra',
    label: 'Smart Archive Repack Ultra (Lossless • L19)',
    job_type: 'archive',
    level: 19,
  }),
  'video_audio_48k': Object.freeze({
    id: 'video_audio_48k',
    label: 'Lecture Audio-Only (Opus 48k • ~97% Smaller)',
    job_type: 'video_audio',
    bitrate: '48k',
  }),
  'video_audio_64k': Object.freeze({
    id: 'video_audio_64k',
    label: 'Video Audio-Only (Opus 64k • ~95% Smaller)',
    job_type: 'video_audio',
    bitrate: '64k',
  }),
});

const ALLOWED_CODECS = new Set(['h265', 'h264']);
const ALLOWED_AUDIO_BITRATES = new Set(['64k', '96k', '128k', '192k']);
const PROGRESSIVE_EXTS = new Set(['.mp4', '.mkv', '.webm', '.mov', '.m4v', '.avi']);
const VIDEO_EXTS = new Set(['.mp4', '.mkv', '.webm', '.mov', '.m4v', '.avi', '.flv', '.wmv', '.ts', '.m3u8', '.mpd']);
const AUDIO_EXTS = new Set(['.wav', '.flac', '.mp3', '.m4a', '.aac', '.ogg', '.aiff', '.aif', '.wma', '.opus']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.bmp', '.tiff', '.tif', '.webp']);
const ARCHIVE_REPACK_EXTS = new Set(['.zip', '.tgz']);
const COMPOUND_EXTS = ['.tar.gz', '.tar.xz', '.tar.bz2', '.tar.zst', '.tar.lz4'];
const WEBPAGE_EXTS = new Set(['.html', '.htm', '.php', '.asp', '.aspx', '.jsp', '.xhtml']);
const MANIFEST_EXTS = new Set(['.m3u8', '.mpd']);
const MANIFEST_MIME_SUBSTRINGS = [
  'mpegurl',
  'dash+xml',
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
];
const VIDEO_HOST_SUFFIXES = [
  'youtube.com',
  'youtu.be',
  'x.com',
  'twitter.com',
  'vimeo.com',
  'twitch.tv',
  'tiktok.com',
  'dailymotion.com',
  'instagram.com',
  'facebook.com',
  'fb.watch',
  'bilibili.com',
  'rumble.com',
  'kick.com',
  'v.redd.it',
];
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function matchesHostSuffix(hostname, suffix) {
  const host = String(hostname || '').toLowerCase();
  return host === suffix || host.endsWith(`.${suffix}`);
}

function isValidFileExtension(ext) {
  return /^\.[a-z0-9]{1,8}$/i.test(ext) && /[a-z]/i.test(ext);
}

export function classifyUrlKind(url, contentType = '') {
  const mime = String(contentType || '').toLowerCase().split(';')[0].trim();
  if (mime) {
    if (mime.startsWith('video/') || MANIFEST_MIME_SUBSTRINGS.some((m) => mime.includes(m))) {
      return 'video';
    }
    if (mime === 'application/pdf') return 'pdf';
    if (mime.startsWith('audio/')) return 'audio';
    if (mime.startsWith('image/')) return 'image';
    if (mime === 'application/zip' || mime === 'application/x-zip-compressed') return 'archive';
  }
  if (typeof url !== 'string' || !url.trim()) {
    return 'file';
  }
  let parsed;
  try {
    parsed = new URL(url.trim());
  } catch {
    return 'file';
  }
  const lowerPath = parsed.pathname.toLowerCase();
  if (lowerPath.endsWith('.tar.gz')) {
    return 'archive';
  }
  const ext = path.posix.extname(lowerPath);
  if (VIDEO_EXTS.has(ext)) {
    return 'video';
  }
  if (ext === '.pdf') return 'pdf';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (ARCHIVE_REPACK_EXTS.has(ext)) return 'archive';

  if (VIDEO_HOST_SUFFIXES.some((s) => matchesHostSuffix(parsed.hostname, s))) {
    if (!ext || WEBPAGE_EXTS.has(ext) || !isValidFileExtension(ext)) {
      return 'video';
    }
  }
  return 'file';
}

export function defaultPresetForKind(kind, config = null) {
  switch (kind) {
    case 'video':
      return config?.defaultPreset || '1080p_balanced';
    case 'pdf':
      return 'pdf_ebook';
    case 'audio':
      return 'audio_opus_64k';
    case 'image':
      return 'image_webp_80';
    case 'archive':
      return 'archive_zstd_repack';
    default:
      return config?.defaultFilePreset || 'zstd_balanced';
  }
}

export function sanitizeFolderName(rawName, fallback = 'Playlist') {
  let name = String(rawName || '').trim();
  name = name.replace(/[/\\<>:"|?*\x00-\x1f]/g, '_');
  name = name.replace(/^[. ]+|[. ]+$/g, '').trim();
  if (!name || name === '.' || name === '..') {
    return fallback;
  }
  const firstSegment = name.split('.')[0];
  if (WINDOWS_RESERVED.test(firstSegment)) {
    name = `_${name}`;
  }
  if (name.length > 80) {
    name = name.slice(0, 80).replace(/[. ]+$/g, '') || fallback;
  }
  return name;
}

export function estimateCompressedBytes({ sizeBytes = 0, durationSec = 0, preset = null } = {}) {
  const orig = Math.max(0, Number(sizeBytes) || 0);
  const dur = Math.max(0, Number(durationSec) || 0);
  if (!preset || typeof preset !== 'object') {
    return orig;
  }

  const jt = preset.job_type || 'video';
  if (jt === 'video_audio' || jt === 'audio') {
    const kbps = parseInt(String(preset.bitrate || '64k'), 10) || 64;
    if (dur > 0) {
      const est = Math.round((kbps * 1000 / 8) * dur);
      return orig > 0 ? Math.min(orig, est) : est;
    }
    if (orig > 0) {
      return Math.round(orig * (jt === 'video_audio' ? 0.04 : 0.25));
    }
    return 0;
  }

  if (orig <= 0) return 0;

  if (jt === 'pdf') {
    return Math.round(orig * (preset.pdf_setting === '/screen' ? 0.22 : 0.32));
  }
  if (jt === 'image') {
    return Math.round(orig * ((Number(preset.quality) || 80) <= 65 ? 0.25 : 0.35));
  }
  if (jt === 'archive') {
    return Math.round(orig * ((Number(preset.level) || 12) >= 19 ? 0.72 : 0.78));
  }
  if (jt === 'file') {
    return Math.round(orig * 0.40);
  }

  // Video preset estimation
  if (preset.target_mb && Number(preset.target_mb) > 0) {
    return Math.min(orig, Math.round(Number(preset.target_mb) * 1024 * 1024));
  }
  const maxH = Number(preset.max_height) || 1080;
  const q = Number(preset.quality) || 28;
  let ratio = 0.38;
  if (maxH <= 480) ratio = 0.18;
  else if (maxH <= 720) ratio = 0.28;
  else if (maxH <= 1080) ratio = q <= 24 ? 0.58 : (preset.codec === 'h264' ? 0.50 : 0.38);
  else if (maxH <= 1440) ratio = 0.50;
  else ratio = 0.48;
  return Math.round(orig * ratio);
}

export function resolvePreset(presetId = '1080p_balanced', customOverrides = null) {
  if (presetId === 'custom') {
    const base = PRESETS['1080p_balanced'];
    const overrides = customOverrides && typeof customOverrides === 'object' ? customOverrides : {};
    const maxHeight = overrides.max_height === undefined || overrides.max_height === null
      ? base.max_height
      : Number(overrides.max_height);
    const codec = overrides.codec ?? base.codec;
    const quality = overrides.quality === undefined || overrides.quality === null
      ? base.quality
      : Number(overrides.quality);
    const audioBitrate = overrides.audio_bitrate ?? base.audio_bitrate;
    const targetMb = overrides.target_mb === undefined || overrides.target_mb === null || overrides.target_mb === ''
      ? null
      : Number(overrides.target_mb);

    if (!Number.isFinite(maxHeight) || maxHeight < 144 || maxHeight > 4320) {
      throw new Error('max_height must be between 144 and 4320');
    }
    if (!ALLOWED_CODECS.has(codec)) {
      throw new Error(`Unsupported codec: ${codec}`);
    }
    if (!Number.isFinite(quality) || quality < 18 || quality > 38) {
      throw new Error('quality (CQ/CRF) must be between 18 and 38');
    }
    if (!ALLOWED_AUDIO_BITRATES.has(audioBitrate)) {
      throw new Error(`Unsupported audio_bitrate: ${audioBitrate}`);
    }
    if (targetMb !== null && (!Number.isFinite(targetMb) || targetMb <= 0)) {
      throw new Error('target_mb must be a positive number');
    }

    return {
      id: 'custom',
      label: 'Custom',
      max_height: Math.round(maxHeight),
      codec,
      quality: Math.round(quality),
      audio_bitrate: audioBitrate,
      target_mb: targetMb,
    };
  }

  const preset = PRESETS[presetId];
  if (!preset) {
    throw new Error(`Unknown preset: ${presetId}`);
  }
  return { ...preset };
}

export function isDirectDownloadableUrl(url, contentType = '') {
  if (typeof url !== 'string' || !url.trim()) return false;
  let parsed;
  try {
    parsed = new URL(url.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  const mime = String(contentType || '').toLowerCase().split(';')[0].trim();
  if (mime) {
    if (MANIFEST_MIME_SUBSTRINGS.some((m) => mime.includes(m))) {
      return false;
    }
    if (mime.startsWith('text/html') || mime === 'application/xhtml+xml') {
      return false;
    }
  }

  const ext = path.posix.extname(parsed.pathname).toLowerCase();
  if (MANIFEST_EXTS.has(ext) || WEBPAGE_EXTS.has(ext)) {
    return false;
  }
  if (PROGRESSIVE_EXTS.has(ext)) {
    return true;
  }
  if (isValidFileExtension(ext)) {
    return true;
  }

  if (
    mime &&
    (mime.startsWith('video/') ||
      mime.startsWith('audio/') ||
      mime.startsWith('image/') ||
      mime.startsWith('application/') ||
      mime === 'text/csv' ||
      mime === 'text/plain')
  ) {
    return true;
  }

  return false;
}

export function parseConnectionCode(code) {
  if (typeof code !== 'string') {
    throw new Error('Connection Code must be a string');
  }
  const trimmed = code.trim();
  if (!trimmed.startsWith('colabidm://')) {
    throw new Error('Invalid Connection Code: must start with colabidm://');
  }

  const rest = trimmed.slice('colabidm://'.length);
  const hashIdx = rest.indexOf('#');
  if (hashIdx === -1) {
    throw new Error('Invalid Connection Code: missing #token');
  }

  const rawUrl = rest.slice(0, hashIdx).trim();
  const token = rest.slice(hashIdx + 1).trim();
  if (!token || token.length < 4) {
    throw new Error('Invalid Connection Code: token is missing or too short');
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid Connection Code: malformed tunnel URL');
  }

  const isLocal = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal)) {
    throw new Error('Invalid Connection Code: tunnel URL must use https://');
  }

  const baseUrl = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
  return { baseUrl, token };
}

export function sanitizeFilename(rawName, fallbackExt = '.mp4') {
  const safeFallbackExt = !fallbackExt
    ? ''
    : fallbackExt.startsWith('.')
      ? fallbackExt
      : `.${fallbackExt}`;
  const defaultStem = safeFallbackExt === '.mp4' ? 'video' : 'download';
  let name = String(rawName || '').trim();
  if (!name) {
    name = `${defaultStem}${safeFallbackExt}`;
  }

  // Strip directory components if any were passed
  name = name.replace(/[/\\]/g, '_');
  // Replace Windows-forbidden characters and ASCII control chars
  name = name.replace(/[<>:"|?*\x00-\x1f]/g, '_');
  // Trim trailing dots/spaces (disallowed on Windows)
  name = name.replace(/[. ]+$/g, '').trim();

  if (!name) {
    name = `${defaultStem}${safeFallbackExt}`;
  }

  const lowerName = name.toLowerCase();
  const compoundExt = COMPOUND_EXTS.find((ce) => lowerName.endsWith(ce) && name.length > ce.length);

  let stem;
  let ext;
  if (compoundExt) {
    ext = name.slice(name.length - compoundExt.length);
    stem = name.slice(0, name.length - compoundExt.length) || defaultStem;
  } else {
    const parsed = path.posix.parse(name);
    stem = parsed.name || defaultStem;
    ext = parsed.ext;
    if (!ext || !isValidFileExtension(ext)) {
      stem = name;
      ext = safeFallbackExt;
    }
  }

  const firstSegment = stem.split('.')[0];
  if (WINDOWS_RESERVED.test(firstSegment)) {
    stem = `_${stem}`;
  }

  const maxLen = 160;
  const maxStemLen = Math.max(1, maxLen - ext.length);
  if (stem.length > maxStemLen) {
    stem = stem.slice(0, maxStemLen).replace(/[. ]+$/g, '') || defaultStem;
  }

  return `${stem}${ext}`;
}

async function pathExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function getUniqueFilePath(dir, filename, reservedPaths = null, fallbackExt = '.mp4') {
  await fs.mkdir(dir, { recursive: true });
  const clean = sanitizeFilename(filename, fallbackExt);
  const lowerClean = clean.toLowerCase();
  const compoundExt = COMPOUND_EXTS.find((ce) => lowerClean.endsWith(ce) && clean.length > ce.length);
  const baseExt = compoundExt ? clean.slice(clean.length - compoundExt.length) : path.parse(clean).ext;
  const baseStem = compoundExt ? clean.slice(0, clean.length - compoundExt.length) : path.parse(clean).name;

  let candidate = path.join(dir, clean);
  let counter = 1;

  while (true) {
    const lower = candidate.toLowerCase();
    const taken =
      (reservedPaths && reservedPaths.has(lower)) ||
      (await pathExists(candidate)) ||
      (await pathExists(`${candidate}.part`)) ||
      (await pathExists(`${candidate}.colabidm.json`)) ||
      (await pathExists(`${candidate}.unpacking`));

    if (!taken) {
      return candidate;
    }
    candidate = path.join(dir, `${baseStem} (${counter})${baseExt}`);
    counter += 1;
  }
}
