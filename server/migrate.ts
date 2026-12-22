import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createPool } from './db';
import { seedDatabase } from './seed';

const MIGRATIONS_DIRECTORY = join(dirname(fileURLToPath(import.meta.url)), 'migrations');
const ADMIN_DATABASE = 'postgres';
const SAFE_DATABASE_NAME = /^[a-zA-Z0-9_]+$/;

interface MigrationRow {
  filename: string;
}

async function ensureDatabase(databaseUrl: string, targetDatabase: string): Promise<void> {
  const adminUrl = new URL(databaseUrl);
  adminUrl.pathname = `/${ADMIN_DATABASE}`;
  const adminPool = new pg.Pool({ connectionString: adminUrl.toString() });
  try {
    const existing = await adminPool.query(
      'SELECT 1 FROM pg_database WHERE datname = $1',
      [targetDatabase],
    );
    if (existing.rowCount === 0) {
      // CREATE DATABASE has no bind-parameter form for identifiers, but
      // targetDatabase was validated against SAFE_DATABASE_NAME, so this
      // interpolation cannot inject SQL.
      await adminPool.query(`CREATE DATABASE ${targetDatabase}`);
    }
  } finally {
    await adminPool.end();
  }
}

async function runCli(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl === undefined) {
    console.error('DATABASE_URL is not set. Copy .env.example to .env and fill it in.');
    process.exitCode = 1;
    return;
  }
  try {
    const appliedFilenames = await runMigrations(databaseUrl);
    if (appliedFilenames.length === 0) {
      console.log('Database schema is already up to date.');
    } else {
      for (const filename of appliedFilenames) {
        console.log(`Applied migration ${filename}`);
      }
    }
    if (process.env.NODE_ENV !== 'production') {
      const seedPool = createPool(databaseUrl);
      try {
        await seedDatabase(seedPool);
      } finally {
        await seedPool.end();
      }
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

export async function runMigrations(databaseUrl: string): Promise<string[]> {
  const url = new URL(databaseUrl);
  const targetDatabase = url.pathname.slice(1);
  if (!SAFE_DATABASE_NAME.test(targetDatabase)) {
    throw new Error(
      `Invalid database name "${targetDatabase}" in DATABASE_URL; expected /^[a-zA-Z0-9_]+$/`,
    );
  }

  await ensureDatabase(databaseUrl, targetDatabase);

  const pool = new pg.Pool({ connectionString: databaseUrl });
  try {
    await pool.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );

    const appliedResult = await pool.query<MigrationRow>('SELECT filename FROM schema_migrations');
    const appliedFilenames = new Set<string>();
    for (const row of appliedResult.rows) {
      appliedFilenames.add(row.filename);
    }

    const directoryEntries = await readdir(MIGRATIONS_DIRECTORY);
    const migrationFilenames = directoryEntries
      .filter((entry) => entry.endsWith('.sql'))
      .sort();

    const newlyAppliedFilenames: string[] = [];
    for (const filename of migrationFilenames) {
      if (appliedFilenames.has(filename)) {
        continue;
      }
      const sql = await readFile(join(MIGRATIONS_DIRECTORY, filename), 'utf8');
      const client = await pool.connect();
      let releaseError: Error | undefined;
      try {
        // Each migration and its schema_migrations bookkeeping commit together,
        // so a crash in between can never leave applied DDL untracked.
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [filename]);
        await client.query('COMMIT');
      } catch (err) {
        // A failing ROLLBACK must not mask the original error; hand it to
        // client.release so the pool destroys the poisoned connection.
        try {
          await client.query('ROLLBACK');
        } catch (rollbackFailure) {
          if (rollbackFailure instanceof Error) {
            releaseError = rollbackFailure;
          }
        }
        throw err;
      } finally {
        client.release(releaseError);
      }
      newlyAppliedFilenames.push(filename);
    }
    return newlyAppliedFilenames;
  } finally {
    await pool.end();
  }
}

// CLI entry: only runs when this file is executed directly (npm run migrate),
// never when it is imported by tests.
const invokedPath = process.argv[1];
if (invokedPath !== undefined && resolve(invokedPath) === fileURLToPath(import.meta.url)) {
  await runCli();
}