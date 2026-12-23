import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getUniqueFilePath, sanitizeFilename } from './presets.js';

const MIN_SPLIT_BYTES = 2 * 1024 * 1024;
const STATE_SAVE_INTERVAL_MS = 500;
const PROGRESS_EMIT_INTERVAL_MS = 120;

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function clampConnections(n) {
  const val = Number(n);
  if (!Number.isFinite(val)) return 8;
  return Math.max(1, Math.min(16, Math.round(val)));
}

async function atomicWriteJson(filePath, data) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
  await fs.rename(tmp, filePath);
}

async function probeRemote(url, headers = {}, signal) {
  let totalBytes = 0;
  let acceptRanges = false;

  try {
    const headRes = await fetch(url, {
      method: 'HEAD',
      headers,
      redirect: 'follow',
      signal,
    });
    if (headRes.ok) {
      const cl = Number(headRes.headers.get('content-length') || 0);
      if (Number.isFinite(cl) && cl > 0) totalBytes = cl;
      const ar = (headRes.headers.get('accept-ranges') || '').toLowerCase();
      if (ar.includes('bytes')) acceptRanges = true;
    }
  } catch (err) {
    if (signal?.aborted) throw err;
  }

  if (totalBytes <= 0 || !acceptRanges) {
    const probeController = new AbortController();
    const onOuterAbort = () => probeController.abort();
    signal?.addEventListener('abort', onOuterAbort, { once: true });
    try {
      const rangeRes = await fetch(url, {
        method: 'GET',
        headers: { ...headers, Range: 'bytes=0-0' },
        redirect: 'follow',
        signal: probeController.signal,
      });
      if (rangeRes.status === 206) {
        acceptRanges = true;
        const cr = rangeRes.headers.get('content-range') || '';
        const match = /\/(\d+)$/.exec(cr);
        if (match) totalBytes = Number(match[1]);
      } else if (rangeRes.ok) {
        const cl = Number(rangeRes.headers.get('content-length') || 0);
        if (Number.isFinite(cl) && cl > 0) totalBytes = cl;
      } else if (!rangeRes.ok && totalBytes <= 0) {
        throw new Error(`HTTP ${rangeRes.status} while probing download URL`);
      }
      probeController.abort();
      await rangeRes.body?.cancel().catch(() => {});
    } catch (err) {
      if (signal?.aborted) throw err;
      if (err.name !== 'AbortError' && totalBytes <= 0) throw err;
    } finally {
      signal?.removeEventListener('abort', onOuterAbort);
    }
  }

  return { totalBytes, acceptRanges };
}

function buildSegments(totalBytes, acceptRanges, connections) {
  const count = acceptRanges && totalBytes >= MIN_SPLIT_BYTES
    ? clampConnections(connections)
    : 1;

  if (count === 1) {
    return [{
      index: 0,
      start: 0,
      end: totalBytes > 0 ? totalBytes - 1 : -1,
      current: 0,
      status: 'pending',
    }];
  }

  const chunkSize = Math.ceil(totalBytes / count);
  const segments = [];
  for (let i = 0; i < count; i += 1) {
    const start = i * chunkSize;
    if (start >= totalBytes) break;
    const end = Math.min(totalBytes - 1, start + chunkSize - 1);
    segments.push({
      index: i,
      start,
      end,
      current: start,
      status: 'pending',
    });
  }
  return segments;
}

export class SegmentedDownloader extends EventEmitter {
  constructor() {
    super();
    this.active = new Map();
    this.probing = new Map();
    this.reservedPaths = new Set();
    this.knownStatePaths = new Map();
  }

