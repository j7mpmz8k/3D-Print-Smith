import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createManagedApp } from './app';
import { createPool } from './db';

const PLACEHOLDER_SESSION_SECRET = 'change-me-to-a-long-random-string';
const MIN_PRODUCTION_SECRET_LENGTH = 32;

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error('DATABASE_URL environment variable is required');
}

const sessionSecret = process.env.SESSION_SECRET;
if (!sessionSecret) {
  throw new Error('SESSION_SECRET environment variable is required');
}
if (process.env.NODE_ENV === 'production') {
  if (
    sessionSecret.length < MIN_PRODUCTION_SECRET_LENGTH ||
    sessionSecret === PLACEHOLDER_SESSION_SECRET
  ) {
    throw new Error(
      `SESSION_SECRET in production must be at least ${MIN_PRODUCTION_SECRET_LENGTH} characters and must not use the example placeholder`,
    );
  }
}

const encryptionKey = process.env.ENCRYPTION_KEY;
if (!encryptionKey) {
  throw new Error('ENCRYPTION_KEY environment variable is required');
}

const rawAiTimeoutMs = process.env.AI_TIMEOUT_MS;
let aiTimeoutMs = 180000;
if (rawAiTimeoutMs) {
  const parsed = Number(rawAiTimeoutMs);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid AI_TIMEOUT_MS value: ${rawAiTimeoutMs}`);
  }
  aiTimeoutMs = parsed;
}

const rawPort = process.env.PORT;
let port = 3000;
if (rawPort) {
  const parsed = Number(rawPort);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid PORT value: ${rawPort}`);
  }
  port = parsed;
}

const rawTrustProxy = process.env.TRUST_PROXY;
let trustProxy: number | boolean = false;
if (rawTrustProxy !== undefined && rawTrustProxy.trim().length > 0) {
  const trimmedTrustProxy = rawTrustProxy.trim();
  if (!/^\d+$/.test(trimmedTrustProxy)) {
    throw new Error(`Invalid TRUST_PROXY value: ${rawTrustProxy}`);
  }
  const hopCount = Number(trimmedTrustProxy);
  if (!Number.isSafeInteger(hopCount) || hopCount < 0) {
    throw new Error(`Invalid TRUST_PROXY value: ${rawTrustProxy}`);
  }
  trustProxy = hopCount === 0 ? false : hopCount;
}

let serveStaticDir: string | undefined;
if (process.env.NODE_ENV === 'production') {
  const distDir = resolve(process.cwd(), 'dist');
  if (existsSync(join(distDir, 'index.html'))) {
    serveStaticDir = distDir;
  }
}

const pool = createPool(databaseUrl);
const managedApp = createManagedApp({
  pool,
  sessionSecret,
  encryptionKey,
  aiTimeoutMs,
  trustProxy,
  serveStaticDir,
});

const server = managedApp.app.listen(port, () => {
  console.log(`3DPrintSmith server listening on port ${port}`);
});

server.headersTimeout = 60000;
server.requestTimeout = Math.max(600000, aiTimeoutMs * 3 + 30000);

let shuttingDown = false;
function handleShutdown(signal: string): void {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  console.log(`Received ${signal}, shutting down gracefully...`);
  server.close(() => {
    managedApp.close();
    pool.end().then(
      () => {
        process.exit(0);
      },
      () => {
        process.exit(1);
      },
    );
  });
}

process.on('SIGTERM', () => {
  handleShutdown('SIGTERM');
});
process.on('SIGINT', () => {
  handleShutdown('SIGINT');
});
