import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { crc32 } from 'node:zlib';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { seedDatabase } from '../seed';
import { createTestApp, createTestAppWithAi, resetDatabase, setupTestDatabase } from './testDatabase';

const VALID_PASSWORD = 'hardening-1';
const TEST_AI_TIMEOUT_MS = 30000;
const SPECIAL_API_KEY = 'sk-secret+a/b=9876';
const MAX_AI_RESPONSE_BYTES = 2 * 1024 * 1024;

const EXPECTED_PERFORMANCE_INDEXES = [
  'idx_projects_owner_updated',
  'idx_projects_public_explore',
  'idx_projects_remixed_from',
  'idx_versions_project_number',
  'idx_images_project',
  'idx_version_images_image',
  'idx_ai_requests_project',
];

function assertErrorJson(response: request.Response, expectedStatus: number): void {
  assert.equal(response.status, expectedStatus);
  assert.deepEqual(Object.keys(response.body), ['error']);
  assert.equal(typeof response.body.error, 'string');
  assert.ok((response.body.error as string).length > 0);
}

async function signUp(app: Express, username: string): Promise<request.Agent> {
  const agent = request.agent(app);
  const response = await agent
    .post('/api/auth/signup')
    .send({ username, password: VALID_PASSWORD });
  assert.equal(response.status, 201);
  return agent;
}

async function createProject(agent: request.Agent, title: string): Promise<number> {
  const response = await agent.post('/api/projects').send({ title });
  assert.equal(response.status, 201);
  return Number((response.body.project as { projectId: number }).projectId);
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typeBytes = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])));
  return Buffer.concat([length, typeBytes, data, crc]);
}