  async start(opts) {
    const {
      id,
      url,
      destDir,
      filename,
      headers = {},
      connections = 8,
      maxRetries = 5,
      retryDelayMs = 500,
    } = opts;

    if (!id || !url || !destDir) {
      throw new Error('id, url, and destDir are required');
    }

    await fs.mkdir(destDir, { recursive: true });
    const safeName = sanitizeFilename(filename || 'video.mp4');
    const finalPath = await getUniqueFilePath(destDir, safeName, this.reservedPaths);
    const reservedKey = finalPath.toLowerCase();
    this.reservedPaths.add(reservedKey);

    const partPath = `${finalPath}.part`;
    const statePath = `${finalPath}.colabidm.json`;

    const probeCtrl = new AbortController();
    const probeEntry = { controller: probeCtrl, controlState: 'running' };
    this.probing.set(id, probeEntry);

    let probe;
    try {
      probe = await probeRemote(url, headers, probeCtrl.signal);
      if (probeEntry.controlState === 'cancelled') {
        throw new Error('Download cancelled');
      }
      if (probeEntry.controlState === 'paused') {
        throw new Error('Download paused');
      }
    } catch (err) {
      this.reservedPaths.delete(reservedKey);
      if (probeEntry.controlState === 'cancelled') {
        throw new Error('Download cancelled');
      }
      if (probeEntry.controlState === 'paused') {
        throw new Error('Download paused');
      }
      throw err;
    } finally {
      this.probing.delete(id);
    }

    const segments = buildSegments(probe.totalBytes, probe.acceptRanges, connections);

    const state = {
      id,
      url,
      finalPath,
      partPath,
      statePath,
      totalBytes: probe.totalBytes,
      acceptRanges: probe.acceptRanges,
      headers,
      connections: segments.length,
      segments,
    };

    this.knownStatePaths.set(id, statePath);
    await atomicWriteJson(statePath, state);
    this.emit('started', { id, statePath, finalPath, totalBytes: probe.totalBytes });
    return this._runTask(state, { maxRetries, retryDelayMs });
  }

  async resume(id, opts = {}) {
    const statePath = opts.statePath || this.knownStatePaths.get(id);
    if (!statePath) {
      throw new Error(`No saved download state found for job ${id}`);
    }
    const raw = await fs.readFile(statePath, 'utf8');
    const state = JSON.parse(raw);
    if (opts.url) state.url = opts.url;
    if (opts.headers && Object.keys(opts.headers).length > 0) {
      state.headers = { ...(state.headers || {}), ...opts.headers };
    }
    state.statePath = statePath;
    this.knownStatePaths.set(id, statePath);
    this.reservedPaths.add(state.finalPath.toLowerCase());

    // If server doesn't support ranges, restart from 0 cleanly
    if (!state.acceptRanges) {
      state.segments = [{
        index: 0,
        start: 0,
        end: state.totalBytes > 0 ? state.totalBytes - 1 : -1,
        current: 0,
        status: 'pending',
      }];
    }

    this.emit('started', { id, statePath, finalPath: state.finalPath, totalBytes: state.totalBytes });
    return this._runTask(state, {
      maxRetries: opts.maxRetries ?? 5,
      retryDelayMs: opts.retryDelayMs ?? 500,
    });
  }

  async pause(id) {
    const probeEntry = this.probing.get(id);
    if (probeEntry) {
      probeEntry.controlState = 'paused';
      probeEntry.controller.abort();
      return;
    }
    const task = this.active.get(id);
    if (!task) return;
    task.controlState = 'paused';
    task.controller.abort();
    await task.settled;
  }

  async cancel(id) {
    const probeEntry = this.probing.get(id);
    if (probeEntry) {
      probeEntry.controlState = 'cancelled';
      probeEntry.controller.abort();
      this.knownStatePaths.delete(id);
      return;
    }
    const task = this.active.get(id);
    if (task) {
      task.controlState = 'cancelled';
      task.controller.abort();
      await task.settled;
    } else {
      const statePath = this.knownStatePaths.get(id);
      if (statePath) {
        try {
          const state = JSON.parse(await fs.readFile(statePath, 'utf8'));
          await fs.rm(state.partPath, { force: true });
        } catch {
          // Ignore missing state/part
        }
        await fs.rm(statePath, { force: true });
      }
    }
    this.knownStatePaths.delete(id);
  }

