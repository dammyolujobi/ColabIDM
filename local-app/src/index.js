import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAppServer } from './server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const dataDir = process.env.COLAB_IDM_DATA_DIR || path.join(rootDir, 'data');
const publicDir = path.join(rootDir, 'public');
const port = Number(process.env.COLAB_IDM_PORT || 8765);

const app = createAppServer({
  dataDir,
  publicDir,
  host: '127.0.0.1',
  port,
});

const { baseUrl } = await app.start();
console.log(`ColabIDM running at ${baseUrl}`);

const shutdown = async () => {
  console.log('\nShutting down ColabIDM cleanly...');
  await app.stop();
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
