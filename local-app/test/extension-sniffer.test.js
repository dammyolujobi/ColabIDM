import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  classifyMediaCandidate,
  formatNetscapeCookies,
  mergeChromeCookies,
  parseTotalBytesFromHeaders,
  shouldInterceptBrowserDownload,
  upsertTabMedia,
} from '../../extension/lib/sniffer.js';
import { extractYouTubeVideoInfo } from '../../extension/lib/youtube-hover.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.resolve(__dirname, '..', '..', 'extension');

test('classifyMediaCandidate identifies progressive videos, HLS/DASH manifests, and filters chunk spam', () => {
  assert.deepEqual(
    classifyMediaCandidate({ url: 'https://cdn.site.com/movie-4k.mp4?sig=1', contentType: 'video/mp4', contentLength: 2_500_000 }),
    { kind: 'MP4', isDirect: true },
  );
  assert.deepEqual(
    classifyMediaCandidate({ url: 'https://cdn.site.com/video.mkv', contentType: '', contentLength: 0 }),
    { kind: 'MKV', isDirect: true },
  );
  assert.deepEqual(
    classifyMediaCandidate({ url: 'https://cdn.site.com/master.m3u8', contentType: 'application/vnd.apple.mpegurl', contentLength: 2048 }),
    { kind: 'HLS', isDirect: false },
  );
  assert.deepEqual(
    classifyMediaCandidate({ url: 'https://cdn.site.com/manifest.mpd', contentType: 'application/dash+xml', contentLength: 4096 }),
    { kind: 'DASH', isDirect: false },
  );
  // Filter out HLS/DASH segment spam
  assert.equal(
    classifyMediaCandidate({ url: 'https://cdn.site.com/seg001.ts', contentType: 'video/mp2t', contentLength: 1_500_000 }),
    null,
  );
  assert.equal(
    classifyMediaCandidate({ url: 'https://cdn.site.com/chunk-04.m4s', contentType: 'video/iso.segment', contentLength: 1_200_000 }),
    null,
  );
  // Filter out tiny ad/tracking videos < 500 KB
  assert.equal(
    classifyMediaCandidate({ url: 'https://cdn.site.com/pixel.mp4', contentType: 'video/mp4', contentLength: 120_000 }),
    null,
  );
});