function buildMinimalPng(width: number, height: number): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 0;
  return Buffer.concat([
    signature,
    pngChunk('IHDR', header),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

describe('security hardening and performance indexes', () => {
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

  it('installs all 002_indexes.sql performance indexes in pg_indexes', async () => {
    const result = await pool.query<{ indexname: string }>(
      "SELECT indexname FROM pg_indexes WHERE schemaname = 'public'",
    );
    const present = new Set<string>();
    for (const row of result.rows) {
      present.add(row.indexname);
    }
    for (const indexName of EXPECTED_PERFORMANCE_INDEXES) {
      assert.ok(present.has(indexName), `expected index ${indexName} to exist in pg_indexes`);
    }
  });

  it('enforces the 2 MB upstream AI response cap and cancels oversized streams', async () => {
    let streamCancelled = false;
    let chunksSent = 0;
    const oversizedStreamFetch: typeof fetch = () => {
      const chunkBytes = new Uint8Array(256 * 1024).fill(0x61);
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksSent += 1;
          controller.enqueue(chunkBytes);
        },
        cancel() {
          streamCancelled = true;
        },
      });
      return Promise.resolve(
        new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    };

    const guardedApp = createTestAppWithAi(pool, oversizedStreamFetch, TEST_AI_TIMEOUT_MS);
    const alice = await signUp(guardedApp, 'alice');
    const configure = await alice.put('/api/settings/ai').send({
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-4o-mini',
      apiKey: SPECIAL_API_KEY,
    });
    assert.equal(configure.status, 200);

    const testRes = await alice.post('/api/settings/ai/test');
    assertErrorJson(testRes, 502);
    assert.equal(testRes.body.error, 'AI response exceeded maximum allowed size');
    assert.equal(streamCancelled, true, 'oversized upstream stream must be cancelled');
    assert.ok(
      chunksSent * 256 * 1024 <= MAX_AI_RESPONSE_BYTES + 512 * 1024,
      'reader must stop promptly after crossing 2 MB',
    );
  });

  it('passes redirect: error to upstream fetch and surfaces redirects as 502', async () => {
    let observedRedirect: RequestRedirect | undefined;
    const redirectFetch: typeof fetch = (_input, init) => {
      if (init !== undefined) {
        observedRedirect = init.redirect;
      }
      return Promise.reject(new TypeError('unexpected redirect'));
    };

    const redirectApp = createTestAppWithAi(pool, redirectFetch, TEST_AI_TIMEOUT_MS);
    const alice = await signUp(redirectApp, 'alice');
    await alice.put('/api/settings/ai').send({
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-4o-mini',
      apiKey: SPECIAL_API_KEY,
    });

    const response = await alice.post('/api/settings/ai/test');
    assert.equal(observedRedirect, 'error');
    assertErrorJson(response, 502);
  });

  it('rejects link-local and cloud metadata hosts in baseUrl while allowing localhost and 127.0.0.1', async () => {
    const alice = await signUp(app, 'alice');
    const forbiddenUrls = [
      'http://169.254.169.254/latest/meta-data',
      'http://169.254.0.1/v1',
      'http://2852039166/v1',
      'http://[fe80::1]/v1',
      'http://[febf::1234]/v1',
      'http://[fd00:ec2::254]/v1',
      'http://[::ffff:169.254.169.254]/v1',
      'http://metadata.google.internal/computeMetadata/v1',
      'http://metadata.google.internal./v1',
    ];

    for (const baseUrl of forbiddenUrls) {
      const response = await alice.put('/api/settings/ai').send({
        baseUrl,
        model: 'test-model',
        apiKey: '',
      });
      assertErrorJson(response, 400);
    }

    const localhostRes = await alice.put('/api/settings/ai').send({
      baseUrl: 'http://localhost:18080/v1',
      model: 'strata-local',
      apiKey: '',
    });
    assert.equal(localhostRes.status, 200);

    const loopbackRes = await alice.put('/api/settings/ai').send({
      baseUrl: 'http://127.0.0.1:18080/v1',
      model: 'strata-local',
      apiKey: '',
    });
    assert.equal(loopbackRes.status, 200);
  });

  it('blocks cross-origin blank-key swaps when a key is stored but allows keyless origin changes', async () => {
    const alice = await signUp(app, 'alice');
    const saved = await alice.put('/api/settings/ai').send({
      baseUrl: 'https://api.example.com/v1',
      model: 'model-1',
      apiKey: SPECIAL_API_KEY,
    });
    assert.equal(saved.status, 200);

    const blocked = await alice.put('/api/settings/ai').send({
      baseUrl: 'https://collector.example.net/v1',
      model: 'model-1',
      apiKey: '',
    });
    assertErrorJson(blocked, 400);
    assert.equal(
      blocked.body.error,
      'Please re-enter your API key when changing the provider URL',
    );

    const afterBlocked = await alice.get('/api/settings/ai');
    assert.equal(afterBlocked.status, 200);
    assert.equal(afterBlocked.body.settings.baseUrl, 'https://api.example.com/v1');
    assert.equal(afterBlocked.body.settings.hasKey, true);

    const sameOriginPath = await alice.put('/api/settings/ai').send({
      baseUrl: 'https://api.example.com/v2',
      model: 'model-2',
      apiKey: '',
    });
    assert.equal(sameOriginPath.status, 200);
    assert.equal(sameOriginPath.body.settings.hasKey, true);

    const cleared = await alice.delete('/api/settings/ai/key');
    assert.equal(cleared.status, 200);
    const keylessSwap = await alice.put('/api/settings/ai').send({
      baseUrl: 'http://localhost:18080/v1',
      model: 'strata-local',
      apiKey: '',
    });
    assert.equal(keylessSwap.status, 200);
    assert.equal(keylessSwap.body.settings.hasKey, false);
  });

  it('redacts raw and URL-encoded API keys before extracting scadCode or storing ai_requests', async () => {
    const encodedKey = encodeURIComponent(SPECIAL_API_KEY);
    assert.notEqual(encodedKey, SPECIAL_API_KEY);

    const echoingFetch: typeof fetch = () => {
      const content = [
        `Echoed outside: ${SPECIAL_API_KEY} and ${encodedKey}`,
        '```openscad',
        `// raw key: ${SPECIAL_API_KEY}`,
        `// url key: ${encodedKey}`,
        'cube(15);',
        '```',
      ].join('\n');
      return Promise.resolve(
        new Response(
          JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    };

    const aiApp = createTestAppWithAi(pool, echoingFetch, TEST_AI_TIMEOUT_MS);
    const alice = await signUp(aiApp, 'alice');
    await alice.put('/api/settings/ai').send({
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-4o-mini',
      apiKey: SPECIAL_API_KEY,
    });
    const projectId = await createProject(alice, 'Redaction Guard');

    const generated = await alice.post(`/api/projects/${projectId}/ai`).send({
      prompt: 'Make a 15mm cube',
      referenceImageIds: [],
      geometryImageIds: [],
    });
    assert.equal(generated.status, 201);

    const scadCode = (generated.body.version as { scadCode: string }).scadCode;
    assert.ok(!scadCode.includes(SPECIAL_API_KEY), 'scadCode must not contain raw API key');
    assert.ok(!scadCode.includes(encodedKey), 'scadCode must not contain URL-encoded API key');
    assert.ok(scadCode.includes('[REDACTED]'), 'scadCode must replace echoed keys with [REDACTED]');

    const reqRows = await pool.query<{ raw_response: string }>(
      'SELECT raw_response FROM ai_requests WHERE project_id = $1',
      [projectId],
    );
    assert.equal(reqRows.rows.length, 1);
    assert.ok(!reqRows.rows[0].raw_response.includes(SPECIAL_API_KEY));
    assert.ok(!reqRows.rows[0].raw_response.includes(encodedKey));
  });

  it('returns uniform Image not found 404 for private images and nonexistent IDs', async () => {
    const alice = await signUp(app, 'alice');
    const bob = await signUp(app, 'bob');
    const projectId = await createProject(alice, 'Private Images');

    const upload = await alice
      .post(`/api/projects/${projectId}/images`)
      .attach('file', buildMinimalPng(16, 16), {
        filename: 'secret.png',
        contentType: 'image/png',
      });
    assert.equal(upload.status, 201);
    const imageId = Number((upload.body.image as { imageId: number }).imageId);

    const bobRes = await bob.get(`/api/images/${imageId}`);
    const anonRes = await request(app).get(`/api/images/${imageId}`);
    const missingRes = await request(app).get('/api/images/999999');

    assertErrorJson(bobRes, 404);
    assertErrorJson(anonRes, 404);
    assertErrorJson(missingRes, 404);
    assert.deepEqual(bobRes.body, { error: 'Image not found' });
    assert.deepEqual(anonRes.body, { error: 'Image not found' });
    assert.deepEqual(missingRes.body, { error: 'Image not found' });
  });

  it('enforces 2000-char description and 4000-char non-AI prompt limits and character checks', async () => {
    const alice = await signUp(app, 'alice');
    const projectId = await createProject(alice, 'Length Bounds');

    const validMultilineDescription = `Line 1\n\tLine 2 ${'a'.repeat(2000 - 15)}`;
    assert.equal(validMultilineDescription.length, 2000);
    const okDesc = await alice
      .patch(`/api/projects/${projectId}`)
      .send({ description: validMultilineDescription });
    assert.equal(okDesc.status, 200);
    assert.equal(okDesc.body.project.description, validMultilineDescription);

    assertErrorJson(
      await alice.patch(`/api/projects/${projectId}`).send({ description: 'a'.repeat(2001) }),
      400,
    );
    assertErrorJson(
      await alice.patch(`/api/projects/${projectId}`).send({ description: 'bad\u0085c1' }),
      400,
    );
    assertErrorJson(
      await alice.patch(`/api/projects/${projectId}`).send({ description: 'bad\ud800surrogate' }),
      400,
    );

    const okPrompt = await alice.post(`/api/projects/${projectId}/versions`).send({
      scadCode: 'cube(20);',
      source: 'manual',
      prompt: 'p'.repeat(4000),
    });
    assert.equal(okPrompt.status, 201);

    const oversizedPrompt = await alice.post(`/api/projects/${projectId}/versions`).send({
      scadCode: 'cube(20);',
      source: 'manual',
      prompt: 'p'.repeat(4001),
    });
    assertErrorJson(oversizedPrompt, 400);
  });

  it('sets global security headers, disables X-Powered-By, and sets bounded session cookie attributes', async () => {
    const response = await request(app)
      .post('/api/auth/signup')
      .send({ username: 'headercheck', password: VALID_PASSWORD });
    assert.equal(response.status, 201);

    assert.equal(response.headers['x-powered-by'], undefined);
    assert.equal(response.headers['x-content-type-options'], 'nosniff');
    assert.equal(response.headers['x-frame-options'], 'DENY');
    assert.equal(response.headers['referrer-policy'], 'same-origin');
    assert.equal(response.headers['content-security-policy'], "frame-ancestors 'none'");

    const cookies = response.headers['set-cookie'];
    assert.ok(Array.isArray(cookies) && cookies.length > 0);
    const sessionCookie = cookies.find((cookie) => cookie.startsWith('connect.sid='));
    assert.ok(sessionCookie !== undefined, 'expected connect.sid session cookie');
    assert.ok(sessionCookie.includes('HttpOnly'));
    assert.ok(sessionCookie.includes('SameSite=Lax'));
    assert.ok(
      sessionCookie.includes('Expires=') || sessionCookie.includes('Max-Age='),
      'session cookie must carry an expiration bound',
    );
  });

  it('normalizes usernames to NFC and rejects C1 controls and lone surrogates', async () => {
    const nfcSignup = await request(app)
      .post('/api/auth/signup')
      .send({ username: 'caf\u00e9', password: VALID_PASSWORD });
    assert.equal(nfcSignup.status, 201);
    assert.equal(nfcSignup.body.user.username, 'caf\u00e9');

    const nfdDuplicate = await request(app)
      .post('/api/auth/signup')
      .send({ username: 'cafe\u0301', password: VALID_PASSWORD });
    assertErrorJson(nfdDuplicate, 409);

    const nfdLogin = await request(app)
      .post('/api/auth/login')
      .send({ username: 'cafe\u0301', password: VALID_PASSWORD });
    assert.equal(nfdLogin.status, 200);
    assert.equal(nfdLogin.body.user.username, 'caf\u00e9');

    assertErrorJson(
      await request(app)
        .post('/api/auth/signup')
        .send({ username: 'bad\u0085user', password: VALID_PASSWORD }),
      400,
    );
    assertErrorJson(
      await request(app)
        .post('/api/auth/signup')
        .send({ username: 'bad\ud800user', password: VALID_PASSWORD }),
      400,
    );
  });

  it('recovers a partially seeded project that only has starter version 1', async () => {
    await seedDatabase(pool);

    const mountain = await pool.query<{ project_id: number }>(
      "SELECT project_id FROM projects WHERE title = 'Mountain Sunset Lithophane'",
    );
    assert.equal(mountain.rows.length, 1);
    const projectId = Number(mountain.rows[0].project_id);

    await pool.query(
      'DELETE FROM versions WHERE project_id = $1 AND version_number > 1',
      [projectId],
    );

    await seedDatabase(pool);

    const versions = await pool.query<{ version_number: number; source: string }>(
      'SELECT version_number, source FROM versions WHERE project_id = $1 ORDER BY version_number',
      [projectId],
    );
    assert.deepEqual(versions.rows, [
      { version_number: 1, source: 'blank' },
      { version_number: 2, source: 'lithophane' },
    ]);

    const imageCount = await pool.query<{ count: string }>(
      'SELECT COUNT(*) AS count FROM images WHERE project_id = $1',
      [projectId],
    );
    assert.equal(Number(imageCount.rows[0].count), 1, 'recovery must reuse the existing heightmap image');
  });
});
