import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { createPool } from '../db';
import { runMigrations } from '../migrate';
import { createTestApp, resetDatabase, setupTestDatabase } from './testDatabase';

const VALID_PASSWORD = 'lithophane-1';

function extractSessionCookiePair(response: request.Response): string {
  const cookies = response.get('Set-Cookie');
  if (cookies === undefined) {
    throw new Error('Expected Set-Cookie header on response');
  }
  const sessionCookie = cookies.find((cookie) => cookie.startsWith('connect.sid='));
  if (sessionCookie === undefined) {
    throw new Error('Expected connect.sid cookie on response');
  }
  const semiIndex = sessionCookie.indexOf(';');
  if (semiIndex === -1) {
    return sessionCookie;
  }
  return sessionCookie.slice(0, semiIndex);
}

function findSessionCookieHeader(response: request.Response): string | null {
  const cookies = response.get('Set-Cookie');
  if (cookies === undefined) {
    return null;
  }
  const sessionCookie = cookies.find((cookie) => cookie.startsWith('connect.sid='));
  if (sessionCookie === undefined) {
    return null;
  }
  return sessionCookie;
}

function assertJsonErrorShape(response: request.Response, expectedStatus: number): void {
  assert.equal(response.status, expectedStatus);
  const contentType = response.headers['content-type'];
  assert.equal(typeof contentType, 'string');
  assert.match(contentType, /^application\/json/);
  assert.equal(typeof response.body, 'object');
  assert.notEqual(response.body, null);
  assert.deepEqual(Object.keys(response.body), ['error']);
  assert.equal(typeof response.body.error, 'string');
  assert.ok(response.body.error.length > 0);
  assert.equal(response.text.includes('<html'), false);
  assert.equal(response.text.includes('<!DOCTYPE'), false);
  assert.equal(response.text.includes('    at '), false);
}

