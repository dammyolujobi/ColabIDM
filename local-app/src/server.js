import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { Store } from './store.js';
import { ColabClient, ColabError } from './colab-client.js';
import { SegmentedDownloader } from './downloader.js';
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
} from './presets.js';
import { unpackZstdFile, unpackZstdToGzipFile } from './unpacker.js';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const COLAB_ACTIVE_STATUSES = new Set(['queued', 'fetching', 'compressing']);

function isAllowedOrigin(origin) {
  if (!origin) return false;
  return (
    origin.startsWith('chrome-extension://') ||
    origin.startsWith('moz-extension://') ||
    /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)
  );
}

function sendJson(res, statusCode, payload, corsOrigin = null) {
  const headers = { 'Content-Type': 'application/json; charset=utf-8' };
  if (corsOrigin) {
    headers['Access-Control-Allow-Origin'] = corsOrigin;
    headers['Access-Control-Allow-Methods'] = 'GET, POST, PUT, DELETE, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type';
    headers['Vary'] = 'Origin';
  }
  res.writeHead(statusCode, headers);
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw Object.assign(new Error('Request body too large'), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  if (ct && !ct.includes('application/json')) {
    throw Object.assign(new Error('Content-Type must be application/json'), { statusCode: 415 });
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('Invalid JSON body'), { statusCode: 400 });
  }
}

function buildCookieHeaderForUrl(netscapeCookies, targetUrl) {
  if (!netscapeCookies || typeof netscapeCookies !== 'string') return '';
  let parsed;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return '';
  }
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname || '/';
  const isHttps = parsed.protocol === 'https:';
  const pairs = [];

  for (const rawLine of netscapeCookies.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split('\t');
    if (parts.length < 7) continue;
    const [domain, includeSub, cookiePath, secure, , name, value] = parts;
    if (!name) continue;
    if (secure === 'TRUE' && !isHttps) continue;
    const cleanDomain = domain.replace(/^\./, '').toLowerCase();
    const hostMatch = includeSub === 'TRUE'
      ? (host === cleanDomain || host.endsWith(`.${cleanDomain}`))
      : host === cleanDomain;
    if (!hostMatch) continue;
    if (!pathname.startsWith(cookiePath || '/')) continue;
    pairs.push(`${name}=${value}`);
  }
  return pairs.join('; ');
}

function sanitizeJobForClient(job) {
  if (!job) return job;
  const { cookies, ...safe } = job;
  return safe;
}

async function cleanupJobTempFiles(job) {
  if (!job?.statePath) return;
  try {
    const raw = await fs.readFile(job.statePath, 'utf8');
    const st = JSON.parse(raw);
    if (st.partPath) {
      await fs.rm(st.partPath, { force: true });
    }
  } catch {
    // Ignore missing state file
  }
  await fs.rm(job.statePath, { force: true }).catch(() => {});
}

function deriveFilenameFromUrl(rawUrl, fallbackExt = '.mp4') {
  try {
    const parsed = new URL(rawUrl);
    const base = path.posix.basename(parsed.pathname);
    if (base && base !== '/' && (base.includes('.') || fallbackExt === '')) {
      return sanitizeFilename(decodeURIComponent(base), fallbackExt);
    }
    const hostBase = parsed.hostname.replace(/^www\./, '') || 'download';
    return sanitizeFilename(hostBase, fallbackExt);
  } catch {
    return sanitizeFilename(fallbackExt === '.mp4' ? 'video.mp4' : 'download', fallbackExt);
  }
}

function defaultOpenFolder(filePath) {
  if (process.platform === 'win32') {
    spawn('explorer.exe', [`/select,${filePath}`], { detached: true, stdio: 'ignore' }).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', ['-R', filePath], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [path.dirname(filePath)], { detached: true, stdio: 'ignore' }).unref();
  }
}

