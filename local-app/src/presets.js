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
});

const ALLOWED_CODECS = new Set(['h265', 'h264']);
const ALLOWED_AUDIO_BITRATES = new Set(['64k', '96k', '128k', '192k']);
const PROGRESSIVE_EXTS = new Set(['.mp4', '.mkv', '.webm', '.mov', '.m4v', '.avi']);
const PRESERVED_FILE_EXTS = new Set(['.mp4', '.mkv', '.webm', '.mov', '.m4v', '.avi', '.mp3', '.m4a', '.aac', '.wav', '.flac', '.ts', '.zip', '.gz', '.zst']);
const MANIFEST_EXTS = new Set(['.m3u8', '.mpd']);
const MANIFEST_MIME_SUBSTRINGS = [
  'mpegurl',
  'dash+xml',
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
];
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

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
    if (mime.startsWith('text/html')) {
      return false;
    }
  }

  const ext = path.posix.extname(parsed.pathname).toLowerCase();
  if (MANIFEST_EXTS.has(ext)) {
    return false;
  }
  if (PROGRESSIVE_EXTS.has(ext)) {
    return true;
  }

  if (mime && (mime.startsWith('video/') || mime === 'application/octet-stream')) {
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
  const safeFallbackExt = fallbackExt.startsWith('.') ? fallbackExt : `.${fallbackExt}`;
  let name = String(rawName || '').trim();
  if (!name) {
    name = `video${safeFallbackExt}`;
  }

  // Strip directory components if any were passed
  name = name.replace(/[/\\]/g, '_');
  // Replace Windows-forbidden characters and ASCII control chars
  name = name.replace(/[<>:"|?*\x00-\x1f]/g, '_');
  // Trim trailing dots/spaces (disallowed on Windows)
  name = name.replace(/[. ]+$/g, '').trim();

  if (!name) {
    name = `video${safeFallbackExt}`;
  }

  const parsed = path.posix.parse(name);
  let stem = parsed.name || 'video';
  let ext = parsed.ext;

  if (!ext || !PRESERVED_FILE_EXTS.has(ext.toLowerCase())) {
    stem = name;
    ext = safeFallbackExt;
  }

  const firstSegment = stem.split('.')[0];
  if (WINDOWS_RESERVED.test(firstSegment)) {
    stem = `_${stem}`;
  }

  const maxLen = 160;
  const maxStemLen = Math.max(1, maxLen - ext.length);
  if (stem.length > maxStemLen) {
    stem = stem.slice(0, maxStemLen).replace(/[. ]+$/g, '') || 'video';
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

export async function getUniqueFilePath(dir, filename, reservedPaths = null) {
  await fs.mkdir(dir, { recursive: true });
  const clean = sanitizeFilename(filename);
  const parsed = path.parse(clean);
  let candidate = path.join(dir, clean);
  let counter = 1;

  while (true) {
    const lower = candidate.toLowerCase();
    const taken =
      (reservedPaths && reservedPaths.has(lower)) ||
      (await pathExists(candidate)) ||
      (await pathExists(`${candidate}.part`)) ||
      (await pathExists(`${candidate}.colabidm.json`));

    if (!taken) {
      return candidate;
    }
    candidate = path.join(dir, `${parsed.name} (${counter})${parsed.ext}`);
    counter += 1;
  }
}
