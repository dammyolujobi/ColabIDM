import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { unpackZstdFile, unpackZstdToGzipFile } from '../src/unpacker.js';

test('unpackZstdFile decompresses a .zst file bit-for-bit, emits progress, and removes temp .zst', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colabidm-zstd-'));
  try {
    // Highly compressible structured data (2 MB)
    const original = Buffer.from('ColabIDM-universal-lossless-row,12345,abcdef\n'.repeat(45000));
    const compressed = zlib.zstdCompressSync(original);
    assert.ok(compressed.length < original.length * 0.1, 'Expected high zstd compression ratio');

    const zstPath = path.join(tmp, 'dataset.csv.zst');
    const destPath = path.join(tmp, 'dataset.csv');
    await fs.writeFile(zstPath, compressed);

    const progressValues = [];
    const result = await unpackZstdFile(zstPath, destPath, (pct) => progressValues.push(pct));

    assert.equal(result.filePath, destPath);
    assert.equal(result.unpackedBytes, original.length);
    assert.ok(progressValues.length > 0);
    assert.equal(progressValues[progressValues.length - 1], 100);

    const restored = await fs.readFile(destPath);
    assert.equal(
      crypto.createHash('sha256').update(restored).digest('hex'),
      crypto.createHash('sha256').update(original).digest('hex'),
    );

    // Temp .zst must be deleted automatically after successful unpack
    await assert.rejects(fs.access(zstPath));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('unpackZstdFile cleans partial output and rejects cleanly on corrupt .zst input', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colabidm-zstd-bad-'));
  try {
    const badZst = path.join(tmp, 'broken.iso.zst');
    const destPath = path.join(tmp, 'broken.iso');
    await fs.writeFile(badZst, Buffer.from('not a valid zstd frame at all!'));

    await assert.rejects(unpackZstdFile(badZst, destPath));
    await assert.rejects(fs.access(destPath));
    await assert.rejects(fs.access(`${destPath}.unpacking`));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('unpackZstdToGzipFile streams .zst -> valid .tar.gz restoring exact inner payload and deletes .zst', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colabidm-zstd-gz-'));
  try {
    const innerTar = Buffer.from('tar-entry-header-and-content-1234567890\n'.repeat(20000));
    const compressed = zlib.zstdCompressSync(innerTar);
    const zstPath = path.join(tmp, 'backup.tar.gz.zst');
    const destPath = path.join(tmp, 'backup.tar.gz');
    await fs.writeFile(zstPath, compressed);

    const pcts = [];
    const res = await unpackZstdToGzipFile(zstPath, destPath, (p) => pcts.push(p));
    assert.equal(res.filePath, destPath);
    assert.ok(res.unpackedBytes > 0);
    assert.equal(pcts[pcts.length - 1], 100);

    const gzBytes = await fs.readFile(destPath);
    const unzipped = zlib.gunzipSync(gzBytes);
    assert.equal(unzipped.equals(innerTar), true, 'Gunzipped output must match original inner tar bit-for-bit');
    await assert.rejects(fs.access(zstPath));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