test('formatNetscapeCookies formats Chrome cookie objects cleanly', () => {
  const txt = formatNetscapeCookies([
    {
      domain: '.example.com',
      path: '/',
      secure: true,
      expirationDate: 1900000000,
      name: 'session_id',
      value: 'abc123',
    },
    {
      domain: 'video.example.com',
      path: '/watch',
      secure: false,
      name: 'pref',
      value: 'hd',
    },
  ]);
  assert.match(txt, /^# Netscape HTTP Cookie File/);
  assert.match(txt, /\.example\.com\tTRUE\t\/\tTRUE\t1900000000\tsession_id\tabc123/);
  assert.match(txt, /video\.example\.com\tFALSE\t\/watch\tFALSE\t0\tpref\thd/);
});

test('upsertTabMedia deduplicates URLs, keeps largest size/latest headers, and caps at 25', () => {
  let list = [];
  list = upsertTabMedia(list, { url: 'https://cdn.site.com/a.mp4', kind: 'MP4', isDirect: true, contentLength: 1_000_000, referer: 'https://site.com/' });
  list = upsertTabMedia(list, { url: 'https://cdn.site.com/a.mp4', kind: 'MP4', isDirect: true, contentLength: 5_000_000, referer: 'https://site.com/watch' });
  assert.equal(list.length, 1);
  assert.equal(list[0].contentLength, 5_000_000);
  assert.equal(list[0].referer, 'https://site.com/watch');

  for (let i = 0; i < 30; i += 1) {
    list = upsertTabMedia(list, { url: `https://cdn.site.com/v${i}.mp4`, kind: 'MP4', isDirect: true, contentLength: 2_000_000 });
  }
  assert.equal(list.length, 25);
});

test('extension manifest.json is valid MV3 with required permissions and existing files/icons', async () => {
  const manifest = JSON.parse(await fs.readFile(path.join(extDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  for (const perm of ['webRequest', 'tabs', 'contextMenus', 'cookies', 'storage', 'activeTab', 'notifications']) {
    assert.ok(manifest.permissions.includes(perm), `Missing permission: ${perm}`);
  }
  assert.ok(manifest.host_permissions.includes('<all_urls>'));
  assert.equal(manifest.background.type, 'module');

  const filesToCheck = [
    manifest.background.service_worker,
    manifest.action.default_popup,
    ...Object.values(manifest.icons),
  ];
  for (const rel of filesToCheck) {
    await fs.access(path.join(extDir, rel));
  }
});

test('Finding #12: Content-Range sizing, cookie merging, extraHeaders, and Direct extension matching', async () => {
  assert.equal(parseTotalBytesFromHeaders('bytes 0-65535/150000000', '65536'), 150_000_000);
  assert.equal(parseTotalBytesFromHeaders('', '2500000'), 2_500_000);

  // Small range chunk of a large MP4 must NOT be dropped as <500 KB
  assert.deepEqual(
    classifyMediaCandidate({
      url: 'https://cdn.site.com/movie.mp4',
      contentType: 'video/mp4',
      contentLength: 150_000_000,
    }),
    { kind: 'MP4', isDirect: true },
  );

  // Cookie deduplication across tab URL + CDN URL
  const merged = mergeChromeCookies(
    [{ domain: '.site.com', path: '/', name: 'a', value: '1' }],
    [
      { domain: '.site.com', path: '/', name: 'a', value: '1' },
      { domain: 'cdn.other.com', path: '/', name: 'cdn_tok', value: 'xyz' },
    ],
  );
  assert.equal(merged.length, 2);

  const bgSrc = await fs.readFile(path.join(extDir, 'background.js'), 'utf8');
  assert.match(bgSrc, /extraHeaders/);
  assert.match(bgSrc, /content-range/i);

  const popupSrc = await fs.readFile(path.join(extDir, 'popup.js'), 'utf8');
  assert.match(popupSrc, /item\.kind/);
  assert.match(popupSrc, /wakeColabBtn/);

  const manifest = JSON.parse(await fs.readFile(path.join(extDir, 'manifest.json'), 'utf8'));
  assert.ok(manifest.commands?.['capture-current-page']?.suggested_key);
});

test('shouldInterceptBrowserDownload enforces scheme/host exclusions, toggle, and size threshold', () => {
  const MB = 1024 * 1024;
  assert.equal(
    shouldInterceptBrowserDownload({ url: 'https://releases.ubuntu.com/ubuntu.iso', totalBytes: 25 * MB, enabled: true, minBytes: 20 * MB }),
    true,
  );
  assert.equal(
    shouldInterceptBrowserDownload({ url: 'https://releases.ubuntu.com/ubuntu.iso', totalBytes: 25 * MB, enabled: false, minBytes: 20 * MB }),
    false,
  );
  assert.equal(
    shouldInterceptBrowserDownload({ url: 'https://example.com/small.pdf', totalBytes: 5 * MB, enabled: true, minBytes: 20 * MB }),
    false,
  );
  assert.equal(
    shouldInterceptBrowserDownload({ url: 'https://example.com/small.pdf', totalBytes: 5 * MB, enabled: true, minBytes: 0 }),
    true,
  );
  assert.equal(
    shouldInterceptBrowserDownload({ url: 'https://example.com/unknown-size.bin', totalBytes: -1, enabled: true, minBytes: 20 * MB }),
    false,
  );
  assert.equal(
    shouldInterceptBrowserDownload({ url: 'https://example.com/unknown-size.bin', totalBytes: -1, enabled: true, minBytes: 0 }),
    true,
  );
  for (const skipUrl of [
    'blob:https://example.com/1234',
    'data:application/octet-stream;base64,AAAA',
    'file:///C:/Users/test.iso',
    'chrome-extension://abcdef/file.zip',
    'http://127.0.0.1:8765/api/jobs/1/download',
    'http://localhost:8000/file.zip',
    'https://www.googleapis.com/drive/v3/files/abc123?alt=media',
  ]) {
    assert.equal(
      shouldInterceptBrowserDownload({ url: skipUrl, totalBytes: 100 * MB, enabled: true, minBytes: 0 }),
      false,
      `Expected skip for ${skipUrl}`,
    );
  }
});

test('extension manifest, background, and popup wire downloads interception and zstd presets', async () => {
  const manifest = JSON.parse(await fs.readFile(path.join(extDir, 'manifest.json'), 'utf8'));
  assert.ok(manifest.permissions.includes('downloads'), 'manifest must include downloads permission');

  const bgSrc = await fs.readFile(path.join(extDir, 'background.js'), 'utf8');
  assert.match(bgSrc, /chrome\.downloads\.onCreated/);
  assert.match(bgSrc, /shouldInterceptBrowserDownload/);
  assert.match(bgSrc, /\/api\/status/);

  const popupHtml = await fs.readFile(path.join(extDir, 'popup.html'), 'utf8');
  assert.match(popupHtml, /id="interceptToggle"/);
  assert.match(popupHtml, /id="interceptMinSelect"/);
  assert.match(popupHtml, /value="zstd_fast"/);
  assert.match(popupHtml, /value="zstd_balanced"/);
  assert.match(popupHtml, /value="zstd_ultra"/);
  assert.match(popupHtml, /value="pdf_ebook"/);
  assert.match(popupHtml, /value="audio_opus_64k"/);
  assert.match(popupHtml, /value="image_webp_80"/);
  assert.match(popupHtml, /value="archive_zstd_repack"/);
  assert.match(popupHtml, /value="video_audio_48k"/);
  assert.match(popupHtml, /value="video_audio_64k"/);

  assert.match(bgSrc, /chrome\.windows\.create/);
  assert.match(bgSrc, /type:\s*['"]popup['"]/);
  assert.match(bgSrc, /openOrFocusDownloadPopup/);
  assert.match(bgSrc, /openUiPromise/);
  assert.match(bgSrc, /OPEN_OR_FOCUS_UI/);
  assert.doesNotMatch(bgSrc, /windowTypes:\s*\['popup'\]/);

  const popupJs = await fs.readFile(path.join(extDir, 'popup.js'), 'utf8');
  assert.match(popupJs, /OPEN_OR_FOCUS_UI/);
});

test('extractYouTubeVideoInfo parses watch and shorts links and rejects non-video URLs', () => {
  assert.deepEqual(
    extractYouTubeVideoInfo('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s&pp=ygU', '  My Great Video  '),
    { videoId: 'dQw4w9WgXcQ', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'My Great Video' },
  );
  assert.deepEqual(
    extractYouTubeVideoInfo('https://www.youtube.com/shorts/abc123XYZ_-?feature=share', 'Quick Short'),
    { videoId: 'abc123XYZ_-', url: 'https://www.youtube.com/shorts/abc123XYZ_-', title: 'Quick Short' },
  );
  assert.equal(extractYouTubeVideoInfo('https://www.youtube.com/@somechannel'), null);
  assert.equal(extractYouTubeVideoInfo('https://www.youtube.com/feed/subscriptions'), null);
  assert.equal(extractYouTubeVideoInfo('https://example.com/watch?v=abc'), null);
});

test('manifest registers YouTube thumbnail hover content script and CSS', async () => {
  const manifest = JSON.parse(await fs.readFile(path.join(extDir, 'manifest.json'), 'utf8'));
  assert.ok(Array.isArray(manifest.content_scripts) && manifest.content_scripts.length > 0);
  const yt = manifest.content_scripts.find((c) => (c.matches || []).some((m) => m.includes('youtube.com')));
  assert.ok(yt, 'Expected content_scripts entry for youtube.com');
  assert.ok(yt.js.includes('content-youtube.js'));
  assert.ok(yt.css.includes('content-youtube.css'));
  await fs.access(path.join(extDir, 'content-youtube.js'));
  await fs.access(path.join(extDir, 'content-youtube.css'));
});
