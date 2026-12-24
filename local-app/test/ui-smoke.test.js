import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createAppServer } from '../src/server.js';
import { formatBytes, formatSpeed, formatEta, formatSavings } from '../public/formatters.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const publicDir = path.resolve(__dirname, '..', 'public');

test('formatters handle bytes, speed, ETA, and data-saved percentages cleanly', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5.0 MB');
  assert.equal(formatBytes(8 * 1024 * 1024 * 1024), '8.00 GB');
  assert.equal(formatSpeed(12.5 * 1024 * 1024), '12.5 MB/s');
  assert.equal(formatEta(0), '0s');
  assert.equal(formatEta(75), '1m 15s');
  assert.equal(formatEta(null), '—');
  assert.equal(formatSavings(8_000_000_000, 400_000_000), '95% saved');
  assert.equal(formatSavings(0, 100), '');
});

test('local server serves dashboard HTML, CSS, and JS assets with expected UI hooks', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colabidm-ui-'));
  const app = createAppServer({ dataDir: tmp, publicDir, port: 0 });
  const { baseUrl } = await app.start();

  try {
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-type'), /text\/html/);
    const html = await htmlRes.text();
    assert.match(html, /id="colabStatusPill"/);
    assert.match(html, /id="dataSavedBadge"/);
    assert.match(html, /id="addUrlModal"/);
    assert.match(html, /id="settingsModal"/);
    assert.match(html, /id="jobList"/);
    assert.match(html, /value="zstd_fast"/);
    assert.match(html, /value="zstd_balanced"/);
    assert.match(html, /value="zstd_ultra"/);
    assert.match(html, /value="pdf_ebook"/);
    assert.match(html, /value="audio_opus_64k"/);
    assert.match(html, /value="image_webp_80"/);
    assert.match(html, /value="archive_zstd_repack"/);
    assert.match(html, /value="video_audio_48k"/);
    assert.match(html, /value="video_audio_64k"/);
    assert.match(html, /id="probeUrlBtn"/);
    assert.match(html, /id="urlPreviewBox"/);
    assert.match(html, /id="settingDefaultFilePreset"/);

    for (const [asset, mime] of [
      ['/styles.css', /text\/css/],
      ['/app.js', /javascript/],
      ['/formatters.js', /javascript/],
    ]) {
      const res = await fetch(`${baseUrl}${asset}`);
      assert.equal(res.status, 200, `Expected 200 for ${asset}`);
      assert.match(res.headers.get('content-type'), mime);
      if (asset === '/styles.css') {
        const css = await res.text();
        assert.match(css, /\.badge-unpacking/);
        assert.match(css, /\.stage-unpacking/);
        assert.match(css, /body\.popup-mode/);
      }
      if (asset === '/app.js') {
        const js = await res.text();
        assert.match(js, /view.*popup/);
      }
    }
  } finally {
    await app.stop();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('start-colab-idm.bat launcher exists and targets local server and app window URL', async () => {
  const batPath = path.join(repoRoot, 'start-colab-idm.bat');
  const content = await fs.readFile(batPath, 'utf8');
  assert.match(content, /local-app\\src\\index\.js/);
  assert.match(content, /http:\/\/127\.0\.0\.1:8765/);
  assert.match(content, /--app=http:\/\/127\.0\.0\.1:8765/);
});

test('setup-windows.bat one-click helper checks Node 24+, launches app, and opens Colab from GitHub', async () => {
  const setupPath = path.join(repoRoot, 'setup-windows.bat');
  const content = await fs.readFile(setupPath, 'utf8');
  assert.match(content, /OpenJS\.NodeJS/);
  assert.match(content, /start-colab-idm\.bat/);
  assert.match(content, /colab\.research\.google\.com\/github\/dammyolujobi\/ColabIDM\/blob\/main\/colab\/colab_worker\.ipynb/);
});
