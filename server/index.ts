import { createApp } from './app';
import { createPool } from './db';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error('DATABASE_URL environment variable is required');
}

const sessionSecret = process.env.SESSION_SECRET;
if (!sessionSecret) {
  throw new Error('SESSION_SECRET environment variable is required');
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

const pool = createPool(databaseUrl);
const app = createApp({
  pool,
  sessionSecret,
  encryptionKey,
  aiTimeoutMs,
  aiFetch: globalThis.fetch,
});

app.listen(port, () => {
  console.log(`3DPrintSmith server listening on port ${port}`);
});