  getProgress(id) {
    const task = this.active.get(id);
    if (!task) return null;
    return this._computeProgress(task);
  }

  _computeProgress(task) {
    const downloadedBytes = task.state.segments.reduce(
      (sum, seg) => sum + Math.max(0, seg.current - seg.start),
      0,
    );
    const totalBytes = task.state.totalBytes;
    const now = Date.now();
    const dtSec = Math.max(0.1, (now - task.speedWindowStart) / 1000);
    const dBytes = Math.max(0, downloadedBytes - task.speedWindowBytes);
    const speedBps = Math.round(dBytes / dtSec);

    if (now - task.speedWindowStart >= 2000) {
      task.speedWindowStart = now;
      task.speedWindowBytes = downloadedBytes;
    }

    const remaining = totalBytes > 0 ? Math.max(0, totalBytes - downloadedBytes) : 0;
    const etaSeconds = speedBps > 0 && totalBytes > 0 ? Math.ceil(remaining / speedBps) : null;

    return {
      downloadedBytes,
      totalBytes,
      speedBps,
      etaSeconds,
      segments: task.state.segments.map((s) => ({
        index: s.index,
        start: s.start,
        end: s.end,
        current: s.current,
        status: s.status,
      })),
    };
  }

  async _runTask(state, { maxRetries, retryDelayMs }) {
    const controller = new AbortController();
    let resolveSettled;
    const settled = new Promise((r) => {
      resolveSettled = r;
    });

    const initialDownloaded = state.segments.reduce(
      (sum, s) => sum + Math.max(0, s.current - s.start),
      0,
    );

    const task = {
      state,
      controller,
      controlState: 'running',
      settled,
      speedWindowStart: Date.now(),
      speedWindowBytes: initialDownloaded,
      lastEmitAt: 0,
      lastSaveAt: 0,
      saving: Promise.resolve(),
    };

    this.active.set(state.id, task);

    let fileHandle;
    try {
      await fs.mkdir(path.dirname(state.partPath), { recursive: true });
      let openFlags = 'w+';
      try {
        await fs.access(state.partPath);
        if (initialDownloaded > 0 && state.acceptRanges) {
          openFlags = 'r+';
        }
      } catch {
        openFlags = 'w+';
      }
      fileHandle = await fs.open(state.partPath, openFlags);

      const persistState = (force = false) => {
        const now = Date.now();
        if (!force && now - task.lastSaveAt < STATE_SAVE_INTERVAL_MS) return;
        task.lastSaveAt = now;
        const snap = JSON.parse(JSON.stringify(state));
        task.saving = task.saving.then(
          () => atomicWriteJson(state.statePath, snap).catch(() => {}),
          () => atomicWriteJson(state.statePath, snap).catch(() => {}),
        );
      };

      const emitProgress = (force = false) => {
        const now = Date.now();
        if (!force && now - task.lastEmitAt < PROGRESS_EMIT_INTERVAL_MS) return;
        task.lastEmitAt = now;
        this.emit('progress', { id: state.id, ...this._computeProgress(task) });
      };

      const downloadSegment = async (seg) => {
        if (seg.end >= 0 && seg.current > seg.end) {
          seg.status = 'done';
          return;
        }

        for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
          if (task.controlState !== 'running') return;
          seg.status = 'downloading';
          try {
            const reqHeaders = { ...state.headers };
            const useRange = state.acceptRanges && seg.end >= 0;
            if (useRange) {
              reqHeaders.Range = `bytes=${seg.current}-${seg.end}`;
            }

            const res = await fetch(state.url, {
              method: 'GET',
              headers: reqHeaders,
              redirect: 'follow',
              signal: controller.signal,
            });

            if (useRange && res.status !== 206 && !(seg.start === 0 && seg.current === 0 && res.status === 200)) {
              throw new Error(`Expected 206 Partial Content for segment ${seg.index}, got HTTP ${res.status}`);
            }
            if (!useRange && !res.ok) {
              throw new Error(`HTTP ${res.status} downloading segment ${seg.index}`);
            }
            if (!res.body) {
              throw new Error(`Empty response body for segment ${seg.index}`);
            }

            // On non-Range retries (or 200 full-body response), server starts at byte 0:
            // reset cursor and truncate so retries never corrupt .part.
            if (!useRange || res.status === 200) {
              seg.current = 0;
              if (state.segments.length === 1) {
                await fileHandle.truncate(0);
              }
            }

            const reader = res.body.getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (task.controlState !== 'running') {
                await reader.cancel().catch(() => {});
                return;
              }
              let buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
              if (seg.end >= 0) {
                const maxAllowed = seg.end - seg.current + 1;
                if (maxAllowed <= 0) {
                  await reader.cancel().catch(() => {});
                  break;
                }
                if (buf.length > maxAllowed) {
                  buf = buf.subarray(0, maxAllowed);
                }
              }
              await fileHandle.write(buf, 0, buf.length, seg.current);
              seg.current += buf.length;
              persistState(false);
              emitProgress(false);
            }

            if (seg.end >= 0 && seg.current <= seg.end) {
              throw new Error(
                `Premature EOF on segment ${seg.index}: got ${seg.current - seg.start}/${seg.end - seg.start + 1} bytes`,
              );
            }

            seg.status = 'done';
            persistState(false);
            emitProgress(true);
            return;
          } catch (err) {
            if (task.controlState !== 'running') return;
            if (attempt >= maxRetries) {
              seg.status = 'error';
              throw err;
            }
            seg.status = 'retrying';
            const backoff = retryDelayMs * (2 ** attempt);
            await sleep(backoff, controller.signal);
          }
        }
      };

