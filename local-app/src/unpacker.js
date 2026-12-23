import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

async function runZstdPipeline(srcZstPath, destFilePath, extraTransforms, onProgress = null, options = {}) {
  const { signal } = options || {};
  const stat = await fsp.stat(srcZstPath);
  const totalInputBytes = Math.max(0, Number(stat.size) || 0);

  await fsp.mkdir(path.dirname(destFilePath), { recursive: true });
  const tempPath = `${destFilePath}.unpacking`;

  let bytesRead = 0;
  let lastPct = -1;
  let lastEmitAt = 0;

  const progressTracker = new Transform({
    transform(chunk, _encoding, callback) {
      bytesRead += chunk.length;
      if (typeof onProgress === 'function' && totalInputBytes > 0) {
        const pct = Math.min(99, Math.floor((bytesRead / totalInputBytes) * 100));
        const now = Date.now();
        if (pct > lastPct && (now - lastEmitAt >= 80 || pct >= 99)) {
          lastPct = pct;
          lastEmitAt = now;
          try {
            onProgress(pct);
          } catch {
            // ignore progress callback errors
          }
        }
      }
      callback(null, chunk);
    },
  });

  try {
    const streams = [
      fs.createReadStream(srcZstPath),
      progressTracker,
      zlib.createZstdDecompress(),
      ...extraTransforms,
      fs.createWriteStream(tempPath),
    ];
    if (signal) {
      await pipeline(...streams, { signal });
    } else {
      await pipeline(...streams);
    }

    const outStat = await fsp.stat(tempPath);
    await fsp.rename(tempPath, destFilePath);
    await fsp.rm(srcZstPath, { force: true });

    if (typeof onProgress === 'function') {
      try {
        onProgress(100);
      } catch {
        // ignore progress callback errors
      }
    }

    return {
      filePath: destFilePath,
      unpackedBytes: outStat.size,
    };
  } catch (err) {
    await fsp.rm(tempPath, { force: true }).catch(() => {});
    throw err;
  }
}

export function unpackZstdFile(srcZstPath, destFilePath, onProgress = null, options = {}) {
  return runZstdPipeline(srcZstPath, destFilePath, [], onProgress, options);
}

export function unpackZstdToGzipFile(srcZstPath, destFilePath, onProgress = null, options = {}) {
  return runZstdPipeline(srcZstPath, destFilePath, [zlib.createGzip({ level: 6 })], onProgress, options);
}
