import type { Express } from 'express';
import type { Pool } from 'pg';
import { createApp } from '../app';
import { createPool } from '../db';
import { runMigrations } from '../migrate';

// Fixed identifiers owned by server/migrations/*.sql, truncated between tests
// so every test starts from a clean database. Table names cannot be bind
// parameters; this string is a compile-time constant, never user input.
const RESET_TABLES =
  'users, user_ai_settings, projects, versions, images, version_images, cad_assets, version_cad_assets, ai_requests, session';
const TEST_ENCRYPTION_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TEST_AI_TIMEOUT_MS = 180000;

function readTestDatabaseUrl(): string {
  const testDatabaseUrl = process.env.TEST_DATABASE_URL;
  if (testDatabaseUrl === undefined) {
    throw new Error(
      'TEST_DATABASE_URL is not set. Copy .env.example to .env and point TEST_DATABASE_URL at a dedicated test database.',
    );
  }
  if (testDatabaseUrl === process.env.DATABASE_URL) {
    throw new Error(
      'TEST_DATABASE_URL must not equal DATABASE_URL: tests truncate their database and must never touch the real one.',
    );
  }
  return testDatabaseUrl;
}

export async function setupTestDatabase(): Promise<Pool> {
  const testDatabaseUrl = readTestDatabaseUrl();
  await runMigrations(testDatabaseUrl);
  return createPool(testDatabaseUrl);
}

export async function resetDatabase(pool: Pool): Promise<void> {
  await pool.query(`TRUNCATE ${RESET_TABLES} RESTART IDENTITY CASCADE`);
}

export function createTestApp(pool: Pool): Express {
  return createApp({
    pool,
    sessionSecret: 'test-session-secret',
    encryptionKey: TEST_ENCRYPTION_KEY,
    aiTimeoutMs: TEST_AI_TIMEOUT_MS,
    aiFetch: globalThis.fetch,
    disableRateLimit: true,
  });
}

export function createTestAppWithAi(
  pool: Pool,
  aiFetch: typeof fetch,
  aiTimeoutMs: number,
): Express {
  return createApp({
    pool,
    sessionSecret: 'test-session-secret',
    encryptionKey: TEST_ENCRYPTION_KEY,
    aiTimeoutMs,
    aiFetch,
    disableRateLimit: true,
  });
}
