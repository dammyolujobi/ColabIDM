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
  isDirectDownloadableUrl,
  parseConnectionCode,
  sanitizeFilename,
} from './presets.js';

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
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('Invalid JSON body'), { statusCode: 400 });
  }
}

function deriveFilenameFromUrl(rawUrl, fallback = 'video.mp4') {
  try {
    const parsed = new URL(rawUrl);
    const base = path.posix.basename(parsed.pathname);
    if (base && base !== '/' && base.includes('.')) {
      return sanitizeFilename(decodeURIComponent(base));
    }
    return sanitizeFilename(parsed.hostname.replace(/^www\./, '') + '.mp4');
  } catch {
    return sanitizeFilename(fallback);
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
  openFolderFn = defaultOpenFolder,
} = {}) {
  const store = new Store(dataDir);
  const colab = new ColabClient();
  const downloader = new SegmentedDownloader();
  const sseClients = new Set();
  const pollFailures = new Map();
  let pollTimer = null;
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
    const saved = await store.upsertJob(jobPatch);
    broadcast('job_update', saved);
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
    broadcast('job_update', updated);
  });

  async function runLocalDownload(job, { url, headers, resumeStatePath = null }) {
    const cfg = store.getConfig();
    const downloadStart = resumeStatePath
      ? downloader.resume(job.id, { statePath: resumeStatePath, url, headers })
      : downloader.start({
          id: job.id,
          url,
          destDir: cfg.downloadDir,
          filename: job.filename,
          headers,
          connections: cfg.connections,
        });

    try {
      const result = await downloadStart;
      const latest = store.getJob(job.id) || job;
      const bytesSaved = latest.mode === 'colab' && latest.originalBytes > result.totalBytes
        ? latest.originalBytes - result.totalBytes
        : 0;

      if (bytesSaved > 0) {
        await store.addBytesSaved(bytesSaved);
      }

      const completed = await saveAndBroadcastJob({
        ...latest,
        status: 'completed',
        stageProgress: 100,
        downloadedBytes: result.totalBytes,
        outputBytes: result.totalBytes,
        bytesSaved,
        speedBps: 0,
        etaSeconds: 0,
        filePath: result.filePath,
        filename: path.basename(result.filePath),
        statePath: null,
        segments: [],
        error: null,
      });

      broadcast('status', getStatusPayload());

      if (completed.mode === 'colab' && completed.colabJobId && colab.isConfigured()) {
        colab.deleteJob(completed.colabJobId).catch(() => {});
      }
    } catch (err) {
      const latest = store.getJob(job.id) || job;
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
  }

  async function startColabJob(job) {
    try {
      const created = await colab.createJob({
        url: job.url,
        filename: job.filename,
        headers: job.headers || {},
        cookies: job.cookies || null,
        preset: job.preset,
        save_to_drive: Boolean(job.saveToDrive && colabStatus.drive_mounted),
      });
      pollFailures.set(job.id, 0);
      await saveAndBroadcastJob({
        ...job,
        colabJobId: created.id,
        status: created.status || 'queued',
        stageProgress: 0,
        error: null,
      });
      ensurePolling();
    } catch (err) {
      const isDisconnect = err instanceof ColabError &&
        (err.statusCode >= 500 || err.code === 'UNREACHABLE' || err.code === 'TIMEOUT');
      if (isDisconnect) {
        colabStatus = { ...colabStatus, connected: false, error: err.message };
        broadcast('status', getStatusPayload());
      }
      await saveAndBroadcastJob({
        ...job,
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
          pollFailures.set(job.id, 0);

          if (remote.status === 'failed') {
            await saveAndBroadcastJob({
              ...job,
              status: 'failed',
              error: remote.error || 'Colab failed to process video',
            });
            continue;
          }

          if (remote.status === 'cancelled') {
            await saveAndBroadcastJob({ ...job, status: 'cancelled' });
            continue;
          }

          if (remote.status === 'ready') {
            const dlJob = await saveAndBroadcastJob({
              ...job,
              status: 'downloading',
              stageProgress: 0,
              originalBytes: remote.original_bytes || job.originalBytes || 0,
              outputBytes: remote.output_bytes || 0,
              filename: remote.filename ? sanitizeFilename(remote.filename) : job.filename,
              drivePath: remote.drive_path || null,
              speedText: '',
              error: null,
            });
            const dlUrl = colab.getDownloadUrl(dlJob.colabJobId);
            runLocalDownload(dlJob, {
              url: dlUrl,
              headers: colab.getAuthHeaders(),
            });
            continue;
          }

          await saveAndBroadcastJob({
            ...job,
            status: remote.status || job.status,
            stageProgress: Math.round(Number(remote.stage_progress) || 0),
            speedText: remote.speed_text || '',
            etaSeconds: remote.eta_seconds ?? null,
            originalBytes: remote.original_bytes || job.originalBytes || 0,
            outputBytes: remote.output_bytes || job.outputBytes || 0,
            filename: remote.filename ? sanitizeFilename(remote.filename) : job.filename,
          });
        } catch (err) {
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
              ...job,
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
        sendJson(res, 200, { jobs: store.listJobs() }, corsOrigin);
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

        if (mode === 'direct' && !isDirectDownloadableUrl(rawUrl, contentType)) {
          sendJson(res, 400, {
            error: 'Direct Download only supports progressive video files (.mp4, .mkv, .webm, .mov). HLS/DASH streams and webpages must use Colab compression.',
          }, corsOrigin);
          return;
        }

        let preset = null;
        if (mode === 'colab') {
          if (!colab.isConfigured()) {
            sendJson(res, 503, { error: 'Colab is not connected. Paste your Colab Connection Code first.' }, corsOrigin);
            return;
          }
          try {
            const presetId = body.presetId || store.getConfig().defaultPreset;
            preset = resolvePreset(presetId, body.customPreset || null);
          } catch (err) {
            sendJson(res, 400, { error: err.message }, corsOrigin);
            return;
          }
        }

        const id = crypto.randomUUID().slice(0, 12);
        const filename = body.filename
          ? sanitizeFilename(body.filename)
          : deriveFilenameFromUrl(rawUrl);

        const job = await saveAndBroadcastJob({
          id,
          url: rawUrl,
          domain: parsedUrl.hostname.replace(/^www\./, ''),
          filename,
          mode,
          preset,
          saveToDrive: Boolean(body.saveToDrive && colabStatus.drive_mounted),
          headers: body.headers && typeof body.headers === 'object' ? body.headers : {},
          cookies: typeof body.cookies === 'string' && body.cookies.trim() ? body.cookies : null,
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

        sendJson(res, 201, { job }, corsOrigin);

        if (mode === 'direct') {
          const directHeaders = {};
          if (job.headers?.referer) directHeaders.Referer = job.headers.referer;
          if (job.headers?.user_agent) directHeaders['User-Agent'] = job.headers.user_agent;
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
          sendJson(res, 200, { job: resumed }, corsOrigin);
          const dlUrl = job.mode === 'colab' && job.colabJobId ? colab.getDownloadUrl(job.colabJobId) : job.url;
          const headers = job.mode === 'colab' ? colab.getAuthHeaders() : {};
          runLocalDownload(resumed, { url: dlUrl, headers, resumeStatePath: job.statePath });
          return;
        }

        if (action === 'cancel') {
          if (job.status === 'downloading') {
            await downloader.cancel(jobId);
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
          sendJson(res, 200, { job: updated }, corsOrigin);
          return;
        }

        if (action === 'retry') {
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
            sendJson(res, 200, { job: retried }, corsOrigin);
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
            sendJson(res, 200, { job: retried }, corsOrigin);
            const directHeaders = {};
            if (job.headers?.referer) directHeaders.Referer = job.headers.referer;
            if (job.headers?.user_agent) directHeaders['User-Agent'] = job.headers.user_agent;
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
        if (job.status === 'downloading') {
          await downloader.cancel(jobId);
        }
        if (job.mode === 'colab' && job.colabJobId && colab.isConfigured()) {
          colab.deleteJob(job.colabJobId).catch(() => {});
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

    // Mark interrupted downloading jobs as paused if saved state exists
    for (const job of store.listJobs()) {
      if (job.status === 'downloading') {
        await store.upsertJob({
          ...job,
          status: job.statePath ? 'paused' : 'failed',
          error: job.statePath ? null : 'Interrupted by app shutdown — click Retry',
        });
      }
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
    for (const id of Array.from(downloader.active.keys())) {
      await downloader.pause(id).catch(() => {});
    }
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
