const YT_HOST_RE = /(^|\.)youtube\.com$/i;
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{6,20}$/;

export function extractYouTubeVideoInfo(href, fallbackTitle = '') {
  if (typeof href !== 'string' || !href.trim()) return null;
  let parsed;
  try {
    parsed = new URL(href.trim(), 'https://www.youtube.com');
  } catch {
    return null;
  }
  if (!YT_HOST_RE.test(parsed.hostname)) {
    return null;
  }

  let videoId = '';
  let canonicalUrl = '';

  if (parsed.pathname === '/watch') {
    const v = parsed.searchParams.get('v') || '';
    if (VIDEO_ID_RE.test(v)) {
      videoId = v;
      canonicalUrl = `https://www.youtube.com/watch?v=${v}`;
    }
  } else if (parsed.pathname.startsWith('/shorts/')) {
    const seg = parsed.pathname.slice('/shorts/'.length).split('/')[0] || '';
    if (VIDEO_ID_RE.test(seg)) {
      videoId = seg;
      canonicalUrl = `https://www.youtube.com/shorts/${seg}`;
    }
  }

  if (!videoId) return null;

  const title = String(fallbackTitle || '')
    .replace(/\s+/g, ' ')
    .trim();

  return { videoId, url: canonicalUrl, title };
}
