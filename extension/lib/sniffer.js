const MIN_PROGRESSIVE_BYTES = 500_000;
const MAX_ITEMS_PER_TAB = 25;

const IGNORED_SEGMENT_EXTS = ['.ts', '.m4s', '.m4f', '.cmfv', '.cmfa', '.vtt', '.srt'];
const PROGRESSIVE_MAP = [
  ['.mp4', 'MP4'],
  ['.m4v', 'MP4'],
  ['.webm', 'WEBM'],
  ['.mkv', 'MKV'],
  ['.mov', 'MOV'],
];

export function classifyMediaCandidate({ url, contentType = '', contentLength = 0 } = {}) {
  if (typeof url !== 'string' || !url.trim()) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  const pathname = parsed.pathname.toLowerCase();
  const mime = String(contentType || '').toLowerCase().split(';')[0].trim();
  const size = Number(contentLength) || 0;

  if (IGNORED_SEGMENT_EXTS.some((ext) => pathname.endsWith(ext))) {
    return null;
  }
  if (mime === 'video/mp2t' || mime === 'video/iso.segment') {
    return null;
  }

  // HLS playlists (tiny files are valid playlists)
  if (
    pathname.endsWith('.m3u8') ||
    mime === 'application/vnd.apple.mpegurl' ||
    mime === 'application/x-mpegurl' ||
    mime.includes('mpegurl')
  ) {
    return { kind: 'HLS', isDirect: false };
  }

  // DASH manifests
  if (pathname.endsWith('.mpd') || mime === 'application/dash+xml') {
    return { kind: 'DASH', isDirect: false };
  }

  // Filter out tiny ad/tracking progressive files when Content-Length is known
  if (size > 0 && size < MIN_PROGRESSIVE_BYTES) {
    return null;
  }

  for (const [ext, kind] of PROGRESSIVE_MAP) {
    if (pathname.endsWith(ext)) {
      return { kind, isDirect: true };
    }
  }

  if (mime.startsWith('video/')) {
    if (mime.includes('webm')) return { kind: 'WEBM', isDirect: true };
    if (mime.includes('matroska')) return { kind: 'MKV', isDirect: true };
    if (mime.includes('quicktime')) return { kind: 'MOV', isDirect: true };
    return { kind: 'MP4', isDirect: true };
  }

  return null;
}

export function parseTotalBytesFromHeaders(contentRange = '', contentLength = 0) {
  const cr = String(contentRange || '').trim();
  if (cr) {
    const m = /\/(\d+)$/.exec(cr);
    if (m) {
      const total = Number(m[1]);
      if (Number.isFinite(total) && total > 0) return total;
    }
  }
  const cl = Number(contentLength) || 0;
  return Number.isFinite(cl) && cl > 0 ? cl : 0;
}

export function mergeChromeCookies(...cookieLists) {
  const seen = new Map();
  for (const list of cookieLists) {
    if (!Array.isArray(list)) continue;
    for (const c of list) {
      if (!c || !c.domain || !c.name) continue;
      const key = `${c.domain}|${c.path || '/'}|${c.name}`;
      seen.set(key, c);
    }
  }
  return Array.from(seen.values());
}

export function formatNetscapeCookies(chromeCookies = []) {
  const lines = ['# Netscape HTTP Cookie File'];
  for (const c of chromeCookies) {
    if (!c || !c.domain || !c.name) continue;
    const includeSubdomains = c.domain.startsWith('.') ? 'TRUE' : 'FALSE';
    const path = c.path || '/';
    const secure = c.secure ? 'TRUE' : 'FALSE';
    const expiry = c.expirationDate ? Math.floor(Number(c.expirationDate)) : 0;
    lines.push(`${c.domain}\t${includeSubdomains}\t${path}\t${secure}\t${expiry}\t${c.name}\t${c.value ?? ''}`);
  }
  return lines.join('\n') + '\n';
}

export function upsertTabMedia(list = [], item) {
  if (!item || !item.url) return list;
  const copy = Array.isArray(list) ? list.map((x) => ({ ...x })) : [];
  const idx = copy.findIndex((x) => x.url === item.url);

  if (idx !== -1) {
    const existing = copy[idx];
    copy[idx] = {
      ...existing,
      ...item,
      contentLength: Math.max(Number(existing.contentLength) || 0, Number(item.contentLength) || 0),
      referer: item.referer || existing.referer || '',
      userAgent: item.userAgent || existing.userAgent || '',
      detectedAt: Date.now(),
    };
  } else {
    copy.unshift({
      ...item,
      contentLength: Number(item.contentLength) || 0,
      detectedAt: Date.now(),
    });
  }

  return copy.slice(0, MAX_ITEMS_PER_TAB);
}

export function shouldInterceptBrowserDownload({
  url,
  totalBytes = -1,
  enabled = true,
  minBytes = 20 * 1024 * 1024,
} = {}) {
  if (!enabled || typeof url !== 'string' || !url.trim()) {
    return false;
  }
  let parsed;
  try {
    parsed = new URL(url.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]') {
    return false;
  }
  if ((host === 'googleapis.com' || host.endsWith('.googleapis.com')) && parsed.pathname.includes('/drive/v3/files')) {
    return false;
  }

  const threshold = Math.max(0, Number(minBytes) || 0);
  if (threshold > 0) {
    const size = Number(totalBytes);
    if (!Number.isFinite(size) || size < threshold) {
      return false;
    }
  }
  return true;
}