export function createAppServer({
  dataDir,
  publicDir,
  host = '127.0.0.1',
  port = 8765,
  pollIntervalMs = 1200,
  reconnectIntervalMs = 10000,
  openFolderFn = defaultOpenFolder,
} = {}) {
  const store = new Store(dataDir);
  const colab = new ColabClient();
  const downloader = new SegmentedDownloader();
  const sseClients = new Set();
  const pollFailures = new Map();
  const activeDownloadPromises = new Set();
  const transientCookies = new Map();
  let pollTimer = null;
  let reconnectTimer = null;
  let reconnecting = false;
  let polling = false;

  let colabStatus = {
    connected: false,
    gpu: null,
    nvenc: false,
    drive_mounted: false,
    free_disk_bytes: 0,
    active_jobs: 0,
    error: null,
  };

  function getStatusPayload() {
    return {
      app: { running: true, version: '1.0.0' },
      colab: { ...colabStatus },
      config: store.getConfig(),
      presets: PRESETS,
    };
  }

  function broadcast(event, data) {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(frame);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  async function saveAndBroadcastJob(jobPatch) {
    const { cookies, ...persistable } = jobPatch;
    const saved = await store.upsertJob(persistable);
    const clientView = sanitizeJobForClient(saved);
    broadcast('job_update', clientView);
    return saved;
  }

  function ensurePolling() {
    if (pollTimer) return;
    pollTimer = setInterval(() => {
      pollColabJobs().catch(() => {});
    }, pollIntervalMs);
  }

  function stopPollingIfIdle() {
    const hasActive = store.listJobs().some(
      (j) => j.mode === 'colab' && COLAB_ACTIVE_STATUSES.has(j.status) && j.colabJobId,
    );
    if (!hasActive && pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  downloader.on('started', ({ id, statePath }) => {
    const job = store.getJob(id);
    if (!job) return;
    store.upsertJob({ ...job, statePath }).then((saved) => {
      broadcast('job_update', sanitizeJobForClient(saved));
    }).catch(() => {});
  });

  downloader.on('progress', (p) => {
    const job = store.getJob(p.id);
    if (!job || job.status !== 'downloading') return;
    const pct = p.totalBytes > 0 ? Math.min(100, Math.round((p.downloadedBytes / p.totalBytes) * 100)) : 0;
    const updated = {
      ...job,
      downloadedBytes: p.downloadedBytes,
      outputBytes: p.totalBytes || job.outputBytes,
      stageProgress: pct,
      speedBps: p.speedBps,
      etaSeconds: p.etaSeconds,
      segments: p.segments,
    };
    store.jobs.set(job.id, updated);
    broadcast('job_update', sanitizeJobForClient(updated));
  });

  function runLocalDownload(job, { url, headers, resumeStatePath = null, downloadFilename = null }) {
    const run = (async () => {
      const cfg = store.getConfig();
      const targetDir = job.subfolder
        ? path.join(cfg.downloadDir, sanitizeFolderName(job.subfolder))
        : cfg.downloadDir;
      const downloadStart = resumeStatePath
        ? downloader.resume(job.id, { statePath: resumeStatePath, url, headers })
        : downloader.start({
            id: job.id,
            url,
            destDir: targetDir,
            filename: downloadFilename || job.filename,
            headers,
            connections: cfg.connections,
          });

      try {
        const result = await downloadStart;
        transientCookies.delete(job.id);
        let latest = store.getJob(job.id);
        if (!latest) return;
        const wireBytes = result.totalBytes;
        let finalFilePath = result.filePath;
        let unpackedBytes = wireBytes;

        if (latest.compressedEncoding === 'zstd' || latest.compressedEncoding === 'zstd+gzip') {
          const isGzipRepack = latest.compressedEncoding === 'zstd+gzip';
          const unpackLabel = isGzipRepack ? 'Restoring .tar.gz...' : 'Unpacking Zstd...';
          latest = await saveAndBroadcastJob({
            ...latest,
            status: 'unpacking',
            stageProgress: 0,
            downloadedBytes: wireBytes,
            outputBytes: wireBytes,
            speedBps: 0,
            speedText: unpackLabel,
            etaSeconds: null,
            statePath: null,
            segments: [],
            error: null,
          });

          const destPath = await getUniqueFilePath(targetDir, latest.filename, null, '');
          const unpackFn = isGzipRepack ? unpackZstdToGzipFile : unpackZstdFile;
          const unpacked = await unpackFn(result.filePath, destPath, (pct) => {
            const cur = store.getJob(job.id);
            if (!cur || cur.status !== 'unpacking') return;
            const upd = { ...cur, stageProgress: pct, speedText: unpackLabel };
            store.jobs.set(job.id, upd);
            broadcast('job_update', sanitizeJobForClient(upd));
          });
          finalFilePath = unpacked.filePath;
          unpackedBytes = unpacked.unpackedBytes;
          latest = store.getJob(job.id) || latest;
        }

        const origRef = latest.originalBytes || ((latest.compressedEncoding === 'zstd' || latest.compressedEncoding === 'zstd+gzip') ? unpackedBytes : 0);
        const bytesSaved = latest.mode === 'colab' && origRef > wireBytes
          ? origRef - wireBytes
          : 0;

        if (bytesSaved > 0) {
          await store.addBytesSaved(bytesSaved);
        }

        const completed = await saveAndBroadcastJob({
          ...latest,
          status: 'completed',
          stageProgress: 100,
          originalBytes: origRef || latest.originalBytes || 0,
          downloadedBytes: wireBytes,
          outputBytes: wireBytes,
          unpackedBytes,
          bytesSaved,
          speedBps: 0,
          speedText: '',
          etaSeconds: 0,
          filePath: finalFilePath,
          filename: path.basename(finalFilePath),
          statePath: null,
          segments: [],
          error: null,
        });

        broadcast('status', getStatusPayload());

        if (completed.mode === 'colab' && completed.colabJobId && colab.isConfigured()) {
          colab.deleteJob(completed.colabJobId).catch(() => {});
        }
      } catch (err) {
        const latest = store.getJob(job.id);
        if (!latest) return;
        if (/paused/i.test(err.message)) {
          const statePath = downloader.knownStatePaths.get(job.id) || latest.statePath || null;
          await saveAndBroadcastJob({
            ...latest,
            status: 'paused',
            speedBps: 0,
            etaSeconds: null,
            statePath,
          });
          return;
        }
        if (/cancel/i.test(err.message)) {
          transientCookies.delete(job.id);
          await saveAndBroadcastJob({
            ...latest,
            status: 'cancelled',
            speedBps: 0,
            etaSeconds: null,
            statePath: null,
            segments: [],
          });
          return;
        }
        const statePath = downloader.knownStatePaths.get(job.id) || latest.statePath || null;
        await saveAndBroadcastJob({
          ...latest,
          status: 'failed',
          speedBps: 0,
          etaSeconds: null,
          statePath,
          error: err.message,
        });
      }
    })();

    activeDownloadPromises.add(run);
    run.finally(() => activeDownloadPromises.delete(run));
    return run;
  }

  async function startColabJob(job) {
    try {
      const cookies = transientCookies.get(job.id) || null;
      const created = await colab.createJob({
        url: job.url,
        job_type: job.jobType || job.preset?.job_type || 'video',
        filename: job.filename,
        headers: job.headers || {},
        cookies,
        preset: job.preset,
        save_to_drive: Boolean(job.saveToDrive && colabStatus.drive_mounted),
      });
      transientCookies.delete(job.id);

      // Re-check local job status after await so cancelled/deleted jobs are never resurrected
      const current = store.getJob(job.id);
      if (!current || current.status === 'cancelled') {
        colab.cancelJob(created.id).catch(() => {});
        return;
      }

      pollFailures.set(job.id, 0);
      await saveAndBroadcastJob({
        ...current,
        colabJobId: created.id,
        status: created.status || 'queued',
        stageProgress: 0,
        error: null,
      });
      ensurePolling();
    } catch (err) {
      const current = store.getJob(job.id);
      if (!current || current.status === 'cancelled') return;

      const isDisconnect = err instanceof ColabError &&
        (err.statusCode >= 500 || err.code === 'UNREACHABLE' || err.code === 'TIMEOUT');
      if (isDisconnect) {
        colabStatus = { ...colabStatus, connected: false, error: err.message };
        broadcast('status', getStatusPayload());
      }
      await saveAndBroadcastJob({
        ...current,
        status: 'failed',
        error: isDisconnect ? `Colab disconnected: ${err.message}` : err.message,
      });
    }
  }

  async function pollColabJobs() {
    if (polling) return;
    polling = true;
    try {
      const activeJobs = store.listJobs().filter(
        (j) => j.mode === 'colab' && COLAB_ACTIVE_STATUSES.has(j.status) && j.colabJobId,
      );
      if (activeJobs.length === 0) {
        stopPollingIfIdle();
        return;
      }

      for (const job of activeJobs) {
        try {
          const remote = await colab.getJob(job.colabJobId);
          // Re-check local job after await so cancelled/deleted jobs are never resurrected
          const current = store.getJob(job.id);
          if (!current || !COLAB_ACTIVE_STATUSES.has(current.status)) {
            continue;
          }
          pollFailures.set(job.id, 0);

          if (remote.status === 'failed') {
            await saveAndBroadcastJob({
              ...current,
              status: 'failed',
              error: remote.error || 'Colab failed to process video',
            });
            continue;
          }

          if (remote.status === 'cancelled') {
            await saveAndBroadcastJob({ ...current, status: 'cancelled' });
            continue;
          }

          if (remote.status === 'ready') {
            const jobType = remote.job_type || current.jobType || 'video';
            const compressedEncoding = remote.compressed_encoding || null;
            const fallbackExt = jobType === 'video' ? '.mp4' : '';
            const cleanFilename = remote.filename
              ? sanitizeFilename(remote.filename, fallbackExt)
              : current.filename;
            const dlJob = await saveAndBroadcastJob({
              ...current,
              jobType,
              compressedEncoding,
              status: 'downloading',
              stageProgress: 0,
              originalBytes: remote.original_bytes || current.originalBytes || 0,
              outputBytes: remote.output_bytes || 0,
              filename: cleanFilename,
              drivePath: remote.drive_path || null,
              speedText: '',
              error: null,
            });
            const dlUrl = remote.download_url || colab.getDownloadUrl(dlJob.colabJobId);
            const dlHeaders = remote.download_headers && typeof remote.download_headers === 'object'
              ? remote.download_headers
              : colab.getAuthHeaders();
            const needsZstTemp = compressedEncoding === 'zstd' || compressedEncoding === 'zstd+gzip';
            const downloadFilename = needsZstTemp
              ? `${cleanFilename}.zst`
              : cleanFilename;
            runLocalDownload(dlJob, {
              url: dlUrl,
              headers: dlHeaders,
              downloadFilename,
            });
            continue;
          }

          const pollJobType = remote.job_type || current.jobType || 'video';
          const pollFallbackExt = pollJobType === 'video' ? '.mp4' : '';
          await saveAndBroadcastJob({
            ...current,
            status: remote.status || current.status,
            stageProgress: Math.round(Number(remote.stage_progress) || 0),
            speedText: remote.speed_text || '',
            etaSeconds: remote.eta_seconds ?? null,
            originalBytes: remote.original_bytes || current.originalBytes || 0,
            outputBytes: remote.output_bytes || current.outputBytes || 0,
            filename: remote.filename ? sanitizeFilename(remote.filename, pollFallbackExt) : current.filename,
          });
        } catch (err) {
          const current = store.getJob(job.id);
          if (!current || !COLAB_ACTIVE_STATUSES.has(current.status)) {
            pollFailures.delete(job.id);
            continue;
          }
          const count = (pollFailures.get(job.id) || 0) + 1;
          pollFailures.set(job.id, count);
          if (count >= 3) {
            pollFailures.delete(job.id);
            colabStatus = {
              ...colabStatus,
              connected: false,
              error: err.message,
            };
            broadcast('status', getStatusPayload());
            await saveAndBroadcastJob({
              ...current,
              status: 'failed',
              error: `Colab disconnected: ${err.message}`,
            });
          }
        }
      }
    } finally {
      polling = false;
      stopPollingIfIdle();
    }
  }

  async function refreshColabHealth() {
    if (!colab.isConfigured()) {
      colabStatus = {
        connected: false,
        gpu: null,
        nvenc: false,
        drive_mounted: false,
        free_disk_bytes: 0,
        active_jobs: 0,
        error: null,
      };
      return colabStatus;
    }
    try {
      const health = await colab.checkHealth();
      colabStatus = {
        connected: true,
        gpu: health.gpu ?? null,
        nvenc: Boolean(health.nvenc),
        drive_mounted: Boolean(health.drive_mounted),
        free_disk_bytes: Number(health.free_disk_bytes) || 0,
        active_jobs: Number(health.active_jobs) || 0,
        error: null,
      };
      return colabStatus;
    } catch (err) {
      colabStatus = {
        connected: false,
        gpu: null,
        nvenc: false,
        drive_mounted: false,
        free_disk_bytes: 0,
        active_jobs: 0,
        error: err.message,
      };
      throw err;
    }
  }

  async function handleRequest(req, res) {
    const origin = req.headers.origin || '';
    const corsOrigin = isAllowedOrigin(origin) ? origin : null;

    if (req.method === 'OPTIONS') {
      if (corsOrigin) {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': corsOrigin,
          'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Vary': 'Origin',
        });
      } else {
        res.writeHead(403);
      }
      res.end();
      return;
    }

    // Block cross-origin state-changing requests (loopback CSRF protection)
    if (origin && !corsOrigin && req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 403, { error: 'Origin not allowed' });
      return;
    }

    const url = new URL(req.url, `http://${host}`);
    const pathname = url.pathname;

    try {
      if (req.method === 'GET' && pathname === '/api/events') {
        const headers = {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
        };
        if (corsOrigin) headers['Access-Control-Allow-Origin'] = corsOrigin;
        res.writeHead(200, headers);
        res.write(`event: status\ndata: ${JSON.stringify(getStatusPayload())}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/status') {
        if (colab.isConfigured() && url.searchParams.get('refresh') === '1') {
          await refreshColabHealth().catch(() => {});
        }
        sendJson(res, 200, getStatusPayload(), corsOrigin);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/colab/connect') {
        const body = await readJsonBody(req);
        let parsed;
        try {
          parsed = parseConnectionCode(body.connectionCode || '');
        } catch (err) {
          sendJson(res, 400, { error: err.message }, corsOrigin);
          return;
        }

        const prevBase = colab.baseUrl;
        const prevToken = colab.token;
        colab.configure(parsed.baseUrl, parsed.token);
        try {
          await refreshColabHealth();
          await store.updateConfig({ connectionCode: body.connectionCode.trim() });
          const status = getStatusPayload();
          broadcast('status', status);
          sendJson(res, 200, status, corsOrigin);
        } catch (err) {
          colab.configure(prevBase, prevToken);
          const code = err instanceof ColabError ? err.statusCode : 502;
          sendJson(res, code, { error: err.message }, corsOrigin);
        }
        return;
      }

      if (req.method === 'PUT' && pathname === '/api/settings') {
        const body = await readJsonBody(req);
        try {
          await store.updateConfig(body);
          const status = getStatusPayload();
          broadcast('status', status);
          sendJson(res, 200, status, corsOrigin);
        } catch (err) {
          sendJson(res, 400, { error: err.message }, corsOrigin);
        }
        return;
      }

      if (req.method === 'GET' && pathname === '/api/jobs') {
        sendJson(res, 200, { jobs: store.listJobs().map(sanitizeJobForClient) }, corsOrigin);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/jobs/retry-failed') {
        const failedJobs = store.listJobs().filter((j) => j.status === 'failed');
        const retriedJobs = [];
        for (const job of failedJobs) {
          await cleanupJobTempFiles(job);
          if (job.mode === 'colab') {
            if (!colab.isConfigured()) continue;
            const retried = await saveAndBroadcastJob({
              ...job,
              status: 'queued',
              stageProgress: 0,
              colabJobId: null,
              error: null,
              segments: [],
              statePath: null,
            });
            retriedJobs.push(sanitizeJobForClient(retried));
            startColabJob(retried);
          } else {
            const retried = await saveAndBroadcastJob({
              ...job,
              status: 'downloading',
              stageProgress: 0,
              error: null,
              segments: [],
              statePath: null,
            });
            retriedJobs.push(sanitizeJobForClient(retried));
            const directHeaders = {};
            if (job.headers?.referer) directHeaders.Referer = job.headers.referer;
            if (job.headers?.user_agent) directHeaders['User-Agent'] = job.headers.user_agent;
            runLocalDownload(retried, { url: job.url, headers: directHeaders });
          }
        }
        sendJson(res, 200, { retried: retriedJobs.length, jobs: retriedJobs }, corsOrigin);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/probe') {
        const body = await readJsonBody(req);
        const rawUrl = String(body.url || '').trim();
        let parsedUrl;
        try {
          parsedUrl = new URL(rawUrl);
          if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
            throw new Error('Invalid protocol');
          }
        } catch {
          sendJson(res, 400, { error: 'Please provide a valid http:// or https:// URL.' }, corsOrigin);
          return;
        }

        const cfg = store.getConfig();
        const looksLikePlaylist = /[?&]list=|\/playlist\b/i.test(rawUrl);

        if (!looksLikePlaylist && isDirectDownloadableUrl(rawUrl)) {
          let sizeBytes = 0;
          let contentType = '';
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 5000);
          try {
            const headRes = await fetch(rawUrl, { method: 'HEAD', redirect: 'follow', signal: ctrl.signal });
            contentType = headRes.headers.get('content-type') || '';
            sizeBytes = Number(headRes.headers.get('content-length')) || 0;
          } catch {
            // Fall back to URL-only classification
          } finally {
            clearTimeout(t);
          }
          const kind = classifyUrlKind(rawUrl, contentType);
          const recommendedPresetId = body.presetId && PRESETS[body.presetId]
            ? body.presetId
            : defaultPresetForKind(kind, cfg);
          const preset = resolvePreset(recommendedPresetId);
          const estimatedBytes = estimateCompressedBytes({ sizeBytes, preset });
          const filename = deriveFilenameFromUrl(rawUrl, kind === 'video' ? '.mp4' : '');
          sendJson(res, 200, {
            kind: 'single',
            urlKind: kind,
            title: filename,
            filename,
            sizeBytes,
            durationSec: 0,
            contentType,
            recommendedPresetId,
            estimatedBytes,
          }, corsOrigin);
          return;
        }

        if (!colab.isConfigured()) {
          sendJson(res, 503, { error: 'Connect Colab first to inspect video pages and playlists.' }, corsOrigin);
          return;
        }

        try {
          const remote = await colab.probeUrl({
            url: rawUrl,
            headers: body.headers && typeof body.headers === 'object' ? body.headers : {},
            cookies: typeof body.cookies === 'string' ? body.cookies : null,
            max_items: Number(body.maxItems) || 50,
          });
          if (remote.kind === 'playlist') {
            const folderName = sanitizeFolderName(remote.title || 'Playlist');
            sendJson(res, 200, {
              kind: 'playlist',
              title: remote.title || 'Playlist',
              folderName,
              count: Number(remote.count) || (remote.entries || []).length,
              entries: Array.isArray(remote.entries) ? remote.entries : [],
            }, corsOrigin);
            return;
          }
          const recommendedPresetId = body.presetId && PRESETS[body.presetId]
            ? body.presetId
            : cfg.defaultPreset;
          const preset = resolvePreset(recommendedPresetId);
          const sizeBytes = Number(remote.size_bytes) || 0;
          const durationSec = Number(remote.duration_sec) || 0;
          const estimatedBytes = estimateCompressedBytes({ sizeBytes, durationSec, preset });
          sendJson(res, 200, {
            kind: 'single',
            urlKind: 'video',
            title: remote.title || 'video',
            filename: remote.filename || deriveFilenameFromUrl(rawUrl, '.mp4'),
            sizeBytes,
            durationSec,
            recommendedPresetId,
            estimatedBytes,
          }, corsOrigin);
        } catch (err) {
          const code = err instanceof ColabError ? err.statusCode : 502;
          sendJson(res, code, { error: err.message }, corsOrigin);
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/capture-playlist') {
        const body = await readJsonBody(req);
        if (!colab.isConfigured()) {
          sendJson(res, 503, { error: 'Colab is not connected. Paste your Colab Connection Code first.' }, corsOrigin);
          return;
        }
        const entries = Array.isArray(body.entries) ? body.entries.slice(0, 100) : [];
        if (entries.length === 0) {
          sendJson(res, 400, { error: 'Playlist has no downloadable entries.' }, corsOrigin);
          return;
        }
        let preset;
        try {
          const cfg = store.getConfig();
          preset = resolvePreset(body.presetId || cfg.defaultPreset, body.customPreset || null);
        } catch (err) {
          sendJson(res, 400, { error: err.message }, corsOrigin);
          return;
        }

        const folderName = sanitizeFolderName(body.playlistTitle || 'Playlist');
        const jobType = preset.job_type || 'video';
        const ext = jobType === 'video_audio' ? '.opus' : (jobType === 'video' ? '.mp4' : '');
        const padWidth = Math.max(2, String(entries.length).length);
        const rawCookies = typeof body.cookies === 'string' && body.cookies.trim() ? body.cookies : null;
        const queuedJobs = [];

        for (let i = 0; i < entries.length; i += 1) {
          const entry = entries[i];
          const entryUrl = String(entry?.url || '').trim();
          let parsedEntryUrl;
          try {
            parsedEntryUrl = new URL(entryUrl);
            if (parsedEntryUrl.protocol !== 'http:' && parsedEntryUrl.protocol !== 'https:') continue;
          } catch {
            continue;
          }
          const num = String(entry.index || (i + 1)).padStart(padWidth, '0');
          const rawTitle = String(entry.title || `Item ${num}`).trim();
          const filename = sanitizeFilename(`${num} - ${rawTitle}`, ext);
          const id = crypto.randomUUID().slice(0, 12);
          if (rawCookies) transientCookies.set(id, rawCookies);

          const job = await saveAndBroadcastJob({
            id,
            url: entryUrl,
            domain: parsedEntryUrl.hostname.replace(/^www\./, ''),
            filename,
            subfolder: folderName,
            mode: 'colab',
            jobType,
            compressedEncoding: null,
            preset,
            saveToDrive: Boolean(body.saveToDrive && colabStatus.drive_mounted),
            headers: body.headers && typeof body.headers === 'object' ? body.headers : {},
            status: 'queued',
            stageProgress: 0,
            originalBytes: 0,
            outputBytes: 0,
            downloadedBytes: 0,
            bytesSaved: 0,
            speedBps: 0,
            speedText: '',
            etaSeconds: null,
            segments: [],
            filePath: null,
            drivePath: null,
            statePath: null,
            colabJobId: null,
            error: null,
          });
          queuedJobs.push(sanitizeJobForClient(job));
          startColabJob(job);
        }

        sendJson(res, 201, { folderName, count: queuedJobs.length, jobs: queuedJobs }, corsOrigin);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/capture') {
        const body = await readJsonBody(req);
        const rawUrl = String(body.url || '').trim();
        let parsedUrl;
        try {
          parsedUrl = new URL(rawUrl);
          if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
            throw new Error('Only http:// and https:// URLs are supported');
          }
        } catch {
          sendJson(res, 400, { error: 'Please provide a valid http:// or https:// video URL.' }, corsOrigin);
          return;
        }

        const mode = body.mode === 'direct' ? 'direct' : 'colab';
        const contentType = String(body.contentType || '');
        const urlKind = classifyUrlKind(rawUrl, contentType);

        if (mode === 'direct' && !isDirectDownloadableUrl(rawUrl, contentType)) {
          sendJson(res, 400, {
            error: 'Direct Download only supports direct file links (e.g. .mp4, .iso, .zip, .pdf). HLS/DASH streams and webpages must use Colab compression.',
          }, corsOrigin);
          return;
        }

        let preset = null;
        let jobType = urlKind;
        if (mode === 'colab') {
          if (!colab.isConfigured()) {
            sendJson(res, 503, { error: 'Colab is not connected. Paste your Colab Connection Code first.' }, corsOrigin);
            return;
          }
          try {
            const cfg = store.getConfig();
            const presetId = body.presetId || defaultPresetForKind(urlKind, cfg);
            preset = resolvePreset(presetId, body.customPreset || null);
            jobType = preset.job_type || 'video';
          } catch (err) {
            sendJson(res, 400, { error: err.message }, corsOrigin);
            return;
          }
        }

        const id = crypto.randomUUID().slice(0, 12);
        const fallbackExt = jobType === 'video' ? '.mp4' : '';
        const filename = body.filename
          ? sanitizeFilename(body.filename, fallbackExt)
          : deriveFilenameFromUrl(rawUrl, fallbackExt);

        const rawCookies = typeof body.cookies === 'string' && body.cookies.trim() ? body.cookies : null;
        if (rawCookies) {
          transientCookies.set(id, rawCookies);
        }

        const job = await saveAndBroadcastJob({
          id,
          url: rawUrl,
          domain: parsedUrl.hostname.replace(/^www\./, ''),
          filename,
          subfolder: body.subfolder ? sanitizeFolderName(body.subfolder) : null,
          mode,
          jobType,
          compressedEncoding: null,
          preset,
          saveToDrive: Boolean(body.saveToDrive && colabStatus.drive_mounted),
          headers: body.headers && typeof body.headers === 'object' ? body.headers : {},
          status: mode === 'direct' ? 'downloading' : 'queued',
          stageProgress: 0,
          originalBytes: 0,
          outputBytes: 0,
          downloadedBytes: 0,
          bytesSaved: 0,
          speedBps: 0,
          speedText: '',
          etaSeconds: null,
          segments: [],
          filePath: null,
          drivePath: null,
          statePath: null,
          colabJobId: null,
          error: null,
        });

        sendJson(res, 201, { job: sanitizeJobForClient(job) }, corsOrigin);

        if (mode === 'direct') {
          const directHeaders = {};
          if (job.headers?.referer) directHeaders.Referer = job.headers.referer;
          if (job.headers?.user_agent) directHeaders['User-Agent'] = job.headers.user_agent;
          const cookieHeader = buildCookieHeaderForUrl(rawCookies, job.url);
          if (cookieHeader) directHeaders.Cookie = cookieHeader;
          runLocalDownload(job, { url: job.url, headers: directHeaders });
        } else {
          startColabJob(job);
        }
        return;
      }

      const actionMatch = /^\/api\/jobs\/([^/]+)\/(pause|resume|cancel|retry|open-folder)$/.exec(pathname);
      if (actionMatch && req.method === 'POST') {
        const [, jobId, action] = actionMatch;
        const job = store.getJob(jobId);
        if (!job) {
          sendJson(res, 404, { error: 'Job not found' }, corsOrigin);
          return;
        }

        if (action === 'pause') {
          if (job.status === 'downloading') {
            await downloader.pause(jobId);
          }
          sendJson(res, 200, { job: store.getJob(jobId) }, corsOrigin);
          return;
        }

        if (action === 'resume') {
          if (job.status !== 'paused' && job.status !== 'failed') {
            sendJson(res, 400, { error: 'Job is not paused' }, corsOrigin);
            return;
          }
          if (!job.statePath) {
            sendJson(res, 400, { error: 'No saved download state to resume; use Retry instead.' }, corsOrigin);
            return;
          }
          const resumed = await saveAndBroadcastJob({ ...job, status: 'downloading', error: null });
          sendJson(res, 200, { job: sanitizeJobForClient(resumed) }, corsOrigin);
          let dlUrl = job.mode === 'colab' && job.colabJobId ? colab.getDownloadUrl(job.colabJobId) : job.url;
          let headers = job.mode === 'colab' ? colab.getAuthHeaders() : undefined;
          if (job.mode === 'colab' && job.colabJobId && colab.isConfigured()) {
            try {
              const remote = await colab.getJob(job.colabJobId);
              if (remote?.download_url) dlUrl = remote.download_url;
              if (remote?.download_headers) headers = remote.download_headers;
            } catch {
              // Fall back to saved URL / tunnel
            }
          }
          runLocalDownload(resumed, { url: dlUrl, headers, resumeStatePath: job.statePath });
          return;
        }

        if (action === 'cancel') {
          transientCookies.delete(jobId);
          if (job.status === 'downloading') {
            await downloader.cancel(jobId);
          } else {
            await cleanupJobTempFiles(job);
          }
          if (job.mode === 'colab' && job.colabJobId && colab.isConfigured()) {
            await colab.cancelJob(job.colabJobId).catch(() => {});
          }
          const updated = await saveAndBroadcastJob({
            ...job,
            status: 'cancelled',
            speedBps: 0,
            etaSeconds: null,
            segments: [],
            statePath: null,
          });
          sendJson(res, 200, { job: sanitizeJobForClient(updated) }, corsOrigin);
          return;
        }

        if (action === 'retry') {
          await cleanupJobTempFiles(job);
          if (job.mode === 'colab') {
            const retried = await saveAndBroadcastJob({
              ...job,
              status: 'queued',
              stageProgress: 0,
              colabJobId: null,
              error: null,
              segments: [],
              statePath: null,
            });
            sendJson(res, 200, { job: sanitizeJobForClient(retried) }, corsOrigin);
            startColabJob(retried);
          } else {
            const retried = await saveAndBroadcastJob({
              ...job,
              status: 'downloading',
              stageProgress: 0,
              error: null,
              segments: [],
              statePath: null,
            });
            sendJson(res, 200, { job: sanitizeJobForClient(retried) }, corsOrigin);
            const directHeaders = {};
            if (job.headers?.referer) directHeaders.Referer = job.headers.referer;
            if (job.headers?.user_agent) directHeaders['User-Agent'] = job.headers.user_agent;
            const cookieHeader = buildCookieHeaderForUrl(transientCookies.get(jobId), job.url);
            if (cookieHeader) directHeaders.Cookie = cookieHeader;
            runLocalDownload(retried, { url: job.url, headers: directHeaders });
          }
          return;
        }

        if (action === 'open-folder') {
          if (!job.filePath) {
            sendJson(res, 400, { error: 'File not downloaded yet' }, corsOrigin);
            return;
          }
          openFolderFn(job.filePath);
          sendJson(res, 200, { ok: true }, corsOrigin);
          return;
        }
      }

      const deleteMatch = /^\/api\/jobs\/([^/]+)$/.exec(pathname);
      if (deleteMatch && req.method === 'DELETE') {
        const jobId = deleteMatch[1];
        const job = store.getJob(jobId);
        if (!job) {
          sendJson(res, 404, { error: 'Job not found' }, corsOrigin);
          return;
        }
        transientCookies.delete(jobId);
        if (job.status === 'downloading') {
          await downloader.cancel(jobId);
        } else {
          await cleanupJobTempFiles(job);
        }
        if (job.mode === 'colab' && job.colabJobId && colab.isConfigured()) {
          if (COLAB_ACTIVE_STATUSES.has(job.status)) {
            colab.cancelJob(job.colabJobId).catch(() => {});
          } else {
            colab.deleteJob(job.colabJobId).catch(() => {});
          }
        }
        await store.deleteJob(jobId);
        broadcast('job_deleted', { id: jobId });
        sendJson(res, 200, { deleted: true }, corsOrigin);
        return;
      }

      // Serve static UI files from publicDir
      if (req.method === 'GET' && !pathname.startsWith('/api/')) {
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const resolvedPublic = path.resolve(publicDir);
        const filePath = path.resolve(resolvedPublic, rel);
        if (!filePath.startsWith(resolvedPublic + path.sep) && filePath !== resolvedPublic) {
          sendJson(res, 403, { error: 'Forbidden' }, corsOrigin);
          return;
        }
        try {
          const data = await fs.readFile(filePath);
          const ext = path.extname(filePath).toLowerCase();
          res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
          res.end(data);
          return;
        } catch {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end('Not found');
          return;
        }
      }

      sendJson(res, 404, { error: 'Not found' }, corsOrigin);
    } catch (err) {
      sendJson(res, err.statusCode || 500, { error: err.message || 'Internal server error' }, corsOrigin);
    }
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: err.message || 'Internal server error' });
      }
    });
  });

  async function start() {
    await store.init();
    const cfg = store.getConfig();
    if (cfg.connectionCode) {
      try {
        const parsed = parseConnectionCode(cfg.connectionCode);
        colab.configure(parsed.baseUrl, parsed.token);
        refreshColabHealth().catch(() => {});
      } catch {
        // Ignore stale malformed code
      }
    }

    // Mark interrupted downloading jobs as paused if saved state exists,
    // and resume polling any stored active Colab jobs.
    let hasActiveColab = false;
    for (const job of store.listJobs()) {
      if (job.status === 'downloading') {
        await store.upsertJob({
          ...job,
          status: job.statePath ? 'paused' : 'failed',
          error: job.statePath ? null : 'Interrupted by app shutdown — click Retry',
        });
      } else if (job.status === 'unpacking') {
        await store.upsertJob({
          ...job,
          status: 'failed',
          error: 'Interrupted while unpacking — click Retry',
        });
      } else if (job.mode === 'colab' && COLAB_ACTIVE_STATUSES.has(job.status) && job.colabJobId) {
        hasActiveColab = true;
      }
    }
    if (hasActiveColab && colab.isConfigured()) {
      ensurePolling();
    }

    // Background auto-reconnect when Colab is offline (instant reconnect with static ngrok domain!)
    if (reconnectIntervalMs > 0) {
      reconnectTimer = setInterval(async () => {
        if (reconnecting || !colab.isConfigured() || colabStatus.connected) return;
        reconnecting = true;
        try {
          await refreshColabHealth();
          broadcast('status', getStatusPayload());
          const hasStoredColab = store.listJobs().some(
            (j) => j.mode === 'colab' && COLAB_ACTIVE_STATUSES.has(j.status) && j.colabJobId,
          );
          if (hasStoredColab) ensurePolling();
        } catch {
          // Still offline; try again next interval
        } finally {
          reconnecting = false;
        }
      }, reconnectIntervalMs);
    }

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, resolve);
    });

    const addr = server.address();
    return {
      host: addr.address,
      port: addr.port,
      baseUrl: `http://${addr.address}:${addr.port}`,
    };
  }

  async function stop() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (reconnectTimer) {
      clearInterval(reconnectTimer);
      reconnectTimer = null;
    }
    for (const id of Array.from(downloader.probing.keys())) {
      await downloader.pause(id).catch(() => {});
    }
    for (const id of Array.from(downloader.active.keys())) {
      await downloader.pause(id).catch(() => {});
    }
    await Promise.allSettled(Array.from(activeDownloadPromises));
    for (const res of sseClients) {
      try {
        res.end();
      } catch {
        // Ignore
      }
    }
    sseClients.clear();
    await new Promise((resolve) => server.close(resolve));
  }

  return { server, start, stop, store, colab, downloader };
}
