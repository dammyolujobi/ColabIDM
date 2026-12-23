import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { SegmentedDownloader } from '../src/downloader.js';

function createPayload(sizeBytes) {
  const buf = Buffer.alloc(sizeBytes);
  for (let i = 0; i < sizeBytes; i += 4) {
    buf.writeUInt32BE((i * 2654435761) >>> 0, i);
  }
  return buf;
}

function startFileServer(payload, options = {}) {
  const {
    supportRanges = true,
    requireAuth = null,
    throttleMs = 0,
    chunkSize = 64 * 1024,
    failRangeCount = new Map(),
  } = options;

  const stats = {
    rangeRequests: [],
    maxConcurrent: 0,
    currentConcurrent: 0,
    authSeen: [],
  };

  const server = http.createServer((req, res) => {
    if (requireAuth && req.headers.authorization !== requireAuth) {
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      res.end('Unauthorized');
      return;
    }
    if (req.headers.authorization) {
      stats.authSeen.push(req.headers.authorization);
    }

    if (req.method === 'HEAD') {
      const headers = {
        'Content-Length': String(payload.length),
        'Content-Type': 'video/mp4',
      };
      if (supportRanges) {
        headers['Accept-Ranges'] = 'bytes';
      }
      res.writeHead(200, headers);
      res.end();
      return;
    }

    stats.currentConcurrent += 1;
    if (stats.currentConcurrent > stats.maxConcurrent) {
      stats.maxConcurrent = stats.currentConcurrent;
    }

    const done = () => {
      stats.currentConcurrent = Math.max(0, stats.currentConcurrent - 1);
    };
    res.on('close', done);

    const rangeHeader = req.headers.range;
    let start = 0;
    let end = payload.length - 1;
    let statusCode = 200;
    const headers = { 'Content-Type': 'video/mp4' };

    if (supportRanges && rangeHeader) {
      const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
      if (match) {
        start = Number(match[1]);
        end = match[2] ? Number(match[2]) : payload.length - 1;
        statusCode = 206;
        headers['Accept-Ranges'] = 'bytes';
        headers['Content-Range'] = `bytes ${start}-${end}/${payload.length}`;
        stats.rangeRequests.push({ start, end });
      }
    }

    const slice = payload.subarray(start, end + 1);
    headers['Content-Length'] = String(slice.length);

    // Optional intentional failure on specific range start
    const failRemaining = failRangeCount.get(start) || 0;
    if (failRemaining > 0) {
      failRangeCount.set(start, failRemaining - 1);
      res.writeHead(statusCode, headers);
      res.write(slice.subarray(0, Math.min(16384, slice.length)));
      setTimeout(() => req.socket.destroy(), 15);
      return;
    }

    res.writeHead(statusCode, headers);
    let offset = 0;
    const pushNext = () => {
      if (res.destroyed || req.destroyed) return;
      if (offset >= slice.length) {
        res.end();
        return;
      }
      const nextEnd = Math.min(offset + chunkSize, slice.length);
      res.write(slice.subarray(offset, nextEnd));
      offset = nextEnd;
      if (throttleMs > 0) {
        setTimeout(pushNext, throttleMs);
      } else {
        setImmediate(pushNext);
      }
    };
    pushNext();
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}/video.mp4`,
        stats,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test('SegmentedDownloader downloads 4 MB using 8 concurrent Range requests and cleans up temp files', async () => {
  const payload = createPayload(4 * 1024 * 1024);
  const srv = await startFileServer(payload, {
    supportRanges: true,
    requireAuth: 'Bearer secret123',
    throttleMs: 5,
  });
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colabidm-dl-'));

  try {
    const dl = new SegmentedDownloader();
    const result = await dl.start({
      id: 'job-1',
      url: srv.url,
      destDir: tmp,
      filename: 'test-4k.mp4',
      headers: { Authorization: 'Bearer secret123' },
      connections: 8,
    });

    assert.equal(result.totalBytes, payload.length);
    assert.ok(srv.stats.rangeRequests.length >= 8, `Expected >=8 range requests, got ${srv.stats.rangeRequests.length}`);
    assert.ok(srv.stats.maxConcurrent >= 2, `Expected concurrent requests, got max ${srv.stats.maxConcurrent}`);

    const written = await fs.readFile(result.filePath);
    assert.equal(
      crypto.createHash('sha256').update(written).digest('hex'),
      crypto.createHash('sha256').update(payload).digest('hex'),
    );

    const files = await fs.readdir(tmp);
    assert.deepEqual(files, ['test-4k.mp4']);
  } finally {
    await srv.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('SegmentedDownloader pauses and resumes cleanly across fresh instances without re-downloading finished bytes', async () => {
  const payload = createPayload(4 * 1024 * 1024);
  const srv = await startFileServer(payload, {
    supportRanges: true,
    throttleMs: 12,
    chunkSize: 32 * 1024,
  });
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colabidm-resume-'));

  try {
    const dl1 = new SegmentedDownloader();
    let pausedOnce = false;
    const firstRun = dl1.start({
      id: 'job-resume',
      url: srv.url,
      destDir: tmp,
      filename: 'resumable.mp4',
      connections: 4,
    });

    dl1.on('progress', async (p) => {
      if (!pausedOnce && p.downloadedBytes >= 512 * 1024) {
        pausedOnce = true;
        await dl1.pause('job-resume');
      }
    });

    await assert.rejects(firstRun, /paused/i);
    const statePath = path.join(tmp, 'resumable.mp4.colabidm.json');
    const savedState = JSON.parse(await fs.readFile(statePath, 'utf8'));
    const bytesBeforeResume = savedState.segments.reduce((acc, s) => acc + (s.current - s.start), 0);
    assert.ok(bytesBeforeResume > 0 && bytesBeforeResume < payload.length);

    const requestsBeforeResume = srv.stats.rangeRequests.length;

    // Simulate app restart with a brand new SegmentedDownloader instance
    const dl2 = new SegmentedDownloader();
    const res = await dl2.resume('job-resume', { statePath });
    assert.equal(res.totalBytes, payload.length);

    // Every resumed request must start at or after the persisted segment offset (never restarting from 0 if >0)
    const resumedRequests = srv.stats.rangeRequests.slice(requestsBeforeResume);
    assert.ok(resumedRequests.length > 0);
    const anyRestartedCompletedOffset = resumedRequests.some((r) =>
      savedState.segments.some((s) => s.current > s.start && r.start < s.current && r.end === s.end),
    );
    assert.equal(anyRestartedCompletedOffset, false);

    const written = await fs.readFile(res.filePath);
    assert.equal(
      crypto.createHash('sha256').update(written).digest('hex'),
      crypto.createHash('sha256').update(payload).digest('hex'),
    );
  } finally {
    await srv.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('SegmentedDownloader retries flaky dropped segments with backoff and finishes intact', async () => {
  const payload = createPayload(3 * 1024 * 1024);
  const segSize = Math.ceil(payload.length / 4);
  const failMap = new Map([[segSize, 2]]);
  const srv = await startFileServer(payload, {
    supportRanges: true,
    failRangeCount: failMap,
  });
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colabidm-retry-'));

  try {
    const dl = new SegmentedDownloader();
    const result = await dl.start({
      id: 'job-retry',
      url: srv.url,
      destDir: tmp,
      filename: 'flaky.mp4',
      connections: 4,
      maxRetries: 5,
      retryDelayMs: 15,
    });

    const written = await fs.readFile(result.filePath);
    assert.equal(
      crypto.createHash('sha256').update(written).digest('hex'),
      crypto.createHash('sha256').update(payload).digest('hex'),
    );
  } finally {
    await srv.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('SegmentedDownloader falls back to single stream when server does not support Range requests', async () => {
  const payload = createPayload(256 * 1024);
  const srv = await startFileServer(payload, { supportRanges: false });
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colabidm-single-'));

  try {
    const dl = new SegmentedDownloader();
    const result = await dl.start({
      id: 'job-single',
      url: srv.url,
      destDir: tmp,
      filename: 'small.mp4',
      connections: 8,
    });
    assert.equal(result.totalBytes, payload.length);
    const written = await fs.readFile(result.filePath);
    assert.equal(written.equals(payload), true);
  } finally {
    await srv.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('SegmentedDownloader cancel cleans up .part and .colabidm.json files', async () => {
  const payload = createPayload(4 * 1024 * 1024);
  const srv = await startFileServer(payload, { supportRanges: true, throttleMs: 25, chunkSize: 16 * 1024 });
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colabidm-cancel-'));

  try {
    const dl = new SegmentedDownloader();
    let cancelled = false;
    const run = dl.start({
      id: 'job-cancel',
      url: srv.url,
      destDir: tmp,
      filename: 'cancelled.mp4',
      connections: 4,
    });

    dl.on('progress', async (p) => {
      if (!cancelled && p.downloadedBytes > 0) {
        cancelled = true;
        await dl.cancel('job-cancel');
      }
    });

    await assert.rejects(run, /cancel/i);
    const files = await fs.readdir(tmp);
    assert.deepEqual(files, []);
  } finally {
    await srv.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('SegmentedDownloader emits started event with statePath immediately', async () => {
  // Finding #2 (part A)
  const payload = createPayload(256 * 1024);
  const srv = await startFileServer(payload, { supportRanges: true });
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colabidm-started-'));
  try {
    const dl = new SegmentedDownloader();
    let startedEvent = null;
    dl.on('started', (ev) => { startedEvent = ev; });
    await dl.start({ id: 'job-started', url: srv.url, destDir: tmp, filename: 's.mp4', connections: 2 });
    assert.ok(startedEvent?.statePath?.endsWith('.colabidm.json'));
  } finally {
    await srv.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('SegmentedDownloader resets offset to 0 when retrying a non-Range server', async () => {
  // Finding #3
  const payload = createPayload(512 * 1024);
  let attempts = 0;
  const server = http.createServer((req, res) => {
    if (req.method === 'HEAD' || req.headers.range) {
      res.writeHead(200, { 'Content-Length': String(payload.length), 'Content-Type': 'video/mp4' });
      res.end();
      return;
    }
    attempts += 1;
    res.writeHead(200, { 'Content-Length': String(payload.length), 'Content-Type': 'video/mp4' });
    if (attempts === 1) {
      res.write(payload.subarray(0, 64 * 1024));
      setTimeout(() => req.socket.destroy(), 60);
      return;
    }
    res.end(payload);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/nonrange.mp4`;
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colabidm-nonrange-'));
  try {
    const dl = new SegmentedDownloader();
    const res = await dl.start({
      id: 'job-nonrange',
      url,
      destDir: tmp,
      filename: 'nonrange.mp4',
      connections: 4,
      maxRetries: 3,
      retryDelayMs: 15,
    });
    const written = await fs.readFile(res.filePath);
    assert.equal(written.equals(payload), true);
  } finally {
    await new Promise((r) => server.close(r));
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('SegmentedDownloader resume with empty headers object preserves saved headers', async () => {
  // Finding #4 (part A)
  const payload = createPayload(3 * 1024 * 1024);
  const seenReferers = [];
  const srv = http.createServer((req, res) => {
    if (req.headers.referer) seenReferers.push(req.headers.referer);
    if (req.headers.referer !== 'https://origin.test/page') {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'Content-Length': String(payload.length), 'Accept-Ranges': 'bytes' });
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
      setTimeout(next, 8);
    };
    next();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}/protected.mp4`;
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colabidm-hdr-'));
  try {
    const dl = new SegmentedDownloader();
    let paused = false;
    const p1 = dl.start({
      id: 'job-hdr',
      url,
      destDir: tmp,
      filename: 'protected.mp4',
      headers: { Referer: 'https://origin.test/page' },
      connections: 2,
    });
    dl.on('progress', async (p) => {
      if (!paused && p.downloadedBytes >= 128 * 1024) {
        paused = true;
        await dl.pause('job-hdr');
      }
    });
    await assert.rejects(p1, /paused/i);
    const statePath = path.join(tmp, 'protected.mp4.colabidm.json');
    const res = await dl.resume('job-hdr', { statePath, headers: {}, retryDelayMs: 15 });
    assert.equal(res.totalBytes, payload.length);
  } finally {
    await new Promise((r) => srv.close(r));
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('SegmentedDownloader cancel aborts an in-flight probeRemote cleanly', async () => {
  // Finding #15
  let headTimer;
  const srv = http.createServer((req, res) => {
    headTimer = setTimeout(() => {
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Length': '1024', 'Accept-Ranges': 'bytes' });
        res.end();
      }
    }, 500);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}/slow-probe.mp4`;
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colabidm-probe-'));
  try {
    const dl = new SegmentedDownloader();
    const run = dl.start({ id: 'job-probe', url, destDir: tmp, filename: 'slow.mp4', connections: 2 });
    setTimeout(() => dl.cancel('job-probe'), 40);
    await assert.rejects(run, /cancel/i);
    const files = await fs.readdir(tmp);
    assert.deepEqual(files, []);
  } finally {
    clearTimeout(headTimer);
    await new Promise((r) => srv.close(r));
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
