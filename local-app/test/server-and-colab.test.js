import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import zlib from 'node:zlib';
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

    // Unreachable host should include underlying cause code (not bare "fetch failed")
    const dnsFail = await fetch(`${baseUrl}/api/colab/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ connectionCode: 'colabidm://https://nonexistent-host-99999.invalid#tok12345' }),
    });
    assert.equal(dnsFail.status, 502);
    const dnsJson = await dnsFail.json();
    assert.match(dnsJson.error, /ENOTFOUND|DNS/i);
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
    const delDeadline = Date.now() + 1000;
    while (colab.deletedJobIds.length < 1 && Date.now() < delDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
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

test('Disallowed Origin on POST is rejected with 403 and text/plain body is rejected', async () => {
  // Finding #11
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colabidm-csrf-'));
  const app = createAppServer({ dataDir: tmp, publicDir: tmp, port: 0 });
  const { baseUrl } = await app.start();
  try {
    const evilPost = await fetch(`${baseUrl}/api/capture`, {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example.com',
        'Content-Type': 'text/plain',
      },
      body: JSON.stringify({ url: 'https://example.com/v.mp4', mode: 'direct' }),
    });
    assert.equal(evilPost.status, 403);
    const jobsRes = await (await fetch(`${baseUrl}/api/jobs`)).json();
    assert.equal(jobsRes.jobs.length, 0);
  } finally {
    await app.stop();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('Direct mode forwards Cookie/Referer headers, persists statePath on stop, and resumes cleanly after restart', async () => {
  // Findings #2 (part B) & #4 (part B) & #8
  const payload = Buffer.alloc(3 * 1024 * 1024, 0x5a);
  const mediaSrv = http.createServer((req, res) => {
    if (req.headers.cookie !== 'sid=secret_cookie' || req.headers.referer !== 'https://site.test/v') {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(payload.length), 'Accept-Ranges': 'bytes' });
      res.end();
      return;
    }
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] ? Number(m[2]) : payload.length - 1;
    const slice = payload.subarray(start, end + 1);
    res.writeHead(206, {
      'Accept-Ranges': 'bytes',
      'Content-Range': `bytes ${start}-${end}/${payload.length}`,
      'Content-Length': String(slice.length),
    });
    let off = 0;
    const next = () => {
      if (res.destroyed || req.destroyed) return;
      if (off >= slice.length) { res.end(); return; }
      const n = Math.min(off + 32 * 1024, slice.length);
      res.write(slice.subarray(off, n));
      off = n;
      setTimeout(next, 12);
    };
    next();
  });
  await new Promise((r) => mediaSrv.listen(0, '127.0.0.1', r));
  const mediaPort = mediaSrv.address().port;

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colabidm-restart-'));
  const dataDir = path.join(tmp, 'data');
  const dlDir = path.join(tmp, 'downloads');

  const app1 = createAppServer({ dataDir, publicDir: tmp, port: 0 });
  const { baseUrl: url1 } = await app1.start();
  let jobId;
  try {
    await fetch(`${url1}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ downloadDir: dlDir, connections: 4 }),
    });
    const cap = await fetch(`${url1}/api/capture`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: `http://127.0.0.1:${mediaPort}/auth.mp4`,
        filename: 'auth.mp4',
        mode: 'direct',
        headers: { referer: 'https://site.test/v' },
        cookies: '# Netscape HTTP Cookie File\n127.0.0.1\tFALSE\t/\tFALSE\t0\tsid\tsecret_cookie\n',
      }),
    });
    assert.equal(cap.status, 201);
    jobId = (await cap.json()).job.id;

    // Finding #8: cookies must NEVER be exposed in GET /api/jobs
    const jobsPayload = await (await fetch(`${url1}/api/jobs`)).text();
    assert.equal(jobsPayload.includes('secret_cookie'), false);

    // Wait until some bytes download and statePath is persisted
    await waitForJob(url1, jobId, (j) => j.downloadedBytes >= 64 * 1024);
    await app1.stop();

    // Restart server and verify job is paused with statePath and resumes cleanly
    const app2 = createAppServer({ dataDir, publicDir: tmp, port: 0 });
    const { baseUrl: url2 } = await app2.start();
    try {
      const jobsAfterRestart = (await (await fetch(`${url2}/api/jobs`)).json()).jobs;
      const saved = jobsAfterRestart.find((j) => j.id === jobId);
      assert.equal(saved.status, 'paused');
      assert.ok(saved.statePath);

      const resRes = await fetch(`${url2}/api/jobs/${jobId}/resume`, { method: 'POST' });
      assert.equal(resRes.status, 200);
      const done = await waitForJob(url2, jobId, (j) => j.status === 'completed');
      const written = await fs.readFile(done.filePath);
      assert.equal(written.equals(payload), true);
    } finally {
      await app2.stop();
    }
  } finally {
    await new Promise((r) => mediaSrv.close(r));
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('Cancelling or deleting paused/in-flight jobs cleans temp files and never resurrects cancelled Colab jobs', async () => {
  // Findings #9 & #10
  const cancelledRemoteIds = [];
  const colabSrv = http.createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer tok_race') {
      res.writeHead(401); res.end(); return;
    }
    const u = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && u.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', gpu: 'T4', nvenc: true, drive_mounted: false, free_disk_bytes: 1e10, active_jobs: 0 }));
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/jobs') {
      // Slow createJob to test cancel during in-flight createJob
      await new Promise((r) => setTimeout(r, 80));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'cj_slow_1', status: 'fetching' }));
      return;
    }
    const cm = /^\/api\/jobs\/([^/]+)\/cancel$/.exec(u.pathname);
    if (cm && req.method === 'POST') {
      cancelledRemoteIds.push(cm[1]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ cancelled: true }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'cj_slow_1', status: 'fetching', stage_progress: 10 }));
  });
  await new Promise((r) => colabSrv.listen(0, '127.0.0.1', r));
  const colabPort = colabSrv.address().port;

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colabidm-race-'));
  const dlDir = path.join(tmp, 'downloads');
  const app = createAppServer({ dataDir: path.join(tmp, 'data'), publicDir: tmp, port: 0, pollIntervalMs: 30 });
  const { baseUrl } = await app.start();
  try {
    await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ downloadDir: dlDir }),
    });
    await fetch(`${baseUrl}/api/colab/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ connectionCode: `colabidm://http://127.0.0.1:${colabPort}#tok_race` }),
    });

    const cap = await fetch(`${baseUrl}/api/capture`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/race.mp4', mode: 'colab' }),
    });
    const { job } = await cap.json();
    // Cancel immediately while createJob is still in flight
    await fetch(`${baseUrl}/api/jobs/${job.id}/cancel`, { method: 'POST' });
    await new Promise((r) => setTimeout(r, 150));

    const current = (await (await fetch(`${baseUrl}/api/jobs`)).json()).jobs.find((j) => j.id === job.id);
    assert.equal(current.status, 'cancelled');
    assert.ok(cancelledRemoteIds.includes('cj_slow_1'));

    // Also verify deleting a paused job cleans up its .part and .colabidm.json files
    await fs.mkdir(dlDir, { recursive: true });
    const partFile = path.join(dlDir, 'orphan.mp4.part');
    const stateFile = path.join(dlDir, 'orphan.mp4.colabidm.json');
    await fs.writeFile(partFile, 'partial');
    await fs.writeFile(stateFile, JSON.stringify({ partPath: partFile }));
    await app.store.upsertJob({ id: 'paused-orphan', filename: 'orphan.mp4', mode: 'direct', status: 'paused', statePath: stateFile });
    await fetch(`${baseUrl}/api/jobs/paused-orphan`, { method: 'DELETE' });
    assert.deepEqual(await fs.readdir(dlDir), []);
  } finally {
    await app.stop();
    await new Promise((r) => colabSrv.close(r));
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('Restarting local app resumes polling stored active Colab jobs automatically', async () => {
  // Finding #14
  const colab = await createMockColabServer('tok_resume_poll');
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colabidm-poll-'));
  const dataDir = path.join(tmp, 'data');
  const dlDir = path.join(tmp, 'downloads');

  // Pre-create a job on mock Colab first
  const created = await (await fetch(`${colab.baseUrl}/api/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok_resume_poll' },
    body: JSON.stringify({ url: 'https://example.com/a.mp4', filename: 'resumed-colab.mp4', preset: {} }),
  })).json();

  await fs.mkdir(dataDir, { recursive: true });
  await fs.writeFile(path.join(dataDir, 'config.json'), JSON.stringify({
    downloadDir: dlDir,
    defaultPreset: '1080p_balanced',
    connections: 4,
    connectionCode: colab.code,
    totalBytesSaved: 0,
    completedCount: 0,
  }));
  await fs.writeFile(path.join(dataDir, 'jobs.json'), JSON.stringify([{
    id: 'stored-colab-1',
    url: 'https://example.com/a.mp4',
    filename: 'resumed-colab.mp4',
    mode: 'colab',
    status: 'compressing',
    colabJobId: created.id,
  }]));

  const app = createAppServer({ dataDir, publicDir: tmp, port: 0, pollIntervalMs: 25 });
  const { baseUrl } = await app.start();
  try {
    const done = await waitForJob(baseUrl, 'stored-colab-1', (j) => j.status === 'completed');
    assert.equal(done.status, 'completed');
  } finally {
    await app.stop();
    await colab.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('Colab ready job uses external fast download_url and download_headers (e.g. Google Drive CDN) without leaking token', async () => {
  const cdnPayload = Buffer.alloc(128 * 1024, 0x77);
  let cdnRequests = 0;
  const cdnSrv = http.createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer gdrive_fast_token_xyz') {
      res.writeHead(401);
      res.end('Unauthorized');
      return;
    }
    cdnRequests += 1;
    const hdrs = { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': String(cdnPayload.length) };
    if (req.method === 'HEAD') {
      res.writeHead(200, hdrs);
      res.end();
      return;
    }
    res.writeHead(200, hdrs);
    res.end(cdnPayload);
  });
  await new Promise((r) => cdnSrv.listen(0, '127.0.0.1', r));
  const cdnUrl = `http://127.0.0.1:${cdnSrv.address().port}/drive/v3/files/abc123?alt=media`;

  let tunnelDownloadCalled = false;
  const colabSrv = http.createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer tok_cdn') {
      res.writeHead(401); res.end(); return;
    }
    const u = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && u.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', gpu: 'Tesla T4', nvenc: true, drive_mounted: true, free_disk_bytes: 1e10, active_jobs: 0 }));
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/jobs') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'cj_cdn_1', status: 'queued' }));
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/jobs/cj_cdn_1') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'cj_cdn_1',
        status: 'ready',
        stage_progress: 100,
        original_bytes: 500_000,
        output_bytes: cdnPayload.length,
        filename: 'fast-cdn.mp4',
        download_url: cdnUrl,
        download_headers: { Authorization: 'Bearer gdrive_fast_token_xyz' },
      }));
      return;
    }
    if (u.pathname.endsWith('/download')) {
      tunnelDownloadCalled = true;
      res.writeHead(500); res.end(); return;
    }
    if (req.method === 'DELETE') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ deleted: true }));
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => colabSrv.listen(0, '127.0.0.1', r));
  const colabPort = colabSrv.address().port;

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colabidm-cdn-'));
  const dlDir = path.join(tmp, 'downloads');
  const app = createAppServer({ dataDir: path.join(tmp, 'data'), publicDir: tmp, port: 0, pollIntervalMs: 25 });
  const { baseUrl } = await app.start();
  try {
    await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ downloadDir: dlDir }),
    });
    await fetch(`${baseUrl}/api/colab/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ connectionCode: `colabidm://http://127.0.0.1:${colabPort}#tok_cdn` }),
    });
    const cap = await fetch(`${baseUrl}/api/capture`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/big.mp4', mode: 'colab', presetId: '1080p_balanced' }),
    });
    const { job } = await cap.json();
    const done = await waitForJob(baseUrl, job.id, (j) => j.status === 'completed');
    assert.equal(tunnelDownloadCalled, false);
    assert.ok(cdnRequests >= 1);
    const bytes = await fs.readFile(done.filePath);
    assert.equal(bytes.equals(cdnPayload), true);

    const jobsJson = await (await fetch(`${baseUrl}/api/jobs`)).text();
    assert.equal(jobsJson.includes('gdrive_fast_token_xyz'), false);
  } finally {
    await app.stop();
    await new Promise((r) => colabSrv.close(r));
    await new Promise((r) => cdnSrv.close(r));
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('ColabClient summarizes HTML tunnel error pages instead of dumping raw HTML', async () => {
  const htmlSrv = http.createServer((_req, res) => {
    res.writeHead(502, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><html><head><title>This tunnel isn\'t connected</title></head><body><h1>This tunnel isn\'t connected</h1></body></html>');
  });
  await new Promise((r) => htmlSrv.listen(0, '127.0.0.1', r));
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colabidm-html-'));
  const app = createAppServer({ dataDir: tmp, publicDir: tmp, port: 0 });
  const { baseUrl } = await app.start();
  try {
    const res = await fetch(`${baseUrl}/api/colab/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ connectionCode: `colabidm://http://127.0.0.1:${htmlSrv.address().port}#tok12345` }),
    });
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.error.includes('<!doctype'), false);
    assert.match(body.error, /tunnel/i);
  } finally {
    await app.stop();
    await new Promise((r) => htmlSrv.close(r));
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('Auto-reconnect restores Colab connection automatically and Retry All Failed retries failed jobs', async () => {
  const colab = await createMockColabServer('fixed_tok_99');
  colab.setOffline(true);
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colabidm-autoreconn-'));
  const dataDir = path.join(tmp, 'data');
  const dlDir = path.join(tmp, 'downloads');

  await fs.mkdir(dataDir, { recursive: true });
  await fs.writeFile(path.join(dataDir, 'config.json'), JSON.stringify({
    downloadDir: dlDir,
    defaultPreset: '1080p_balanced',
    connections: 4,
    connectionCode: colab.code,
    colabNotebookUrl: 'https://colab.research.google.com/drive/test123',
    totalBytesSaved: 0,
    completedCount: 0,
  }));
  await fs.writeFile(path.join(dataDir, 'jobs.json'), JSON.stringify([{
    id: 'failed-job-1',
    url: 'https://example.com/a.mp4',
    filename: 'retry-me.mp4',
    mode: 'colab',
    preset: { id: '1080p_balanced', max_height: 1080, codec: 'h265', quality: 28, audio_bitrate: '96k', target_mb: null },
    status: 'failed',
    error: 'Colab disconnected',
  }]));

  const app = createAppServer({
    dataDir,
    publicDir: tmp,
    port: 0,
    pollIntervalMs: 25,
    reconnectIntervalMs: 40,
  });
  const { baseUrl } = await app.start();
  try {
    const initial = await (await fetch(`${baseUrl}/api/status`)).json();
    assert.equal(initial.colab.connected, false);
    assert.equal(initial.config.colabNotebookUrl, 'https://colab.research.google.com/drive/test123');

    // Bring Colab back online — local app must auto-reconnect without any manual Connect call!
    colab.setOffline(false);
    const deadline = Date.now() + 2000;
    let reconnected = false;
    while (Date.now() < deadline) {
      const st = await (await fetch(`${baseUrl}/api/status`)).json();
      if (st.colab.connected) {
        reconnected = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(reconnected, true, 'Expected background auto-reconnect to flip colab.connected=true');

    // Trigger Retry All Failed
    const retryRes = await fetch(`${baseUrl}/api/jobs/retry-failed`, { method: 'POST' });
    assert.equal(retryRes.status, 200);
    const retryData = await retryRes.json();
    assert.equal(retryData.retried, 1);

    const done = await waitForJob(baseUrl, 'failed-job-1', (j) => j.status === 'completed');
    assert.equal(done.status, 'completed');
  } finally {
    await app.stop();
    await colab.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('Universal file job auto-selects zstd_balanced, auto-unpacks .zst to exact original bytes, deletes .zst, and handles smart-skip', async () => {
  const originalCsv = Buffer.from('id,region,amount,notes\n1001,US-East,4299.50,ColabIDM-lossless-universal\n'.repeat(16000));
  const zstPayload = zlib.zstdCompressSync(originalCsv);
  assert.ok(zstPayload.length < originalCsv.length * 0.2);

  const raw7z = Buffer.from('7z\xbc\xaf\x27\x1c-already-compressed-randomish-bytes-9876543210');
  const receivedCreatePayloads = [];
  const deletedRemoteIds = [];
  let jobCounter = 0;

  const colabSrv = http.createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer tok_zstd') {
      res.writeHead(401); res.end(); return;
    }
    const u = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && u.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', gpu: 'Tesla T4', nvenc: true, drive_mounted: false, free_disk_bytes: 1e10, active_jobs: 0 }));
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/jobs') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      receivedCreatePayloads.push(body);
      const id = `zf_${++jobCounter}`;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id, status: 'queued' }));
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/jobs/zf_1') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'zf_1',
        job_type: 'file',
        compressed_encoding: 'zstd',
        status: 'ready',
        stage_progress: 100,
        original_bytes: originalCsv.length,
        output_bytes: zstPayload.length,
        filename: 'sales-2026.csv',
      }));
      return;
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && u.pathname === '/api/jobs/zf_1/download') {
      const hdrs = { 'Content-Type': 'application/zstd', 'Accept-Ranges': 'bytes', 'Content-Length': String(zstPayload.length) };
      res.writeHead(200, hdrs);
      res.end(req.method === 'HEAD' ? undefined : zstPayload);
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/jobs/zf_2') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'zf_2',
        job_type: 'file',
        compressed_encoding: null,
        status: 'ready',
        stage_progress: 100,
        original_bytes: raw7z.length,
        output_bytes: raw7z.length,
        filename: 'pack.7z',
      }));
      return;
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && u.pathname === '/api/jobs/zf_2/download') {
      const hdrs = { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Content-Length': String(raw7z.length) };
      res.writeHead(200, hdrs);
      res.end(req.method === 'HEAD' ? undefined : raw7z);
      return;
    }
    const dm = /^\/api\/jobs\/([^/]+)$/.exec(u.pathname);
    if (dm && req.method === 'DELETE') {
      deletedRemoteIds.push(dm[1]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ deleted: true }));
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => colabSrv.listen(0, '127.0.0.1', r));
  const colabPort = colabSrv.address().port;

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colabidm-univ-'));
  const dlDir = path.join(tmp, 'downloads');
  const app = createAppServer({ dataDir: path.join(tmp, 'data'), publicDir: tmp, port: 0, pollIntervalMs: 25 });
  const { baseUrl } = await app.start();

  try {
    await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ downloadDir: dlDir, connections: 4 }),
    });
    await fetch(`${baseUrl}/api/colab/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ connectionCode: `colabidm://http://127.0.0.1:${colabPort}#tok_zstd` }),
    });

    // 1. Capture general file URL WITHOUT presetId -> must auto-pick zstd_balanced & unpack .zst
    const cap1 = await fetch(`${baseUrl}/api/capture`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/exports/sales-2026.csv', mode: 'colab' }),
    });
    assert.equal(cap1.status, 201);
    const { job: job1 } = await cap1.json();
    assert.equal(job1.preset.id, 'zstd_balanced');
    assert.equal(job1.filename, 'sales-2026.csv');

    const done1 = await waitForJob(baseUrl, job1.id, (j) => j.status === 'completed');
    assert.equal(receivedCreatePayloads[0].job_type, 'file');
    assert.equal(path.basename(done1.filePath), 'sales-2026.csv');
    const restored = await fs.readFile(done1.filePath);
    assert.equal(restored.equals(originalCsv), true, 'Unpacked CSV must match original bytes bit-for-bit');
    assert.equal(done1.bytesSaved, originalCsv.length - zstPayload.length);
    const filesInDir1 = await fs.readdir(dlDir);
    assert.equal(filesInDir1.some((f) => f.endsWith('.zst')), false, 'Temp .zst must be deleted after unpacking');

    // 2. Capture already-compressed file (Colab smart-skips -> compressed_encoding: null)
    const cap2 = await fetch(`${baseUrl}/api/capture`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/pack.7z', mode: 'colab' }),
    });
    assert.equal(cap2.status, 201);
    const { job: job2 } = await cap2.json();
    const done2 = await waitForJob(baseUrl, job2.id, (j) => j.status === 'completed');
    assert.equal(path.basename(done2.filePath), 'pack.7z');
    assert.equal((await fs.readFile(done2.filePath)).equals(raw7z), true);

    const statusJson = await (await fetch(`${baseUrl}/api/status`)).json();
    assert.equal(statusJson.config.totalBytesSaved, originalCsv.length - zstPayload.length);
  } finally {
    await app.stop();
    await new Promise((r) => colabSrv.close(r));
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('Smart format-aware auto-routing handles PDF, Audio (.opus), and .tar.gz (zstd+gzip) end-to-end', async () => {
  const innerTar = Buffer.from('tar-file-payload-for-smart-archive-repack\n'.repeat(12000));
  const zstTarPayload = zlib.zstdCompressSync(innerTar);
  const pdfOut = Buffer.from('%PDF-1.4-compressed-ebook-bytes');
  const opusOut = Buffer.from('OggS-opus-audio-bytes');
  const createdPayloads = [];
  let seq = 0;

  const colabSrv = http.createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer tok_smart') {
      res.writeHead(401); res.end(); return;
    }
    const u = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && u.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', gpu: null, nvenc: false, drive_mounted: false, free_disk_bytes: 1e10, active_jobs: 0 }));
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/jobs') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      createdPayloads.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: `sf_${++seq}`, status: 'queued' }));
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/jobs/sf_1') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'sf_1', job_type: 'pdf', compressed_encoding: null, status: 'ready',
        stage_progress: 100, original_bytes: 500_000, output_bytes: pdfOut.length, filename: 'textbook.pdf',
      }));
      return;
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && u.pathname === '/api/jobs/sf_1/download') {
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Accept-Ranges': 'bytes', 'Content-Length': String(pdfOut.length) });
      res.end(req.method === 'HEAD' ? undefined : pdfOut);
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/jobs/sf_2') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'sf_2', job_type: 'audio', compressed_encoding: null, status: 'ready',
        stage_progress: 100, original_bytes: 400_000, output_bytes: opusOut.length, filename: 'lecture.opus',
      }));
      return;
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && u.pathname === '/api/jobs/sf_2/download') {
      res.writeHead(200, { 'Content-Type': 'audio/ogg', 'Accept-Ranges': 'bytes', 'Content-Length': String(opusOut.length) });
      res.end(req.method === 'HEAD' ? undefined : opusOut);
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/jobs/sf_3') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'sf_3', job_type: 'archive', compressed_encoding: 'zstd+gzip', status: 'ready',
        stage_progress: 100, original_bytes: innerTar.length, output_bytes: zstTarPayload.length, filename: 'backup.tar.gz',
      }));
      return;
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && u.pathname === '/api/jobs/sf_3/download') {
      res.writeHead(200, { 'Content-Type': 'application/zstd', 'Accept-Ranges': 'bytes', 'Content-Length': String(zstTarPayload.length) });
      res.end(req.method === 'HEAD' ? undefined : zstTarPayload);
      return;
    }
    if (req.method === 'DELETE') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ deleted: true }));
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => colabSrv.listen(0, '127.0.0.1', r));
  const colabPort = colabSrv.address().port;

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colabidm-smart-'));
  const dlDir = path.join(tmp, 'downloads');
  const app = createAppServer({ dataDir: path.join(tmp, 'data'), publicDir: tmp, port: 0, pollIntervalMs: 25 });
  const { baseUrl } = await app.start();

  try {
    await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ downloadDir: dlDir }),
    });
    await fetch(`${baseUrl}/api/colab/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ connectionCode: `colabidm://http://127.0.0.1:${colabPort}#tok_smart` }),
    });

    // 1. PDF auto-route
    const r1 = await (await fetch(`${baseUrl}/api/capture`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/textbook.pdf', mode: 'colab' }),
    })).json();
    assert.equal(r1.job.preset.id, 'pdf_ebook');
    const d1 = await waitForJob(baseUrl, r1.job.id, (j) => j.status === 'completed');
    assert.equal(path.basename(d1.filePath), 'textbook.pdf');
    assert.equal(createdPayloads[0].job_type, 'pdf');

    // 2. Audio auto-route (.wav -> .opus)
    const r2 = await (await fetch(`${baseUrl}/api/capture`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/lecture.wav', mode: 'colab' }),
    })).json();
    assert.equal(r2.job.preset.id, 'audio_opus_64k');
    const d2 = await waitForJob(baseUrl, r2.job.id, (j) => j.status === 'completed');
    assert.equal(path.basename(d2.filePath), 'lecture.opus');
    assert.equal(createdPayloads[1].job_type, 'audio');

    // 3. Archive auto-route (.tar.gz with zstd+gzip unpack)
    const r3 = await (await fetch(`${baseUrl}/api/capture`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/backup.tar.gz', mode: 'colab' }),
    })).json();
    assert.equal(r3.job.preset.id, 'archive_zstd_repack');
    const d3 = await waitForJob(baseUrl, r3.job.id, (j) => j.status === 'completed');
    assert.equal(path.basename(d3.filePath), 'backup.tar.gz');
    assert.equal(createdPayloads[2].job_type, 'archive');
    const restoredGz = await fs.readFile(d3.filePath);
    assert.equal(zlib.gunzipSync(restoredGz).equals(innerTar), true, 'Restored .tar.gz must decompress to exact inner tar');
  } finally {
    await app.stop();
    await new Promise((r) => colabSrv.close(r));
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('POST /api/probe previews direct file size and Colab playlists, and /api/capture-playlist saves into a dedicated folder', async () => {
  const directBuf = Buffer.alloc(1024 * 1024, 0x25);
  const directSrv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': String(directBuf.length) });
    res.end(req.method === 'HEAD' ? undefined : directBuf);
  });
  await new Promise((r) => directSrv.listen(0, '127.0.0.1', r));
  const directPort = directSrv.address().port;

  const opusPayload = Buffer.from('OggS-lecture-audio-only-bytes');
  const colabJobs = new Map();
  let seq = 0;

  const colabSrv = http.createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer tok_pl') {
      res.writeHead(401); res.end(); return;
    }
    const u = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && u.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', gpu: 'Tesla T4', nvenc: true, drive_mounted: false, free_disk_bytes: 1e10, active_jobs: 0 }));
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/probe') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        kind: 'playlist',
        title: 'MIT 18.06: Linear Algebra',
        count: 2,
        entries: [
          { index: 1, title: 'Lecture 1', url: 'https://www.youtube.com/watch?v=lec1', duration_sec: 3000 },
          { index: 2, title: 'Lecture 2', url: 'https://www.youtube.com/watch?v=lec2', duration_sec: 3200 },
        ],
      }));
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/jobs') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const id = `pl_${++seq}`;
      colabJobs.set(id, { id, filename: body.filename.replace(/\.[^.]+$/, '') + '.opus' });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id, status: 'queued' }));
      return;
    }
    const gm = /^\/api\/jobs\/([^/]+)$/.exec(u.pathname);
    if (gm && req.method === 'GET') {
      const j = colabJobs.get(gm[1]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: j.id, job_type: 'video_audio', compressed_encoding: null, status: 'ready',
        stage_progress: 100, original_bytes: 500_000, output_bytes: opusPayload.length, filename: j.filename,
      }));
      return;
    }
    if (gm && req.method === 'DELETE') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ deleted: true }));
      return;
    }
    const dm = /^\/api\/jobs\/([^/]+)\/download$/.exec(u.pathname);
    if (dm && (req.method === 'GET' || req.method === 'HEAD')) {
      res.writeHead(200, { 'Content-Type': 'audio/ogg', 'Accept-Ranges': 'bytes', 'Content-Length': String(opusPayload.length) });
      res.end(req.method === 'HEAD' ? undefined : opusPayload);
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => colabSrv.listen(0, '127.0.0.1', r));
  const colabPort = colabSrv.address().port;

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colabidm-pl-'));
  const dlDir = path.join(tmp, 'downloads');
  const app = createAppServer({ dataDir: path.join(tmp, 'data'), publicDir: tmp, port: 0, pollIntervalMs: 25 });
  const { baseUrl } = await app.start();

  try {
    await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ downloadDir: dlDir }),
    });
    await fetch(`${baseUrl}/api/colab/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ connectionCode: `colabidm://http://127.0.0.1:${colabPort}#tok_pl` }),
    });

    // 1. Direct file probe (local HEAD)
    const p1 = await (await fetch(`${baseUrl}/api/probe`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `http://127.0.0.1:${directPort}/book.pdf` }),
    })).json();
    assert.equal(p1.kind, 'single');
    assert.equal(p1.sizeBytes, directBuf.length);
    assert.equal(p1.recommendedPresetId, 'pdf_ebook');
    assert.ok(p1.estimatedBytes > 0 && p1.estimatedBytes < directBuf.length);

    // 2. Playlist probe via Colab
    const p2 = await (await fetch(`${baseUrl}/api/probe`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://www.youtube.com/playlist?list=PL_MIT1806' }),
    })).json();
    assert.equal(p2.kind, 'playlist');
    assert.equal(p2.count, 2);
    assert.equal(p2.folderName, 'MIT 18.06_ Linear Algebra');

    // 3. Queue entire playlist into its dedicated folder with video_audio_48k
    const capRes = await fetch(`${baseUrl}/api/capture-playlist`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        playlistTitle: p2.title,
        entries: p2.entries,
        presetId: 'video_audio_48k',
      }),
    });
    assert.equal(capRes.status, 201);
    const { folderName, jobs: queuedJobs } = await capRes.json();
    assert.equal(folderName, 'MIT 18.06_ Linear Algebra');
    assert.equal(queuedJobs.length, 2);

    const d1 = await waitForJob(baseUrl, queuedJobs[0].id, (j) => j.status === 'completed');
    const d2 = await waitForJob(baseUrl, queuedJobs[1].id, (j) => j.status === 'completed');
    const expectedFolder = path.join(dlDir, 'MIT 18.06_ Linear Algebra');
    assert.equal(path.dirname(d1.filePath), expectedFolder);
    assert.equal(path.dirname(d2.filePath), expectedFolder);
    assert.match(path.basename(d1.filePath), /^01 - Lecture 1\.opus$/);
    assert.match(path.basename(d2.filePath), /^02 - Lecture 2\.opus$/);
  } finally {
    await app.stop();
    await new Promise((r) => colabSrv.close(r));
    await new Promise((r) => directSrv.close(r));
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
