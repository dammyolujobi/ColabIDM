import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createAppServer } from '../src/server.js';

function createMockColabServer(token = 'colabSecret_123') {
  const jobs = new Map();
  const deletedJobIds = [];
  const outputBuffer = Buffer.alloc(128 * 1024, 0x42);
  let forceOffline = false;
  let nextId = 1;

  const server = http.createServer(async (req, res) => {
    if (forceOffline) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ detail: 'Bad Gateway' }));
      return;
    }

    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ detail: 'Unauthorized' }));
      return;
    }

    const url = new URL(req.url, 'http://127.0.0.1');

    if (req.method === 'GET' && url.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'ok',
        gpu: 'Tesla T4',
        nvenc: true,
        drive_mounted: true,
        free_disk_bytes: 65_000_000_000,
        active_jobs: 0,
      }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/jobs') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const id = `cj_${nextId++}`;
      jobs.set(id, {
        id,
        url: body.url,
        filename: body.filename || 'compressed.mp4',
        preset: body.preset,
        save_to_drive: Boolean(body.save_to_drive),
        pollCount: 0,
        status: 'fetching',
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id, status: 'queued' }));
      return;
    }

    const jobMatch = /^\/api\/jobs\/([^/]+)$/.exec(url.pathname);
    if (jobMatch && req.method === 'GET') {
      const job = jobs.get(jobMatch[1]);
      if (!job) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ detail: 'Not found' }));
        return;
      }
      job.pollCount += 1;
      if (job.pollCount === 1) {
        job.status = 'fetching';
      } else if (job.pollCount === 2) {
        job.status = 'compressing';
      } else {
        job.status = 'ready';
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: job.id,
        status: job.status,
        stage_progress: job.status === 'ready' ? 100 : job.pollCount * 40,
        speed_text: job.status === 'compressing' ? '3.5x' : '45 MB/s',
        eta_seconds: job.status === 'ready' ? 0 : 12,
        original_bytes: 2_000_000,
        output_bytes: outputBuffer.length,
        filename: job.filename,
        drive_path: job.save_to_drive ? `/content/drive/MyDrive/ColabIDM/${job.filename}` : null,
        error: null,
      }));
      return;
    }

    if (jobMatch && req.method === 'DELETE') {
      deletedJobIds.push(jobMatch[1]);
      jobs.delete(jobMatch[1]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ deleted: true }));
      return;
    }

    const dlMatch = /^\/api\/jobs\/([^/]+)\/download$/.exec(url.pathname);
    if (dlMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      const headers = {
        'Content-Type': 'video/mp4',
        'Accept-Ranges': 'bytes',
        'Content-Length': String(outputBuffer.length),
      };
      if (req.method === 'HEAD') {
        res.writeHead(200, headers);
        res.end();
        return;
      }
      const range = req.headers.range;
      if (range) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(range);
        const start = Number(m[1]);
        const end = m[2] ? Number(m[2]) : outputBuffer.length - 1;
        const slice = outputBuffer.subarray(start, end + 1);
        res.writeHead(206, {
          ...headers,
          'Content-Range': `bytes ${start}-${end}/${outputBuffer.length}`,
          'Content-Length': String(slice.length),
        });
        res.end(slice);
        return;
      }
      res.writeHead(200, headers);
      res.end(outputBuffer);
      return;
    }

    const cancelMatch = /^\/api\/jobs\/([^/]+)\/cancel$/.exec(url.pathname);
    if (cancelMatch && req.method === 'POST') {
      const job = jobs.get(cancelMatch[1]);
      if (job) job.status = 'cancelled';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ cancelled: true }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        code: `colabidm://http://127.0.0.1:${addr.port}#${token}`,
        deletedJobIds,
        outputBuffer,
        setOffline: (val) => { forceOffline = val; },
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

