import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { PRESETS } from './presets.js';

function clampConnections(n) {
  const val = Number(n);
  if (!Number.isFinite(val)) return 8;
  return Math.max(1, Math.min(16, Math.round(val)));
}

async function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  await fs.rename(tmpPath, filePath);
}

export class Store {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.configPath = path.join(dataDir, 'config.json');
    this.jobsPath = path.join(dataDir, 'jobs.json');
    this.config = {
      downloadDir: path.join(os.homedir(), 'Downloads', 'ColabIDM'),
      defaultPreset: '1080p_balanced',
      defaultFilePreset: 'zstd_balanced',
      connections: 8,
      connectionCode: '',
      colabNotebookUrl: '',
      totalBytesSaved: 0,
      completedCount: 0,
    };
    this.jobs = new Map();
    this._writeQueue = Promise.resolve();
  }

  async init() {
    await fs.mkdir(this.dataDir, { recursive: true });
    try {
      const raw = await fs.readFile(this.configPath, 'utf8');
      const loaded = JSON.parse(raw);
      this.config = {
        ...this.config,
        ...loaded,
        connections: clampConnections(loaded.connections ?? this.config.connections),
        totalBytesSaved: Math.max(0, Number(loaded.totalBytesSaved) || 0),
        completedCount: Math.max(0, Number(loaded.completedCount) || 0),
      };
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      await atomicWriteJson(this.configPath, this.config);
    }

    try {
      const rawJobs = await fs.readFile(this.jobsPath, 'utf8');
      const list = JSON.parse(rawJobs);
      if (Array.isArray(list)) {
        for (const job of list) {
          if (job && job.id) {
            this.jobs.set(job.id, job);
          }
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      await atomicWriteJson(this.jobsPath, []);
    }
  }

  _enqueue(fn) {
    this._writeQueue = this._writeQueue.then(fn, fn);
    return this._writeQueue;
  }

  getConfig() {
    return { ...this.config };
  }

  async updateConfig(patch) {
    const next = { ...this.config };
    if (patch.downloadDir !== undefined && typeof patch.downloadDir === 'string' && patch.downloadDir.trim()) {
      next.downloadDir = patch.downloadDir.trim();
    }
    if (patch.defaultPreset !== undefined) {
      if (patch.defaultPreset !== 'custom' && !PRESETS[patch.defaultPreset]) {
        throw new Error(`Invalid defaultPreset: ${patch.defaultPreset}`);
      }
      next.defaultPreset = patch.defaultPreset;
    }
    if (patch.defaultFilePreset !== undefined) {
      const fp = PRESETS[patch.defaultFilePreset];
      if (!fp || fp.job_type !== 'file') {
        throw new Error(`Invalid defaultFilePreset: ${patch.defaultFilePreset}`);
      }
      next.defaultFilePreset = patch.defaultFilePreset;
    }
    if (patch.connections !== undefined) {
      next.connections = clampConnections(patch.connections);
    }
    if (patch.connectionCode !== undefined) {
      next.connectionCode = String(patch.connectionCode || '').trim();
    }
    if (patch.colabNotebookUrl !== undefined) {
      next.colabNotebookUrl = String(patch.colabNotebookUrl || '').trim();
    }
    this.config = next;
    await this._enqueue(() => atomicWriteJson(this.configPath, this.config));
    return this.getConfig();
  }

  async addBytesSaved(bytes) {
    const delta = Math.max(0, Number(bytes) || 0);
    this.config = {
      ...this.config,
      totalBytesSaved: this.config.totalBytesSaved + delta,
      completedCount: this.config.completedCount + 1,
    };
    await this._enqueue(() => atomicWriteJson(this.configPath, this.config));
    return this.getConfig();
  }

  listJobs() {
    return Array.from(this.jobs.values()).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }

  getJob(id) {
    const job = this.jobs.get(id);
    return job ? { ...job } : null;
  }

  async upsertJob(job) {
    const record = {
      createdAt: Date.now(),
      ...this.jobs.get(job.id),
      ...job,
      updatedAt: Date.now(),
    };
    this.jobs.set(record.id, record);
    const snapshot = this.listJobs();
    await this._enqueue(() => atomicWriteJson(this.jobsPath, snapshot));
    return { ...record };
  }

  async deleteJob(id) {
    const existed = this.jobs.delete(id);
    if (existed) {
      const snapshot = this.listJobs();
      await this._enqueue(() => atomicWriteJson(this.jobsPath, snapshot));
    }
    return existed;
  }
}