      const results = await Promise.allSettled(state.segments.map((seg) => downloadSegment(seg)));

      // Close handle cleanly before any rename or delete (critical on Windows)
      await fileHandle.close();
      fileHandle = null;

      if (task.controlState === 'paused') {
        persistState(true);
        await task.saving;
        this.emit('paused', { id: state.id, statePath: state.statePath });
        throw new Error('Download paused');
      }

      if (task.controlState === 'cancelled') {
        await task.saving;
        await fs.rm(state.partPath, { force: true });
        await fs.rm(state.statePath, { force: true });
        throw new Error('Download cancelled');
      }

      const firstRejected = results.find((r) => r.status === 'rejected');
      if (firstRejected) {
        persistState(true);
        await task.saving;
        const err = firstRejected.reason instanceof Error
          ? firstRejected.reason
          : new Error(String(firstRejected.reason));
        if (this.listenerCount('error') > 0) {
          this.emit('error', { id: state.id, error: err.message });
        }
        throw err;
      }

      const totalDownloaded = state.segments.reduce(
        (sum, seg) => sum + Math.max(0, seg.current - seg.start),
        0,
      );
      if (state.totalBytes > 0 && totalDownloaded !== state.totalBytes) {
        persistState(true);
        await task.saving;
        throw new Error(`Byte verification failed: expected ${state.totalBytes}, got ${totalDownloaded}`);
      }

      await task.saving;
      let targetPath = state.finalPath;
      try {
        await fs.access(targetPath);
        targetPath = await getUniqueFilePath(path.dirname(state.finalPath), path.basename(state.finalPath));
      } catch {
        // Target path is free
      }
      await fs.rename(state.partPath, targetPath);
      await fs.rm(state.statePath, { force: true });
      this.knownStatePaths.delete(state.id);

      const finalResult = { filePath: targetPath, totalBytes: totalDownloaded };
      this.emit('complete', { id: state.id, ...finalResult });
      return finalResult;
    } finally {
      if (fileHandle) {
        await fileHandle.close().catch(() => {});
      }
      this.active.delete(state.id);
      this.reservedPaths.delete(state.finalPath.toLowerCase());
      resolveSettled();
    }
  }
}