describe('Milestone 1 adversarial challenge', () => {
  let pool: Pool;
  let app: Express;

  before(async () => {
    pool = await setupTestDatabase();
    app = createTestApp(pool);
  });

  beforeEach(async () => {
    await resetDatabase(pool);
  });

  after(async () => {
    await pool.end();
  });

  describe('Auth and session security', () => {
    it('BUG probe: login regenerates the session ID to prevent session fixation', async () => {
      const aliceRes = await request(app)
        .post('/api/auth/signup')
        .send({ username: 'alice', password: VALID_PASSWORD });
      assert.equal(aliceRes.status, 201);
      const preLoginCookie = extractSessionCookiePair(aliceRes);

      const bobSignup = await request(app)
        .post('/api/auth/signup')
        .send({ username: 'bob', password: VALID_PASSWORD });
      assert.equal(bobSignup.status, 201);

      // Re-authenticate on the existing session cookie as bob.
      const loginAsBob = await request(app)
        .post('/api/auth/login')
        .set('Cookie', preLoginCookie)
        .send({ username: 'bob', password: VALID_PASSWORD });
      assert.equal(loginAsBob.status, 200);

      const setCookie = findSessionCookieHeader(loginAsBob);
      assert.notEqual(setCookie, null, 'login must issue a fresh session cookie when a session already exists');
      const postLoginCookie = extractSessionCookiePair(loginAsBob);
      assert.notEqual(postLoginCookie, preLoginCookie, 'session ID must change on login');

      // Replaying the pre-login cookie must not authenticate as bob: the
      // regenerated session invalidated it entirely, so /me reports no user.
      const replayMe = await request(app)
        .get('/api/auth/me')
        .set('Cookie', preLoginCookie);
      assert.equal(replayMe.status, 200);
      assert.deepEqual(replayMe.body, { user: null });
    });

    it('BUG probe: signup regenerates the session ID to prevent session fixation', async () => {
      const aliceRes = await request(app)
        .post('/api/auth/signup')
        .send({ username: 'alice', password: VALID_PASSWORD });
      assert.equal(aliceRes.status, 201);
      const preSignupCookie = extractSessionCookiePair(aliceRes);

      const bobRes = await request(app)
        .post('/api/auth/signup')
        .set('Cookie', preSignupCookie)
        .send({ username: 'bob', password: VALID_PASSWORD });
      assert.equal(bobRes.status, 201);

      const setCookie = findSessionCookieHeader(bobRes);
      assert.notEqual(setCookie, null, 'signup must issue a fresh session cookie when a session already exists');
      const postSignupCookie = extractSessionCookiePair(bobRes);
      assert.notEqual(postSignupCookie, preSignupCookie, 'session ID must change on signup');
    });

    it('logout destroys the session row and replaying the old cookie fails', async () => {
      const signup = await request(app)
        .post('/api/auth/signup')
        .send({ username: 'alice', password: VALID_PASSWORD });
      assert.equal(signup.status, 201);
      const oldCookie = extractSessionCookiePair(signup);

      const beforeCount = await pool.query<{ count: string }>('SELECT COUNT(*) AS count FROM session');
      assert.equal(Number(beforeCount.rows[0].count), 1);

      const logout = await request(app)
        .post('/api/auth/logout')
        .set('Cookie', oldCookie);
      assert.equal(logout.status, 200);
      assert.deepEqual(logout.body, { ok: true });

      const afterCount = await pool.query<{ count: string }>('SELECT COUNT(*) AS count FROM session');
      assert.equal(Number(afterCount.rows[0].count), 0);

      const replayMe = await request(app)
        .get('/api/auth/me')
        .set('Cookie', oldCookie);
      assert.equal(replayMe.status, 200);
      assert.deepEqual(replayMe.body, { user: null });

      const replayLogout = await request(app)
        .post('/api/auth/logout')
        .set('Cookie', oldCookie);
      assertJsonErrorShape(replayLogout, 401);
    });

    it('session cookies on signup and login set HttpOnly, SameSite=Lax, and Path=/', async () => {
      const signup = await request(app)
        .post('/api/auth/signup')
        .send({ username: 'alice', password: VALID_PASSWORD });
      assert.equal(signup.status, 201);
      const signupCookie = findSessionCookieHeader(signup);
      assert.notEqual(signupCookie, null);
      if (signupCookie !== null) {
        assert.ok(signupCookie.includes('HttpOnly'));
        assert.ok(signupCookie.includes('SameSite=Lax'));
        assert.ok(signupCookie.includes('Path=/'));
      }

      const login = await request(app)
        .post('/api/auth/login')
        .send({ username: 'alice', password: VALID_PASSWORD });
      assert.equal(login.status, 200);
      const loginCookie = findSessionCookieHeader(login);
      assert.notEqual(loginCookie, null);
      if (loginCookie !== null) {
        assert.ok(loginCookie.includes('HttpOnly'));
        assert.ok(loginCookie.includes('SameSite=Lax'));
        assert.ok(loginCookie.includes('Path=/'));
      }
    });

    it('me returns { user: null } after the user row is deleted from Postgres', async () => {
      const agent = request.agent(app);
      const signup = await agent
        .post('/api/auth/signup')
        .send({ username: 'alice', password: VALID_PASSWORD });
      assert.equal(signup.status, 201);
      const userId = signup.body.user.userId as number;

      await pool.query('DELETE FROM users WHERE user_id = $1', [userId]);

      const me = await agent.get('/api/auth/me');
      assert.equal(me.status, 200);
      assert.deepEqual(me.body, { user: null });
    });
  });

  describe('Input abuse and error handling', () => {
    it('JSON array bodies return 400 JSON { error }', async () => {
      const arrayBodies = ['[]', '[1, 2]'];
      for (const rawBody of arrayBodies) {
        const signupRes = await request(app)
          .post('/api/auth/signup')
          .set('Content-Type', 'application/json')
          .send(rawBody);
        assertJsonErrorShape(signupRes, 400);

        const loginRes = await request(app)
          .post('/api/auth/login')
          .set('Content-Type', 'application/json')
          .send(rawBody);
        assertJsonErrorShape(loginRes, 400);
      }
    });

    it('BUG probe: JSON primitive bodies (null, 42, "hello", true) return 400 JSON { error }', async () => {
      const rawBodies = ['null', '42', '"hello"', 'true'];
      for (const rawBody of rawBodies) {
        const signupRes = await request(app)
          .post('/api/auth/signup')
          .set('Content-Type', 'application/json')
          .send(rawBody);
        assertJsonErrorShape(signupRes, 400);

        const loginRes = await request(app)
          .post('/api/auth/login')
          .set('Content-Type', 'application/json')
          .send(rawBody);
        assertJsonErrorShape(loginRes, 400);
      }
    });

    it('BUG probe: malformed JSON returns 400 JSON { error }, not 500 or HTML', async () => {
      const res = await request(app)
        .post('/api/auth/signup')
        .set('Content-Type', 'application/json')
        .send('{"username": "alice",');
      assertJsonErrorShape(res, 400);
    });

    it('BUG probe: oversized JSON body (>1mb) returns 413 JSON { error }, not 500 or HTML', async () => {
      const oversizedPayload = JSON.stringify({
        username: 'alice',
        password: 'a'.repeat(1_100_000),
      });
      const res = await request(app)
        .post('/api/auth/signup')
        .set('Content-Type', 'application/json')
        .send(oversizedPayload);
      assertJsonErrorShape(res, 413);
    });

    it('whitespace-only usernames are rejected with 400', async () => {
      const whitespaceInputs = ['   ', '\t\n\r ', '  \u00a0  '];
      for (const username of whitespaceInputs) {
        const res = await request(app)
          .post('/api/auth/signup')
          .send({ username, password: VALID_PASSWORD });
        assertJsonErrorShape(res, 400);
      }
    });

    it('BUG probe: username containing a NUL byte returns 400 instead of 500', async () => {
      const res = await request(app)
        .post('/api/auth/signup')
        .send({ username: 'alice\u0000', password: VALID_PASSWORD });
      assertJsonErrorShape(res, 400);
    });

    it('unicode emoji and zero-width characters behavior probe', async () => {
      const emojiRes = await request(app)
        .post('/api/auth/signup')
        .send({ username: '🎉🎉🎉', password: VALID_PASSWORD });
      assert.equal(emojiRes.status, 201);
      assert.equal(emojiRes.body.user.username, '🎉🎉🎉');

      const zwspRes = await request(app)
        .post('/api/auth/signup')
        .send({ username: '\u200B\u200B\u200B', password: VALID_PASSWORD });
      // Zero-width usernames are rejected with 400 before reaching Postgres.
      assertJsonErrorShape(zwspRes, 400);
    });

    it('usernames are case-sensitive', async () => {
      const first = await request(app)
        .post('/api/auth/signup')
        .send({ username: 'Alice', password: VALID_PASSWORD });
      assert.equal(first.status, 201);

      const wrongCaseLogin = await request(app)
        .post('/api/auth/login')
        .send({ username: 'alice', password: VALID_PASSWORD });
      assertJsonErrorShape(wrongCaseLogin, 401);

      const second = await request(app)
        .post('/api/auth/signup')
        .send({ username: 'alice', password: VALID_PASSWORD });
      assert.equal(second.status, 201);
      assert.notEqual(second.body.user.userId, first.body.user.userId);
    });

    it('BUG probe: concurrent duplicate signups return one 201 and one 409, never 500', async () => {
      const [resA, resB] = await Promise.all([
        request(app)
          .post('/api/auth/signup')
          .send({ username: 'raceuser', password: VALID_PASSWORD }),
        request(app)
          .post('/api/auth/signup')
          .send({ username: 'raceuser', password: VALID_PASSWORD }),
      ]);
      const statuses = [resA.status, resB.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [201, 409]);
    });

    it('very long passwords over 72 bytes are rejected with 400 on signup', async () => {
      const password72 = 'a'.repeat(72);
      const overLongSignup = await request(app)
        .post('/api/auth/signup')
        .send({ username: 'longpass', password: `${password72}secret-tail` });
      assertJsonErrorShape(overLongSignup, 400);

      // Exactly 72 UTF-8 bytes is still accepted (bcrypt's full input length).
      const boundarySignup = await request(app)
        .post('/api/auth/signup')
        .send({ username: 'longpass', password: password72 });
      assert.equal(boundarySignup.status, 201);
    });

    it('API error paths return JSON { error } without leaking stack traces or SQL details', async () => {
      const notFoundGet = await request(app).get('/api/unknown');
      assertJsonErrorShape(notFoundGet, 404);

      const notFoundPost = await request(app).post('/api/unknown').send({});
      assertJsonErrorShape(notFoundPost, 404);

      const wrongMethod = await request(app).get('/api/auth/login');
      assertJsonErrorShape(wrongMethod, 404);

      const unauthLogout = await request(app).post('/api/auth/logout');
      assertJsonErrorShape(unauthLogout, 401);

      // Probe unexpected DB error path via an ended pool on a separate app instance.
      const testDatabaseUrl = process.env.TEST_DATABASE_URL;
      assert.equal(typeof testDatabaseUrl, 'string');
      if (testDatabaseUrl !== undefined) {
        const closedPool = createPool(testDatabaseUrl);
        await closedPool.end();
        const brokenApp = createTestApp(closedPool);
        const dbFailure = await request(brokenApp)
          .post('/api/auth/login')
          .send({ username: 'alice', password: VALID_PASSWORD });
        assertJsonErrorShape(dbFailure, 500);
        assert.equal(dbFailure.body.error, 'Internal server error');
        assert.equal(dbFailure.text.includes('SELECT'), false);
        assert.equal(dbFailure.text.includes('Pool'), false);
      }
    });
  });

  describe('Schema and migrations', () => {
    it('001_init.sql tables, circular FK, version_images PK, NO ACTION FK, and session table match SPEC.md', async () => {
      const tablesResult = await pool.query<{ table_name: string }>(
        `SELECT table_name
         FROM information_schema.tables
         WHERE table_schema = 'public'
         ORDER BY table_name`,
      );
      const tableNames = tablesResult.rows.map((row) => row.table_name);
      for (const expectedTable of [
        'ai_requests',
        'images',
        'projects',
        'schema_migrations',
        'session',
        'user_ai_settings',
        'users',
        'version_images',
        'versions',
      ]) {
        assert.ok(tableNames.includes(expectedTable), `missing table ${expectedTable}`);
      }

      // Circular FK: projects.remixed_from_version_id -> versions(version_id) ON DELETE SET NULL
      const remixFk = await pool.query<{ confdeltype: string; ref_table: string }>(
        `SELECT CAST(c.confdeltype AS text) AS confdeltype, r.relname AS ref_table
         FROM pg_constraint c
         JOIN pg_class t ON c.conrelid = t.oid
         JOIN pg_class r ON c.confrelid = r.oid
         WHERE t.relname = 'projects'
           AND c.conname = 'projects_remixed_from_version_id_fkey'
           AND c.contype = 'f'`,
      );
      assert.equal(remixFk.rows.length, 1);
      assert.equal(remixFk.rows[0].ref_table, 'versions');
      assert.equal(remixFk.rows[0].confdeltype, 'n');

      // version_images PK must include (version_id, image_id, role)
      const pkCols = await pool.query<{ column_name: string }>(
        `SELECT kcu.column_name
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu
           ON tc.constraint_name = kcu.constraint_name
          AND tc.table_schema = kcu.table_schema
         WHERE tc.table_schema = 'public'
           AND tc.table_name = 'version_images'
           AND tc.constraint_type = 'PRIMARY KEY'
         ORDER BY kcu.ordinal_position`,
      );
      assert.deepEqual(
        pkCols.rows.map((row) => row.column_name),
        ['version_id', 'image_id', 'role'],
      );

      // version_images.image_id FK must be NO ACTION ('a'), not RESTRICT ('r'),
      // and version_images.version_id FK must be CASCADE ('c').
      const viFks = await pool.query<{ attname: string; confdeltype: string }>(
        `SELECT a.attname, CAST(c.confdeltype AS text) AS confdeltype
         FROM pg_constraint c
         JOIN pg_class t ON c.conrelid = t.oid
         JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = c.conkey[1]
         WHERE t.relname = 'version_images' AND c.contype = 'f'
         ORDER BY a.attname`,
      );
      assert.deepEqual(viFks.rows, [
        { attname: 'image_id', confdeltype: 'a' },
        { attname: 'version_id', confdeltype: 'c' },
      ]);

      // Behavioral verification: same image as both geometry and reference,
      // standalone image delete blocked, project delete cascades cleanly.
      const userInsert = await pool.query<{ user_id: number }>(
        'INSERT INTO users (username, password_hash) VALUES ($1, $2) RETURNING user_id',
        ['schema_tester', 'hash'],
      );
      const userId = userInsert.rows[0].user_id;
      const projectInsert = await pool.query<{ project_id: number }>(
        'INSERT INTO projects (owner_user_id, title) VALUES ($1, $2) RETURNING project_id',
        [userId, 'Test Project'],
      );
      const projectId = projectInsert.rows[0].project_id;
      const versionInsert = await pool.query<{ version_id: number }>(
        'INSERT INTO versions (project_id, version_number, scad_code, source) VALUES ($1, 1, $2, $3) RETURNING version_id',
        [projectId, 'cube(10);', 'blank'],
      );
      const versionId = versionInsert.rows[0].version_id;
      const imageInsert = await pool.query<{ image_id: number }>(
        `INSERT INTO images (project_id, original_filename, mime_type, width, height, data)
         VALUES ($1, 'pic.png', 'image/png', 10, 10, $2)
         RETURNING image_id`,
        [projectId, Buffer.from([1, 2, 3])],
      );
      const imageId = imageInsert.rows[0].image_id;

      await pool.query(
        `INSERT INTO version_images (version_id, image_id, role)
         VALUES ($1, $2, 'geometry'), ($1, $2, 'reference')`,
        [versionId, imageId],
      );

      await assert.rejects(
        pool.query('DELETE FROM images WHERE image_id = $1', [imageId]),
        { code: '23503' },
      );

      await pool.query('DELETE FROM projects WHERE project_id = $1', [projectId]);
      const remainingVi = await pool.query('SELECT 1 FROM version_images WHERE version_id = $1', [versionId]);
      assert.equal(remainingVi.rows.length, 0);
    });

    it('migration runner is idempotent on a second run', async () => {
      const testDatabaseUrl = process.env.TEST_DATABASE_URL;
      assert.equal(typeof testDatabaseUrl, 'string');
      if (testDatabaseUrl !== undefined) {
        const applied = await runMigrations(testDatabaseUrl);
        assert.deepEqual(applied, []);
      }
    });

    it('migration runner rejects unsafe database names', async () => {
      const unsafeUrls = [
        'postgres://postgres:postgres@localhost:5432/bad-name',
        'postgres://postgres:postgres@localhost:5432/bad;DROP TABLE users',
        'postgres://postgres:postgres@localhost:5432/',
      ];
      for (const unsafeUrl of unsafeUrls) {
        await assert.rejects(runMigrations(unsafeUrl), /Invalid database name/);
      }
    });
  });
});