async function waitForJob(baseUrl, jobId, predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${baseUrl}/api/jobs`);
    const data = await res.json();
    const job = data.jobs.find((j) => j.id === jobId);
    if (job && predicate(job)) return job;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

test('Connect & health rejects bad codes/tokens and accepts valid Colab Connection Code', async () => {
  const colab = await createMockColabServer('goodToken_99');
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colabidm-srv-'));
  const app = createAppServer({ dataDir: tmp, publicDir: tmp, port: 0, pollIntervalMs: 30 });
  const { baseUrl } = await app.start();

  try {
    const badCode = await fetch(`${baseUrl}/api/colab/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ connectionCode: 'not-a-code' }),
    });
    assert.equal(badCode.status, 400);

    const badToken = await fetch(`${baseUrl}/api/colab/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ connectionCode: `colabidm://${colab.baseUrl}#wrongTok` }),
    });
    assert.equal(badToken.status, 401);

    const good = await fetch(`${baseUrl}/api/colab/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ connectionCode: colab.code }),
    });
    assert.equal(good.status, 200);
    const body = await good.json();
    assert.equal(body.colab.connected, true);
    assert.equal(body.colab.gpu, 'Tesla T4');
    assert.equal(body.colab.drive_mounted, true);
  } finally {
    await app.stop();
    await colab.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('End-to-end Colab capture compresses, downloads to disk, tracks bytes saved, and cleans Colab', async () => {
  const colab = await createMockColabServer('tok_e2e');
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colabidm-e2e-'));
  const dlDir = path.join(tmp, 'downloads');
  const app = createAppServer({ dataDir: path.join(tmp, 'data'), publicDir: tmp, port: 0, pollIntervalMs: 25 });
  const { baseUrl } = await app.start();

  try {
    await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ downloadDir: dlDir, connections: 4 }),
    });
    const conn = await fetch(`${baseUrl}/api/colab/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ connectionCode: colab.code }),
    });
    assert.equal(conn.status, 200);

    const cap = await fetch(`${baseUrl}/api/capture`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: 'https://example.com/big-4k.mp4',
        filename: 'Big 4K Video.mp4',
        mode: 'colab',
        presetId: '1080p_balanced',
        saveToDrive: true,
      }),
    });
    assert.equal(cap.status, 201);
    const { job } = await cap.json();

    const finished = await waitForJob(baseUrl, job.id, (j) => j.status === 'completed');
    assert.ok(finished.filePath.startsWith(dlDir));
    const savedFile = await fs.readFile(finished.filePath);
    assert.equal(savedFile.equals(colab.outputBuffer), true);
    assert.equal(colab.deletedJobIds.length, 1);

    const statusRes = await fetch(`${baseUrl}/api/status`);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.config.totalBytesSaved, 2_000_000 - colab.outputBuffer.length);
  } finally {
    await app.stop();
    await colab.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('Direct mode rejects HLS/DASH/webpages with 400 and downloads progressive MP4 directly', async () => {
  const payload = Buffer.alloc(64 * 1024, 0x33);
  const mediaSrv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(payload.length) });
    if (req.method !== 'HEAD') res.end(payload);
    else res.end();
  });
  await new Promise((r) => mediaSrv.listen(0, '127.0.0.1', r));
  const mediaPort = mediaSrv.address().port;

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colabidm-direct-'));
  const dlDir = path.join(tmp, 'downloads');
  const app = createAppServer({ dataDir: path.join(tmp, 'data'), publicDir: tmp, port: 0 });
  const { baseUrl } = await app.start();

  try {
    await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ downloadDir: dlDir }),
    });

    const badHls = await fetch(`${baseUrl}/api/capture`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://cdn.example.com/master.m3u8', mode: 'direct' }),
    });
    assert.equal(badHls.status, 400);

    const badWeb = await fetch(`${baseUrl}/api/capture`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=abc123', mode: 'direct' }),
    });
    assert.equal(badWeb.status, 400);

    const okDirect = await fetch(`${baseUrl}/api/capture`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: `http://127.0.0.1:${mediaPort}/clip.mp4`,
        filename: 'clip.mp4',
        mode: 'direct',
      }),
    });
    assert.equal(okDirect.status, 201);
    const { job } = await okDirect.json();
    const done = await waitForJob(baseUrl, job.id, (j) => j.status === 'completed');
    const bytes = await fs.readFile(done.filePath);
    assert.equal(bytes.equals(payload), true);
  } finally {
    await app.stop();
    await new Promise((r) => mediaSrv.close(r));
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('Colab disconnect mid-poll fails cleanly with clear error and supports Retry', async () => {
  const colab = await createMockColabServer('tok_disc');
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colabidm-disc-'));
  const app = createAppServer({ dataDir: path.join(tmp, 'data'), publicDir: tmp, port: 0, pollIntervalMs: 25 });
  const { baseUrl } = await app.start();

  try {
    await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ downloadDir: path.join(tmp, 'downloads') }),
    });
    await fetch(`${baseUrl}/api/colab/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ connectionCode: colab.code }),
    });

    const cap = await fetch(`${baseUrl}/api/capture`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/v.mp4', mode: 'colab', presetId: '720p_data_saver' }),
    });
    const { job } = await cap.json();
    await waitForJob(baseUrl, job.id, (j) => Boolean(j.colabJobId));
    colab.setOffline(true);

    const failed = await waitForJob(baseUrl, job.id, (j) => j.status === 'failed');
    assert.match(failed.error, /colab disconnected/i);

    colab.setOffline(false);
    const retry = await fetch(`${baseUrl}/api/jobs/${job.id}/retry`, { method: 'POST' });
    assert.equal(retry.status, 200);
    const done = await waitForJob(baseUrl, job.id, (j) => j.status === 'completed');
    assert.equal(done.status, 'completed');
  } finally {
    await app.stop();
    await colab.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('CORS allows chrome-extension origins, blocks arbitrary origins, and SSE emits live events', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colabidm-cors-'));
  const app = createAppServer({ dataDir: tmp, publicDir: tmp, port: 0 });
  const { baseUrl } = await app.start();

  try {
    const extRes = await fetch(`${baseUrl}/api/status`, {
      headers: { Origin: 'chrome-extension://abcdefghijklmnop' },
    });
    assert.equal(extRes.headers.get('access-control-allow-origin'), 'chrome-extension://abcdefghijklmnop');

    const evilRes = await fetch(`${baseUrl}/api/status`, {
      headers: { Origin: 'https://evil.example.com' },
    });
    assert.equal(evilRes.headers.get('access-control-allow-origin'), null);

    const sseCtrl = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/events`, { signal: sseCtrl.signal });
    assert.equal(sseRes.headers.get('content-type'), 'text/event-stream');
    const reader = sseRes.body.getReader();
    const { value } = await reader.read();
    const text = new TextDecoder().decode(value);
    assert.match(text, /event: status/);
    sseCtrl.abort();
  } finally {
    await app.stop();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
